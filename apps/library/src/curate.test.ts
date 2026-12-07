import { describe, expect, it } from "vitest";
import { DropConflictError, applyEdit, dropTrack, formatTrack, mergeForDrop, undropTrack } from "./curate";
import { eventId } from "./events";
import { LabelTakenError, setVersionLabel } from "./ledger";
import {
  DEFAULT_STAGES,
  newManifest,
  type Field,
  type FieldStatus,
  type PeakEvent,
  type Tags,
  type Track,
} from "./manifest";

const track = (id: string, tags: Tags): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 120 },
  tags,
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

const f = (value: string, status: FieldStatus = "confirmed"): Field<string> => ({ value, status });

const analysed = (): Track => {
  const t = track("t1", {});
  t.analysis = {
    inputStamp: "in:1:1",
    trimKey: "k",
    trim: { startSec: 2, endSec: 100 },
    integratedLufs: -18.24,
    truePeakDbtp: 0.5,
    fingerprint: "analysis/t1.fp.f32",
    events: [
      {
        id: "e1",
        startSec: 3,
        endSec: 3.05,
        peakDbtp: 0.5,
        overCeilingDb: 4.2,
        position: "head",
        kind: "click",
      },
      {
        id: "e2",
        startSec: 50,
        endSec: 50.3,
        peakDbtp: -0.5,
        overCeilingDb: 3.2,
        position: "middle",
        kind: "burst",
      },
      {
        id: "e3",
        startSec: 97,
        endSec: 97.05,
        peakDbtp: -1,
        overCeilingDb: 2.7,
        position: "tail",
        kind: "click",
      },
    ],
  };
  return t;
};

describe("mergeForDrop", () => {
  it("takes the higher-status value per field and keeps the kept track's value on a tie", () => {
    const { tags, conflicts } = mergeForDrop(
      {
        title: f("Tala", "estimated"),
        performer: f("Al-Maqasid", "source"),
        genre: f("Nashid", "estimated"),
      },
      {
        title: f("Ṭala' al-Badru"),
        performer: f("Maqasid", "source"),
        poet: f("Anon", "estimated"),
        genre: f("Madih", "estimated"),
      },
    );
    expect(conflicts).toEqual([]);
    expect(tags).toEqual({
      title: f("Ṭala' al-Badru"),
      performer: f("Al-Maqasid", "source"),
      genre: f("Nashid", "estimated"),
      poet: f("Anon", "estimated"),
    });
  });

  it("reports differing confirmed values unless told which side to keep", () => {
    const keep = { title: f("A"), maqam: f("Bayati") };
    const drop = { title: f("B"), maqam: f("Bayati") };
    expect(mergeForDrop(keep, drop).conflicts).toEqual([{ key: "title", keep: "A", drop: "B" }]);
    expect(mergeForDrop(keep, drop, { take: new Set(["title"]) })).toEqual({
      tags: { title: f("B"), maqam: f("Bayati") },
      conflicts: [],
    });
    expect(mergeForDrop(keep, drop, { retain: new Set(["title"]) })).toEqual({ tags: keep, conflicts: [] });
  });
});

describe("dropTrack", () => {
  it("moves confirmed tags to the kept track, drops the other, records the pair and lists the changes", () => {
    const keep = track("k", { title: f("Tala", "estimated"), genre: f("Madih") });
    const drop = track("d", { title: f("Ṭala' al-Badru"), poet: f("Anon"), genre: f("Nashid", "estimated") });
    const m = newManifest([keep, drop]);
    expect(dropTrack(m, drop, keep)).toEqual([
      { id: "k", key: "title", from: f("Tala", "estimated"), to: f("Ṭala' al-Badru") },
      { id: "k", key: "poet", from: undefined, to: f("Anon") },
      { id: "d", key: "excluded", from: undefined, to: true },
    ]);
    expect(keep.tags).toEqual({ title: f("Ṭala' al-Badru"), genre: f("Madih"), poet: f("Anon") });
    expect([keep.rev, drop.rev, drop.excluded]).toEqual([1, 1, true]);
    expect(m.pairs).toEqual([{ a: "d", b: "k", verdict: "same" }]);
  });

  it("changes nothing when two confirmed values differ", () => {
    const keep = track("k", { title: f("A") });
    const drop = track("d", { title: f("B") });
    const m = newManifest([keep, drop]);
    expect(() => dropTrack(m, drop, keep)).toThrow(DropConflictError);
    expect([keep.tags.title?.value, keep.rev, drop.excluded, m.pairs]).toEqual(["A", 0, undefined, []]);
  });

  it("drops without a merge when there is no kept copy, and undrop brings it back", () => {
    const t = track("t", {});
    const m = newManifest([t]);
    dropTrack(m, t, undefined);
    expect(t.excluded).toBe(true);
    undropTrack(m, t);
    expect(t.excluded).toBeUndefined();
    expect(t.rev).toBe(2);
  });

  it("refuses to merge a pair the user marked different, changing nothing", () => {
    const keep = track("k", { title: f("A", "estimated") });
    const drop = track("d", { title: f("B") });
    const m = newManifest([keep, drop]);
    m.pairs.push({ a: "d", b: "k", verdict: "different" });
    expect(() => dropTrack(m, drop, keep)).toThrow("marked different");
    expect([keep.tags.title?.value, keep.rev, drop.excluded, m.pairs.length]).toEqual(["A", 0, undefined, 1]);
  });

  it("resolves each conflict by taking the dropped value or retaining the kept one, and lists any left over", () => {
    const keep = track("k", { title: f("A"), poet: f("P") });
    const drop = track("d", { title: f("B"), poet: f("Q") });
    const m = newManifest([keep, drop]);
    expect(() => dropTrack(m, drop, keep, { take: new Set(["title"]) })).toThrow(
      'confirmed tags differ (poet: kept "P", dropped "Q");',
    );
    expect(() =>
      dropTrack(m, drop, keep, { take: new Set(["title", "poet"]), retain: new Set(["poet"]) }),
    ).toThrow("both taken and retained");
    expect([keep.rev, drop.excluded]).toEqual([0, undefined]);
    const changes = dropTrack(m, drop, keep, { take: new Set(["title"]), retain: new Set(["poet"]) });
    expect(keep.tags).toEqual({ title: f("B"), poet: f("P") });
    expect(changes.map((c) => `${c.id}.${c.key}`)).toEqual(["k.title", "d.excluded"]);
  });
});

describe("undropTrack", () => {
  it("refuses while a kept track holds the same label for the same title, changing nothing", () => {
    const a = track("a", { title: f("Tala") });
    const b = track("b", { title: f("Tala") });
    const m = newManifest([a, b]);
    setVersionLabel(m, a, "Live");
    dropTrack(m, a, undefined);
    setVersionLabel(m, b, "Live");
    expect(() => undropTrack(m, a)).toThrow(LabelTakenError);
    expect([a.excluded, a.versionLabel, a.rev]).toEqual([true, "Live", 2]);
    setVersionLabel(m, a, "");
    undropTrack(m, a);
    expect(a.excluded).toBeUndefined();
  });
});

const moved = (startSec: number, endSec: number): PeakEvent => ({
  id: eventId("in:2:2", startSec),
  startSec,
  endSec,
  peakDbtp: 0,
  overCeilingDb: 4,
  position: "middle",
  kind: "click",
});

describe("applyEdit", () => {
  it("ducks an event by its overshoot unless told how far, and ignoring it removes the duck", () => {
    const t = analysed();
    applyEdit(t, { kind: "duck", eventId: "e1" });
    applyEdit(t, { kind: "duck", eventId: "e2", gainDb: -10 });
    expect(t.edits).toEqual({
      inputStamp: "in:1:1",
      ducks: [
        { eventId: "e1", startSec: 3, endSec: 3.05, gainDb: -4.2 },
        { eventId: "e2", startSec: 50, endSec: 50.3, gainDb: -10 },
      ],
      ignored: [],
    });
    applyEdit(t, { kind: "ignore", eventId: "e1" });
    expect(t.edits?.ducks.map((d) => d.eventId)).toEqual(["e2"]);
    expect(t.edits?.ignored).toEqual(["e1"]);
    applyEdit(t, { kind: "unset", eventId: "e1" });
    expect(t.edits?.ignored).toEqual([]);
    expect(t.rev).toBe(4);
  });

  it("sets and clears trims and refuses one that leaves no audio, changing nothing", () => {
    const t = analysed();
    applyEdit(t, { kind: "trim-start", sec: 5 });
    expect(() => applyEdit(t, { kind: "trim-end", sec: 4 })).toThrow("leaves no audio");
    expect(t.edits?.trimEndSec).toBeUndefined();
    applyEdit(t, { kind: "trim-start", sec: undefined });
    expect(t.edits).toEqual({ inputStamp: "in:1:1", ducks: [], ignored: [] });
  });

  it("keeps trims inside the input, measured on the downloaded source when it is used", () => {
    const t = analysed();
    expect(() => applyEdit(t, { kind: "trim-end", sec: 120.5 })).toThrow(
      "outside the input, which runs 0-120 s",
    );
    expect(() => applyEdit(t, { kind: "trim-start", sec: -1 })).toThrow("outside the input");
    expect(() => applyEdit(t, { kind: "trim-start", sec: Number.NaN })).toThrow("outside the input");
    applyEdit(t, { kind: "trim-end", sec: 120 });
    t.download = { file: "sources/t1.opus", durationSec: 110, codec: "opus", status: "used" };
    expect(() => applyEdit(t, { kind: "trim-start", sec: 1 })).toThrow("which runs 0-110 s");
    expect([t.edits?.trimStartSec, t.edits?.trimEndSec, t.rev]).toEqual([undefined, 120, 1]);
  });

  it("refuses edits for an older input until they are re-applied or discarded", () => {
    const t = analysed();
    applyEdit(t, { kind: "duck", eventId: "e1" });
    if (t.analysis !== undefined) t.analysis.inputStamp = "in:2:2";
    expect(() => applyEdit(t, { kind: "ignore", eventId: "e2" })).toThrow("older input");
    applyEdit(t, { kind: "reapply" });
    expect(t.edits?.inputStamp).toBe("in:2:2");
    applyEdit(t, { kind: "discard" });
    expect(t.edits).toBeUndefined();
  });

  it("moves ducks and ignored events onto the nearest new event on reapply and reports the rest", () => {
    const t = analysed();
    const events = t.analysis?.events ?? [];
    for (const e of events) e.id = eventId("in:1:1", e.startSec);
    const [e1 = "", e2 = "", e3 = ""] = events.map((e) => e.id);
    applyEdit(t, { kind: "duck", eventId: e1 });
    applyEdit(t, { kind: "ignore", eventId: e2 });
    applyEdit(t, { kind: "duck", eventId: e3, gainDb: -6 });
    if (t.analysis !== undefined) {
      t.analysis.inputStamp = "in:2:2";
      t.analysis.events = [moved(2.85, 2.9), moved(3.2, 3.25), moved(50.25, 50.5), moved(97.3, 97.35)];
    }
    const dropped = applyEdit(t, { kind: "reapply" });
    expect(t.edits?.ducks).toEqual([
      { eventId: eventId("in:2:2", 2.85), startSec: 2.85, endSec: 2.9, gainDb: -4.2 },
    ]);
    expect(t.edits?.ignored).toEqual([eventId("in:2:2", 50.25)]);
    expect(dropped).toEqual([{ kind: "duck", eventId: e3, startSec: 97 }]);
    expect(applyEdit(t, { kind: "reapply" })).toEqual([]);
  });

  it("drops an ignored id it cannot trace to a start on reapply", () => {
    const t = analysed();
    applyEdit(t, { kind: "ignore", eventId: "e2" });
    if (t.analysis !== undefined) t.analysis.inputStamp = "in:2:2";
    expect(applyEdit(t, { kind: "reapply" })).toEqual([{ kind: "ignore", eventId: "e2" }]);
    expect(t.edits?.ignored).toEqual([]);
  });

  it("needs an analysis, a known event and a duck that lowers the level", () => {
    expect(() => applyEdit(track("x", {}), { kind: "discard" })).toThrow("run analyse first");
    expect(() => applyEdit(analysed(), { kind: "duck", eventId: "e9" })).toThrow("no event e9");
    expect(() => applyEdit(analysed(), { kind: "duck", eventId: "e1", gainDb: 3 })).toThrow(
      "lowers the level",
    );
    expect(() => applyEdit(analysed(), { kind: "duck", eventId: "e1", gainDb: Number.NaN })).toThrow(
      "lowers the level",
    );
    expect(() => applyEdit(analysed(), { kind: "duck", eventId: "e1", gainDb: 0 })).toThrow(
      "lowers the level",
    );
    const t = analysed();
    t.analysis?.events.push({
      id: "e4",
      startSec: 10,
      endSec: 10.05,
      peakDbtp: -1,
      overCeilingDb: 0,
      position: "middle",
      kind: "click",
    });
    expect(() => applyEdit(t, { kind: "duck", eventId: "e4" })).toThrow("does not go over the ceiling");
    applyEdit(t, { kind: "duck", eventId: "e4", gainDb: -3 });
    expect(t.edits?.ducks).toEqual([{ eventId: "e4", startSec: 10, endSec: 10.05, gainDb: -3 }]);
  });

  it("refuses a duck over a zero-length or inverted span, changing nothing", () => {
    const t = analysed();
    const events = t.analysis?.events ?? [];
    events.push(
      { id: "z", startSec: 10, endSec: 10, peakDbtp: 0, overCeilingDb: 1, position: "middle", kind: "click" },
      { id: "r", startSec: 12, endSec: 11, peakDbtp: 0, overCeilingDb: 1, position: "middle", kind: "click" },
    );
    expect(() => applyEdit(t, { kind: "duck", eventId: "z" })).toThrow("no length");
    expect(() => applyEdit(t, { kind: "duck", eventId: "r" })).toThrow("no length");
    expect([t.edits, t.rev]).toEqual([undefined, 0]);
  });
});

describe("formatTrack", () => {
  it("prints a dropped, labelled track that is not analysed, without the output it no longer has", () => {
    const t = track("x", {});
    t.excluded = true;
    t.result = {
      output: "Dhikr/Singles/x.opus",
      key: "k",
      trim: { startSec: 0, endSec: 120 },
      inputLufs: -18,
      gainDb: 2,
      capped: false,
    };
    t.versionLabel = "Live";
    expect(formatTrack(t)).toBe(["x  Dhikr/x.mp3", "dropped", "label: Live", "not analysed", ""].join("\n"));
  });

  it("marks edits made for an older input", () => {
    const t = analysed();
    applyEdit(t, { kind: "trim-start", sec: 2.5 });
    if (t.analysis !== undefined) t.analysis.inputStamp = "in:2:2";
    expect(formatTrack(t).split("\n").at(-2)).toBe("edits: trim start 2.500 s, made for an older input");
  });

  it("prints the analysis, each event's action and the edits", () => {
    const t = analysed();
    t.flags = ["limited"];
    applyEdit(t, { kind: "duck", eventId: "e1" });
    applyEdit(t, { kind: "ignore", eventId: "e2" });
    applyEdit(t, { kind: "trim-end", sec: 98.5 });
    expect(formatTrack(t)).toBe(
      [
        "t1  Dhikr/t1.mp3",
        "flags: limited",
        "analysis: trim 2.000-100.000 s, -18.2 LUFS, 3 events",
        "  e1  3.00-3.05 s  head click  over 4.2 dB  duck -4.2 dB",
        "  e2  50.00-50.30 s  middle burst  over 3.2 dB  ignored",
        "  e3  97.00-97.05 s  tail click  over 2.7 dB",
        "edits: trim end 98.500 s",
        "",
      ].join("\n"),
    );
  });
});
