import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BANDS, CHIME_RATE, HOP, bandFeatures } from "./chime";
import { decodeMono, type Trim } from "./ffmpeg";

export const COARSE_STEP_SEC = 0.5;
const SAMPLES_PER_STEP = CHIME_RATE * COARSE_STEP_SEC;

/** Whole rows only; a trailing partial row is ignored. */
export const rowCount = (flat: Float32Array): number => Math.floor(flat.length / BANDS);

/** Removes each band's mean over all rows, so loudness and spectral tilt cannot drive a correlation. */
export function centreRows(flat: Float32Array): Float32Array {
  const rows = rowCount(flat);
  const out = Float32Array.from(flat);
  if (rows === 0) return out;
  for (let b = 0; b < BANDS; b++) {
    let sum = 0;
    for (let r = 0; r < rows; r++) sum += out[r * BANDS + b] ?? 0;
    const mean = sum / rows;
    for (let r = 0; r < rows; r++) out[r * BANDS + b] = (out[r * BANDS + b] ?? 0) - mean;
  }
  return out;
}

/** Streams 16 kHz mono through the chime band features and averages them into `COARSE_STEP_SEC` rows. */
export class CoarseFingerprinter {
  private pending = new Float32Array(0);
  private frame = 0;
  private readonly sums: Float64Array[] = [];
  private readonly counts: number[] = [];

  push(pcm: Float32Array): void {
    const buffer = new Float32Array(this.pending.length + pcm.length);
    buffer.set(this.pending);
    buffer.set(pcm, this.pending.length);
    const frames = bandFeatures(buffer);
    this.pending = buffer.slice(frames.length * HOP);
    for (const features of frames) {
      const step = Math.floor((this.frame * HOP) / SAMPLES_PER_STEP);
      let sum = this.sums[step];
      if (sum === undefined) {
        sum = new Float64Array(BANDS);
        this.sums[step] = sum;
      }
      for (let b = 0; b < BANDS; b++) sum[b] = (sum[b] ?? 0) + (features[b] ?? 0);
      this.counts[step] = (this.counts[step] ?? 0) + 1;
      this.frame++;
    }
  }

  finish(): Float32Array {
    const flat = new Float32Array(this.sums.length * BANDS);
    for (const [row, sum] of this.sums.entries()) {
      const n = this.counts[row] ?? 1;
      for (let b = 0; b < BANDS; b++) flat[row * BANDS + b] = (sum[b] ?? 0) / n;
    }
    return centreRows(flat);
  }
}

export async function readFingerprint(path: string): Promise<Float32Array> {
  const bytes = await readFile(path);
  if (bytes.byteLength % (Float32Array.BYTES_PER_ELEMENT * BANDS) !== 0) {
    throw new Error(`${path} is not a fingerprint`);
  }
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

export const CANDIDATE_THRESHOLD = 0.8;
export const SAME_THRESHOLD = 0.9;
export const MIN_OVERLAP = 0.8;
export const CANDIDATE_WINDOW_SEC = 60;
export const CANDIDATE_LAG_SEC = 30;
export const VERDICT_LAG_SEC = 60;
export const REFINE_SEC = 1;
/** Shorter overlaps score high by chance. */
export const MIN_CORRELATION_SEC = 10;
const HOP_SEC = HOP / CHIME_RATE;

export function correlateAt(
  a: Float32Array,
  b: Float32Array,
  lag: number,
  rowsA = rowCount(a),
  rowsB = rowCount(b),
): { score: number; overlap: number } {
  const from = Math.max(0, -lag);
  const to = Math.min(rowsA, rowsB - lag);
  if (to <= from) return { score: 0, overlap: 0 };
  let dot = 0;
  let aa = 0;
  let bb = 0;
  const end = to * BANDS;
  for (let i = from * BANDS, j = (from + lag) * BANDS; i < end; i++, j++) {
    const x = a[i] ?? 0;
    const y = b[j] ?? 0;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return { score: aa > 0 && bb > 0 ? dot / Math.sqrt(aa * bb) : 0, overlap: to - from };
}

export function bestLag(
  a: Float32Array,
  b: Float32Array,
  lagFrom: number,
  lagTo: number,
  minRows: number,
  rowsA = rowCount(a),
  rowsB = rowCount(b),
): { lag: number; score: number; overlap: number } {
  let best = { lag: 0, score: -1, overlap: 0 };
  for (let lag = lagFrom; lag <= lagTo; lag++) {
    const r = correlateAt(a, b, lag, rowsA, rowsB);
    if (r.overlap >= minRows && r.score > best.score) best = { lag, ...r };
  }
  return best;
}

const MIN_ROWS = MIN_CORRELATION_SEC / COARSE_STEP_SEC;

/** The coarse score over each file's first `CANDIDATE_WINDOW_SEC`, at offsets within `CANDIDATE_LAG_SEC`. */
export function candidateScore(a: Float32Array, b: Float32Array): number {
  const window = CANDIDATE_WINDOW_SEC / COARSE_STEP_SEC;
  const lag = CANDIDATE_LAG_SEC / COARSE_STEP_SEC;
  return bestLag(a, b, -lag, lag, MIN_ROWS, Math.min(rowCount(a), window), Math.min(rowCount(b), window))
    .score;
}

export function normalizeName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\p{M}\p{Lm}]/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface FingerprintTrack {
  id: string;
  title: string;
  performer: string;
  input: string;
  /** The region the fingerprint covers, on the input timeline. */
  trim: Trim;
  coarse: Float32Array;
}

export type MatchReason = "name" | "audio";

export interface Candidate {
  a: FingerprintTrack;
  b: FingerprintTrack;
  reasons: MatchReason[];
  coarseScore: number;
}

export function findCandidates(tracks: readonly FingerprintTrack[]): Candidate[] {
  const sorted = tracks.toSorted((x, y) => (x.id < y.id ? -1 : Number(x.id > y.id)));
  const names = sorted.map((t) => `${normalizeName(t.title)}|${normalizeName(t.performer)}`);
  const out: Candidate[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      if (a === undefined || b === undefined) continue;
      const coarseScore = candidateScore(a.coarse, b.coarse);
      const reasons: MatchReason[] = [];
      if (names[i] === names[j]) reasons.push("name");
      if (coarseScore >= CANDIDATE_THRESHOLD) reasons.push("audio");
      if (reasons.length > 0) out.push({ a, b, reasons, coarseScore });
    }
  }
  return out;
}

function flatten(frames: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(frames.length * BANDS);
  for (const [i, frame] of frames.entries()) out.set(frame, i * BANDS);
  return out;
}

/** Band features at the native 16 ms hop over the region, band means removed. */
export async function nativeFeatures(input: string, trim: Trim): Promise<Float32Array> {
  const pcm = await decodeMono(input, trim.startSec, trim.endSec - trim.startSec, CHIME_RATE);
  return centreRows(flatten(bandFeatures(pcm)));
}

export interface Verdict {
  score: number;
  /** Input time in B minus input time in A for the same moment, to the 16 ms hop. */
  offsetSec: number;
  /** Overlap as a fraction of the shorter region. */
  overlap: number;
  same: boolean;
}

export async function judgePair(
  a: FingerprintTrack,
  b: FingerprintTrack,
  native: (t: FingerprintTrack) => Promise<Float32Array>,
): Promise<Verdict> {
  const lagRows = VERDICT_LAG_SEC / COARSE_STEP_SEC;
  const coarse = bestLag(a.coarse, b.coarse, -lagRows, lagRows, MIN_ROWS);
  const centre = Math.round((coarse.lag * COARSE_STEP_SEC) / HOP_SEC);
  const refine = Math.round(REFINE_SEC / HOP_SEC);
  const fine = bestLag(await native(a), await native(b), centre - refine, centre + refine, 1);
  const shorterSec = Math.min(a.trim.endSec - a.trim.startSec, b.trim.endSec - b.trim.startSec);
  const overlap = shorterSec > 0 ? (fine.overlap * HOP_SEC) / shorterSec : 0;
  const offsetSec = Math.round((b.trim.startSec - a.trim.startSec + fine.lag * HOP_SEC) * 1000) / 1000;
  return {
    score: fine.score,
    offsetSec,
    overlap,
    same: fine.score >= SAME_THRESHOLD && overlap >= MIN_OVERLAP,
  };
}

export interface Match {
  a: string;
  b: string;
  reasons: MatchReason[];
  coarseScore: number;
  score: number;
  offsetSec: number;
  overlap: number;
  same: boolean;
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;

export interface MatchOptions {
  /** Only pairs that include this track. */
  focus?: string;
  /** Called for a pair whose features could not be loaded; the pair gets no match. */
  onFailure?: (a: string, b: string, error: unknown) => void;
}

/** Loads each track's features on first use and drops them after the track's last pair. */
export async function matchTracks(
  tracks: readonly FingerprintTrack[],
  load: (t: FingerprintTrack) => Promise<Float32Array>,
  options: MatchOptions = {},
): Promise<Match[]> {
  const candidates = findCandidates(tracks).filter(
    (c) => options.focus === undefined || c.a.id === options.focus || c.b.id === options.focus,
  );
  const remaining = new Map<string, number>();
  for (const c of candidates) {
    for (const id of [c.a.id, c.b.id]) remaining.set(id, (remaining.get(id) ?? 0) + 1);
  }
  const cache = new Map<string, Promise<Float32Array>>();
  const native = (t: FingerprintTrack): Promise<Float32Array> => {
    let features = cache.get(t.id);
    if (features === undefined) {
      features = load(t);
      cache.set(t.id, features);
    }
    return features;
  };
  const release = (id: string): void => {
    const left = (remaining.get(id) ?? 1) - 1;
    remaining.set(id, left);
    if (left === 0) cache.delete(id);
  };
  const out: Match[] = [];
  for (const c of candidates) {
    try {
      const verdict = await judgePair(c.a, c.b, native);
      out.push({
        a: c.a.id,
        b: c.b.id,
        reasons: c.reasons,
        coarseScore: round3(c.coarseScore),
        score: round3(verdict.score),
        offsetSec: verdict.offsetSec,
        overlap: round3(verdict.overlap),
        same: verdict.same,
      });
    } catch (error) {
      options.onFailure?.(c.a.id, c.b.id, error);
    } finally {
      release(c.a.id);
      release(c.b.id);
    }
  }
  return out;
}

export interface MatchFile {
  at: string;
  matches: Match[];
}

export const matchesFile = (outDir: string): string => join(outDir, "analysis", "matches.json");

function isMatchFile(value: unknown): value is MatchFile {
  return (
    typeof value === "object" &&
    value !== null &&
    "at" in value &&
    typeof value.at === "string" &&
    "matches" in value &&
    Array.isArray(value.matches)
  );
}

export async function loadMatches(path: string): Promise<MatchFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isMatchFile(parsed)) throw new Error(`${path} is not a matches file`);
  return parsed;
}

export async function saveMatches(path: string, file: MatchFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
