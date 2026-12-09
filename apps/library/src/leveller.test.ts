import { LoudnessMeter } from "@spectra-peel/engine";
import { describe, expect, it } from "vitest";
import {
  BlockScanner,
  LEVELLER_BLOCK_SEC,
  LEVELLER_HOP_SEC,
  LevellerGain,
  blockLufs,
  gatedLoudness,
  levellerEnvelope,
  type BlockScan,
} from "./leveller";
import { LEVELLER_DEFAULTS } from "./manifest";
import { lcg } from "./testing/audio";

const energyOf = (lufs: number): number => 10 ** ((lufs + 0.691) / 10);
const blocksPerSec = Math.round(1 / LEVELLER_HOP_SEC);

/** Block levels for consecutive [lufs, seconds] sections. */
const sections = (...parts: [number, number][]): number[] =>
  parts.flatMap(([lufs, sec]) => Array.from({ length: sec * blocksPerSec }, () => lufs));

function scanOf(levels: readonly number[], peaksDb: ReadonlyMap<number, number> = new Map()): BlockScan {
  return {
    hopSec: LEVELLER_HOP_SEC,
    blockSec: LEVELLER_BLOCK_SEC,
    energies: Float64Array.from(levels, energyOf),
    peaksDb: Float64Array.from(levels, (_, k) => peaksDb.get(k) ?? -30),
  };
}

const unplanned = { params: LEVELLER_DEFAULTS, targetLufs: null, ceilingDbtp: -2 };
const spread = (xs: readonly number[]): number => Math.max(...xs) - Math.min(...xs);
const centre = (section: number, sec = 20): number => (section * sec + sec / 2) * blocksPerSec;

describe("levellerEnvelope", () => {
  it("brings alternating quiet and loud sections to the reference at their centres", () => {
    const levels = sections([-26, 20], [-18, 20], [-26, 20], [-18, 20]);
    const { gainsDb, referenceLufs } = levellerEnvelope(scanOf(levels), unplanned);
    const reference = blockLufs((energyOf(-26) + energyOf(-18)) / 2);
    expect(referenceLufs).toBeCloseTo(reference, 9);
    for (let s = 0; s < 4; s++) {
      const level = s % 2 === 0 ? -26 : -18;
      expect(Math.abs((gainsDb[centre(s)] ?? 0) - (reference - level))).toBeLessThan(0.5);
    }
  });

  it("leaves a steady track alone", () => {
    const { gainsDb } = levellerEnvelope(scanOf(sections([-20, 60])), unplanned);
    for (const g of gainsDb) expect(g).toBeCloseTo(0, 6);
  });

  it("leaves a steady track alone when its blocks swing", () => {
    const levels = Array.from({ length: 60 * blocksPerSec }, (_, k) => (k % 2 === 0 ? -16 : -24));
    const { gainsDb } = levellerEnvelope(scanOf(levels), unplanned);
    for (const g of gainsDb.subarray(5 * blocksPerSec, 55 * blocksPerSec))
      expect(Math.abs(g)).toBeLessThan(0.1);
  });

  it("has the gain down by a loud entry and keeps a loud tail close", () => {
    const levels = sections([-26, 20], [-18, 20], [-26, 20], [-18, 20]);
    const { gainsDb, referenceLufs } = levellerEnvelope(scanOf(levels), unplanned);
    const excess = (k: number): number => (gainsDb[k] ?? 0) - ((referenceLufs ?? 0) - (levels[k] ?? 0));
    const loudEntry = 20 * blocksPerSec;
    const loudEnd = 40 * blocksPerSec;
    for (let k = loudEntry; k < loudEntry + 3 * blocksPerSec; k++) expect(excess(k)).toBeLessThan(1.8);
    for (let k = loudEntry + blocksPerSec; k < loudEntry + 3 * blocksPerSec; k++)
      expect(excess(k)).toBeLessThan(1.1);
    for (let k = loudEnd - 3 * blocksPerSec; k < loudEnd; k++) expect(excess(k)).toBeLessThan(2.2);
  });

  it("never moves more than the range", () => {
    const { gainsDb } = levellerEnvelope(scanOf(sections([-30, 20], [-18, 20])), unplanned);
    expect(Math.max(...gainsDb)).toBeLessThanOrEqual(6 + 1e-6);
    expect(gainsDb[centre(0)]).toBeCloseTo(6, 0);
  });

  it("holds the gain through silence instead of lifting it", () => {
    const levels = sections([-26, 20], [-Infinity, 10], [-26, 20], [-18, 20]);
    const { gainsDb, referenceLufs } = levellerEnvelope(scanOf(levels), unplanned);
    const quietGain = (referenceLufs ?? 0) + 26;
    expect(Math.abs((gainsDb[25 * blocksPerSec] ?? 0) - quietGain)).toBeLessThan(0.5);
  });

  it("never boosts a block past the peak cap", () => {
    const levels = sections([-26, 20], [-18, 20], [-26, 20], [-18, 20]);
    const spike = centre(0);
    const peaks = new Map([[spike, -1]]);
    const req = { params: LEVELLER_DEFAULTS, targetLufs: -16, ceilingDbtp: -2 };
    const scan = scanOf(levels, peaks);
    const { gainsDb, referenceLufs } = levellerEnvelope(scan, req);
    const planned = -16 - (referenceLufs ?? 0);
    for (let k = 0; k < levels.length; k++) {
      const cap = Math.max(0, -2 - planned - (scan.peaksDb[k] ?? 0));
      const span = gainsDb.subarray(Math.max(0, k - 2), k + 3);
      expect(Math.max(...span)).toBeLessThanOrEqual(cap + 1e-5);
    }
    expect(gainsDb[spike]).toBeLessThanOrEqual(1e-6);
  });
});

describe("levelling a chant", () => {
  const rate = 16_000;

  /**
   * Sung syllables of 150 to 400 ms with random pitch and a level that varies by up to ±3 dB, in phrases of
   * 2 to 6 s separated by pauses. Each `sectionSec` stretch is offset by its entry in `offsetsDb`.
   */
  function chant(offsetsDb: readonly number[], sectionSec: number, seed: number): Float32Array {
    const random = lcg(seed);
    const uniform = (): number => random() + 0.5;
    const out = new Float32Array(offsetsDb.length * sectionSec * rate);
    let i = 0;
    let phase = 0;
    while (i < out.length) {
      const phraseEnd = Math.min(out.length, i + Math.round((2 + 4 * uniform()) * rate));
      while (i < phraseEnd) {
        const length = Math.round((0.15 + 0.25 * uniform()) * rate);
        const amp = 0.1 * 10 ** ((3 * (2 * uniform() - 1)) / 20);
        const step = (2 * Math.PI * (150 + 100 * uniform())) / rate;
        for (let j = 0; j < length && i < phraseEnd; j++, i++) {
          phase += step;
          let x = 0;
          for (let h = 1; h <= 6; h++) x += Math.sin(h * phase) / h;
          const offset = offsetsDb[Math.floor(i / (sectionSec * rate))] ?? 0;
          out[i] = amp * Math.sqrt(Math.sin((Math.PI * j) / length)) * x * 10 ** (offset / 20);
        }
        i += Math.round((0.03 + 0.1 * uniform()) * rate);
      }
      i += Math.round((0.3 + uniform()) * rate);
    }
    return out;
  }

  const loudness = (x: Float32Array, fromSec: number, toSec: number): number => {
    const meter = new LoudnessMeter(rate, 1);
    meter.push([x.subarray(Math.round(fromSec * rate), Math.round(toSec * rate))]);
    return meter.result().integrated;
  };
  /** Over the middle 10 s of a 20 s section, where smoothing has settled after the turns. */
  const middle = (x: Float32Array, section: number): number =>
    loudness(x, section * 20 + 5, section * 20 + 15);

  function levelled(offsetsDb: readonly number[], seed: number) {
    const input = chant(offsetsDb, 20, seed);
    const scanner = new BlockScanner(rate, 1);
    scanner.push([input]);
    const { gainsDb } = levellerEnvelope(scanner.finish(), unplanned);
    const output = Float32Array.from(input);
    new LevellerGain(gainsDb, rate).apply([output], 0);
    /** Gain the leveller added over a span, less what it added over the section's middle. */
    const lift = (fromSec: number, toSec: number, section: number): number =>
      loudness(output, fromSec, toSec) -
      loudness(input, fromSec, toSec) -
      (middle(output, section) - middle(input, section));
    return { input, output, gainsDb, lift };
  }

  const seeds = [1, 2, 3, 4, 5, 6];
  const spreads = new Map<number, number>();

  it.each(seeds)("brings sections 7 dB apart close together (seed %i)", (seed) => {
    const { input, output } = levelled([-7, 0, -7, 0], seed);
    const indices = [0, 1, 2, 3];
    expect(spread(indices.map((s) => middle(input, s)))).toBeGreaterThan(6.5);
    const after = spread(indices.map((s) => middle(output, s)));
    spreads.set(seed, after);
    expect(after).toBeLessThan(1.25);
  });

  it("brings sections 7 dB apart within 0.8 LU on average", () => {
    expect(spreads.size).toBe(seeds.length);
    expect([...spreads.values()].reduce((a, b) => a + b, 0) / spreads.size).toBeLessThan(0.8);
  });

  it.each([1, 2, 3])("lifts a loud entry and tail little above the section (seed %i)", (seed) => {
    const { lift } = levelled([-8, 0, -8, 0, -8, 0], seed);
    for (const s of [1, 3, 5]) expect(lift(s * 20, s * 20 + 1.5, s)).toBeLessThan(3);
    for (const s of [1, 3]) expect(lift(s * 20 + 18.5, s * 20 + 20, s)).toBeLessThan(2);
  });

  it.each([1, 2, 3])("does not pump on a steady chant (seed %i)", (seed) => {
    const { gainsDb } = levelled([0, 0, 0, 0, 0, 0], seed);
    for (let k = 1; k < gainsDb.length; k++)
      expect(Math.abs((gainsDb[k] ?? 0) - (gainsDb[k - 1] ?? 0))).toBeLessThan(0.15);
  });
});

describe("gatedLoudness", () => {
  it("is null for silence", () => {
    expect(gatedLoudness(new Float64Array(10))).toBeNull();
  });
});

describe("LevellerGain", () => {
  it("applies the interpolated gain to every sample, in any chunking", () => {
    const rate = 1000;
    const gain = new LevellerGain(Float32Array.from([2, -4, 0, 5.5, 5.5, -1]), rate);
    const frames = 1200;
    const planes = [new Float32Array(frames).fill(1), new Float32Array(frames).fill(-0.5)];
    for (let at = 0, size = 1; at < frames; at += size, size = (size * 7) % 173) {
      gain.apply(
        planes.map((p) => p.subarray(at, Math.min(frames, at + size))),
        at,
      );
    }
    for (let i = 0; i < frames; i++) {
      const g = 10 ** (gain.gainDbAt(i / rate) / 20);
      expect(planes[0]?.[i]).toBeCloseTo(g, 5);
      expect(planes[1]?.[i]).toBeCloseTo(-0.5 * g, 5);
    }
  });

  it("interpolates in dB between block centres and holds at the ends", () => {
    const gain = new LevellerGain(Float32Array.from([0, 6]), 1000);
    expect(gain.gainDbAt(0)).toBe(0);
    expect(gain.gainDbAt(0.2)).toBe(0);
    expect(gain.gainDbAt(0.25)).toBeCloseTo(3, 6);
    expect(gain.gainDbAt(0.3)).toBeCloseTo(6, 6);
    expect(gain.gainDbAt(5)).toBeCloseTo(6, 6);
    const planes = [new Float32Array(10).fill(1)];
    gain.apply(planes, 250);
    expect(planes[0]?.[0]).toBeCloseTo(10 ** (3 / 20), 5);
  });
});

describe("BlockScanner", () => {
  it("measures each block as the loudness meter measures the same signal", () => {
    const rate = 48_000;
    const tone = Float32Array.from(
      { length: 2 * rate },
      (_, i) => 0.1 * Math.sin((2 * Math.PI * 1000 * i) / rate),
    );
    const scanner = new BlockScanner(rate, 2);
    scanner.push([tone, tone]);
    const scan = scanner.finish();
    expect(scan.energies.length).toBe(20 - 4 + 1);
    const meter = new LoudnessMeter(rate, 2);
    meter.push([tone, tone]);
    const { integrated, truePeak } = meter.result();
    for (const e of scan.energies) expect(blockLufs(e)).toBeCloseTo(integrated, 1);
    for (const p of scan.peaksDb) expect(p).toBeCloseTo(truePeak, 1);
  });
});
