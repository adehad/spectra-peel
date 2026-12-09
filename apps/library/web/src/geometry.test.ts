import { describe, expect, it } from "vitest";
import type { Track } from "../../src/manifest";
import {
  clampView,
  crisp,
  editsStale,
  greyRegions,
  timeToX,
  trimsOf,
  xToTime,
  zoomAround,
  zoomBy,
} from "./geometry";

describe("view geometry", () => {
  it("maps time to x and back", () => {
    const view = { start: 10, end: 20 };
    expect(timeToX(15, view, 200)).toBe(100);
    expect(xToTime(timeToX(12.5, view, 200), view, 200)).toBeCloseTo(12.5);
  });

  it("zooms to ±3 s around a time, kept inside the track", () => {
    expect(zoomAround(30, 100)).toEqual({ start: 27, end: 33 });
    expect(zoomAround(1, 100)).toEqual({ start: 0, end: 6 });
    expect(zoomAround(99, 100)).toEqual({ start: 94, end: 100 });
    expect(zoomBy({ start: 40, end: 60 }, 0.5, 100)).toEqual({ start: 45, end: 55 });
    expect(clampView(-5, 500, 100)).toEqual({ start: 0, end: 100 });
  });

  it("greys what the trim cuts off", () => {
    expect(greyRegions({ startSec: 2, endSec: 90 }, 100)).toEqual([
      { start: 0, end: 2 },
      { start: 90, end: 100 },
    ]);
    expect(greyRegions({ startSec: 0, endSec: 100 }, 100)).toEqual([]);
  });
});

const analysed = (editsStamp: string): Pick<Track, "analysis" | "edits"> => ({
  analysis: {
    inputStamp: "in:1:1",
    trimKey: "k",
    trim: { startSec: 1, endSec: 50 },
    integratedLufs: -20,
    truePeakDbtp: -3,
    events: [],
    fingerprint: "f",
  },
  edits: { inputStamp: editsStamp, trimStartSec: 4, ducks: [], ignored: [] },
});

describe("trimsOf", () => {
  it("uses the user's trim for the current input, and shows edits for another input as stale", () => {
    expect(trimsOf(analysed("in:1:1"), 60)).toEqual({
      trim: { startSec: 4, endSec: 50 },
      staleTrim: undefined,
    });
    expect(trimsOf(analysed("old:1:1"), 60)).toEqual({
      trim: { startSec: 1, endSec: 50 },
      staleTrim: { startSec: 4, endSec: 50 },
    });
    expect(trimsOf({}, 60)).toEqual({ trim: { startSec: 0, endSec: 60 }, staleTrim: undefined });
  });
});

describe("crisp", () => {
  it("centres odd-width strokes on half pixels and even-width ones on whole pixels", () => {
    expect(crisp(10.2, 1)).toBe(10.5);
    expect(crisp(10.2, 2)).toBe(10);
    expect(crisp(10.8, 2)).toBe(11);
    expect(crisp(10.2, 3)).toBe(10.5);
  });
});

describe("editsStale", () => {
  const base = {
    analysis: {
      inputStamp: "in:1:1",
      trimKey: "k",
      trim: { startSec: 0, endSec: 60 },
      integratedLufs: -20,
      truePeakDbtp: -3,
      events: [],
      fingerprint: "f",
    },
  };

  it("flags edits made for another input", () => {
    expect(editsStale({ ...base, edits: { inputStamp: "in:1:1", ducks: [], ignored: [] } })).toBe(false);
    expect(editsStale({ ...base, edits: { inputStamp: "old:1:1", ducks: [], ignored: [] } })).toBe(true);
    expect(editsStale(base)).toBe(false);
  });
});
