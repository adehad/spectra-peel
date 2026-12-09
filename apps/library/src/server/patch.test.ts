import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, newManifest, type Track } from "../manifest";
import { HttpError } from "./http";
import { applyPatch } from "./patch";

const NOW = new Date("2026-12-06T10:00:00.000Z");

const track = (): Track => ({
  id: "t1",
  raw: "Dhikr/t1.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {
    title: { value: "One", status: "source" },
    performer: { value: "Breezes", status: "estimated", confidence: 0.6 },
    genre: { value: "Qasida", status: "estimated" },
  },
  stages: { ...DEFAULT_STAGES },
  rev: 3,
  flags: [],
  analysis: {
    inputStamp: "in.mp3:1:1",
    trimKey: "off",
    trim: { startSec: 0, endSec: 60 },
    integratedLufs: -20,
    truePeakDbtp: -3,
    events: [
      {
        id: "e1",
        startSec: 30,
        endSec: 30.1,
        peakDbtp: -1,
        overCeilingDb: 3,
        position: "middle",
        kind: "click",
      },
    ],
    fingerprint: "analysis/t1.fp.f32",
  },
});

describe("applyPatch", () => {
  it("stores user-written tags as confirmed, removes null ones, and raises rev once", () => {
    const t = track();
    const { changes } = applyPatch(
      newManifest([t]),
      t,
      { tags: { title: "Uno", genre: null, year: 2019 } },
      () => NOW,
    );
    expect(t.tags).toEqual({
      title: { value: "Uno", status: "confirmed" },
      performer: { value: "Breezes", status: "estimated", confidence: 0.6 },
      year: { value: 2019, status: "confirmed" },
    });
    expect(t.rev).toBe(4);
    expect(changes.map((c) => c.field)).toEqual(["tags"]);
  });

  it("keeps a typed title as written, diacritics included", () => {
    const t = track();
    applyPatch(newManifest([t]), t, { tags: { title: "Bi Fāṭima" } }, () => NOW);
    expect(t.tags.title).toEqual({ value: "Bi Fāṭima", status: "confirmed" });
  });

  it("confirms the listed estimated tags and records the review", () => {
    const t = track();
    applyPatch(newManifest([t]), t, { confirm: ["performer", "genre"], reviewed: true }, () => NOW);
    expect(t.tags.performer).toEqual({ value: "Breezes", status: "confirmed" });
    expect(t.tags.genre?.status).toBe("confirmed");
    expect(t.reviewedAt).toBe(NOW.toISOString());
    expect(t.rev).toBe(4);
  });

  it("leaves rev alone when nothing changes", () => {
    const t = track();
    expect(
      applyPatch(newManifest([t]), t, { tags: { title: "One" }, confirm: ["title"] }, () => NOW).changes,
    ).toHaveLength(1);
    expect(applyPatch(newManifest([t]), t, { tags: { title: "One" } }, () => NOW)).toEqual({
      changes: [],
      dropped: [],
    });
    expect(t.rev).toBe(4);
  });

  it("applies every part or none of it", () => {
    const t = track();
    const before = structuredClone(t);
    expect(() =>
      applyPatch(newManifest([t]), t, { tags: { title: "Uno" }, edits: [{ kind: "duck", eventId: "nope" }] }),
    ).toThrow(HttpError);
    expect(t).toEqual(before);
  });

  it("ducks an event through the curate edit rules", () => {
    const t = track();
    const { changes } = applyPatch(newManifest([t]), t, { edits: [{ kind: "duck", eventId: "e1" }] });
    expect(t.edits?.ducks).toEqual([{ eventId: "e1", startSec: 30, endSec: 30.1, gainDb: -3 }]);
    expect(changes.map((c) => c.field)).toEqual(["edits"]);
    expect(t.rev).toBe(4);
  });

  it("re-applies edits from an older input, returns the duck with no event near it, and clears edits-stale", () => {
    const t = track();
    const far = { eventId: "old-far", startSec: 50, endSec: 50.1, gainDb: -6 };
    t.edits = { inputStamp: "older.mp3:1:1", ducks: [far], ignored: [] };
    t.flags = ["edits-stale"];
    const { changes, dropped } = applyPatch(newManifest([t]), t, { edits: [{ kind: "reapply" }] });
    expect(dropped).toEqual([{ kind: "duck", eventId: "old-far", startSec: 50 }]);
    expect(t).toMatchObject({ edits: { inputStamp: "in.mp3:1:1" } });
    expect(t.flags).toEqual([]);
    expect(changes.map((c) => c.field)).toEqual(["edits"]);
  });

  it("un-drops a track, but not while another kept copy holds its label, and names that copy", () => {
    const dropped: Track = { ...track(), excluded: true, versionLabel: "Live" };
    const holder: Track = { ...track(), id: "t2", versionLabel: "Live" };
    const manifest = newManifest([dropped, holder]);
    let refused: unknown;
    try {
      applyPatch(manifest, dropped, { excluded: false });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(HttpError);
    if (!(refused instanceof HttpError)) return;
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "label-taken", owner: "t2" });
    expect(dropped.excluded).toBe(true);
    expect(dropped.rev).toBe(3);
    delete holder.versionLabel;
    expect(applyPatch(manifest, dropped, { excluded: false }).changes.map((c) => c.field)).toEqual([
      "excluded",
    ]);
    expect(dropped.excluded).toBeUndefined();
    expect(dropped.rev).toBe(4);
  });

  it("puts back a track whose stored stages fail the checks, and answers 400 for the unknown event", () => {
    const t = track();
    Reflect.deleteProperty(t.stages, "leveller");
    Reflect.deleteProperty(t.stages, "denoise");
    Reflect.deleteProperty(t.stages, "singerSplit");
    const before = structuredClone(t);
    let refused: unknown;
    try {
      applyPatch(newManifest([t]), t, { versionLabel: "Live", edits: [{ kind: "duck", eventId: "nope" }] });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(HttpError);
    expect(refused).toMatchObject({ status: 400, body: { error: "no event nope" } });
    expect(t).toEqual(before);
  });

  it("lets a fault in the stored data through as itself, with the track put back", () => {
    const t = track();
    if (t.analysis === undefined) throw new Error("no analysis");
    Reflect.set(t.analysis, "events", null);
    const before = structuredClone(t);
    expect(() =>
      applyPatch(newManifest([t]), t, { tags: { title: "Uno" }, edits: [{ kind: "duck", eventId: "e1" }] }),
    ).toThrow(TypeError);
    expect(t).toEqual(before);
  });
});
