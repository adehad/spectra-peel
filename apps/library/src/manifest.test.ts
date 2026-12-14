import { mkdtempSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_STAGES,
  MAQAM_FAMILIES,
  buildKey,
  bumpRev,
  levellerParams,
  loadManifest,
  mergeField,
  mergeTags,
  newManifest,
  saveManifest,
  setFlag,
  trackId,
  type KeyEdits,
  type Track,
} from "./manifest";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-manifest-"));
afterAll(() => removeTemp(dir));

const track = (): Track => ({
  id: trackId("Dhikr/a.mp3"),
  raw: "Dhikr/a.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: "A", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

describe("mergeField", () => {
  it("never replaces a confirmed value", () => {
    expect(mergeField({ value: "x", status: "confirmed" }, { value: "y", status: "estimated" }).value).toBe(
      "x",
    );
  });

  it("lets an estimate replace a source value", () => {
    expect(
      mergeField({ value: "Zakaha Channel", status: "source" }, { value: "Yamen Wali", status: "estimated" })
        .value,
    ).toBe("Yamen Wali");
  });

  it("only fills a missing field from source", () => {
    expect(mergeField({ value: "x", status: "estimated" }, { value: "y", status: "source" }).value).toBe("x");
    expect(mergeField(undefined, { value: "y", status: "source" }).value).toBe("y");
  });

  it("lets a confirmation replace anything", () => {
    expect(mergeField({ value: "x", status: "confirmed" }, { value: "y", status: "confirmed" }).value).toBe(
      "y",
    );
  });
});

describe("mergeTags", () => {
  it("merges field by field", () => {
    const merged = mergeTags(
      { title: { value: "A", status: "confirmed" } },
      {
        title: { value: "B", status: "estimated" },
        maqam: { value: "Bayati", status: "estimated", confidence: 0.4 },
      },
    );
    expect(merged.title?.value).toBe("A");
    expect(merged.maqam).toEqual({ value: "Bayati", status: "estimated", confidence: 0.4 });
  });
});

const STAMP = "in.mp3:1:1";
const noEdits: KeyEdits = { trim: { startSec: 0, endSec: 60 }, ducks: [] };
const key = (t: Track, stamps: string[] = [], applied = noEdits, analysisStamp = STAMP): string =>
  buildKey(t, "in.mp3", [], stamps, analysisStamp, applied);
const duck = { eventId: "e1", startSec: 1, endSec: 2, gainDb: -6 };

describe("buildKey", () => {
  it("changes when a stage, tag, channel, trim, duck, label or input stamp changes and not otherwise", () => {
    const a = track();
    const b = track();
    expect(key(a)).toBe(key(b));
    b.stages.chimeTrim = false;
    expect(key(a)).not.toBe(key(b));
    const c = track();
    c.tags.title = { value: "B", status: "confirmed" };
    expect(key(a)).not.toBe(key(c));
    expect(key(a, ["cover:1:1"])).not.toBe(key(a, ["cover:1:2"]));
    const d = track();
    d.sourceUrl = "https://example.com/other";
    expect(key(a)).not.toBe(key(d));
    const e = track();
    e.versionLabel = "Live";
    expect(key(a)).not.toBe(key(e));
    const f = track();
    f.channel = "Some Channel";
    expect(key(a)).not.toBe(key(f));
    expect(key(a, [], { ...noEdits, ducks: [duck] })).not.toBe(key(a));
    expect(key(a, [], { ...noEdits, trim: { startSec: 0, endSec: 30 } })).not.toBe(key(a));
    expect(key(a, [], noEdits, "in.mp3:1:2")).not.toBe(key(a));
  });

  it("takes the input stamp from its argument, not from the track's stored analysis", () => {
    const a = track();
    const b = track();
    b.analysis = {
      inputStamp: "other.mp3:9:9",
      trimKey: "off",
      trim: { startSec: 0, endSec: 60 },
      integratedLufs: null,
      truePeakDbtp: null,
      events: [],
      fingerprint: "analysis/x.f32",
    };
    expect(key(b)).toBe(key(a));
  });

  it("ignores review and revision changes", () => {
    const a = track();
    const b = track();
    b.reviewedAt = "2026-12-06T10:00:00.000Z";
    b.rev = 5;
    expect(key(a)).toBe(key(b));
  });

  it("keeps the key of a track with cleanup off, wherever cleanup sits in its stages", async () => {
    const a = track();
    expect(key(a)).toBe("099efddb2cdb2eac");
    const { cleanup: _off, ...stored } = a.stages;
    const path = join(dir, "no-cleanup.json");
    await writeFile(path, JSON.stringify({ ...newManifest([a]), tracks: [{ ...a, stages: stored }] }));
    const loaded = (await loadManifest(path)).tracks[0];
    if (loaded === undefined) throw new Error("no track");
    expect(loaded.stages.cleanup).toBe(false);
    expect(key(loaded)).toBe(key(a));
    loaded.stages.cleanup = true;
    expect(key(loaded)).not.toBe(key(a));
  });

  it("adds stage parts to the hash only when there are any", () => {
    const a = track();
    expect(buildKey(a, "in.mp3", [], [], STAMP, noEdits, {})).toBe(key(a));
    const on = buildKey(a, "in.mp3", [], [], STAMP, noEdits, { example: { strength: 1 } });
    expect(on).not.toBe(key(a));
    expect(buildKey(a, "in.mp3", [], [], STAMP, noEdits, { example: { strength: 2 } })).not.toBe(on);
  });
});

describe("manifest file", () => {
  it("round-trips through disk", async () => {
    const path = join(dir, "round-trip.json");
    expect(await loadManifest(path)).toEqual(newManifest([]));
    const t = track();
    setFlag(t, "loudness-capped", true);
    await saveManifest(path, newManifest([t]));
    expect((await loadManifest(path)).tracks[0]?.flags).toEqual(["loudness-capped"]);
  });

  it("keeps a readable manifest when saves to one path run concurrently", async () => {
    const path = join(dir, "concurrent.json");
    const saves = Array.from({ length: 5 }, (_, i) =>
      saveManifest(path, newManifest([{ ...track(), id: `t${i}` }])),
    );
    await Promise.all(saves);
    const loaded = await loadManifest(path);
    expect(loaded.tracks).toHaveLength(1);
    expect(loaded.tracks[0]?.id).toMatch(/^t[0-4]$/);
    expect((await readdir(dir)).filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("names the file when it is not valid JSON", async () => {
    const path = join(dir, "broken.json");
    await writeFile(path, "{", "utf8");
    await expect(loadManifest(path)).rejects.toThrow(path);
  });
});

const v1Track = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: "B", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  flags: [],
  ...extra,
});

describe("manifest migration", () => {
  it("upgrades a version 1 file in memory and saves it as version 2", async () => {
    const path = join(dir, "v1.json");
    const result = {
      output: "Dhikr/Singles/B (2).opus",
      key: "k",
      trim: { startSec: 0, endSec: 60 },
      inputLufs: -20,
      gainDb: 4,
      capped: false,
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        tracks: [v1Track("a1"), v1Track("b2", { result, channel: "Some Channel" })],
      }),
    );
    const loaded = await loadManifest(path);
    expect(loaded.version).toBe(2);
    expect(loaded.tracks.map((t) => t.rev)).toEqual([0, 0]);
    expect(loaded.tracks.map((t) => t.channel)).toEqual([undefined, "Some Channel"]);
    expect(loaded.paths).toEqual({ "dhikr/singles/b (2).opus": "b2" });
    expect(loaded.pairs).toEqual([]);
    await saveManifest(path, loaded);
    expect(await readFile(path, "utf8")).toContain('"version": 2');
    expect(await loadManifest(path)).toEqual(loaded);
  });

  it("drops the old suffix and duplicate flag but keeps the numbered path in the ledger", async () => {
    const path = join(dir, "v1-suffix.json");
    const result = {
      output: "Dhikr/Singles/B (2).opus",
      key: "k",
      trim: { startSec: 0, endSec: 60 },
      inputLufs: -20,
      gainDb: 4,
      capped: false,
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        tracks: [v1Track("b2", { result, outputSuffix: 2, flags: ["duplicate", "limited"] })],
      }),
    );
    const loaded = await loadManifest(path);
    const [kept] = loaded.tracks;
    expect(kept === undefined ? true : "outputSuffix" in kept).toBe(false);
    expect(kept?.flags).toEqual(["limited"]);
    expect(loaded.paths).toEqual({ "dhikr/singles/b (2).opus": "b2" });
  });

  it("rejects an unknown version", async () => {
    const path = join(dir, "v3.json");
    await writeFile(path, JSON.stringify({ version: 3, tracks: [] }));
    await expect(loadManifest(path)).rejects.toThrow("is not a version 1 or 2 manifest");
  });

  it.each([
    ["no paths", { pairs: [] }, "has no paths object"],
    ["a non-string path owner", { paths: { "a.opus": 3 }, pairs: [] }, 'has paths["a.opus"] that is not'],
    ["paths as an array", { paths: ["a"], pairs: [] }, "has no paths object"],
    ["no pairs", { paths: {} }, "has no pairs array"],
    ["a pair without b", { paths: {}, pairs: [{ a: "x", verdict: "same" }] }, "has pairs[0] that is not"],
    [
      "an unknown verdict",
      {
        paths: {},
        pairs: [
          { a: "x", b: "y", verdict: "same" },
          { a: "x", b: "z", verdict: "maybe" },
        ],
      },
      "has pairs[1] that is not",
    ],
  ])("rejects a version 2 file with %s, naming the file", async (_case, extra, problem) => {
    const path = join(dir, "malformed.json");
    await writeFile(path, JSON.stringify({ version: 2, tracks: [], ...extra }));
    const loading = loadManifest(path);
    await expect(loading).rejects.toThrow(path);
    await expect(loading).rejects.toThrow(problem);
  });
});

describe("bumpRev", () => {
  it("counts user edits", () => {
    const t = track();
    bumpRev(t);
    bumpRev(t);
    expect(t.rev).toBe(2);
  });
});

describe("stage fields and maqam families", () => {
  it("fills leveller defaults under the user's values", () => {
    const t = track();
    expect(levellerParams(t)).toEqual({ rangeDb: 6, speed: "medium" });
    t.stageParams = { leveller: { rangeDb: 4, speed: "slow" } };
    expect(levellerParams(t)).toEqual({ rangeDb: 4, speed: "slow" });
  });

  it("knows the eight maqam families", () => {
    expect(MAQAM_FAMILIES).toHaveLength(8);
    expect(MAQAM_FAMILIES).toContain("Bayati");
  });

  it("round-trips stage params and stage results", async () => {
    const path = join(dir, "stages.json");
    const t = track();
    t.stageParams = { leveller: { rangeDb: 9, speed: "fast" } };
    t.stageResults = {
      leveller: { key: "k", envelope: "stages/x/leveller-k.f32", minDb: -2, maxDb: 5, buildKey: "b" },
    };
    t.analysis = {
      inputStamp: "in:1:1",
      trimKey: "off",
      trim: { startSec: 0, endSec: 60 },
      integratedLufs: -20,
      truePeakDbtp: -3,
      events: [],
      fingerprint: "analysis/x.fp.f32",
    };
    const m = newManifest([t]);
    await saveManifest(path, m);
    expect(await loadManifest(path)).toEqual(m);
  });
});
