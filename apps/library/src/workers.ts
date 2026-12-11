import { Worker } from "node:worker_threads";
import type { StageProgress } from "./stages";
import {
  TrackJobError,
  failedReply,
  isAbortMessage,
  isWorkerReply,
  runTrackJob,
  type AbortMessage,
  type JobMessage,
  type TrackJob,
  type TrackOutput,
  type WorkerReply,
  type WorkerSetup,
} from "./track-work";

/** One worker as the pool sees it: post a job, hear its replies, and learn when it is gone. */
export interface WorkerPort {
  post(message: JobMessage | AbortMessage): void;
  onReply(listener: (reply: WorkerReply) => void): void;
  onExit(listener: (error: Error) => void): void;
  terminate(): Promise<void>;
}

export type SpawnWorker = () => WorkerPort;

const ignore = (): void => undefined;

/** A `node:worker_threads` worker. Bun loads the `.ts` entry; Node cannot, because its imports have no extensions. */
export const threadWorker: SpawnWorker = () => {
  const worker = new Worker(new URL("./track-worker.ts", import.meta.url));
  return {
    post: (message) => worker.postMessage(message),
    onReply: (listener) => {
      worker.on("message", (value: unknown) => {
        if (isWorkerReply(value)) listener(value);
      });
    },
    onExit: (listener) => {
      worker.once("error", (error: Error) => listener(error));
      worker.once("exit", (code: number) => listener(new Error(`a track worker exited with code ${code}`)));
    },
    terminate: async () => {
      await worker.terminate();
    },
  };
};

/**
 * Runs each job on the calling thread through the same protocol, for runtimes that cannot load the entry. A
 * job cannot be stopped, so `terminate` resolves once the running job has settled.
 */
export const inlineWorker: SpawnWorker = () => {
  let listener: (reply: WorkerReply) => void = ignore;
  let running: Promise<void> = Promise.resolve();
  const controllers = new Map<number, AbortController>();
  return {
    post: (message) => {
      const { id } = message;
      if (isAbortMessage(message)) {
        controllers.get(id)?.abort();
        return;
      }
      const controller = new AbortController();
      controllers.set(id, controller);
      running = runTrackJob(
        structuredClone(message),
        (line) => listener({ type: "progress", id, line }),
        (progress) => listener({ type: "stage-progress", id, progress }),
        controller.signal,
      )
        .then(
          (output) => listener({ type: "done", id, output }),
          (error: unknown) => listener(failedReply(id, error)),
        )
        .finally(() => controllers.delete(id));
    },
    onReply: (next) => {
      listener = next;
    },
    onExit: ignore,
    terminate: () => running,
  };
};

interface Pending {
  message: JobMessage;
  log: (line: string) => void;
  progress: (event: StageProgress) => void;
  resolve: (output: TrackOutput) => void;
  reject: (error: Error) => void;
  signal: AbortSignal | undefined;
}

interface Slot {
  port: WorkerPort;
  job: Pending | undefined;
}

const closedError = (): Error => new Error("the track workers are closed");
const abortedError = (signal: AbortSignal | undefined): Error =>
  signal?.reason instanceof Error ? signal.reason : new Error("the job was stopped");

/**
 * Runs track jobs on up to `size` workers, started as jobs arrive. A worker holds one job at a time and the
 * rest wait in order. A failed job leaves its worker up; a worker that exits or crashes fails its job and is
 * replaced by the next dispatch. ffmpeg processes a job started are not killed with their worker: they run
 * until they finish or fail on their own, and a later build of the track removes their part file first.
 */
export class TrackWorkers {
  private readonly size: number;
  private readonly spawn: SpawnWorker;
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 0;
  private closed = false;

  constructor(size: number, spawn: SpawnWorker = threadWorker) {
    this.size = Math.max(1, size);
    this.spawn = spawn;
  }

  /**
   * Queues `job`. Aborting `signal` drops it while it waits, and otherwise asks its worker to stop it: the
   * job's audio stage rejects, and the job fails with whatever it reached.
   */
  run(
    job: TrackJob,
    setup: WorkerSetup,
    log: (line: string) => void = ignore,
    progress: (event: StageProgress) => void = ignore,
    signal?: AbortSignal,
  ): Promise<TrackOutput> {
    if (this.closed) return Promise.reject(closedError());
    if (signal?.aborted === true) return Promise.reject(abortedError(signal));
    return new Promise((resolve, reject) => {
      const pending: Pending = {
        message: { id: this.nextId++, job, ...setup },
        log,
        progress,
        resolve,
        reject,
        signal,
      };
      signal?.addEventListener("abort", () => this.abort(pending), { once: true });
      this.queue.push(pending);
      this.dispatch();
    });
  }

  private abort(pending: Pending): void {
    const waiting = this.queue.indexOf(pending);
    if (waiting >= 0) {
      this.queue.splice(waiting, 1);
      pending.reject(abortedError(pending.signal));
      return;
    }
    this.slots.find((s) => s.job === pending)?.port.post({ type: "abort", id: pending.message.id });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.queue.splice(0)) pending.reject(closedError());
    const slots = this.slots.splice(0);
    for (const slot of slots) slot.job?.reject(closedError());
    await Promise.all(slots.map((slot) => slot.port.terminate()));
  }

  private dispatch(): void {
    for (let pending = this.queue[0]; pending !== undefined; pending = this.queue[0]) {
      const free = this.slots.find((s) => s.job === undefined);
      const slot = free ?? (this.slots.length < this.size ? this.open() : undefined);
      if (slot === undefined) return;
      this.queue.shift();
      slot.job = pending;
      slot.port.post(pending.message);
    }
  }

  private open(): Slot {
    const slot: Slot = { port: this.spawn(), job: undefined };
    slot.port.onReply((reply) => this.reply(slot, reply));
    slot.port.onExit((error) => this.lost(slot, error));
    this.slots.push(slot);
    return slot;
  }

  private reply(slot: Slot, reply: WorkerReply): void {
    const pending = slot.job;
    if (pending === undefined || reply.id !== pending.message.id) return;
    if (reply.type === "progress") {
      pending.log(reply.line);
      return;
    }
    if (reply.type === "stage-progress") {
      pending.progress(reply.progress);
      return;
    }
    slot.job = undefined;
    if (reply.type === "done") pending.resolve(reply.output);
    else pending.reject(new TrackJobError(reply.message, reply.partial));
    this.dispatch();
  }

  private lost(slot: Slot, error: Error): void {
    const index = this.slots.indexOf(slot);
    if (index < 0) return;
    this.slots.splice(index, 1);
    slot.job?.reject(error);
    void slot.port.terminate();
    this.dispatch();
  }
}

/** Runs `work` with a pool of `size` workers and closes the pool after, so the process can exit. */
export async function withWorkers<T>(
  size: number,
  work: (workers: TrackWorkers) => Promise<T>,
  spawn: SpawnWorker = threadWorker,
): Promise<T> {
  const workers = new TrackWorkers(size, spawn);
  try {
    return await work(workers);
  } finally {
    await workers.close();
  }
}
