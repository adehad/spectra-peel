import { createHash } from "node:crypto";
import { FFT, Resampler } from "@spectra-peel/engine";
import { appliedEdits, effectiveTrim } from "./envelope";
import { PCM_RATE, streamPcm, type Trim } from "./ffmpeg";
import { setFlag, type Analysis, type Track } from "./manifest";

/** Raise this when a measurement or a threshold changes, so every stored detection is redone. */
export const TAPE_DETECTOR_VERSION = 2;

const FRAME = 4096;
const BIN_HZ = PCM_RATE / FRAME;
const HUM_RATE = 8000;
const HUM_FRAME = 16_384;
const HUM_BIN_HZ = HUM_RATE / HUM_FRAME;
const HUM_HARMONICS = 8;
/** How far a mains line may sit from its nominal frequency. */
const HUM_SEARCH_HZ = 0.6;
/** The neighbourhood a line is compared with, clear of its window's main lobe. */
const HUM_NEAR_HZ: readonly [number, number] = [2.5, 8];
/** A line this far above its neighbourhood counts as present in a frame. */
const HUM_LINE_DB = 10;
/** Frames quieter than this mean square are digital silence and are not measured. */
const SILENCE_POWER = 1e-10;

const REF_BAND: readonly [number, number] = [500, 2000];
const HISS_BAND: readonly [number, number] = [5000, 12_000];
const TILT_LOW: readonly [number, number] = [5000, 7000];
const TILT_HIGH: readonly [number, number] = [9000, 12_000];
const LOW_BAND: readonly [number, number] = [100, 500];
const HIGH_BAND: readonly [number, number] = [6000, 12_000];
const QUIET_PERCENTILE = 0.1;
const LOUD_PERCENTILE = 0.9;
/**
 * Clipped tops sit at full scale, but lossy decoding ripples them across about 0.95 to 1.1, so these count
 * samples at or above a level rather than samples equal to their neighbours.
 */
const CLIP_NEAR_LEVEL = 0.99;
const FLAT_LEVEL = 0.999;
/** Consecutive samples at or above `FLAT_LEVEL` that make a flat top; a peak of a dense mix rarely holds three. */
const FLAT_RUN_MIN = 3;

export interface HissMeasure {
  /** Quiet-frame density of the hiss band over the median density of the programme band, in dB. */
  floorDb: number;
  /** The same on the mid channel, (L + R) / 2, which a mono fold leaves. */
  midFloorDb: number;
  /** Loud-frame minus quiet-frame level of the hiss band, in dB; steady noise keeps it small. */
  spreadDb: number;
  /** Quiet-frame density of 9 to 12 kHz over that of 5 to 7 kHz, in dB; white hiss keeps it near 0. */
  tiltDb: number;
  /** Quiet-frame density of the hiss band as the level of white noise with that density, in dBFS. */
  levelDbfs: number;
}

export interface HumLine {
  harmonic: number;
  /** Mean measured frequency over the frames where the line is present. */
  hz: number;
  /** Median over all frames of the line's level above its neighbourhood, in dB. */
  prominenceDb: number;
  /** Fraction of frames where the line is present. */
  persistence: number;
}

export interface HumMeasure {
  /** The mains family whose lines are present most. */
  mainsHz: 50 | 60;
  lines: HumLine[];
}

export interface MonoMeasure {
  /** Coherence of left and right over `LOW_BAND`, from 0 for unrelated channels to 1 for one signal. */
  lowCoherence: number;
  /** The same over `HIGH_BAND`; null when that band is empty, as under a low-pass. */
  highCoherence: number | null;
  /**
   * Loud-frame minus quiet-frame level of the side channel, (L - R) / 2, over `HIGH_BAND`, in dB. A fold
   * removes the side channel, and steady noise keeps this small where treble that follows the programme does not.
   */
  sideSpreadDb: number;
}

export interface ClipMeasure {
  /** Highest sample on either channel, in dBFS; a lossy decode of a clipped master overshoots 0. */
  peakDbfs: number;
  /** Fraction of samples, both channels, at or above `CLIP_NEAR_LEVEL`. */
  nearFullShare: number;
  /** Runs of at least `FLAT_RUN_MIN` consecutive samples on one channel at or above `FLAT_LEVEL`. */
  flatRuns: number;
  /** Seconds holding at least one flat run. */
  flatSeconds: number;
}

export interface TapeMeasures {
  /** Audio measured, digital silence included. */
  seconds: number;
  hiss: HissMeasure;
  hum: HumMeasure;
  mono: MonoMeasure;
  clip: ClipMeasure;
}

const hann = (n: number): Float64Array =>
  Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));

const binRange = ([lo, hi]: readonly [number, number], binHz: number): [number, number] => [
  Math.ceil(lo / binHz),
  Math.floor(hi / binHz),
];

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return -Infinity;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? -Infinity;
}

function median(values: Float64Array): number {
  const sorted = values.toSorted();
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const db = (power: number): number => 10 * Math.log10(Math.max(power, 1e-30));
const round = (x: number, places: number): number => Math.round(x * 10 ** places) / 10 ** places;

/** Per-bin sums for the coherence of left and right over one band. */
class Coherence {
  private readonly from: number;
  private readonly xx: Float64Array;
  private readonly yy: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;

  constructor([from, to]: [number, number]) {
    this.from = from;
    const n = to - from + 1;
    this.xx = new Float64Array(n);
    this.yy = new Float64Array(n);
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
  }

  add(k: number, lr: number, li: number, rr: number, ri: number): void {
    const i = k - this.from;
    if (i < 0 || i >= this.xx.length) return;
    this.xx[i] = (this.xx[i] ?? 0) + lr * lr + li * li;
    this.yy[i] = (this.yy[i] ?? 0) + rr * rr + ri * ri;
    this.re[i] = (this.re[i] ?? 0) + lr * rr + li * ri;
    this.im[i] = (this.im[i] ?? 0) + li * rr - lr * ri;
  }

  /**
   * Power-weighted over the band, so the bins that carry the programme count most and an empty band is null.
   * Each bin's cross-spectrum counts by magnitude, so a small delay between the channels does not lower it.
   */
  mean(): number | null {
    let cross = 0;
    let auto = 0;
    for (let i = 0; i < this.xx.length; i++) {
      cross += Math.hypot(this.re[i] ?? 0, this.im[i] ?? 0);
      auto += Math.sqrt((this.xx[i] ?? 0) * (this.yy[i] ?? 0));
    }
    return auto < 1e-12 ? null : (cross / auto) ** 2;
  }
}

/** Counts hard-clipped samples and flat tops, one channel pair at a time. */
class ClipCounter {
  private samples = 0;
  private peak = 0;
  private near = 0;
  private runs = 0;
  private readonly runLength = [0, 0];
  private seconds = 0;
  private second = -1;

  push(left: Float32Array, right: Float32Array): void {
    for (let i = 0; i < left.length; i++) {
      const second = Math.floor(this.samples++ / PCM_RATE);
      this.sample(0, Math.abs(left[i] ?? 0), second);
      this.sample(1, Math.abs(right[i] ?? 0), second);
    }
  }

  private sample(channel: number, x: number, second: number): void {
    if (x > this.peak) this.peak = x;
    if (x >= CLIP_NEAR_LEVEL) this.near++;
    if (x < FLAT_LEVEL) {
      this.runLength[channel] = 0;
      return;
    }
    const length = (this.runLength[channel] ?? 0) + 1;
    this.runLength[channel] = length;
    if (length !== FLAT_RUN_MIN) return;
    this.runs++;
    if (second !== this.second) {
      this.second = second;
      this.seconds++;
    }
  }

  finish(): ClipMeasure {
    return {
      peakDbfs: round(20 * Math.log10(Math.max(this.peak, 1e-10)), 2),
      nearFullShare: this.samples === 0 ? 0 : round(this.near / (2 * this.samples), 6),
      flatRuns: this.runs,
      flatSeconds: this.seconds,
    };
  }
}

interface LineCounts {
  present: number;
  hzSum: number;
  prominences: number[];
}

/**
 * Measures what makes an old transfer sound damaged, from 48 kHz stereo blocks: broadband hiss, steady mains
 * hum lines, a mono programme under hiss that differs per channel, and hard clipping.
 */
export class TapeMeter {
  private readonly window = hann(FRAME);
  private readonly windowPower: number;
  private readonly fft = new FFT(FRAME);
  private readonly left = new Float64Array(FRAME);
  private readonly right = new Float64Array(FRAME);
  private fill = 0;
  private samples = 0;
  private readonly clip = new ClipCounter();
  private readonly hissDb: number[] = [];
  private readonly midHissDb: number[] = [];
  private readonly tiltLowDb: number[] = [];
  private readonly tiltHighDb: number[] = [];
  private readonly refDb: number[] = [];
  private readonly sideHighDb: number[] = [];
  private readonly low = new Coherence(binRange(LOW_BAND, BIN_HZ));
  private readonly high = new Coherence(binRange(HIGH_BAND, BIN_HZ));
  private readonly ref = binRange(REF_BAND, BIN_HZ);
  private readonly hiss = binRange(HISS_BAND, BIN_HZ);
  private readonly highBins = binRange(HIGH_BAND, BIN_HZ);
  private readonly tiltLow = binRange(TILT_LOW, BIN_HZ);
  private readonly tiltHigh = binRange(TILT_HIGH, BIN_HZ);

  private readonly humResampler = new Resampler(PCM_RATE, HUM_RATE);
  private readonly humWindow = hann(HUM_FRAME);
  private readonly humFft = new FFT(HUM_FRAME);
  private readonly humBuffer = new Float64Array(HUM_FRAME);
  private humFill = 0;
  private humFrames = 0;
  private readonly lines = new Map<number, LineCounts[]>(
    [50, 60].map((f0) => [
      f0,
      Array.from({ length: HUM_HARMONICS }, () => ({ present: 0, hzSum: 0, prominences: [] })),
    ]),
  );

  constructor() {
    this.windowPower = this.window.reduce((sum, w) => sum + w * w, 0);
  }

  push(planes: readonly Float32Array[]): void {
    const left = planes[0];
    if (left === undefined) return;
    const right = planes[1] ?? left;
    this.samples += left.length;
    this.clip.push(left, right);
    const mid = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++) {
      const l = left[i] ?? 0;
      const r = right[i] ?? 0;
      mid[i] = (l + r) / 2;
      this.left[this.fill] = l;
      this.right[this.fill] = r;
      this.fill++;
      if (this.fill === FRAME) {
        this.spectralFrame();
        this.fill = 0;
      }
    }
    this.pushHum(this.humResampler.push(mid));
  }

  finish(): TapeMeasures {
    this.pushHum(this.humResampler.finish());
    const quietHiss = percentile(this.hissDb, QUIET_PERCENTILE);
    const programme = percentile(this.refDb, 0.5);
    return {
      seconds: round(this.samples / PCM_RATE, 1),
      hiss: {
        floorDb: round(quietHiss - programme, 1),
        midFloorDb: round(percentile(this.midHissDb, QUIET_PERCENTILE) - programme, 1),
        spreadDb: round(percentile(this.hissDb, LOUD_PERCENTILE) - quietHiss, 1),
        tiltDb: round(
          percentile(this.tiltHighDb, QUIET_PERCENTILE) - percentile(this.tiltLowDb, QUIET_PERCENTILE),
          1,
        ),
        levelDbfs: round(quietHiss, 1),
      },
      hum: this.humResult(),
      mono: {
        lowCoherence: round(this.low.mean() ?? 1, 4),
        highCoherence: ((c) => (c === null ? null : round(c, 4)))(this.high.mean()),
        sideSpreadDb: round(
          percentile(this.sideHighDb, LOUD_PERCENTILE) - percentile(this.sideHighDb, QUIET_PERCENTILE),
          1,
        ),
      },
      clip: this.clip.finish(),
    };
  }

  private spectralFrame(): void {
    let power = 0;
    const re = new Float64Array(FRAME);
    const im = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) {
      const l = this.left[i] ?? 0;
      const r = this.right[i] ?? 0;
      power += (l * l + r * r) / 2;
      const w = this.window[i] ?? 0;
      re[i] = l * w;
      im[i] = r * w;
    }
    if (power / FRAME < SILENCE_POWER) return;
    // One complex transform of left + i·right gives both spectra by conjugate symmetry.
    this.fft.transform(re, im);
    let refSum = 0;
    let hissSum = 0;
    let midSum = 0;
    let tiltLowSum = 0;
    let tiltHighSum = 0;
    let sideHighSum = 0;
    const last = Math.max(this.hiss[1], this.highBins[1]);
    for (let k = 1; k <= last; k++) {
      const n = FRAME - k;
      const zr = re[k] ?? 0;
      const zi = im[k] ?? 0;
      const cr = re[n] ?? 0;
      const ci = im[n] ?? 0;
      const lr = (zr + cr) / 2;
      const li = (zi - ci) / 2;
      const rr = (zi + ci) / 2;
      const ri = (cr - zr) / 2;
      const sides = (lr * lr + li * li + rr * rr + ri * ri) / 2;
      if (k >= this.ref[0] && k <= this.ref[1]) refSum += sides;
      if (k >= this.tiltLow[0] && k <= this.tiltLow[1]) tiltLowSum += sides;
      if (k >= this.tiltHigh[0] && k <= this.tiltHigh[1]) tiltHighSum += sides;
      if (k >= this.hiss[0] && k <= this.hiss[1]) {
        hissSum += sides;
        const mr = (lr + rr) / 2;
        const mi = (li + ri) / 2;
        midSum += mr * mr + mi * mi;
      }
      if (k >= this.highBins[0] && k <= this.highBins[1]) {
        const sr = (lr - rr) / 2;
        const si = (li - ri) / 2;
        sideHighSum += sr * sr + si * si;
      }
      this.low.add(k, lr, li, rr, ri);
      this.high.add(k, lr, li, rr, ri);
    }
    const hissBins = this.hiss[1] - this.hiss[0] + 1;
    const refBins = this.ref[1] - this.ref[0] + 1;
    this.refDb.push(db(refSum / refBins / this.windowPower));
    this.hissDb.push(db(hissSum / hissBins / this.windowPower));
    this.midHissDb.push(db(midSum / hissBins / this.windowPower));
    this.tiltLowDb.push(db(tiltLowSum / (this.tiltLow[1] - this.tiltLow[0] + 1)));
    this.sideHighDb.push(db(sideHighSum / (this.highBins[1] - this.highBins[0] + 1)));
    this.tiltHighDb.push(db(tiltHighSum / (this.tiltHigh[1] - this.tiltHigh[0] + 1)));
  }

  private pushHum(samples: Float32Array): void {
    for (const v of samples) {
      this.humBuffer[this.humFill++] = v;
      if (this.humFill === HUM_FRAME) {
        this.humFrame();
        this.humFill = 0;
      }
    }
  }

  private humFrame(): void {
    let power = 0;
    const re = new Float64Array(HUM_FRAME);
    const im = new Float64Array(HUM_FRAME);
    for (let i = 0; i < HUM_FRAME; i++) {
      const v = this.humBuffer[i] ?? 0;
      power += v * v;
      re[i] = v * (this.humWindow[i] ?? 0);
    }
    if (power / HUM_FRAME < SILENCE_POWER) return;
    this.humFft.transform(re, im);
    const spectrum = (k: number): number => (re[k] ?? 0) ** 2 + (im[k] ?? 0) ** 2;
    this.humFrames++;
    for (const [f0, counts] of this.lines) {
      for (const [h, count] of counts.entries()) {
        const f = f0 * (h + 1);
        let peak = Math.round(f / HUM_BIN_HZ);
        for (
          let k = Math.ceil((f - HUM_SEARCH_HZ) / HUM_BIN_HZ);
          k <= (f + HUM_SEARCH_HZ) / HUM_BIN_HZ;
          k++
        ) {
          if (spectrum(k) > spectrum(peak)) peak = k;
        }
        const near: number[] = [];
        for (
          let k = Math.ceil((f - HUM_NEAR_HZ[1]) / HUM_BIN_HZ);
          k <= (f + HUM_NEAR_HZ[1]) / HUM_BIN_HZ;
          k++
        ) {
          if (Math.abs(k * HUM_BIN_HZ - f) >= HUM_NEAR_HZ[0]) near.push(spectrum(k));
        }
        const prominence = db(spectrum(peak)) - db(median(Float64Array.from(near)));
        const hz = interpolatedHz(spectrum, peak);
        count.prominences.push(prominence);
        // A partial just outside the search range still leaks into it through the window's main lobe.
        if (prominence >= HUM_LINE_DB && Math.abs(hz - f) <= HUM_SEARCH_HZ) {
          count.present++;
          count.hzSum += hz;
        }
      }
    }
  }

  private humResult(): HumMeasure {
    const family = (f0: 50 | 60): HumLine[] =>
      (this.lines.get(f0) ?? []).map((count, h) => ({
        harmonic: h + 1,
        hz: round(count.present === 0 ? f0 * (h + 1) : count.hzSum / count.present, 2),
        prominenceDb: round(median(Float64Array.from(count.prominences)), 1),
        persistence: round(this.humFrames === 0 ? 0 : count.present / this.humFrames, 3),
      }));
    const fifty = family(50);
    const sixty = family(60);
    return totalPersistence(fifty) > totalPersistence(sixty)
      ? { mainsHz: 50, lines: fifty }
      : { mainsHz: 60, lines: sixty };
  }
}

const totalPersistence = (lines: readonly HumLine[]): number =>
  lines.reduce((sum, l) => sum + l.persistence, 0);

/** The peak's frequency from a parabola through the log magnitudes of it and its neighbours. */
function interpolatedHz(spectrum: (k: number) => number, k: number): number {
  const a = db(spectrum(k - 1));
  const b = db(spectrum(k));
  const c = db(spectrum(k + 1));
  const denominator = a - 2 * b + c;
  const offset = denominator === 0 ? 0 : (0.5 * (a - c)) / denominator;
  return (k + offset) * HUM_BIN_HZ;
}

/** Measures the trimmed region of `input`. */
export async function measureTape(input: string, trim: Trim): Promise<TapeMeasures> {
  const meter = new TapeMeter();
  await streamPcm(input, trim, 2, PCM_RATE, (planes) => meter.push(planes));
  return meter.finish();
}

/** Tape hiss needs a quiet-frame floor at least this high, in `HissMeasure.floorDb` terms. */
export const HISS_FLOOR_DB = -32;
/** Tape hiss is also at least this flat: ambience and cymbals fall off towards 12 kHz, white hiss does not. */
export const HISS_TILT_DB = -3;
/** Tape hiss is also at most this unsteady: a live room's noise rises and falls with the crowd. */
export const HISS_SPREAD_DB = 16;
/** Where the denoiser aims to leave the floor: about that of a clean studio recording. */
export const HISS_TARGET_DB = -48;
/** afftdn's default reduction, used when the floor only just passes `HISS_FLOOR_DB`. */
export const NR_MIN_DB = 12;
/** Beyond this afftdn audibly dulls sibilants. */
export const NR_MAX_DB = 30;
/** afftdn's gain smoothing across neighbouring bins, which turns musical noise into a steadier residue. */
export const AFFTDN_GAIN_SMOOTHING = 10;
/**
 * Smoothed gains remove about this much more hiss than the same `nr` alone, so `nr` is lowered by it to keep
 * the hiss removal and take less bubbling.
 */
export const SMOOTHING_NR_CREDIT_DB = 6;
/** A mains line must be present in at least this fraction of frames to count as steady. */
export const HUM_PERSISTENCE = 0.5;
/** Steady lines a family needs before it counts as hum; one alone is as likely a held note. */
export const HUM_MIN_LINES = 2;
/** A mono programme is at least this coherent between the channels below 500 Hz. */
export const MONO_LOW_COHERENCE = 0.99;
/** A fold pays when the 6 to 12 kHz band is at most this coherent: it cancels noise and keeps the programme. */
export const MONO_HIGH_COHERENCE = 0.5;
/** The side channel's treble is steady noise, safe to fold away, when its level moves at most this much. */
export const MONO_SIDE_SPREAD_DB = 8;

/** Hard clipping fills at least this fraction of samples at full scale; limited masters stay far below. */
export const CLIP_SHARE = 0.0025;
/** Hard clipping also leaves at least this many flat tops per second of audio, on average. */
export const CLIP_RUNS_PER_SEC = 18;

export interface CleanupPlan {
  /** Clamp the codec's ripple off the flat tops, then rebuild them with ffmpeg's adeclip. */
  declip: boolean;
  monoFold: boolean;
  /** Mains lines to notch, at their measured frequencies. */
  notchHz: number[];
  /**
   * afftdn's largest reduction, its fixed noise floor and its gain smoothing (`nr`, `nf` in dB, `gs` in bins);
   * absent when there is no tape hiss.
   */
  denoise?: { nr: number; nf: number; gs: number };
}

const AFFTDN_FLOOR_RANGE: readonly [number, number] = [-80, -20];
/** afftdn takes out white noise fully once its noise floor sits about this far above the noise's level. */
export const AFFTDN_FLOOR_OFFSET_DB = 6;

const clamp = (x: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, x));

/** The cleanup steps a track's measurements call for, with each step's parameters. */
export function cleanupPlan(m: TapeMeasures): CleanupPlan {
  const high = m.mono.highCoherence;
  const monoFold =
    m.mono.lowCoherence >= MONO_LOW_COHERENCE &&
    high !== null &&
    high <= MONO_HIGH_COHERENCE &&
    m.mono.sideSpreadDb <= MONO_SIDE_SPREAD_DB;
  const steady = m.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE);
  const plan: CleanupPlan = {
    declip:
      m.clip.nearFullShare >= CLIP_SHARE && m.seconds > 0 && m.clip.flatRuns / m.seconds >= CLIP_RUNS_PER_SEC,
    monoFold,
    notchHz: steady.length >= HUM_MIN_LINES ? steady.map((l) => l.hz) : [],
  };
  const { hiss } = m;
  if (hiss.floorDb >= HISS_FLOOR_DB && hiss.tiltDb >= HISS_TILT_DB && hiss.spreadDb <= HISS_SPREAD_DB) {
    const foldGain = monoFold ? hiss.midFloorDb - hiss.floorDb : 0;
    plan.denoise = {
      nr:
        Math.round(clamp(hiss.floorDb + foldGain - HISS_TARGET_DB, [NR_MIN_DB, NR_MAX_DB])) -
        SMOOTHING_NR_CREDIT_DB,
      nf: Math.round(clamp(hiss.levelDbfs + foldGain + AFFTDN_FLOOR_OFFSET_DB, AFFTDN_FLOOR_RANGE)),
      gs: AFFTDN_GAIN_SMOOTHING,
    };
  }
  return plan;
}

export const TAPE_FLAGS = ["clipped", "tape-hiss", "mains-hum", "mono-source"] as const;

/** The flags for the steps a plan takes, in `TAPE_FLAGS` order. */
export const tapeFlags = (plan: CleanupPlan): string[] =>
  [
    plan.declip ? "clipped" : undefined,
    plan.denoise === undefined ? undefined : "tape-hiss",
    plan.notchHz.length === 0 ? undefined : "mains-hum",
    plan.monoFold ? "mono-source" : undefined,
  ].filter((f) => f !== undefined);

/** Names the detector version, input and trim a detection was measured under. */
const detectionKey = (inputStamp: string, trim: Trim): string =>
  createHash("sha256")
    .update(JSON.stringify([TAPE_DETECTOR_VERSION, inputStamp, trim]))
    .digest("hex")
    .slice(0, 16);

/**
 * Measures the trim `analysis` and the track's edits give, unless the stored detection was taken under the
 * same detector, input and trim, and sets the tape flags from its plan. Leaves `analysis` alone, so a new
 * detector never redoes trim or loudness. Returns whether it measured.
 */
export async function detectTape(
  track: Track,
  input: string,
  analysis: Analysis,
  force = false,
): Promise<boolean> {
  const trim = effectiveTrim(analysis.trim, appliedEdits(track.edits, analysis.inputStamp).edits);
  const key = detectionKey(analysis.inputStamp, trim);
  if (!force && track.detection?.key === key) return false;
  const measures = await measureTape(input, trim);
  const plan = cleanupPlan(measures);
  track.detection = { key, measures, plan };
  const flags = tapeFlags(plan);
  for (const flag of TAPE_FLAGS) setFlag(track, flag, flags.includes(flag));
  return true;
}
