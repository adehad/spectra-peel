import { MAQAM_FAMILIES, type MaqamFamily, type TonicCandidate, type TonicSource } from "./manifest";
import { BIN_CENTS, MAX_HZ, MIN_HZ, type PitchTrack } from "./pitch";

export const MAQAM_VERSION = 1;
export const HIST_BINS = 1200 / BIN_CENTS;
const HIST_SIGMA_CENTS = 15;
const DEGREE_SIGMA_CENTS = 25;
const DRONE_SHARE = 0.4;
const DRONE_SPREAD_CENTS = 10;
/** 0.5 s at the 10 ms hop. */
const FINAL_MIN_FRAMES = 50;
const HISTOGRAM_TONICS = 3;
const UNFOLD_REACH_CENTS = 50;
const PRIOR_BONUS = 0.05;
const SOFTMAX_TEMPERATURE = 0.02;
const OCTAVES = Math.ceil(Math.log2(MAX_HZ / MIN_HZ));

export interface TemplateDegree {
  /** Above the tonic. */
  cents: number;
  weight: number;
}

export type Templates = Record<MaqamFamily, TemplateDegree[]>;

function degreeWeight(cents: number, inLower: boolean): number {
  if (cents === 0) return 1.5;
  return inLower || cents === 500 || cents === 700 ? 1 : 0.5;
}

function degrees(lower: readonly number[], upper: readonly number[]): TemplateDegree[] {
  return [
    ...lower.map((cents) => ({ cents, weight: degreeWeight(cents, true) })),
    ...upper.map((cents) => ({ cents, weight: degreeWeight(cents, false) })),
  ];
}

export const DRAFT_TEMPLATES: Templates = {
  Rast: degrees([0, 200, 350, 500], [700, 900, 1050]),
  Bayati: degrees([0, 150, 300, 500], [700, 800, 1000]),
  Sikah: degrees([0, 150, 350], [500, 650, 850, 1000]),
  Hijaz: degrees([0, 100, 400, 500], [700, 800, 1000]),
  Saba: degrees([0, 150, 300, 400], [600, 700, 900]),
  Nahawand: degrees([0, 200, 300, 500], [700, 800, 1100]),
  Ajam: degrees([0, 200, 400, 500], [700, 900, 1100]),
  Kurd: degrees([0, 100, 300, 500], [700, 800, 1000]),
};

export const foldCents = (cents: number): number => ((cents % 1200) + 1200) % 1200;

export function circularDistance(a: number, b: number): number {
  const d = Math.abs(foldCents(a) - foldCents(b));
  return Math.min(d, 1200 - d);
}

function normalise(h: Float64Array): Float64Array {
  const sum = h.reduce((a, b) => a + b, 0);
  return sum === 0 ? h : h.map((v) => v / sum);
}

function smoothCircular(h: Float64Array, sigmaCents: number): Float64Array {
  const sigma = sigmaCents / BIN_CENTS;
  const reach = Math.ceil(3 * sigma);
  const kernel = Array.from({ length: 2 * reach + 1 }, (_, j) =>
    Math.exp(-((j - reach) ** 2) / (2 * sigma * sigma)),
  );
  const out = new Float64Array(HIST_BINS);
  for (let i = 0; i < HIST_BINS; i++) {
    let v = 0;
    for (const [j, k] of kernel.entries()) v += k * (h[(i + j - reach + HIST_BINS) % HIST_BINS] ?? 0);
    out[i] = v;
  }
  return out;
}

const voicedCents = (track: PitchTrack): number[] => Array.from(track.cents).filter((c) => !Number.isNaN(c));

/** A pitch within a 10-cent span over more than 40% of voiced frames; the mean of those frames. */
export function findDrone(track: PitchTrack): number | undefined {
  const cents = voicedCents(track).toSorted((a, b) => a - b);
  let best = 0;
  let bestFrom = 0;
  let lo = 0;
  for (let hi = 0; hi < cents.length; hi++) {
    while ((cents[hi] ?? 0) - (cents[lo] ?? 0) > DRONE_SPREAD_CENTS) lo++;
    if (hi - lo + 1 > best) {
      best = hi - lo + 1;
      bestFrom = lo;
    }
  }
  if (cents.length === 0 || best <= DRONE_SHARE * cents.length) return undefined;
  const held = cents.slice(bestFrom, bestFrom + best);
  return held.reduce((a, b) => a + b, 0) / held.length;
}

/** Salience-weighted, octave-folded, smoothed and normalised; frames on the drone are left out. */
export function melodyHistogram(track: PitchTrack, drone: number | undefined): Float64Array {
  const h = new Float64Array(HIST_BINS);
  for (let f = 0; f < track.cents.length; f++) {
    const c = track.cents[f] ?? Number.NaN;
    if (Number.isNaN(c)) continue;
    if (drone !== undefined && Math.abs(c - drone) <= DRONE_SPREAD_CENTS / 2) continue;
    const pos = foldCents(c) / BIN_CENTS;
    const i = Math.floor(pos);
    const frac = pos - i;
    const w = track.salience[f] ?? 0;
    h[i % HIST_BINS] = (h[i % HIST_BINS] ?? 0) + w * (1 - frac);
    h[(i + 1) % HIST_BINS] = (h[(i + 1) % HIST_BINS] ?? 0) + w * frac;
  }
  return normalise(smoothCircular(h, HIST_SIGMA_CENTS));
}

const median = (xs: readonly number[]): number =>
  xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

/** The median pitch of the last contour lasting at least 0.5 s. */
export function finalTonic(track: PitchTrack): number | undefined {
  let f = track.contour.length - 1;
  while (f >= 0) {
    const id = track.contour[f] ?? -1;
    if (id < 0) {
      f--;
      continue;
    }
    let start = f;
    while (start > 0 && track.contour[start - 1] === id) start--;
    if (f - start + 1 >= FINAL_MIN_FRAMES) return median(Array.from(track.cents.subarray(start, f + 1)));
    f = start - 1;
  }
  return undefined;
}

function histogramPeaks(h: Float64Array, count: number): number[] {
  const peaks: { cents: number; height: number }[] = [];
  for (let i = 0; i < HIST_BINS; i++) {
    const a = h[(i + HIST_BINS - 1) % HIST_BINS] ?? 0;
    const b = h[i] ?? 0;
    const c = h[(i + 1) % HIST_BINS] ?? 0;
    if (b <= a || b < c) continue;
    const denom = a - 2 * b + c;
    const p = denom === 0 ? 0 : (0.5 * (a - c)) / denom;
    peaks.push({ cents: foldCents((i + p) * BIN_CENTS), height: b });
  }
  return peaks
    .toSorted((x, y) => y.height - x.height)
    .slice(0, count)
    .map((p) => p.cents);
}

/** The octave of a pitch class that holds the most voiced frames within 50 cents. */
function unfold(track: PitchTrack, folded: number): number {
  let best = folded;
  let bestCount = -1;
  for (let o = 0; o < OCTAVES; o++) {
    const centre = folded + 1200 * o;
    let count = 0;
    for (const c of track.cents) if (Math.abs(c - centre) <= UNFOLD_REACH_CENTS) count++;
    if (count > bestCount) {
      best = centre;
      bestCount = count;
    }
  }
  return best;
}

export function tonicCandidates(
  track: PitchTrack,
  histogram: Float64Array,
  drone: number | undefined,
): TonicCandidate[] {
  const out: TonicCandidate[] = [];
  const final = finalTonic(track);
  if (final !== undefined) out.push({ cents: final, source: "final" });
  if (drone !== undefined) out.push({ cents: drone, source: "drone" });
  for (const peak of histogramPeaks(histogram, HISTOGRAM_TONICS)) {
    out.push({ cents: unfold(track, peak), source: "histogram" });
  }
  return out;
}

export function templateVector(degreeList: readonly TemplateDegree[]): Float64Array {
  const v = new Float64Array(HIST_BINS);
  for (let i = 0; i < HIST_BINS; i++) {
    for (const d of degreeList) {
      const dist = circularDistance(i * BIN_CENTS, d.cents);
      v[i] =
        (v[i] ?? 0) + d.weight * Math.exp(-(dist * dist) / (2 * DEGREE_SIGMA_CENTS * DEGREE_SIGMA_CENTS));
    }
  }
  return normalise(v);
}

/** Bin i of the result is the histogram at `tonicCents + i * BIN_CENTS`. */
export function rotateHistogram(histogram: Float64Array, tonicCents: number): Float64Array {
  const out = new Float64Array(HIST_BINS);
  const shift = foldCents(tonicCents) / BIN_CENTS;
  for (let i = 0; i < HIST_BINS; i++) {
    const pos = (i + shift) % HIST_BINS;
    const j = Math.floor(pos);
    const f = pos - j;
    out[i] = (histogram[j] ?? 0) * (1 - f) + (histogram[(j + 1) % HIST_BINS] ?? 0) * f;
  }
  return out;
}

export function bhattacharyya(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.sqrt((a[i] ?? 0) * (b[i] ?? 0));
  return s;
}

const prior = (source: TonicSource): number => (source === "histogram" ? 1 : 1 + PRIOR_BONUS);

/** The tonic candidate that best fits `vector`, with its prior-weighted score. */
export function bestTonic(
  histogram: Float64Array,
  tonics: readonly TonicCandidate[],
  vector: Float64Array,
): { tonic: TonicCandidate; score: number } | undefined {
  let best: { tonic: TonicCandidate; score: number } | undefined;
  for (const tonic of tonics) {
    const score = bhattacharyya(rotateHistogram(histogram, tonic.cents), vector) * prior(tonic.source);
    if (best === undefined || score > best.score) best = { tonic, score };
  }
  return best;
}

export interface RankedFamily {
  family: MaqamFamily;
  score: number;
  probability: number;
  tonic: TonicCandidate;
}

export function rankFamilies(
  histogram: Float64Array,
  tonics: readonly TonicCandidate[],
  templates: Templates,
): RankedFamily[] {
  const scored = MAQAM_FAMILIES.flatMap((family) => {
    const best = bestTonic(histogram, tonics, templateVector(templates[family]));
    return best === undefined ? [] : [{ family, tonic: best.tonic, score: best.score }];
  });
  if (scored.length === 0) return [];
  const top = Math.max(...scored.map((s) => s.score));
  const weights = scored.map((s) => Math.exp((s.score - top) / SOFTMAX_TEMPERATURE));
  const total = weights.reduce((a, b) => a + b, 0);
  return scored
    .map(({ family, tonic, score }, i): RankedFamily => ({
      family,
      score,
      probability: (weights[i] ?? 0) / total,
      tonic,
    }))
    .toSorted((a, b) => b.score - a.score);
}

export interface PitchAnalysis {
  histogram: Float64Array;
  tonics: TonicCandidate[];
  drone: number | undefined;
}

export function analysePitch(track: PitchTrack): PitchAnalysis {
  const drone = findDrone(track);
  const histogram = melodyHistogram(track, drone);
  return { histogram, tonics: tonicCandidates(track, histogram, drone), drone };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isDegree = (value: unknown): value is TemplateDegree =>
  isRecord(value) && typeof value["cents"] === "number" && typeof value["weight"] === "number";

export function isTemplates(value: unknown): value is Templates {
  if (!isRecord(value)) return false;
  return MAQAM_FAMILIES.every((f) => {
    const list = value[f];
    return Array.isArray(list) && list.every(isDegree);
  });
}

export const GATE_ACCURACY = 0.7;
export const CALIBRATION_BIN_WIDTH = 0.2;
export const CALIBRATION_MIN_COUNT = 5;

export interface CalibrationBin {
  from: number;
  to: number;
  count: number;
  correct: number;
}

export interface Calibration {
  version: 1;
  /** Names the templates the accuracy was measured with. */
  templates: string;
  bins: CalibrationBin[];
}

/** The measured top-1 accuracy of the bin `probability` falls in; null until the bin has enough tracks. */
export function calibratedAccuracy(calibration: Calibration, probability: number): number | null {
  const bin = calibration.bins.find(
    (b) => probability >= b.from && (probability < b.to || (b.to >= 1 && probability <= 1)),
  );
  if (bin === undefined || bin.count < CALIBRATION_MIN_COUNT) return null;
  return bin.correct / bin.count;
}

export interface EvalSample {
  /** The confirmed family. */
  family: MaqamFamily;
  ranked: RankedFamily[];
}

const BIN_COUNT = Math.round(1 / CALIBRATION_BIN_WIDTH);

export function calibrationFrom(samples: readonly EvalSample[], templates: string): Calibration {
  const bins: CalibrationBin[] = Array.from({ length: BIN_COUNT }, (_, k) => ({
    from: Math.round(k * CALIBRATION_BIN_WIDTH * 10) / 10,
    to: Math.round((k + 1) * CALIBRATION_BIN_WIDTH * 10) / 10,
    count: 0,
    correct: 0,
  }));
  for (const s of samples) {
    const best = s.ranked[0];
    if (best === undefined) continue;
    const bin = bins[Math.min(BIN_COUNT - 1, Math.floor(best.probability / CALIBRATION_BIN_WIDTH))];
    if (bin === undefined) continue;
    bin.count++;
    if (best.family === s.family) bin.correct++;
  }
  return { version: 1, templates, bins };
}

const percent = (n: number, total: number): string =>
  total === 0 ? "-" : `${Math.round((100 * n) / total)}%`;

export interface LooSummary {
  total: number;
  top1: number;
  /** Tracks whose held-out calibrated confidence reaches `GATE_ACCURACY`. */
  tagged: number;
  taggedCorrect: number;
}

export const GATE_MIN_PRECISION = 0.7;
export const GATE_MIN_TAGGED = CALIBRATION_MIN_COUNT;

/**
 * Judges each labelled track with a calibration built from the other tracks only, so its own label never
 * shapes the confidence it is judged at.
 */
export function leaveOneOut(samples: readonly EvalSample[]): LooSummary {
  let top1 = 0;
  let tagged = 0;
  let taggedCorrect = 0;
  for (const [i, s] of samples.entries()) {
    const best = s.ranked[0];
    if (best === undefined) continue;
    const correct = best.family === s.family;
    if (correct) top1++;
    const others = samples.filter((_, j) => j !== i);
    const accuracy = calibratedAccuracy(calibrationFrom(others, "leave-one-out"), best.probability);
    if (accuracy === null || accuracy < GATE_ACCURACY) continue;
    tagged++;
    if (correct) taggedCorrect++;
  }
  return { total: samples.length, top1, tagged, taggedCorrect };
}

export const gatePasses = (s: LooSummary): boolean =>
  s.tagged >= GATE_MIN_TAGGED && s.taggedCorrect / s.tagged >= GATE_MIN_PRECISION;

export function formatLoo(s: LooSummary): string {
  return [
    `${s.total} labelled tracks, leave-one-out top-1 ${percent(s.top1, s.total)}`,
    `${s.tagged} confident (held-out calibrated confidence of at least ${percent(GATE_ACCURACY * 100, 100)}), ${percent(s.taggedCorrect, s.tagged)} of them right`,
    `gate: ${gatePasses(s) ? "PASS" : "FAIL"} (needs ${GATE_MIN_TAGGED} or more confident, ${percent(GATE_MIN_PRECISION * 100, 100)} of them right)`,
    "",
  ].join("\n");
}
