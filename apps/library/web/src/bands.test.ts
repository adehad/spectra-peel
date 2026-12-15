import { describe, expect, it } from "vitest";
import { PEAK_STRIDE } from "../../src/peaks";
import { WAVE_RANGE_DB, bandEdges, outline } from "./bands";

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
