import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import { AUDIO_STAGES } from "../audiostages";
import { inputPath, libraryDir, stamp, type Paths } from "../build";
import type { Track } from "../manifest";
import { modelDirs } from "../models";
import { loadOrt } from "../ort";
import { ModelLane, resolvedStageKey, stageFile } from "../stages";
import { copyOut } from "../testing/fixture";
import { STEMS_MODEL_VAR, addStemsModel, stemsModelFile } from "../testing/models";
import { EventReader, call, startOn } from "../testing/server";
import { removeTemp } from "../testing/temp";
import {
  isAbortMessage,
  type TrackJob,
  type TrackOutput,
  type TrackPartial,
  type WorkerReply,
} from "../track-work";
import type { SpawnWorker } from "../workers";
import { startServer, type Running } from "./main";
import { isTrackDetail, type ServerEvent, type TrackDetail } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-jobs-"));
const fixture = inject("fixture");
const ort = await loadOrt();
/** The real denoise stage runs HT-Demucs on the CPU: one fixture track can outlast the default test timeout and event wait. */
const STAGE_TIMEOUT = 300_000;
const ignore = (): void => undefined;
let count = 0;

afterAll(() => removeTemp(root));

async function withServer(
  run: (running: Running, events: EventReader) => Promise<void>,
  prepare?: (out: string) => void | Promise<void>,
): Promise<void> {
  const paths = copyOut(fixture, join(root, `out-${count++}`));
  await prepare?.(paths.out);
  const running = await startOn(paths);
  const events = await EventReader.open(running.port);
  try {
    await run(running, events);
  } finally {
    events.close();
    await running.app.runner.idle();
    await running.close();
  }
}

async function untilDone(events: EventReader, deadlineMs?: number): Promise<ServerEvent[]> {
  const seen: ServerEvent[] = [];
  for (;;) {
    const event = await events.next((e) => e.type !== "hello" && e.type !== "changed", deadlineMs);
    seen.push(event);
    if (event.type === "job-done") return seen;
  }
}

async function detailOf(port: number, id: string): Promise<TrackDetail> {
  const reply = await call(port, "GET", `/api/tracks/${id}`);
  if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
  return reply.body;
}

async function denoiseOn(running: Running, ids: readonly string[]): Promise<void> {
  await running.app.store.mutate((m) => {
    for (const t of m.tracks) if (ids.includes(t.id)) t.stages.denoise = true;
  });
}

interface ScriptedWorker {
  spawn: SpawnWorker;
  /**
   * Job kinds and track ids as they were posted, `staged <id>` as each held stages job finished, and
   * `aborted <id>` as one was stopped.
   */
  order: string[];
  /** Every job as it was posted. */
  jobs: TrackJob[];
  /** Stages jobs posted and not yet released. */
  readonly active: number;
  /** The most stages jobs ever in flight at once. */
  readonly most: number;
  releaseAll: () => void;
  /** Runs the test's release rule again. */
  check: () => void;
}

/**
 * Workers that answer build jobs at once and hold every stages job, with one progress report, until
 * released. `rule` runs after each stages job is posted and whenever the test calls `check`. `staged` adds
 * fields to a stages job's output.
 */
function scriptedWorker(
  rule: () => void,
  staged: (track: Track) => Partial<TrackPartial> = () => ({}),
): ScriptedWorker {
  const held: (() => void)[] = [];
  /** Fails a held stages job as stopped, by message id. */
  const stoppers = new Map<number, () => void>();
  const state = { active: 0, most: 0 };
  const order: string[] = [];
  const jobs: TrackJob[] = [];
  const spawn: SpawnWorker = () => {
    let listener: (reply: WorkerReply) => void = ignore;
    return {
      post: (message) => {
        if (isAbortMessage(message)) {
          stoppers.get(message.id)?.();
          return;
        }
        const { id, job } = message;
        const { track } = job;
        order.push(`${job.kind} ${track.id}`);
        jobs.push(structuredClone(job));
        const analysis = track.analysis;
        if (analysis === undefined) throw new Error(`${track.id} is not analysed`);
        const reply = (outcome: TrackOutput["outcome"]): void =>
          listener({ type: "done", id, output: { outcome, analysis, flags: track.flags, threadId: 0 } });
        if (job.kind !== "stages") {
          queueMicrotask(() => reply("unchanged"));
          return;
        }
        state.active += 1;
        state.most = Math.max(state.most, state.active);
        let settled = false;
        stoppers.set(id, () => {
          if (settled) return;
          settled = true;
          state.active -= 1;
          order.push(`aborted ${track.id}`);
          listener({ type: "failed", id, message: "stopped" });
        });
        held.push(() => {
          if (settled) return;
          settled = true;
          listener({
            type: "stage-progress",
            id,
            progress: { id: track.id, stage: "denoise", fraction: 0.5, etaSeconds: 3 },
          });
          state.active -= 1;
          order.push(`staged ${track.id}`);
          listener({
            type: "done",
            id,
            output: { outcome: "staged", analysis, flags: track.flags, threadId: 0, ...staged(track) },
          });
        });
        rule();
      },
      onReply: (next) => {
        listener = next;
      },
      onExit: ignore,
      terminate: () => Promise.resolve(),
    };
  };
  return {
    spawn,
    order,
    jobs,
    get active() {
      return state.active;
    },
    get most() {
      return state.most;
    },
    releaseAll: () => {
      for (const go of held.splice(0)) go();
    },
    check: rule,
  };
}

/** Counts lane requests, and runs `asked` after each one, until `vi.restoreAllMocks`. */
function spyLanes(asked: (count: number) => void): Set<ModelLane> {
  const lanes = new Set<ModelLane>();
  let requests = 0;
  // oxlint-disable-next-line typescript/unbound-method -- called below with the spied lane as `this`
  const original = ModelLane.prototype.run;
  vi.spyOn(ModelLane.prototype, "run").mockImplementation(function counted<T>(
    this: ModelLane,
    work: () => Promise<T>,
  ): Promise<T> {
    lanes.add(this);
    requests += 1;
    asked(requests);
    return original.call<ModelLane, [() => Promise<T>], Promise<T>>(this, work);
  });
  return lanes;
}

async function withScripted(
  worker: ScriptedWorker,
  run: (running: Running, events: EventReader, paths: Paths) => Promise<void>,
): Promise<void> {
  const paths = copyOut(fixture, join(root, `out-${count++}`));
  const running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: worker.spawn });
  const events = await EventReader.open(running.port);
  try {
    await run(running, events, paths);
  } finally {
    vi.restoreAllMocks();
    events.close();
    await running.close();
  }
}

async function setLimit(running: Running, id: string, limitDb: number): Promise<void> {
  await running.app.store.mutate((m) => {
    for (const t of m.tracks) if (t.id === id) t.stageParams = { denoise: { limitDb } };
  });
}

const stagesLimits = (worker: ScriptedWorker, id: string): (number | null | undefined)[] =>
  worker.jobs
    .filter((job) => job.kind === "stages" && job.track.id === id)
    .map((job) => job.track.stageParams?.denoise?.limitDb);

describe("POST /api/build", () => {
  it("streams per-track progress, and an edit made during the build keeps its revision", async () => {
    await withServer(async ({ port }, events) => {
      const { plain, clicky } = fixture.ids;
      expect(await call(port, "POST", "/api/build", { ids: [plain, clicky, plain] })).toEqual({
        status: 202,
        body: { started: "build" },
      });
      const edit = await call(port, "PATCH", `/api/tracks/${plain}`, {
        clientId: "desk",
        rev: 0,
        patch: { tags: { genre: "Madih" } },
      });
      expect(edit.status).toBe(200);
      const seen = await untilDone(events);
      expect(seen[0]).toEqual({ type: "job-start", kind: "build", total: 2 });
      const tracks = seen.flatMap((e) => (e.type === "track" ? [[e.id, e.outcome]] : []));
      expect(tracks).toHaveLength(2);
      expect(Object.fromEntries(tracks)).toEqual({ [plain]: "built", [clicky]: "built" });
      expect(seen.some((e) => e.type === "pruned")).toBe(true);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 0 });
      const after = await detailOf(port, plain);
      expect(after.row.rev).toBe(1);
      expect(after.track.tags.genre?.value).toBe("Madih");
      expect((await detailOf(port, clicky)).row.state).toBe("built");
    });
  });

  it("records a failed track on the track itself and carries on with the rest", async () => {
    await withServer(async ({ port, app }, events) => {
      const broken = app.store.track(fixture.ids.arabic);
      if (broken === undefined) throw new Error("no arabic track");
      broken.download = { file: join(root, "missing.opus"), durationSec: 6, codec: "opus", status: "used" };
      delete broken.analysis;
      await call(port, "POST", "/api/build", { ids: [fixture.ids.arabic, fixture.ids.plain] });
      const seen = await untilDone(events);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 1 });
      const failed = await detailOf(port, fixture.ids.arabic);
      expect(failed.row.state).toBe("failed");
      expect(failed.row.buildError).toBeDefined();
      expect((await detailOf(port, fixture.ids.plain)).row.state).toBe("built");
    });
  });

  it("keeps the analysis a failed build reached", async () => {
    await withServer(
      async ({ port, app }, events) => {
        const track = app.store.track(fixture.ids.plain);
        const stampBefore = track?.analysis?.inputStamp;
        if (track === undefined || stampBefore === undefined) throw new Error("plain track is not analysed");
        delete track.analysis;
        await call(port, "POST", "/api/build", { ids: [fixture.ids.plain] });
        const seen = await untilDone(events);
        expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 1 });
        const after = await detailOf(port, fixture.ids.plain);
        expect(after.row.state).toBe("failed");
        expect(after.track.analysis?.inputStamp).toBe(stampBefore);
      },
      (out) => writeFileSync(libraryDir({ raw: fixture.paths.raw, out }), "a file where the library belongs"),
    );
  });

  it("refuses a second job while one runs, and a new event stream is told about it", async () => {
    await withServer(async ({ port }, events) => {
      await call(port, "POST", "/api/build", {});
      expect(await call(port, "POST", "/api/build", {})).toMatchObject({
        status: 409,
        body: { error: "busy" },
      });
      await events.next((e) => e.type === "job-start");
      const late = await EventReader.open(port);
      try {
        expect(await late.next()).toMatchObject({ type: "hello", job: { kind: "build", total: 5 } });
      } finally {
        late.close();
      }
      await untilDone(events);
    });
  });

  it("prunes a dropped copy's output and stage files on the next build", async () => {
    let out = "";
    await withServer(
      async ({ port, app }, events) => {
        const { copyA, copyB } = fixture.ids;
        await call(port, "POST", "/api/build", { ids: [copyA, copyB] });
        await untilDone(events);
        const output = (await detailOf(port, copyB)).track.result?.output;
        await app.store.mutate((m) => {
          const dropped = m.tracks.find((t) => t.id === copyB);
          if (dropped !== undefined) dropped.excluded = true;
        });
        mkdirSync(join(out, "stages", copyB), { recursive: true });
        writeFileSync(join(out, "stages", copyB, "leveller-000000000000.f32"), "");
        await call(port, "POST", "/api/build", { ids: [] });
        const seen = await untilDone(events);
        expect(seen[0]).toEqual({ type: "job-start", kind: "build", total: 0 });
        expect(seen.find((e) => e.type === "pruned")).toEqual({
          type: "pruned",
          paths: [output],
          stages: [`stages/${copyB}`],
        });
      },
      (o) => {
        out = o;
      },
    );
  });

  it("stops without building when the manifest changed outside the app", async () => {
    await withServer(async ({ port, app }, events) => {
      appendFileSync(app.store.path, "\n");
      expect((await call(port, "POST", "/api/build", {})).status).toBe(202);
      const seen = await untilDone(events);
      expect(seen.some((e) => e.type === "job-start" || e.type === "track")).toBe(false);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 1 });
      expect((await detailOf(port, fixture.ids.plain)).row.state).not.toBe("built");
    });
  });

  it("reports a stopped job when the server closes mid-build", async () => {
    const running = await startOn(copyOut(fixture, join(root, `out-${count++}`)));
    const events = await EventReader.open(running.port);
    try {
      await call(running.port, "POST", "/api/build", {});
      const start = await events.next((e) => e.type === "job-start");
      const closing = running.close();
      const seen = await untilDone(events);
      await closing;
      const done = seen.at(-1);
      if (done?.type !== "job-done" || start.type !== "job-start") throw new Error("no job-done");
      expect(done.failures).toBeGreaterThanOrEqual(1);
      expect(seen.filter((e) => e.type === "track").length).toBeLessThan(start.total);
      expect(seen).toContainEqual({ type: "log", message: "build stopped: the server is shutting down" });
    } finally {
      events.close();
    }
  });

  it("runs each track's audio stages before its build, one track at a time across the workers", async () => {
    let asked = 0;
    const worker = scriptedWorker(() => {
      // Both tracks queued on the lane, or two stages jobs posted at once: nothing more can arrive first.
      if (asked >= 2 || worker.active > 1) worker.releaseAll();
    });
    const lanes = spyLanes((n) => {
      asked = n;
      worker.check();
    });
    const paths = copyOut(fixture, join(root, `out-${count++}`));
    const running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: worker.spawn });
    const events = await EventReader.open(running.port);
    const { plain, clicky } = fixture.ids;
    try {
      await denoiseOn(running, [plain, clicky]);
      await call(running.port, "POST", "/api/build", { ids: [plain, clicky] });
      const seen = await untilDone(events);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 0 });
      expect(worker.most).toBe(1);
      expect(lanes.size).toBe(1);
      for (const id of [plain, clicky]) {
        expect(worker.order.indexOf(`staged ${id}`)).toBeLessThan(worker.order.indexOf(`build ${id}`));
        expect(seen).toContainEqual({
          type: "stage-progress",
          id,
          stage: "denoise",
          fraction: 0.5,
          etaSeconds: 3,
        });
      }
    } finally {
      vi.restoreAllMocks();
      events.close();
      await running.close();
    }
  });

  it("copies a track for its stages job once its turn in the lane comes, so an edit made while it waits runs", async () => {
    let queued: (first: string) => void = ignore;
    const bothQueued = new Promise<string>((resolve) => {
      queued = resolve;
    });
    let asked = 0;
    let go = false;
    const worker = scriptedWorker(() => {
      const first = worker.jobs[0]?.track.id;
      if (asked >= 2 && first !== undefined) queued(first);
      if (go) worker.releaseAll();
    });
    spyLanes((n) => {
      asked = n;
      worker.check();
    });
    await withScripted(worker, async (running, events) => {
      const { plain, clicky } = fixture.ids;
      await denoiseOn(running, [plain, clicky]);
      await call(running.port, "POST", "/api/build", { ids: [plain, clicky] });
      const waiting = (await bothQueued) === plain ? clicky : plain;
      await setLimit(running, waiting, 6);
      go = true;
      worker.check();
      const seen = await untilDone(events);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 0 });
      expect(stagesLimits(worker, waiting)).toEqual([6]);
      expect(worker.order.filter((line) => line.startsWith("stages "))).toHaveLength(2);
    });
  });

  it("runs a track's stages job again when its stage settings change while the job runs", async () => {
    let posted: () => void = ignore;
    const first = new Promise<void>((resolve) => {
      posted = resolve;
    });
    let go = false;
    const worker = scriptedWorker(() => {
      if (worker.active > 0) posted();
      if (go) worker.releaseAll();
    });
    await withScripted(worker, async (running, events) => {
      const { plain } = fixture.ids;
      await denoiseOn(running, [plain]);
      await call(running.port, "POST", "/api/build", { ids: [plain] });
      await first;
      await setLimit(running, plain, 6);
      go = true;
      worker.check();
      const seen = await untilDone(events);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 0 });
      expect(worker.order).toEqual([
        `stages ${plain}`,
        `staged ${plain}`,
        `stages ${plain}`,
        `staged ${plain}`,
        `build ${plain}`,
      ]);
      expect(stagesLimits(worker, plain)).toEqual([undefined, 6]);
      expect(worker.jobs.at(-1)?.track.stageParams?.denoise?.limitDb).toBe(6);
    });
  });

  it("builds a track whose stage output is cached without a stages job or the lane", async () => {
    const worker = scriptedWorker(() => worker.releaseAll());
    const lanes = spyLanes(ignore);
    await withScripted(worker, async (running, events, paths) => {
      const { plain } = fixture.ids;
      await denoiseOn(running, [plain]);
      const track = running.app.store.track(plain);
      if (track === undefined) throw new Error("no plain track");
      const key = resolvedStageKey(track, await stamp(inputPath(track, paths)), AUDIO_STAGES);
      if (key === null) throw new Error("denoise is not on");
      const file = stageFile(plain, "denoise", key, ".flac");
      mkdirSync(join(paths.out, "stages", plain), { recursive: true });
      writeFileSync(join(paths.out, file), "");
      await running.app.store.mutate((m) => {
        for (const t of m.tracks)
          if (t.id === plain) t.stageResults = { denoise: { key, file, seconds: 1, device: "cpu" } };
      });
      await call(running.port, "POST", "/api/build", { ids: [plain] });
      const seen = await untilDone(events);
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "build", failures: 0 });
      expect(worker.order).toEqual([`build ${plain}`]);
      expect(lanes.size).toBe(0);
    });
  });

  it("posts no more stages jobs once the manifest changed outside the app mid-build", async () => {
    let firstPosted: () => void = ignore;
    const posted = new Promise<void>((resolve) => {
      firstPosted = resolve;
    });
    const worker = scriptedWorker(() => {
      if (worker.active > 0) firstPosted();
    });
    const paths = copyOut(fixture, join(root, `out-${count++}`));
    const running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: worker.spawn });
    const events = await EventReader.open(running.port);
    const { plain, clicky, arabic } = fixture.ids;
    try {
      await denoiseOn(running, [plain, clicky, arabic]);
      await call(running.port, "POST", "/api/build", { ids: [plain, clicky, arabic] });
      await posted;
      appendFileSync(running.app.store.path, "\n");
      await running.app.store.save().catch(ignore);
      expect(running.app.store.blocked).toBe(true);
      worker.releaseAll();
      const seen = await untilDone(events);
      expect(seen.at(-1)).toMatchObject({ type: "job-done", kind: "build" });
      expect(worker.order.filter((line) => line.startsWith("stages "))).toHaveLength(1);
      expect(worker.order.some((line) => line.startsWith("build "))).toBe(false);
    } finally {
      events.close();
      await running.close();
    }
  });

  it("stops the running stages job when the manifest changes outside the app, or the server closes", async () => {
    for (const halt of ["blocked", "closed"] as const) {
      let firstPosted: () => void = ignore;
      const posted = new Promise<void>((resolve) => {
        firstPosted = resolve;
      });
      const worker = scriptedWorker(() => {
        if (worker.active > 0) firstPosted();
      });
      const paths = copyOut(fixture, join(root, `out-${count++}`));
      const running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: worker.spawn });
      const { plain } = fixture.ids;
      try {
        await denoiseOn(running, [plain]);
        await call(running.port, "POST", "/api/build", { ids: [plain] });
        await posted;
        if (halt === "blocked") {
          appendFileSync(running.app.store.path, "\n");
          await running.app.store.save().catch(ignore);
        } else {
          running.app.runner.close();
        }
        await running.app.runner.idle();
        expect(worker.order).toEqual([`stages ${plain}`, `aborted ${plain}`]);
      } finally {
        await running.close();
      }
    }
  });

  it("answers 404 for an unknown id and starts nothing", async () => {
    await withServer(async ({ port, app }) => {
      expect(await call(port, "POST", "/api/build", { ids: ["nope"] })).toMatchObject({ status: 404 });
      expect(app.runner.running).toBe(false);
    });
  });
});

describe("POST /api/download", () => {
  it("refuses to download a track with no source URL", async () => {
    await withServer(async ({ port }) => {
      expect(await call(port, "POST", "/api/download", { id: fixture.ids.plain })).toEqual({
        status: 400,
        body: { error: "this track has no source URL to download from" },
      });
    });
  });
});

describe.skipIf(ort === null)("POST /api/stages/run", () => {
  it.skipIf(stemsModelFile() === undefined)(
    `runs a track's audio stages on the workers, reports it staged and never touches rev (needs ${STEMS_MODEL_VAR})`,
    async () => {
      await withServer(
        async ({ port, app }, events) => {
          const { plain, clicky } = fixture.ids;
          await app.store.mutate((m) => {
            const track = m.tracks.find((t) => t.id === plain);
            if (track === undefined) throw new Error("no plain track");
            track.stages.denoise = true;
          });
          expect(await call(port, "POST", "/api/stages/run", { ids: [plain, clicky] })).toEqual({
            status: 202,
            body: { started: "stages" },
          });
          const seen = await untilDone(events, STAGE_TIMEOUT);
          expect(seen[0]).toEqual({ type: "job-start", kind: "stages", total: 1 });
          expect(seen.find((e) => e.type === "track")).toMatchObject({ id: plain, outcome: "staged" });
          expect(seen.at(-1)).toEqual({ type: "job-done", kind: "stages", failures: 0 });
          const after = await detailOf(port, plain);
          expect(after.row.rev).toBe(0);
          const file = after.track.stageResults?.denoise?.file;
          expect(file).toMatch(/^stages\/.+\/denoise-[0-9a-f]{12}\.flac$/);
          const audio = await fetch(`http://127.0.0.1:${port}/audio/stage/${plain}?part=effective`);
          expect([audio.status, audio.headers.get("content-type")]).toEqual([200, "audio/flac"]);
          await audio.arrayBuffer();
        },
        (out) => addStemsModel(modelDirs(out)),
      );
    },
    STAGE_TIMEOUT,
  );
  it("counts a track whose stage failed as failed", async () => {
    const worker = scriptedWorker(
      () => worker.releaseAll(),
      (track) => {
        const inputStamp = track.analysis?.inputStamp ?? "";
        const key = resolvedStageKey(track, inputStamp, AUDIO_STAGES) ?? "";
        return {
          flags: [...track.flags, "stage-failed"],
          stageResults: { denoise: { key, file: "", seconds: 0, device: "cpu", error: "boom" } },
        };
      },
    );
    await withScripted(worker, async (running, events) => {
      const { plain } = fixture.ids;
      await denoiseOn(running, [plain]);
      await call(running.port, "POST", "/api/stages/run", { ids: [plain] });
      const seen = await untilDone(events);
      expect(seen.find((e) => e.type === "track")).toMatchObject({
        id: plain,
        outcome: "failed",
        error: "denoise failed: boom",
      });
      expect(seen.at(-1)).toEqual({ type: "job-done", kind: "stages", failures: 1 });
    });
  });
});

describe("GET /audio/stage/:id", () => {
  it("serves the input while no audio stage is on, and 404 for a part it does not have", async () => {
    await withServer(async ({ port }) => {
      const base = `http://127.0.0.1:${port}/audio/stage/${fixture.ids.plain}`;
      const input = await fetch(base);
      expect(input.status).toBe(200);
      await input.arrayBuffer();
      const missing = await fetch(`${base}?part=p9`);
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
    });
  });
});
