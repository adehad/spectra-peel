import { describe, expect, it } from "vitest";
import { PEAK_STRIDE } from "../../src/peaks";
import {
  CHANGE_DEAD_DB,
  CHANGE_FULL_DB,
  CHANGE_STEPS,
  WAVE_RANGE_DB,
  bandChanges,
  bandEdges,
  changeRamp,
  changeShade,
  mixHex,
  outline,
} from "./bands";

const db = (value: number): number => 10 ** (value / 20);

describe("outline", () => {
  it("maps full scale to the lane edge and the bottom of the range to the centre line", () => {
    expect(outline(1)).toBe(1);
    expect(outline(db(-WAVE_RANGE_DB / 2))).toBeCloseTo(0.5);
    expect(outline(db(-WAVE_RANGE_DB - 6))).toBe(0);
    expect(outline(0)).toBe(0);
  });
});

describe("bandEdges", () => {
  it("splits the outline by each band's peak over its typical level", () => {
    const columns = new Float32Array(PEAK_STRIDE);
    columns.set([db(-12), 0.4, 0.2, 0.01]);
    const edges = bandEdges(columns, [0.4, 0.2, 0.01]);
    expect(edges[0]).toBeCloseTo(0.75 / 3);
    expect(edges[1]).toBeCloseTo((2 * 0.75) / 3);
    expect(edges[2]).toBeCloseTo(0.75);
  });

  it("leaves a silent column empty", () => {
    expect(Array.from(bandEdges(new Float32Array(PEAK_STRIDE), [0.4, 0.2, 0.01]))).toEqual([0, 0, 0]);
  });
});

/** Columns of `PEAK_STRIDE` floats from full-band, bass, mids and treble levels in dBFS. */
const columnsOf = (rows: readonly (readonly number[])[]): Float32Array =>
  Float32Array.from(rows.flatMap((row) => row.map(db)));

describe("bandChanges", () => {
  const source = columnsOf([
    [-6, -9, -8, -20],
    [-10, -12, -13, -24],
    [-3, -6, -5, -18],
  ]);

  it("counts a gain over the whole range as no change", () => {
    const louder = columnsOf([
      [4, 1, 2, -10],
      [0, -2, -3, -14],
      [7, 4, 5, -8],
    ]);
    for (const change of bandChanges(louder, source)) expect(change).toBeCloseTo(0);
  });

  it("reports a band's change beyond the overall gain", () => {
    const cut = columnsOf([
      [4, 1, 2, -16],
      [0, -2, -3, -20],
      [7, 4, 5, -14],
    ]);
    const changes = bandChanges(cut, source);
    for (const [band, expected] of [0, 0, -6].entries()) expect(changes[band]).toBeCloseTo(expected, 4);
  });

  it("leaves a band too quiet to compare unchanged", () => {
    const quiet = columnsOf([[-6, -9, -8, -90]]);
    expect(bandChanges(quiet, columnsOf([[-6, -9, -8, -20]]))[2]).toBe(0);
  });
});

describe("changeShade", () => {
  it("keeps a small change grey and saturates a large one", () => {
    expect(changeShade(0)).toBe(CHANGE_STEPS);
    expect(changeShade(CHANGE_DEAD_DB * 0.9)).toBe(CHANGE_STEPS);
    expect(changeShade(-CHANGE_DEAD_DB * 0.9)).toBe(CHANGE_STEPS);
    expect(changeShade(CHANGE_FULL_DB)).toBe(2 * CHANGE_STEPS);
    expect(changeShade(-3 * CHANGE_FULL_DB)).toBe(0);
    expect(changeShade((CHANGE_DEAD_DB + CHANGE_FULL_DB) / 2)).toBe(CHANGE_STEPS + CHANGE_STEPS / 2);
  });
});

describe("changeRamp", () => {
  it("runs from the quieter colour through the grey to the louder colour", () => {
    const ramp = changeRamp("#0000ff", "#808080", "#ff0000");
    expect(ramp).toHaveLength(2 * CHANGE_STEPS + 1);
    expect([ramp[0], ramp[CHANGE_STEPS], ramp[2 * CHANGE_STEPS]]).toEqual(["#0000ff", "#808080", "#ff0000"]);
    expect(ramp[CHANGE_STEPS + CHANGE_STEPS / 2]).toBe(mixHex("#808080", "#ff0000", 0.5));
  });
});

describe("mixHex", () => {
  it("mixes each channel", () => {
    expect(mixHex("#000000", "#ff8040", 0.5)).toBe("#804020");
  });
});
