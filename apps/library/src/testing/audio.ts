import { execFileSync } from "node:child_process";
import { FFMPEG } from "../bins";

/** Encodes mono float samples to `path`; the extension and `options` pick the codec. */
export function writeAudio(
  path: string,
  pcm: Float32Array,
  rate: number,
  options: readonly string[] = [],
): void {
  execFileSync(
    FFMPEG,
    ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", ...options, path],
    { input: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) },
  );
}

/** Seeded values in [-0.5, 0.5), the same on every run. */
export function lcg(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return s / 2 ** 31 - 0.5;
  };
}
