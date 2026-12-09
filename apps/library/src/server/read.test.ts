import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { copyOut } from "../testing/fixture";
import { call, startOn } from "../testing/server";
import { removeTemp } from "../testing/temp";
import type { Running } from "./main";
import { isTrackDetail, isTracksResponse } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-read-"));
const fixture = inject("fixture");
let running: Running;

beforeAll(async () => {
  running = await startOn(copyOut(fixture, join(root, "out")));
});

afterAll(async () => {
  await running.close();
  await removeTemp(root);
});

describe("GET /api/tracks", () => {
  it("lists every track with its revision, build state, tags and event counts", async () => {
    const reply = await call(running.port, "GET", "/api/tracks");
    expect(reply.status).toBe(200);
    if (!isTracksResponse(reply.body)) throw new Error("not a tracks response");
    const byId = new Map(reply.body.rows.map((r) => [r.id, r]));
    expect(byId.size).toBe(5);
    const clicky = byId.get(fixture.ids.clicky);
    expect(clicky).toMatchObject({ rev: 0, state: "stale", excluded: false, handledEvents: 0 });
    expect(clicky?.eventCount).toBeGreaterThan(0);
    expect(byId.get(fixture.ids.plain)?.tags.performer).toEqual({
      value: "Breezes Of The Elect",
      status: "estimated",
      confidence: 0.6,
    });
    expect(reply.body.summary.pendingRemovals).toBe(0);
  });
});

describe("GET /api/tracks/:id", () => {
  it("returns the full track with its analysis", async () => {
    const reply = await call(running.port, "GET", `/api/tracks/${fixture.ids.clicky}`);
    if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
    expect(reply.body.track.analysis?.events.length).toBe(reply.body.row.eventCount);
    expect(reply.body.track.analysis?.events[0]?.position).toBe("middle");
  });

  it("serves a result built before output loudness was measured, and a silent one", async () => {
    const old = running.app.store.track(fixture.ids.arabic);
    const silent = running.app.store.track(fixture.ids.copyA);
    if (old === undefined || silent === undefined) throw new Error("fixture tracks missing");
    const result = {
      output: "x.opus",
      key: "k",
      trim: { startSec: 0, endSec: 6 },
      inputLufs: -20,
      gainDb: 4,
      capped: false,
    };
    old.result = result;
    silent.result = { ...result, outputLufs: null, truePeakDbtp: null };
    const oldReply = await call(running.port, "GET", `/api/tracks/${fixture.ids.arabic}`);
    if (!isTrackDetail(oldReply.body)) throw new Error("not a track detail");
    expect(oldReply.body.track.result).toEqual(result);
    expect(oldReply.body.row.state).toBe("stale");
    const silentReply = await call(running.port, "GET", `/api/tracks/${fixture.ids.copyA}`);
    if (!isTrackDetail(silentReply.body)) throw new Error("not a track detail");
    expect(silentReply.body.track.result).toMatchObject({ outputLufs: null, truePeakDbtp: null });
    delete old.result;
    delete silent.result;
  });

  it("includes the channel, which is not a tag", async () => {
    const reply = await call(running.port, "GET", `/api/tracks/${fixture.ids.plain}`);
    if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
    expect(reply.body.track.channel).toBe("Some Channel");
    expect(reply.body.track.tags).not.toHaveProperty("channel");
  });

  it("answers 404 for an unknown id", async () => {
    expect(await call(running.port, "GET", "/api/tracks/nope")).toEqual({
      status: 404,
      body: { error: "no track nope" },
    });
  });
});
