import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_STAGES, newManifest, type Track } from "./manifest";
import { pruneStages, stageFile, stageKey } from "./stages";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-stages-"));
afterAll(() => removeTemp(dir));

const track = (id: string): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {},
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

describe("stageKey", () => {
  it("changes with the stage, version, previous key, params and models", () => {
    const base = stageKey("leveller", 1, "in:1:1", { rangeDb: 6 }, []);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(stageKey("leveller", 1, "in:1:1", { rangeDb: 6 }, [])).toBe(base);
    expect(stageKey("denoise", 1, "in:1:1", { rangeDb: 6 }, [])).not.toBe(base);
    expect(stageKey("leveller", 2, "in:1:1", { rangeDb: 6 }, [])).not.toBe(base);
    expect(stageKey("leveller", 1, "in:1:2", { rangeDb: 6 }, [])).not.toBe(base);
    expect(stageKey("leveller", 1, "in:1:1", { rangeDb: 4 }, [])).not.toBe(base);
    expect(stageKey("leveller", 1, "in:1:1", { rangeDb: 6 }, ["abc"])).not.toBe(base);
  });

  it("names a stage file by the first 12 characters of its key", () => {
    expect(stageFile("t1", "leveller", "0123456789abcdef", ".f32")).toBe(
      "stages/t1/leveller-0123456789ab.f32",
    );
  });
});

describe("pruneStages", () => {
  it("keeps files a kept track's results name and removes the rest", async () => {
    const out = join(dir, "prune");
    const keep = track("keep");
    keep.stageResults = {
      leveller: {
        key: "aaaaaaaaaaaa1111",
        envelope: "stages/keep/leveller-aaaaaaaaaaaa.f32",
        minDb: 0,
        maxDb: 0,
        buildKey: "b",
      },
    };
    const dropped = track("dropped");
    dropped.excluded = true;
    const write = (relative: string): void => {
      mkdirSync(join(out, relative, ".."), { recursive: true });
      writeFileSync(join(out, relative), "x");
    };
    write("stages/keep/leveller-aaaaaaaaaaaa.f32");
    write("stages/keep/leveller-bbbbbbbbbbbb.f32");
    write("stages/keep/leveller-aaaaaaaaaaaa.f32.123.part");
    write("stages/dropped/leveller-cccccccccccc.f32");
    write("stages/gone/leveller-dddddddddddd.f32");
    const removed = await pruneStages(newManifest([keep, dropped]), out);
    expect(removed.toSorted()).toEqual([
      "stages/dropped",
      "stages/gone",
      "stages/keep/leveller-aaaaaaaaaaaa.f32.123.part",
      "stages/keep/leveller-bbbbbbbbbbbb.f32",
    ]);
    expect(existsSync(join(out, "stages/keep/leveller-aaaaaaaaaaaa.f32"))).toBe(true);
  });

  it("does nothing without a stages folder", async () => {
    expect(await pruneStages(newManifest(), join(dir, "none"))).toEqual([]);
  });
});
