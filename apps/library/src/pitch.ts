import { FFT } from "@spectra-peel/engine";

export const PITCH_RATE = 16_000;
export const PITCH_HOP = 160;
const FFT_SIZE = 2048;
export const MIN_HZ = 80;
export const MAX_HZ = 1100;
export const BIN_CENTS = 10;
export const hzToCents = (hz: number): number => 1200 * Math.log2(hz / MIN_HZ);
export const centsToHz = (cents: number): number => MIN_HZ * 2 ** (cents / 1200);

export const SALIENCE_BINS = Math.ceil((1200 * Math.log2(MAX_HZ / MIN_HZ)) / BIN_CENTS) + 1;
/** The salience bin of MAX_HZ; f0 candidates above it get no votes. */
const MAX_BIN = hzToCents(MAX_HZ) / BIN_CENTS;
const HARMONICS = 8;
const HARMONIC_DECAY = 0.8;
/** Spectral peaks more than 40 dB under the frame's largest are ignored. */
const PEAK_FLOOR = 10 ** (-40 / 20);
/** Each harmonic votes over ±50 cents with a cosine-squared weight. */
const SPREAD_BINS = 5;
const VOICING_RATIO = 0.2;
const MAX_STEP_CENTS = 80;
/** 150 ms at the 10 ms hop. */
export const MIN_CONTOUR_FRAMES = 15;

export interface PitchTrack {
  /** Predominant pitch per 10 ms frame, in cents above MIN_HZ; NaN where unvoiced. */
  cents: Float32Array;
  salience: Float32Array;
  /** Contour id of each voiced frame; -1 where unvoiced. */
  contour: Int32Array;
}

const HANN = Float64Array.from(
  { length: FFT_SIZE },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE),
);

/** Salience bins between the fundamental and harmonic h, indexed by h. */
const HARMONIC_SHIFT = Float64Array.from({ length: HARMONICS + 1 }, (_, h) =>
  h === 0 ? 0 : (1200 * Math.log2(h)) / BIN_CENTS,
);
const HARMONIC_WEIGHT = Float64Array.from({ length: HARMONICS + 1 }, (_, h) => HARMONIC_DECAY ** (h - 1));

/**
 * The vote kernel, tabulated at 1/KERNEL_STEPS of a bin: row q holds the weights of bins floor(c) - SPREAD_BINS
 * through floor(c) + SPREAD_BINS + 1 for a centre c whose fractional part is q / KERNEL_STEPS.
 */
const KERNEL_STEPS = 128;
const KERNEL_WIDTH = 2 * SPREAD_BINS + 2;
const KERNEL = new Float64Array((KERNEL_STEPS + 1) * KERNEL_WIDTH);
for (let q = 0; q <= KERNEL_STEPS; q++) {
  for (let j = 0; j < KERNEL_WIDTH; j++) {
    const offset = j - SPREAD_BINS - q / KERNEL_STEPS;
    if (Math.abs(offset) > SPREAD_BINS) continue;
    KERNEL[q * KERNEL_WIDTH + j] = Math.cos((Math.PI / 2) * (offset / (SPREAD_BINS + 1))) ** 2;
  }
}

/**
 * Melodia-style harmonic summation over one frame's magnitude spectrum (bins 0 to N/2 - 1 of an N-point FFT
 * at `rate`): every spectral peak, refined by parabolic interpolation on log magnitude, votes for the f0
 * candidates it could be a harmonic of, with weight 0.8^(h-1). Votes are added into `out`.
 */
export function addSalience(mag: Float64Array, rate: number, out: Float64Array): void {
  const half = mag.length;
  const binHz = rate / (2 * half);
  let top = 0;
  for (let k = 1; k < half; k++) top = Math.max(top, mag[k] ?? 0);
  if (top === 0) return;
  const floor = top * PEAK_FLOOR;
  for (let k = 1; k < half - 1; k++) {
    const m = mag[k] ?? 0;
    if (m < floor) continue;
    const left = mag[k - 1] ?? 0;
    const right = mag[k + 1] ?? 0;
    if (m <= left || m < right) continue;
    const a = Math.log(left + 1e-12);
    const b = Math.log(m + 1e-12);
    const c = Math.log(right + 1e-12);
    const denom = a - 2 * b + c;
    const p = denom === 0 ? 0 : (0.5 * (a - c)) / denom;
    const hz = (k + p) * binHz;
    if (hz < MIN_HZ) continue;
    const amplitude = Math.exp(b - 0.25 * (a - c) * p);
    const peakBin = hzToCents(hz) / BIN_CENTS;
    for (let h = 1; h <= HARMONICS; h++) {
      const centre = peakBin - (HARMONIC_SHIFT[h] ?? 0);
      if (centre < 0) break;
      if (centre > MAX_BIN) continue;
      const weight = amplitude * (HARMONIC_WEIGHT[h] ?? 0);
      const base = Math.floor(centre);
      const row = Math.round((centre - base) * KERNEL_STEPS) * KERNEL_WIDTH;
      const first = base - SPREAD_BINS;
      const from = Math.max(0, -first);
      const to = Math.min(KERNEL_WIDTH, out.length - first);
      for (let j = from; j < to; j++) {
        const bin = first + j;
        out[bin] = (out[bin] ?? 0) + weight * (KERNEL[row + j] ?? 0);
      }
    }
  }
}

/**
 * The predominant pitch per 10 ms frame of a 16 kHz signal pushed in chunks of any size: the top salience
 * bin, kept where it clears the voicing threshold and its contour lasts 150 ms. The threshold is relative to
 * the whole signal, so voicing and contours are decided in `finish`.
 */
export class PitchTracker {
  private readonly fft = new FFT(FFT_SIZE);
  private readonly re = new Float64Array(FFT_SIZE);
  private readonly im = new Float64Array(FFT_SIZE);
  private readonly magA = new Float64Array(FFT_SIZE / 2);
  private readonly magB = new Float64Array(FFT_SIZE / 2);
  private readonly sal = new Float64Array(SALIENCE_BINS);
  /** Unconsumed input; `pending[0]` is the first sample of frame `frames`. */
  private pending = new Float32Array(2 * FFT_SIZE);
  private pendingLength = 0;
  private frames = 0;
  private cents = new Float32Array(1024);
  private salience = new Float32Array(1024);

  push(chunk: Float32Array): void {
    if (this.pendingLength + chunk.length > this.pending.length) {
      const grown = new Float32Array(Math.max(2 * this.pending.length, this.pendingLength + chunk.length));
      grown.set(this.pending.subarray(0, this.pendingLength));
      this.pending = grown;
    }
    this.pending.set(chunk, this.pendingLength);
    this.pendingLength += chunk.length;
    let at = 0;
    while (at + PITCH_HOP + FFT_SIZE <= this.pendingLength) {
      this.analyse(at, true);
      at += 2 * PITCH_HOP;
    }
    this.pending.copyWithin(0, at, this.pendingLength);
    this.pendingLength -= at;
  }

  finish(): PitchTrack {
    if (this.pendingLength >= FFT_SIZE) this.analyse(0, false);
    this.pendingLength = 0;
    const frames = this.frames;
    const cents = this.cents.slice(0, frames);
    const salience = this.salience.slice(0, frames);
    const sorted = salience.filter((s) => s > 0).toSorted();
    const threshold = VOICING_RATIO * (sorted[Math.floor(0.9 * (sorted.length - 1))] ?? 0);
    for (let f = 0; f < frames; f++) if ((salience[f] ?? 0) < threshold) cents[f] = Number.NaN;

    const contour = new Int32Array(frames).fill(-1);
    let next = 0;
    let start = -1;
    const close = (end: number): void => {
      if (start < 0) return;
      if (end - start < MIN_CONTOUR_FRAMES) cents.fill(Number.NaN, start, end);
      else contour.fill(next++, start, end);
      start = -1;
    };
    for (let f = 0; f < frames; f++) {
      const c = cents[f] ?? Number.NaN;
      if (Number.isNaN(c)) {
        close(f);
        continue;
      }
      if (start >= 0 && Math.abs(c - (cents[f - 1] ?? Number.NaN)) > MAX_STEP_CENTS) close(f);
      if (start < 0) start = f;
    }
    close(frames);
    return { cents, salience, contour };
  }

  /**
   * Analyses the frame starting at `pending[at]` and, when `pair`, the next one too: the first frame goes in
   * the real part of one complex FFT and the second in the imaginary part.
   */
  private analyse(at: number, pair: boolean): void {
    const { re, im, magA, magB, pending } = this;
    let energyA = 0;
    let energyB = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const w = HANN[i] ?? 0;
      const x = (pending[at + i] ?? 0) * w;
      const y = pair ? (pending[at + PITCH_HOP + i] ?? 0) * w : 0;
      re[i] = x;
      im[i] = y;
      energyA += x * x;
      energyB += y * y;
    }
    this.fft.transform(re, im);
    for (let k = 0; k < FFT_SIZE / 2; k++) {
      const mirror = (FFT_SIZE - k) % FFT_SIZE;
      const zr = re[k] ?? 0;
      const zi = im[k] ?? 0;
      const mr = re[mirror] ?? 0;
      const mi = im[mirror] ?? 0;
      magA[k] = 0.5 * Math.sqrt((zr + mr) ** 2 + (zi - mi) ** 2);
      magB[k] = 0.5 * Math.sqrt((zi + mi) ** 2 + (zr - mr) ** 2);
    }
    this.pick(energyA > 0 ? magA : undefined);
    if (pair) this.pick(energyB > 0 ? magB : undefined);
  }

  /** Records the next frame's top salience bin; a frame with no spectrum stays unvoiced. */
  private pick(mag: Float64Array | undefined): void {
    const f = this.frames++;
    if (f >= this.cents.length) {
      const cents = new Float32Array(2 * this.cents.length);
      cents.set(this.cents);
      this.cents = cents;
      const salience = new Float32Array(2 * this.salience.length);
      salience.set(this.salience);
      this.salience = salience;
    }
    this.cents[f] = Number.NaN;
    if (mag === undefined) return;
    const sal = this.sal;
    sal.fill(0);
    addSalience(mag, PITCH_RATE, sal);
    let best = 0;
    for (let b = 1; b < SALIENCE_BINS; b++) if ((sal[b] ?? 0) > (sal[best] ?? 0)) best = b;
    const s = sal[best] ?? 0;
    if (s === 0) return;
    const l = sal[best - 1] ?? s;
    const r = sal[best + 1] ?? s;
    const denom = l - 2 * s + r;
    const p = denom === 0 ? 0 : (0.5 * (l - r)) / denom;
    this.cents[f] = (best + p) * BIN_CENTS;
    this.salience[f] = s;
  }
}

/** `PitchTracker` over a whole signal. */
export function pitchTrack(pcm16k: Float32Array): PitchTrack {
  const tracker = new PitchTracker();
  tracker.push(pcm16k);
  return tracker.finish();
}
