import { describe, expect, it } from "vitest";
import type { BuildResult } from "../../src/manifest";
import { buildFacts, formatDb, formatTime, parseTime, prunedText } from "./format";

describe("formatTime", () => {
  it("writes minutes and padded seconds", () => {
    expect(formatTime(2.4)).toBe("0:02.4");
    expect(formatTime(62.46)).toBe("1:02.5");
    expect(formatTime(59.96)).toBe("1:00.0");
    expect(formatTime(5.41, 3)).toBe("0:05.410");
    expect(formatTime(-1)).toBe("0:00.0");
  });
});

describe("parseTime", () => {
  it("reads seconds, m:ss and h:mm:ss, and nothing else", () => {
    expect(parseTime("62.4")).toBe(62.4);
    expect(parseTime(" 1:02.4 ")).toBeCloseTo(62.4);
    expect(parseTime("1:00:03")).toBe(3603);
    expect(parseTime("1:2:3:4")).toBeUndefined();
    expect(parseTime("abc")).toBeUndefined();
    expect(parseTime("")).toBeUndefined();
  });
});

describe("formatDb", () => {
  it("signs the value with a real minus", () => {
    expect(formatDb(-8)).toBe("−8.0 dB");
    expect(formatDb(3.24)).toBe("+3.2 dB");
    expect(formatDb(0)).toBe("0.0 dB");
  });
});

describe("buildFacts", () => {
  const result: BuildResult = {
    output: "a.opus",
    key: "k",
    trim: { startSec: 0, endSec: 10 },
    inputLufs: -20,
    gainDb: 4,
    capped: false,
  };

  it("lists output loudness, peak and limiter, says when the output is silent, and asks to measure an old build", () => {
    expect(
      buildFacts({ ...result, outputLufs: -16.04, truePeakDbtp: -1.52, limitDb: 2 }, ["peak-over"]),
    ).toEqual(["-16.0 LUFS", "-1.5 dBTP", "limiter 2.0 dB", "peak over −1 dBTP"]);
    expect(buildFacts({ ...result, outputLufs: null, truePeakDbtp: null }, [])).toEqual(["silent"]);
    expect(buildFacts(result, [])).toEqual(["gain +4.0 dB", "rebuild to measure the output"]);
  });
});

describe("prunedText", () => {
  it("names old outputs and unused stage files apart, and says nothing when nothing went", () => {
    expect(prunedText(0, 0)).toBeNull();
    expect(prunedText(1, 0)).toBe("Removed 1 old output file");
    expect(prunedText(0, 3)).toBe("Removed 3 unused stage files or folders");
    expect(prunedText(2, 1)).toBe("Removed 2 old output files and 1 unused stage file or folder");
  });
});
