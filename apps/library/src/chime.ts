import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MixedFFT } from "@spectra-peel/engine";
import { decodeMono, type Trim } from "./ffmpeg";

export const CHIME_RATE = 16_000;
export const HOP = 256;
export const SEARCH_SEC = 30;
export const MATCH_THRESHOLD = 0.75;
export const MIN_KEPT_SEC = 10;
/** Templates can start after the true jingle onset, so the end cut backs off by this much. */
export const TAIL_MARGIN_SEC = 0.3;
/** A file can end partway through its closing jingle; this fraction of a template must still be there. */
export const TAIL_MIN_OVERLAP = 0.5;
const EPSILON = 1e-9;
const FRAME = 512;
export const BANDS = 32;
/** Raise this when a detector change can move a trim, so every stored analysis is redone. */
export const CHIME_DETECTOR_VERSION = 1;

const fft = new MixedFFT(FRAME);
const hann = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME));

export interface Template {
  features: Float32Array[];
  lengthSec: number;
}

export function bandFeatures(pcm: Float32Array): Float32Array[] {
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const outRe = new Float64Array(FRAME);
  const outIm = new Float64Array(FRAME);
  const binsPerBand = FRAME / 2 / BANDS;
  const frames: Float32Array[] = [];
  for (let start = 0; start + FRAME <= pcm.length; start += HOP) {
    for (let i = 0; i < FRAME; i++) {
      re[i] = (pcm[start + i] ?? 0) * (hann[i] ?? 0);
      im[i] = 0;
    }
    fft.transform(re, im, outRe, outIm);
    const bands = new Float32Array(BANDS);
    for (let b = 0; b < BANDS; b++) {
      let energy = 0;
      for (let k = b * binsPerBand; k < (b + 1) * binsPerBand; k++)
        energy += (outRe[k] ?? 0) ** 2 + (outIm[k] ?? 0) ** 2;
      bands[b] = Math.log10(energy + 1e-9);
    }
    frames.push(bands);
  }
  return frames;
}

export function prepareTemplate(pcm: Float32Array): Template {
  return { features: bandFeatures(pcm), lengthSec: pcm.length / CHIME_RATE };
}

function prefixSums(frames: readonly Float32Array[], square: boolean): Float64Array[] {
  const out = [new Float64Array(BANDS)];
  for (const frame of frames) {
    const prev = out[out.length - 1] ?? new Float64Array(BANDS);
    out.push(Float64Array.from(prev, (p, b) => p + (square ? (frame[b] ?? 0) ** 2 : (frame[b] ?? 0))));
  }
  return out;
}

/**
 * Pearson correlation after removing each band's mean over the window, so spectral tilt cannot score.
 * With `minFrames` below the template length, a match may run off the end of `signal` and is scored on
 * the overlap alone, as long as at least `minFrames` frames overlap.
 */
export function findTemplate(
  signal: readonly Float32Array[],
  template: readonly Float32Array[],
  minFrames = template.length,
): { frame: number; score: number } {
  const len = template.length;
  const least = Math.max(1, Math.min(minFrames, len));
  if (len === 0 || signal.length < least) return { frame: 0, score: 0 };
  const sums = prefixSums(signal, false);
  const squares = prefixSums(signal, true);
  const tSums = prefixSums(template, false);
  const tSquares = prefixSums(template, true);
  let best = { frame: 0, score: -1 };
  for (let offset = 0; offset + least <= signal.length; offset++) {
    const n = Math.min(len, signal.length - offset);
    let dot = 0;
    for (let f = 0; f < n; f++) {
      const row = signal[offset + f];
      const t = template[f];
      for (let b = 0; b < BANDS; b++) dot += (row?.[b] ?? 0) * (t?.[b] ?? 0);
    }
    let norm = 0;
    let tNorm = 0;
    for (let b = 0; b < BANDS; b++) {
      const sum = (sums[offset + n]?.[b] ?? 0) - (sums[offset]?.[b] ?? 0);
      const square = (squares[offset + n]?.[b] ?? 0) - (squares[offset]?.[b] ?? 0);
      const tSum = tSums[n]?.[b] ?? 0;
      norm += square - (sum * sum) / n;
      tNorm += (tSquares[n]?.[b] ?? 0) - (tSum * tSum) / n;
      dot -= (sum * tSum) / n;
    }
    const score = norm > EPSILON && tNorm > EPSILON ? dot / Math.sqrt(norm * tNorm) : 0;
    if (score > best.score) best = { frame: offset, score };
  }
  return best;
}

/**
 * `tailStartSec` is where `tail` was decoded from. A tail match must lie after the head match, so
 * overlapping windows cannot invert the trim, and a trim that keeps under `MIN_KEPT_SEC` is dropped.
 * Only when no whole tail match is found may one be cut short by the end of the file, down to
 * `TAIL_MIN_OVERLAP` of the template: a short overlap scores on less evidence, so it can outscore the
 * true whole match at a slightly later offset.
 */
export function chimeTrim(
  durationSec: number,
  head: Float32Array,
  tail: Float32Array,
  tailStartSec: number,
  templates: readonly Template[],
): Trim {
  const whole: Trim = { startSec: 0, endSec: durationSec };
  const trim: Trim = { ...whole };
  const headFeatures = bandFeatures(head);
  const tailFeatures = bandFeatures(tail);
  for (const { features, lengthSec } of templates) {
    const atHead = findTemplate(headFeatures, features);
    if (atHead.score >= MATCH_THRESHOLD) {
      trim.startSec = Math.max(trim.startSec, (atHead.frame * HOP) / CHIME_RATE + lengthSec);
    }
  }
  for (const { features } of templates) {
    const full = findTemplate(tailFeatures, features);
    const atTail =
      full.score >= MATCH_THRESHOLD
        ? full
        : findTemplate(tailFeatures, features, Math.ceil(features.length * TAIL_MIN_OVERLAP));
    const at = tailStartSec + (atTail.frame * HOP) / CHIME_RATE;
    if (atTail.score >= MATCH_THRESHOLD && at >= trim.startSec) {
      const cut = Math.min(at, Math.max(at - TAIL_MARGIN_SEC, trim.startSec + MIN_KEPT_SEC));
      trim.endSec = Math.min(trim.endSec, cut);
    }
  }
  return trim.endSec - trim.startSec < MIN_KEPT_SEC ? whole : trim;
}

export async function detectTrim(
  path: string,
  durationSec: number,
  templates: readonly Template[],
): Promise<Trim> {
  if (templates.length === 0) return { startSec: 0, endSec: durationSec };
  const span = Math.min(SEARCH_SEC, durationSec);
  const tailStartSec = Math.max(0, durationSec - span);
  const head = await decodeMono(path, 0, span, CHIME_RATE);
  const tail = await decodeMono(path, tailStartSec, span, CHIME_RATE);
  return chimeTrim(durationSec, head, tail, tailStartSec, templates);
}

/** Files whose size is not a whole number of float32 samples are listed in `skipped` and not loaded. */
export async function loadTemplates(dir: string): Promise<{
  names: string[];
  pcm: Float32Array[];
  templates: Template[];
  skipped: string[];
}> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".f32")).toSorted();
  } catch {
    return { names: [], pcm: [], templates: [], skipped: [] };
  }
  const names: string[] = [];
  const pcm: Float32Array[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const bytes = await readFile(join(dir, f));
    const name = f.replace(/\.f32$/, "");
    if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
      skipped.push(name);
      continue;
    }
    names.push(name);
    pcm.push(new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  }
  return { names, pcm, templates: pcm.map(prepareTemplate), skipped };
}

export async function saveTemplate(dir: string, name: string, pcm: Float32Array): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.f32`), new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
}
