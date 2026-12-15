/**
 * Waveform peaks with a three-band split, shared by the server, which writes them, and the client bundle,
 * which draws them. Pure: no Node imports.
 */

/** Raise when the layout or the analysis behind it changes, so every stored peaks file is computed again. */
export const PEAKS_VERSION = 2;

/** Crossovers between bass and mids, and mids and treble. */
export const BAND_EDGES_HZ = [250, 3500] as const;

/** Samples per block at the finest level. Each coarser level halves the resolution. */
export const PEAKS_BASE = 256;

/** Floats per block: the full-band peak, then the bass, mids and treble peaks, all as magnitudes 0..1. */
export const PEAK_STRIDE = 4;

/** Typical band levels are read from blocks this long, so a bass block spans at least a few cycles. */
const TYPICAL_SPAN = 4096;
const TYPICAL_PERCENTILE = 0.95;

export type BandLevels = readonly [number, number, number];

export interface Peaks {
  base: number;
  totalSamples: number;
  /** Each band's 95th-percentile block peak over the whole file. */
  typical: BandLevels;
  /** Blocks of `PEAK_STRIDE` floats, finest first; every level is the max over pairs of the one before. */
  levels: Float32Array[];
}

/** Butterworth (Q = 1/sqrt 2) biquad coefficients as [b0, b1, b2, a1, a2]. */
function butterworth(kind: "low" | "high", hz: number, rate: number): number[] {
  const w = (2 * Math.PI * hz) / rate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / Math.SQRT2;
  const a0 = 1 + alpha;
  const b1 = kind === "low" ? 1 - cos : -(1 + cos);
  const b0 = Math.abs(b1) / 2;
  return [b0 / a0, b1 / a0, b0 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
}

/** Cascaded biquads; a Linkwitz-Riley 4th-order edge is two identical Butterworth sections. */
class Chain {
  private readonly coeffs: Float64Array;
  private readonly state: Float64Array;

  constructor(sections: readonly number[][]) {
    this.coeffs = Float64Array.from(sections.flat());
    this.state = new Float64Array(sections.length * 2);
  }

  run(input: number): number {
    const c = this.coeffs;
    const z = this.state;
    let x = input;
    for (let s = 0, k = 0; k < c.length; s += 2, k += 5) {
      const y = c[k]! * x + z[s]!;
      z[s] = c[k + 1]! * x - c[k + 3]! * y + z[s + 1]!;
      z[s + 1] = c[k + 2]! * x - c[k + 4]! * y;
      x = y;
    }
    return x;
  }
}

function bandChains(rate: number): [Chain, Chain, Chain] {
  const [lowHz, highHz] = BAND_EDGES_HZ;
  const lowLp = butterworth("low", lowHz, rate);
  const lowHp = butterworth("high", lowHz, rate);
  const highLp = butterworth("low", highHz, rate);
  const highHp = butterworth("high", highHz, rate);
  return [new Chain([lowLp, lowLp]), new Chain([lowHp, lowHp, highLp, highLp]), new Chain([highHp, highHp])];
}

function percentile(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted();
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

export class PeaksBuilder {
  private readonly rate: number;
  private chains: [Chain, Chain, Chain][] = [];
  private readonly blocks: number[] = [];
  private readonly block = new Float64Array(PEAK_STRIDE);
  private fill = 0;
  private total = 0;

  constructor(rate: number) {
    this.rate = rate;
  }

  push(channels: readonly Float32Array[]): void {
    while (this.chains.length < channels.length) this.chains.push(bandChains(this.rate));
    const length = channels[0]?.length ?? 0;
    const block = this.block;
    for (let i = 0; i < length; i++) {
      for (let ch = 0; ch < channels.length; ch++) {
        const x = channels[ch]![i]!;
        block[0] = Math.max(block[0]!, Math.abs(x));
        const chains = this.chains[ch]!;
        for (let b = 0; b < 3; b++) block[b + 1] = Math.max(block[b + 1]!, Math.abs(chains[b]!.run(x)));
      }
      if (++this.fill === PEAKS_BASE) this.flush();
    }
    this.total += length;
  }

  finish(): Peaks {
    if (this.fill > 0) this.flush();
    const levels = [Float32Array.from(this.blocks)];
    for (let prev = levels[0]; prev && prev.length > PEAK_STRIDE;) {
      const count = Math.ceil(prev.length / PEAK_STRIDE / 2);
      const next = new Float32Array(count * PEAK_STRIDE);
      for (let i = 0; i < next.length; i++) {
        const at = 2 * i - (i % PEAK_STRIDE);
        next[i] = Math.max(prev[at] ?? 0, prev[at + PEAK_STRIDE] ?? 0);
      }
      levels.push(next);
      prev = next;
    }
    const level =
      levels[Math.min(levels.length - 1, Math.log2(TYPICAL_SPAN / PEAKS_BASE))] ?? new Float32Array();
    const blocks = level.length / PEAK_STRIDE;
    const typical = [1, 2, 3].map((band) =>
      percentile(
        Float32Array.from({ length: blocks }, (_, i) => level[i * PEAK_STRIDE + band] ?? 0),
        TYPICAL_PERCENTILE,
      ),
    );
    return {
      base: PEAKS_BASE,
      totalSamples: this.total,
      typical: [typical[0] ?? 0, typical[1] ?? 0, typical[2] ?? 0],
      levels,
    };
  }

  private flush(): void {
    this.blocks.push(...this.block);
    this.block.fill(0);
    this.fill = 0;
  }
}

/**
 * Block maxima for each of `columns` equal slices of [start, end) samples, from the coarsest level that still
 * has at least one block per column. Returns `PEAK_STRIDE` floats per column, laid out like the levels.
 */
export function peaksForRange(p: Peaks, start: number, end: number, columns: number): Float32Array {
  const out = new Float32Array(columns * PEAK_STRIDE);
  const perColumn = (end - start) / columns;
  let level = 0;
  while (level + 1 < p.levels.length && p.base * 2 ** (level + 1) <= perColumn) level++;
  const data = p.levels[level];
  if (!data) return out;
  const span = p.base * 2 ** level;
  const blocks = data.length / PEAK_STRIDE;
  for (let c = 0; c < columns; c++) {
    const from = Math.max(0, Math.floor((start + c * perColumn) / span));
    const to = Math.min(blocks, Math.max(from + 1, Math.ceil((start + (c + 1) * perColumn) / span)));
    for (let i = from; i < to; i++) {
      for (let k = 0; k < PEAK_STRIDE; k++) {
        const o = c * PEAK_STRIDE + k;
        out[o] = Math.max(out[o]!, data[i * PEAK_STRIDE + k] ?? 0);
      }
    }
  }
  return out;
}

/** Header floats before the level lengths: version, base, total samples, three typical levels, level count. */
const HEAD = 7;

export function serializePeaks(p: Peaks): ArrayBuffer {
  const header = HEAD + p.levels.length;
  const floats = p.levels.reduce((n, l) => n + l.length, 0);
  const buf = new ArrayBuffer(header * 8 + floats * 4);
  new Float64Array(buf, 0, header).set([
    PEAKS_VERSION,
    p.base,
    p.totalSamples,
    ...p.typical,
    p.levels.length,
    ...p.levels.map((l) => l.length),
  ]);
  let at = header * 8;
  for (const l of p.levels) {
    new Float32Array(buf, at, l.length).set(l);
    at += l.length * 4;
  }
  return buf;
}

/** The format version a serialized peaks file starts with. */
export const peaksVersion = (head: ArrayBuffer): number | undefined =>
  head.byteLength < 8 ? undefined : new Float64Array(head, 0, 1)[0];

export function deserializePeaks(buf: ArrayBuffer): Peaks {
  const version = peaksVersion(buf);
  if (version !== PEAKS_VERSION)
    throw new Error(`peaks format ${String(version)}, expected ${PEAKS_VERSION}`);
  const [, base = PEAKS_BASE, totalSamples = 0, low = 0, mid = 0, high = 0, count = 0] = new Float64Array(
    buf,
    0,
    HEAD,
  );
  const lengths = new Float64Array(buf, HEAD * 8, count);
  const levels: Float32Array[] = [];
  let at = (HEAD + count) * 8;
  for (const length of lengths) {
    levels.push(new Float32Array(buf.slice(at, at + length * 4)));
    at += length * 4;
  }
  return { base, totalSamples, typical: [low, mid, high], levels };
}
