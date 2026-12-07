import { readFile } from "node:fs/promises";
import { BANDS, CHIME_RATE, HOP, bandFeatures } from "./chime";

export const COARSE_STEP_SEC = 0.5;
const SAMPLES_PER_STEP = CHIME_RATE * COARSE_STEP_SEC;

export const rowCount = (flat: Float32Array): number => flat.length / BANDS;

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
