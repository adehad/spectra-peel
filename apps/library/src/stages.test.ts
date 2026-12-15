import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_STAGES, newManifest, type Track } from "./manifest";
import {
  applyStageSettings,
  formatStages,
  parseStageParams,
  pruneStages,
  stageFile,
  stageKey,
} from "./stages";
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
      denoise: {
        key: "eeeeeeeeeeee2222",
        file: "stages/keep/denoise-eeeeeeeeeeee.flac",
        seconds: 1,
        device: "cpu",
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
    write("stages/keep/denoise-eeeeeeeeeeee.flac");
    write("stages/keep/denoise-ffffffffffff.flac");
    write("stages/keep/denoise-eeeeeeeeeeee.123.part.flac");
    write("stages/dropped/leveller-cccccccccccc.f32");
    write("stages/gone/leveller-dddddddddddd.f32");
    const removed = await pruneStages(newManifest([keep, dropped]), out);
    expect(removed.toSorted()).toEqual([
      "stages/dropped",
      "stages/gone",
      "stages/keep/denoise-eeeeeeeeeeee.123.part.flac",
      "stages/keep/denoise-ffffffffffff.flac",
      "stages/keep/leveller-aaaaaaaaaaaa.f32.123.part",
      "stages/keep/leveller-bbbbbbbbbbbb.f32",
    ]);
    expect(existsSync(join(out, "stages/keep/leveller-aaaaaaaaaaaa.f32"))).toBe(true);
    expect(existsSync(join(out, "stages/keep/denoise-eeeeeeeeeeee.flac"))).toBe(true);
  });

  it("does nothing without a stages folder", async () => {
    expect(await pruneStages(newManifest(), join(dir, "none"))).toEqual([]);
  });
});

describe("applyStageSettings", () => {
  it("turns the leveller on with params and bumps rev once", () => {
    const t = track("a");
    expect(applyStageSettings(t, ["leveller=on", "rangeDb=4", "speed=slow"])).toBe(true);
    expect(t.stages.leveller).toBe(true);
    expect(t.stageParams).toEqual({ leveller: { rangeDb: 4, speed: "slow" } });
    expect(t.rev).toBe(1);
    expect(applyStageSettings(t, ["leveller=on", "rangeDb=4"])).toBe(false);
    expect(t.rev).toBe(1);
  });

  it("rejects bad tokens without changing the track", () => {
    const t = track("a");
    expect(() => applyStageSettings(t, ["rangeDb=4"])).toThrow("must follow the stage it sets");
    expect(() => applyStageSettings(t, ["leveller=maybe"])).toThrow("on or off");
    expect(() => applyStageSettings(t, ["leveller=on", "rangeDb=20"])).toThrow("rangeDb");
    expect(() => applyStageSettings(t, ["leveller=on", "speed=warp"])).toThrow("speed");
    expect(() => applyStageSettings(t, ["leveller=on", "colour=red"])).toThrow("no parameter colour");
    expect(() => applyStageSettings(t, ["singerSplit=on"])).toThrow("not available yet");
    expect(t.stages.leveller).toBe(false);
    expect(t.rev).toBe(0);
  });

  it("accepts turning an unavailable stage off", () => {
    const t = track("a");
    expect(applyStageSettings(t, ["singerSplit=off"])).toBe(false);
  });
});

describe("parseStageParams", () => {
  it("validates leveller params from JSON", () => {
    expect(parseStageParams({ leveller: { rangeDb: 9, speed: "fast" } })).toEqual({
      leveller: { rangeDb: 9, speed: "fast" },
    });
    expect(() => parseStageParams({ leveller: { rangeDb: "x" } })).toThrow("rangeDb");
    expect(() => parseStageParams({ loudness: {} })).toThrow("loudness has no parameters");
    expect(() => parseStageParams({ leveller: {} })).toThrow("leveller needs at least one parameter");
    expect(() => parseStageParams([])).toThrow("must be an object");
  });
});

describe("formatStages", () => {
  it("lists every stage with the leveller's params", () => {
    expect(formatStages(track("a"))).toBe(
      "chimeTrim on, loudness on, leveller off (range 6 dB, medium), cleanup off (not measured: run analyse), " +
        "denoise off (limit 12 dB), singerSplit off",
    );
  });
});

describe("cleanup settings", () => {
  it("turns cleanup on and says what it would do from the track's detection", () => {
    const t = track("cl");
    expect(applyStageSettings(t, ["cleanup=on"])).toBe(true);
    expect(t.stages.cleanup).toBe(true);
    t.detection = {
      key: "k",
      measures: {
        seconds: 60,
        hiss: { floorDb: -20, midFloorDb: -22, spreadDb: 5, tiltDb: 0, levelDbfs: -40 },
        hum: { mainsHz: 60, lines: [] },
        mono: { lowCoherence: 1, highCoherence: 0.2, sideSpreadDb: 3 },
        clip: { peakDbfs: 2, nearFullShare: 0.01, flatRuns: 3000, flatSeconds: 60 },
      },
      plan: {
        declip: true,
        monoFold: true,
        notchHz: [60.01, 120.03],
        denoise: { nr: 19, nf: -38, gs: 10 },
      },
    };
    expect(formatStages(t)).toContain(
      "cleanup on (declip, mono fold, hum notches at 60, 120 Hz, hiss reduced by up to 19 dB)",
    );
    t.detection.plan = { declip: false, monoFold: false, notchHz: [] };
    expect(formatStages(t)).toContain("cleanup on (nothing found to clean)");
    expect(() => applyStageSettings(t, ["cleanup=on", "nr=12"])).toThrow("cleanup has no parameter nr");
  });

  it("sets an EQ list from the CLI, lists it, and clears it", () => {
    const t = track("eq");
    expect(applyStageSettings(t, ["cleanup=on", "eq=3700:2:-3.5,155:4:-3"])).toBe(true);
    expect(t.stageParams).toEqual({
      cleanup: {
        eq: [
          { hz: 3700, q: 2, gainDb: -3.5 },
          { hz: 155, q: 4, gainDb: -3 },
        ],
      },
    });
    expect(formatStages(t)).toContain(
      "cleanup on (not measured: run analyse; EQ 3700 Hz Q 2 -3.5 dB, 155 Hz Q 4 -3 dB)",
    );
    expect(applyStageSettings(t, ["cleanup=on", "eq=none"])).toBe(true);
    expect(t.stageParams).toBeUndefined();
    expect(t.rev).toBe(2);
  });

  it("rejects an EQ band out of range or malformed, without changing the track", () => {
    const t = track("eq");
    for (const [bad, message] of [
      ["eq=10:2:-3", "eq hz must be from 20 to 20000"],
      ["eq=20001:2:-3", "eq hz"],
      ["eq=1000:0:-3", "eq q must be above 0 and at most 20"],
      ["eq=1000:21:-3", "eq q"],
      ["eq=1000:2:-13", "eq gainDb must be from -12 to 6"],
      ["eq=1000:2:7", "eq gainDb"],
      ["eq=1000:2:x", "eq gainDb"],
      ["eq=1000:2:", "eq gainDb"],
      ["eq=1000:2", "must be hz:q:gainDb"],
      ["eq=1000:2:-3,", "must be hz:q:gainDb"],
      ["eq=", "must be hz:q:gainDb"],
    ] as const) {
      expect(() => applyStageSettings(t, ["cleanup=on", bad])).toThrow(message);
    }
    expect(t.stages.cleanup).toBe(false);
    expect(t.stageParams).toBeUndefined();
  });

  it("validates an EQ list from JSON", () => {
    expect(parseStageParams({ cleanup: { eq: [{ hz: 155, q: 4, gainDb: -3 }] } })).toEqual({
      cleanup: { eq: [{ hz: 155, q: 4, gainDb: -3 }] },
    });
    expect(parseStageParams({ cleanup: { eq: [] } })).toEqual({});
    expect(() => parseStageParams({ cleanup: { eq: [{ hz: 155, q: 4 }] } })).toThrow("hz:q:gainDb");
    expect(() => parseStageParams({ cleanup: { eq: 3 } })).toThrow("eq must be none");
  });
});

describe("denoise settings", () => {
  it("turns denoise on with a limit, or none, or with the filter off", () => {
    const t = track("dn");
    applyStageSettings(t, ["denoise=on", "limitDb=6"]);
    expect(t.stageParams).toEqual({ denoise: { limitDb: 6, vocalRide: null } });
    applyStageSettings(t, ["denoise=on", "limitDb=none"]);
    expect(t.stageParams).toEqual({ denoise: { limitDb: null, vocalRide: null } });
    expect(formatStages(t)).toContain("denoise on (no limit)");
    expect(parseStageParams({ denoise: { limitDb: null } })).toEqual({
      denoise: { limitDb: null, vocalRide: null },
    });
    applyStageSettings(t, ["denoise=on", "limitDb=0"]);
    expect(formatStages(t)).toContain("denoise on (filter off)");
    expect(() => applyStageSettings(t, ["denoise=on", "limitDb=-3"])).toThrow("limitDb");
  });

  it("turns the vocal ride on at its defaults, sets its target and cap, and turns it off", () => {
    const t = track("ride");
    applyStageSettings(t, ["denoise=on", "vocalRide=on"]);
    expect(t.stageParams?.denoise?.vocalRide).toEqual({ targetDb: 9, maxDb: 6 });
    applyStageSettings(t, ["denoise=on", "rideMaxDb=3", "rideTargetDb=7"]);
    expect(t.stageParams?.denoise?.vocalRide).toEqual({ targetDb: 7, maxDb: 3 });
    expect(formatStages(t)).toContain("denoise on (limit 12 dB, voice forward to 7 dB, up to +3 dB)");
    applyStageSettings(t, ["denoise=on", "vocalRide=on"]);
    expect(t.stageParams?.denoise?.vocalRide).toEqual({ targetDb: 7, maxDb: 3 });
    applyStageSettings(t, ["denoise=on", "vocalRide=off"]);
    expect(t.stageParams?.denoise?.vocalRide).toBeNull();
    for (const bad of ["rideMaxDb=0", "rideMaxDb=13", "rideTargetDb=x", "vocalRide=loud"])
      expect(() => applyStageSettings(t, ["denoise=on", bad])).toThrow(/maxDb|targetDb|vocalRide/);
  });

  it("fills a vocal ride from JSON over its defaults", () => {
    expect(parseStageParams({ denoise: { limitDb: 12, vocalRide: { maxDb: 3 } } })).toEqual({
      denoise: { limitDb: 12, vocalRide: { targetDb: 9, maxDb: 3 } },
    });
    expect(() => parseStageParams({ denoise: { vocalRide: { gainDb: 3 } } })).toThrow("no field gainDb");
  });
});
