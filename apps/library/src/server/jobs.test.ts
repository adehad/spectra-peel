import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";
import { libraryDir } from "../build";
import { copyOut } from "../testing/fixture";
import { EventReader, call, startOn } from "../testing/server";
import { removeTemp } from "../testing/temp";
import { inlineWorker, type SpawnWorker } from "../workers";
import { startServer, type Running } from "./main";
import { isTrackDetail, type ServerEvent, type TrackDetail } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-jobs-"));
const fixture = inject("fixture");
let count = 0;

afterAll(() => removeTemp(root));

async function withServer(
  run: (running: Running, events: EventReader) => Promise<void>,
  prepare?: (out: string) => void,
): Promise<void> {
  const paths = copyOut(fixture, join(root, `out-${count++}`));
  prepare?.(paths.out);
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

async function untilDone(events: EventReader): Promise<ServerEvent[]> {
  const seen: ServerEvent[] = [];
  for (;;) {
    const event = await events.next((e) => e.type !== "hello" && e.type !== "changed");
    seen.push(event);
    if (event.type === "job-done") return seen;
  }
}

async function detailOf(port: number, id: string): Promise<TrackDetail> {
  const reply = await call(port, "GET", `/api/tracks/${id}`);
  if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
  return reply.body;
}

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

  it("builds with no audio stage, since it has no stages job or model lane", async () => {
    const setups: unknown[] = [];
    const recording: SpawnWorker = () => {
      const port = inlineWorker();
      return {
        ...port,
        post: (message) => {
          if (message.job.kind === "build") setups.push(message.stages);
          port.post(message);
        },
      };
    };
    const paths = copyOut(fixture, join(root, `out-${count++}`));
    const running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: recording });
    const events = await EventReader.open(running.port);
    try {
      await call(running.port, "POST", "/api/build", { ids: [fixture.ids.plain] });
      await untilDone(events);
      expect(setups).toEqual([[]]);
    } finally {
      events.close();
      await running.close();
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
