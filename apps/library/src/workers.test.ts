import { describe, expect, it } from "vitest";
import type { Analysis, Track } from "./manifest";
import { NO_TEMPLATES } from "./testing/fixture";
import {
  TrackJobError,
  isAbortMessage,
  type AbortMessage,
  type JobMessage,
  type TrackJob,
  type TrackOutput,
  type WorkerReply,
  type WorkerSetup,
} from "./track-work";
import type { StageProgress } from "./stages";
import { TrackWorkers, type WorkerPort } from "./workers";

class FakePort implements WorkerPort {
  readonly posted: JobMessage[] = [];
  /** Ids of the jobs this worker was asked to stop. */
  readonly aborted: number[] = [];
  terminated = false;
  private replyTo: (reply: WorkerReply) => void = () => undefined;
  private exitTo: (error: Error) => void = () => undefined;

  post(message: JobMessage | AbortMessage): void {
    if (isAbortMessage(message)) this.aborted.push(message.id);
    else this.posted.push(message);
  }

  onReply(listener: (reply: WorkerReply) => void): void {
    this.replyTo = listener;
  }

  onExit(listener: (error: Error) => void): void {
    this.exitTo = listener;
  }

  terminate(): Promise<void> {
    this.terminated = true;
    return Promise.resolve();
  }

  /** The id of the job this worker holds now. */
  get current(): number {
    const last = this.posted.at(-1);
    if (last === undefined) throw new Error("this worker has had no job");
    return last.id;
  }

  send(reply: WorkerReply): void {
    this.replyTo(reply);
  }

  crash(error: Error): void {
    this.exitTo(error);
  }
}

const ANALYSIS: Analysis = {
  inputStamp: "1:1",
  trimKey: "off",
  trim: { startSec: 0, endSec: 4 },
  integratedLufs: -20,
  truePeakDbtp: -3,
  events: [],
  fingerprint: "analysis/t.fp.f32",
};
const TRACK: Track = {
  id: "t",
  raw: "Dhikr/t.wav",
  category: "Dhikr",
  info: { codec: "pcm_s16le", sampleRate: 48_000, channels: 1, bitRate: 768_000, durationSec: 4 },
  tags: {},
  stages: { chimeTrim: false, loudness: true, leveller: false, denoise: false, singerSplit: false },
  rev: 0,
  flags: [],
};
const JOB: TrackJob = { kind: "analyse", track: TRACK, force: false, detect: false };
const SETUP: WorkerSetup = { paths: { raw: "raw", out: "out" }, templates: NO_TEMPLATES };
const OUTPUT: TrackOutput = { outcome: "analysed", analysis: ANALYSIS, flags: [], threadId: 1 };

function spawner(): { ports: FakePort[]; spawn: () => FakePort; port: (i: number) => FakePort } {
  const ports: FakePort[] = [];
  return {
    ports,
    spawn: () => {
      const p = new FakePort();
      ports.push(p);
      return p;
    },
    port: (i) => {
      const p = ports[i];
      if (p === undefined) throw new Error(`no worker ${i}`);
      return p;
    },
  };
}

describe("TrackWorkers", () => {
  it("runs at most `size` jobs at once, forwards progress, and starts queued jobs as workers free up", async () => {
    const { ports, spawn, port } = spawner();
    const workers = new TrackWorkers(2, spawn);
    const lines: string[] = [];
    const runs = [0, 1, 2].map(() => workers.run(JOB, SETUP, (line) => lines.push(line)));
    expect(ports.map((p) => p.posted.length)).toEqual([1, 1]);
    port(0).send({ type: "progress", id: port(0).current, line: "half way" });
    port(0).send({ type: "done", id: port(0).current, output: OUTPUT });
    expect(ports.map((p) => p.posted.length)).toEqual([2, 1]);
    port(1).send({ type: "done", id: port(1).current, output: OUTPUT });
    port(0).send({ type: "done", id: port(0).current, output: OUTPUT });
    expect(await Promise.all(runs)).toEqual([OUTPUT, OUTPUT, OUTPUT]);
    expect(lines).toEqual(["half way"]);
    expect(ports).toHaveLength(2);
  });

  it("fails one job on a failed reply, and replaces a worker that exits with its job", async () => {
    const { ports, spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const first = workers.run(JOB, SETUP);
    const second = workers.run(JOB, SETUP);
    port(0).send({ type: "failed", id: port(0).current, message: "no audio" });
    await expect(first).rejects.toThrow("no audio");
    port(0).crash(new Error("a track worker exited with code 1"));
    await expect(second).rejects.toThrow("exited with code 1");
    expect(port(0).terminated).toBe(true);
    const third = workers.run(JOB, SETUP);
    expect(ports).toHaveLength(2);
    port(1).send({ type: "done", id: port(1).current, output: OUTPUT });
    await expect(third).resolves.toEqual(OUTPUT);
  });

  it("rejects with the partial fields a failed job reports", async () => {
    const { spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const run = workers.run(JOB, SETUP);
    const partial = { analysis: ANALYSIS, flags: ["silent"] };
    port(0).send({ type: "failed", id: port(0).current, message: "disk full", partial });
    const error: unknown = await run.catch((caught: unknown) => caught);
    if (!(error instanceof TrackJobError)) throw new Error("expected a TrackJobError");
    expect(error.message).toBe("disk full");
    expect(error.partial).toEqual(partial);
  });

  it("ignores a reply for a job the worker no longer holds", async () => {
    const { spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const run = workers.run(JOB, SETUP);
    port(0).send({ type: "done", id: port(0).current + 1, output: { ...OUTPUT, threadId: 9 } });
    port(0).send({ type: "done", id: port(0).current, output: OUTPUT });
    await expect(run).resolves.toEqual(OUTPUT);
  });

  it("fails running and queued jobs on close, terminates its workers, and refuses new jobs", async () => {
    const { spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const settled = Promise.allSettled([workers.run(JOB, SETUP), workers.run(JOB, SETUP)]);
    await workers.close();
    expect((await settled).map((s) => s.status)).toEqual(["rejected", "rejected"]);
    expect(port(0).terminated).toBe(true);
    await expect(workers.run(JOB, SETUP)).rejects.toThrow("closed");
  });

  it("asks the worker to stop a running job and drops a queued one when their signal aborts", async () => {
    const { spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const controller = new AbortController();
    const reason = new Error("halted");
    const running = workers.run(JOB, SETUP, undefined, undefined, controller.signal);
    const queued = workers.run(JOB, SETUP, undefined, undefined, controller.signal);
    controller.abort(reason);
    await expect(queued).rejects.toBe(reason);
    expect(port(0).aborted).toEqual([port(0).current]);
    port(0).send({ type: "failed", id: port(0).current, message: "halted" });
    await expect(running).rejects.toThrow("halted");
    expect(port(0).posted).toHaveLength(1);
    await expect(workers.run(JOB, SETUP, undefined, undefined, controller.signal)).rejects.toBe(reason);
  });

  it("hands stage progress to the job's progress callback", async () => {
    const { spawn, port } = spawner();
    const workers = new TrackWorkers(1, spawn);
    const seen: StageProgress[] = [];
    const run = workers.run(JOB, SETUP, undefined, (e) => seen.push(e));
    const progress: StageProgress = { id: "t", stage: "denoise", fraction: 0.5, etaSeconds: 10 };
    port(0).send({ type: "stage-progress", id: port(0).current, progress });
    port(0).send({ type: "done", id: port(0).current, output: OUTPUT });
    await run;
    expect(seen).toEqual([progress]);
  });
});
