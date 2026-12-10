import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";
import { copyOut } from "../testing/fixture";
import { EventReader, call, startOn, type Reply } from "../testing/server";
import { removeTemp } from "../testing/temp";
import type { Running } from "./main";
import { isBulkResult, isPatchReply, isTrackDetail, isTracksResponse, type TrackDetail } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-writes-"));
const fixture = inject("fixture");
let count = 0;

afterAll(() => removeTemp(root));

async function withRunning(run: (running: Running) => Promise<void>): Promise<void> {
  const running = await startOn(copyOut(fixture, join(root, `out-${count++}`)));
  try {
    await run(running);
  } finally {
    await running.close();
  }
}

const withServer = (run: (port: number) => Promise<void>): Promise<void> =>
  withRunning((running) => run(running.port));

async function detailOf(port: number, id: string): Promise<TrackDetail> {
  const reply = await call(port, "GET", `/api/tracks/${id}`);
  if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
  return reply.body;
}

const patch = (port: number, id: string, rev: number, body: unknown, clientId = "desk"): Promise<Reply> =>
  call(port, "PATCH", `/api/tracks/${id}`, { clientId, rev, patch: body });

describe("PATCH /api/tracks/:id", () => {
  it("rejects a stale rev with the current user-owned fields, and saves a fresh one as confirmed", async () => {
    await withServer(async (port) => {
      const id = fixture.ids.plain;
      const stale = await patch(port, id, 7, { tags: { performer: "Al-Maqasid" } });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: "stale", current: { id, rev: 0, fields: { stages: {} } } });
      const ok = await patch(port, id, 0, { tags: { performer: "Al-Maqasid" } });
      expect(ok.status).toBe(200);
      const saved = await detailOf(port, id);
      expect(saved.row.rev).toBe(1);
      expect(saved.track.tags.performer).toEqual({ value: "Al-Maqasid", status: "confirmed" });
    });
  });

  it("refuses a body not sent as JSON, which a page on another site could send without a preflight", async () => {
    await withServer(async (port) => {
      const id = fixture.ids.plain;
      const body = JSON.stringify({ clientId: "desk", rev: 0, patch: { reviewed: true } });
      for (const headers of [{ "content-type": "text/plain" }, {}]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/tracks/${id}`, {
          method: "PATCH",
          headers,
          body,
        });
        expect(res.status).toBe(415);
      }
      expect((await detailOf(port, id)).row.rev).toBe(0);
    });
  });

  it("reports which stages are live, refuses turning on one that is not, and a version label another copy holds", async () => {
    await withServer(async (port) => {
      const tracks = await call(port, "GET", "/api/tracks");
      if (!isTracksResponse(tracks.body)) throw new Error("not a tracks response");
      expect(tracks.body.summary.stages.loudness).toEqual({ live: true });
      expect(tracks.body.summary.stages.leveller.live).toBe(true);
      expect(tracks.body.summary.stages.singerSplit).toEqual({ live: false, hint: "coming later" });
      expect(await patch(port, fixture.ids.plain, 0, { stages: { singerSplit: true } })).toEqual({
        status: 400,
        body: { error: "the singer split stage is not available (coming later)" },
      });
      expect((await patch(port, fixture.ids.copyA, 0, { versionLabel: "Live" })).status).toBe(200);
      const taken = await patch(port, fixture.ids.copyB, 0, { versionLabel: "live" });
      expect(taken.status).toBe(409);
      expect(taken.body).toMatchObject({ error: "label-taken", owner: fixture.ids.copyA });
      expect((await detailOf(port, fixture.ids.copyB)).row.rev).toBe(0);
    });
  });

  it("turns off a stage that is on but cannot run here", async () => {
    await withRunning(async ({ port, app }) => {
      const id = fixture.ids.plain;
      await app.store.mutate((m) => {
        for (const t of m.tracks) if (t.id === id) t.stages.singerSplit = true;
      });
      expect((await patch(port, id, 0, { stages: { singerSplit: false } })).status).toBe(200);
      expect((await detailOf(port, id)).track.stages.singerSplit).toBe(false);
    });
  });

  it("checks stage params, raises rev when they change, and undoes them", async () => {
    await withServer(async (port) => {
      const id = fixture.ids.plain;
      expect((await patch(port, id, 0, { stageParams: { leveller: { rangeDb: 20 } } })).status).toBe(400);
      expect(await patch(port, id, 0, { stageParams: { leveller: {} } })).toEqual({
        status: 400,
        body: { error: "leveller needs at least one parameter" },
      });
      expect(
        (await patch(port, id, 0, { stageParams: { leveller: { rangeDb: 9, speed: "slow" } } })).status,
      ).toBe(200);
      const saved = await detailOf(port, id);
      expect(saved.row.rev).toBe(1);
      expect(saved.track.stageParams).toEqual({ leveller: { rangeDb: 9, speed: "slow" } });
      expect((await call(port, "POST", "/api/undo", { clientId: "desk" })).status).toBe(200);
      const undone = await detailOf(port, id);
      expect(undone.track.stageParams).toBeUndefined();
      expect((await patch(port, id, undone.row.rev, { stageParams: {} })).status).toBe(200);
      const cleared = await detailOf(port, id);
      expect(cleared.row.rev).toBe(undone.row.rev);
      expect(cleared.track.stageParams).toBeUndefined();
    });
  });

  it("refuses to un-drop a copy whose label a kept copy took, naming that copy", async () => {
    await withRunning(async ({ port, app }) => {
      const { copyA, copyB } = fixture.ids;
      await app.store.mutate((m) => {
        const dropped = m.tracks.find((t) => t.id === copyB);
        if (dropped === undefined) throw new Error("no copyB");
        dropped.excluded = true;
        dropped.versionLabel = "Live";
      });
      expect((await patch(port, copyA, 0, { versionLabel: "Live" })).status).toBe(200);
      const refused = await patch(port, copyB, 0, { excluded: false });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: "label-taken", owner: copyA });
      expect((await detailOf(port, copyB)).row.excluded).toBe(true);
    });
  });

  it("re-applies edits made for an older input and returns the ones it could not place", async () => {
    await withRunning(async ({ port, app }) => {
      const id = fixture.ids.clicky;
      const gone = { eventId: "gone", startSec: 2, endSec: 2.1, gainDb: -6 };
      await app.store.mutate((m) => {
        const t = m.tracks.find((x) => x.id === id);
        if (t === undefined) throw new Error("no clicky");
        t.edits = { inputStamp: "older", ducks: [gone], ignored: [] };
        t.flags = [...t.flags, "edits-stale"];
      });
      const reply = await patch(port, id, 0, { edits: [{ kind: "reapply" }] });
      expect(reply.status).toBe(200);
      if (!isPatchReply(reply.body)) throw new Error("not a patch reply");
      expect(reply.body.dropped).toEqual([{ kind: "duck", eventId: "gone", startSec: 2 }]);
      expect(reply.body.row.flags).not.toContain("edits-stale");
      const plain = await patch(port, id, 1, { reviewed: true });
      if (!isPatchReply(plain.body)) throw new Error("not a patch reply");
      expect(plain.body.dropped).toBeUndefined();
    });
  });

  it("tells other clients which tracks changed, and which client and tab changed them", async () => {
    await withServer(async (port) => {
      const events = await EventReader.open(port);
      try {
        await patch(port, fixture.ids.clicky, 0, { confirm: ["genre"], reviewed: true }, "phone");
        expect(await events.next((e) => e.type === "changed")).toEqual({
          type: "changed",
          ids: [fixture.ids.clicky],
          clientId: "phone",
        });
        await call(port, "PATCH", `/api/tracks/${fixture.ids.plain}`, {
          clientId: "phone",
          tabId: "tab-1",
          rev: 0,
          patch: { reviewed: true },
        });
        expect(await events.next((e) => e.type === "changed")).toEqual({
          type: "changed",
          ids: [fixture.ids.plain],
          clientId: "phone",
          tabId: "tab-1",
        });
      } finally {
        events.close();
      }
    });
  });
});

const bulk = (port: number, revs: Record<string, number>, extra: Record<string, unknown>): Promise<Reply> =>
  call(port, "POST", "/api/bulk", {
    clientId: "desk",
    revs,
    patch: { performer: "Burda Ensemble" },
    includeConfirmed: false,
    dryRun: false,
    ...extra,
  });

describe("POST /api/bulk", () => {
  it("previews per field without writing, counting skipped confirmed values", async () => {
    await withServer(async (port) => {
      const revs = { [fixture.ids.plain]: 0, [fixture.ids.clicky]: 0, [fixture.ids.copyA]: 0 };
      const preview = await bulk(port, revs, { dryRun: true });
      expect(preview).toEqual({
        status: 200,
        body: { fields: { performer: { changes: 2, skippedConfirmed: 1 } }, rows: [] },
      });
      expect((await detailOf(port, fixture.ids.plain)).row.rev).toBe(0);
    });
  });

  it("rejects the whole request when any revision is stale", async () => {
    await withServer(async (port) => {
      const reply = await bulk(port, { [fixture.ids.plain]: 0, [fixture.ids.clicky]: 5 }, {});
      expect(reply).toEqual({ status: 409, body: { error: "stale", stale: [fixture.ids.clicky] } });
      expect((await detailOf(port, fixture.ids.plain)).track.tags.performer?.status).toBe("estimated");
    });
  });

  it("applies to the unconfirmed values, and to confirmed ones only when included", async () => {
    await withServer(async (port) => {
      const revs = { [fixture.ids.plain]: 0, [fixture.ids.copyA]: 0 };
      const applied = await bulk(port, revs, {});
      if (!isBulkResult(applied.body)) throw new Error("not a bulk result");
      expect(applied.body.rows.map((r) => [r.id, r.rev])).toEqual([[fixture.ids.plain, 1]]);
      expect((await detailOf(port, fixture.ids.copyA)).track.tags.performer?.value).toBe("Al-Maqasid");
      const included = await bulk(
        port,
        { [fixture.ids.plain]: 1, [fixture.ids.copyA]: 0 },
        { includeConfirmed: true },
      );
      expect(included.status).toBe(200);
      expect((await detailOf(port, fixture.ids.copyA)).track.tags.performer).toEqual({
        value: "Burda Ensemble",
        status: "confirmed",
      });
    });
  });
});

describe("GET /api/tracks/:id/leveller", () => {
  it("serves the envelope that shaped the current output, and 404 for any other", async () => {
    const paths = copyOut(fixture, join(root, `out-${count++}`));
    const { port, app, close } = await startOn(paths);
    try {
      const id = fixture.ids.plain;
      const url = `/api/tracks/${id}/leveller`;
      expect(await call(port, "GET", url)).toEqual({ status: 404, body: { error: "no leveller curve" } });
      const envelope = `stages/${id}/leveller-k.f32`;
      mkdirSync(join(paths.out, "stages", id), { recursive: true });
      writeFileSync(join(paths.out, envelope), new Uint8Array(Float32Array.from([0, -1.5]).buffer));
      await app.store.mutate((m) => {
        const t = m.tracks.find((x) => x.id === id);
        if (t === undefined) throw new Error("no plain");
        t.stageResults = { leveller: { key: "k", envelope, minDb: -1.5, maxDb: 0, buildKey: "b1" } };
        t.result = {
          output: "x.opus",
          key: "b1",
          trim: { startSec: 0, endSec: 1 },
          inputLufs: -20,
          gainDb: 0,
          capped: false,
        };
      });
      expect(await call(port, "GET", url)).toEqual({
        status: 200,
        body: { hopSec: 0.1, offsetSec: 0.2, gainsDb: [0, -1.5], minDb: -1.5, maxDb: 0 },
      });
      expect((await call(port, "GET", "/api/tracks/nope/leveller")).status).toBe(404);
    } finally {
      await close();
    }
  });
});
