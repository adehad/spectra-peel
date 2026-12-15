import { describe, expect, it } from "vitest";
import {
  PEAKS_BASE,
  PEAKS_VERSION,
  PEAK_STRIDE,
  PeaksBuilder,
  deserializePeaks,
  peaksForRange,
  serializePeaks,
} from "./peaks";

const RATE = 48_000;

const tone = (hz: number, seconds: number, amp = 0.5): Float32Array =>
  Float32Array.from({ length: seconds * RATE }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / RATE));

/** Band peaks of the second half of the file, past the filters' settling. */
function settled(samples: Float32Array): number[] {
  const b = new PeaksBuilder(RATE);
  b.push([samples, samples]);
  const p = b.finish();
  return Array.from(peaksForRange(p, samples.length / 2, samples.length, 1));
}

describe("PeaksBuilder", () => {
  it("puts a tone in its own band and keeps the full-band peak", () => {
    for (const [hz, band] of [
      [80, 1],
      [1000, 2],
      [10_000, 3],
    ] as const) {
      const peak = settled(tone(hz, 1));
      expect(peak[0]).toBeCloseTo(0.5, 2);
      expect(peak[band]).toBeGreaterThan(0.45);
      for (const other of [1, 2, 3].filter((b) => b !== band)) expect(peak[other]).toBeLessThan(0.05);
    }
  });

  it("takes the louder channel and builds levels that halve until one block is left", () => {
    const b = new PeaksBuilder(RATE);
    const quiet = new Float32Array(PEAKS_BASE * 10 + 3);
    const loud = quiet.slice();
    loud[PEAKS_BASE * 3 + 7] = -0.9;
    b.push([quiet.subarray(0, 100), loud.subarray(0, 100)]);
    b.push([quiet.subarray(100), loud.subarray(100)]);
    const p = b.finish();
    expect(p.totalSamples).toBe(PEAKS_BASE * 10 + 3);
    expect(p.levels.map((l) => l.length / PEAK_STRIDE)).toEqual([11, 6, 3, 2, 1]);
    expect(p.levels[0]?.[3 * PEAK_STRIDE]).toBeCloseTo(0.9);
    expect(p.levels.at(-1)?.[0]).toBeCloseTo(0.9);
  });

  it("gives each band's typical level over the file, so a quiet band can be weighted up", () => {
    const treble = tone(8000, 4, 0.01);
    const mix = tone(80, 4, 0.4).map((v, i) => v + (treble[i] ?? 0));
    const b = new PeaksBuilder(RATE);
    b.push([mix]);
    const [low, , high] = b.finish().typical;
    expect(low).toBeCloseTo(0.4, 1);
    expect(high).toBeCloseTo(0.01, 2);
  });
});

describe("peaksForRange", () => {
  it("takes the max of every value over the blocks each column covers", () => {
    const b = new PeaksBuilder(RATE);
    const samples = new Float32Array(PEAKS_BASE * 8);
    samples[PEAKS_BASE * 5] = 0.7;
    b.push([samples]);
    const cols = peaksForRange(b.finish(), 0, samples.length, 2);
    expect(cols[0]).toBe(0);
    expect(cols[PEAK_STRIDE]).toBeCloseTo(0.7);
  });
});

describe("serializePeaks", () => {
  it("round-trips, and refuses another format version", () => {
    const b = new PeaksBuilder(RATE);
    b.push([tone(440, 1)]);
    const p = b.finish();
    const buf = serializePeaks(p);
    const back = deserializePeaks(buf);
    expect(back.totalSamples).toBe(p.totalSamples);
    expect(back.typical).toEqual(p.typical);
    expect(back.levels).toEqual(p.levels);
    new Float64Array(buf, 0, 1)[0] = PEAKS_VERSION - 1;
    expect(() => deserializePeaks(buf)).toThrow(/format/);
  });
});
