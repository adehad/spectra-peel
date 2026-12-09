import { describe, expect, it } from "vitest";
import { abGainDb, matchText, toInput, toOutput } from "./ab";

const result = { trim: { startSec: 2.5, endSec: 62.5 } };

describe("A/B position mapping", () => {
  it("maps input time to output time by the build's trim start, and back", () => {
    expect(toOutput(10, result)).toBe(7.5);
    expect(toInput(7.5, result)).toBe(10);
    expect(toOutput(1, result)).toBe(0);
    expect(toOutput(100, result)).toBe(60);
  });
});

const cases = [
  { name: "a cleanup EQ", source: -6.53, build: { gainDb: -2.55, outputLufs: -15.99 }, a: -9.46, b: 0 },
  { name: "declipping", source: -7.59, build: { gainDb: -2.42, outputLufs: -15.99 }, a: -8.4, b: 0 },
  { name: "a vocal ride", source: -14.02, build: { gainDb: 2.39, outputLufs: -16.06 }, a: -2.04, b: 0 },
  { name: "no stage", source: -8.21, build: { gainDb: -7.68, outputLufs: -16 }, a: -7.79, b: 0 },
];

describe("A/B level match", () => {
  it.each(cases)("cuts the louder side by the measured loudness difference after $name", (c) => {
    const gains = abGainDb(c.build, { integratedLufs: c.source });
    expect(gains.a).toBeCloseTo(c.a, 6);
    expect(gains.b).toBeCloseTo(c.b, 6);
    expect(c.source + gains.a).toBeCloseTo(c.build.outputLufs + gains.b, 6);
  });

  it("falls back to the build gain when either loudness is unmeasured", () => {
    expect(abGainDb({ gainDb: 4.2 }, { integratedLufs: -14 })).toEqual({ a: 0, b: -4.2 });
    expect(abGainDb({ gainDb: -4.5, outputLufs: -16 }, { integratedLufs: null })).toEqual({ a: -4.5, b: 0 });
    expect(abGainDb({ gainDb: -4.5, outputLufs: null }, undefined)).toEqual({ a: -4.5, b: 0 });
  });

  it("changes neither side when the levels already match or there is no build", () => {
    expect(abGainDb({ gainDb: 0, outputLufs: -16 }, { integratedLufs: -16 })).toEqual({ a: 0, b: 0 });
    expect(abGainDb(undefined, { integratedLufs: -8 })).toEqual({ a: 0, b: 0 });
  });

  it("names the side that was lowered and the side it matches, or nothing", () => {
    expect(matchText({ a: 0, b: -4.2 })).toBe("B −4.2 dB to match A's loudness");
    expect(matchText({ a: -4.5, b: 0 })).toBe("A −4.5 dB to match B's loudness");
    expect(matchText({ a: 0, b: 0 })).toBeNull();
    expect(matchText({ a: -0.04, b: 0 })).toBeNull();
  });
});
