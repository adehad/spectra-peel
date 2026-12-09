import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type Track } from "./manifest";
import { stageStatuses } from "./server/stage-status";
import { STAGE_ROWS } from "./server/wire";
import { LEVELLER_OPTIONS, levellerCheck } from "./stage-meta";
import { curvePoints, isLevellerCurve, paramChoices, paramValue, stageParamPatch } from "./stage-view";

const track = (): Track => ({
  id: "v1",
  raw: "Dhikr/v1.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {},
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

const paths = { raw: "raw", out: "out" };

describe("stage statuses", () => {
  it("reports the leveller live, with its default range and speed among its choices", async () => {
    expect(await levellerCheck(paths)).toEqual({ live: true, options: LEVELLER_OPTIONS });
    expect(LEVELLER_OPTIONS.params.map((p) => p.choices.map((c) => c.value))).toEqual([
      [4, 6, 9, 12],
      ["slow", "medium", "fast"],
    ]);
  });

  it("leaves only the model stages not live", async () => {
    const statuses = await stageStatuses(paths);
    expect(STAGE_ROWS.filter((row) => statuses[row.key].live).map((row) => row.key)).toEqual([
      "chimeTrim",
      "loudness",
      "leveller",
    ]);
  });
});

describe("stage params from the client", () => {
  it("reads the default until the user sets one, then patches only that stage", () => {
    const t = track();
    expect(paramValue(t, "leveller", LEVELLER_OPTIONS, "rangeDb")).toBe("6");
    expect(stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "rangeDb", "9")).toEqual({
      leveller: { rangeDb: 9, speed: "medium" },
    });
    expect(() => stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "rangeDb", "7")).toThrow(
      "no rangeDb choice 7",
    );
  });

  it("keeps the values the user already set", () => {
    const t = { ...track(), stageParams: { leveller: { rangeDb: 4, speed: "fast" as const } } };
    expect(paramValue(t, "leveller", LEVELLER_OPTIONS, "speed")).toBe("fast");
    expect(stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "speed", "slow")).toEqual({
      leveller: { rangeDb: 4, speed: "slow" },
    });
  });
  it("offers the choices alone while the stored value is one of them", () => {
    expect(paramChoices(track(), "leveller", LEVELLER_OPTIONS, "rangeDb")).toEqual(
      LEVELLER_OPTIONS.params[0]?.choices,
    );
  });

  it("adds a stored value that is not a choice, so the select shows it", () => {
    const t = { ...track(), stageParams: { leveller: { rangeDb: 10, speed: "medium" as const } } };
    const choices = paramChoices(t, "leveller", LEVELLER_OPTIONS, "rangeDb");
    expect(choices.at(-1)).toEqual({ value: 10, label: "±10 dB (set from the CLI)" });
    expect(choices.map((c) => String(c.value))).toContain(
      paramValue(t, "leveller", LEVELLER_OPTIONS, "rangeDb"),
    );
    const half = { ...t, stageParams: { leveller: { rangeDb: 7.5, speed: "medium" as const } } };
    expect(paramChoices(half, "leveller", LEVELLER_OPTIONS, "rangeDb").at(-1)?.label).toBe(
      "±7.5 dB (set from the CLI)",
    );
  });
});

describe("display helpers", () => {
  it("draws the curve across the visible range, 0 dB at mid height", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [0, 6, -6], minDb: -6, maxDb: 6 };
    expect(curvePoints(curve, 0.2, 0.4, 100, 50, 6)).toBe("0,25 50,0 100,50");
  });

  it("runs the curve flat to both edges, since gains hold at the ends", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [6, -6], minDb: -6, maxDb: 6 };
    expect(curvePoints(curve, 0, 0.5, 100, 50, 6)).toBe("0,0 40,0 60,50 100,50");
  });

  it("accepts only a whole curve from the wire", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [0, 1], minDb: 0, maxDb: 1 };
    expect(isLevellerCurve(curve)).toBe(true);
    expect(isLevellerCurve({ ...curve, gainsDb: [0, "1"] })).toBe(false);
    expect(isLevellerCurve({ ...curve, hopSec: undefined })).toBe(false);
    expect(isLevellerCurve(null)).toBe(false);
  });
});
