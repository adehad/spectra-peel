import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { inputPath, within, type Paths } from "./build";
import { LEVELLER_HOP_SEC, LEVELLER_OFFSET_SEC } from "./leveller";
import type { Track } from "./manifest";
import { AUDIO_STAGES } from "./audiostages";
import { effectiveStageFile, outdatedStages, stagesRoot } from "./stages";
import type { LevellerCurveData } from "./stage-view";

/** Float32 gains in dB from a stage file, or null when it is gone or lies outside the stages folder. */
async function readGains(outDir: string, relative: string): Promise<Float32Array | null> {
  const path = join(outDir, relative);
  if (!within(stagesRoot(outDir), path)) return null;
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return null;
  }
  const usable = bytes.byteLength - (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + usable));
}

const curveOf = (gains: Float32Array, minDb: number, maxDb: number): LevellerCurveData => ({
  hopSec: LEVELLER_HOP_SEC,
  offsetSec: LEVELLER_OFFSET_SEC,
  gainsDb: Array.from(gains, (g) => Math.round(g * 100) / 100),
  minDb,
  maxDb,
});

/**
 * `GET /api/tracks/:id/leveller`: the gains that shaped the track's current output. Null when it has none,
 * when its envelope belongs to another build, or when the file is gone or lies outside the stages folder.
 * Stage files are replaced by rename, so a read sees a whole old or new file.
 */
export async function levellerCurve(track: Track, outDir: string): Promise<LevellerCurveData | null> {
  const result = track.stageResults?.leveller;
  if (result === undefined || track.result?.key !== result.buildKey) return null;
  const gains = await readGains(outDir, result.envelope);
  return gains === null ? null : curveOf(gains, result.minDb, result.maxDb);
}

/**
 * `GET /api/tracks/:id/ride`: the vocal ride's gains on the input timeline. Null when the denoise stage is
 * off, rode nothing, or was run under other settings, or when the file is gone or lies outside the stages
 * folder.
 */
export async function rideCurve(track: Track, outDir: string): Promise<LevellerCurveData | null> {
  const envelope = track.stageResults?.denoise?.rideEnvelope;
  if (
    envelope === undefined ||
    !track.stages.denoise ||
    outdatedStages(track, AUDIO_STAGES).includes("denoise")
  )
    return null;
  const gains = await readGains(outDir, envelope);
  if (gains === null) return null;
  const [minDb, maxDb] = gains.reduce(([lo, hi], g) => [Math.min(lo, g), Math.max(hi, g)], [0, 0]);
  return curveOf(gains, minDb, maxDb);
}

/**
 * `GET /audio/stage/:id?part=effective`: the audio the leveller and ducks start from, on the input
 * timeline. A stage output made under other settings is not served; the input stands in until the stage
 * runs again. Null for an unknown part, or a stage file that lies outside the stages folder.
 */
export function stageAudioFile(track: Track, part: string, paths: Paths): string | null {
  if (part !== "effective") return null;
  const file = effectiveStageFile(track, AUDIO_STAGES);
  if (file === undefined) return inputPath(track, paths);
  const path = join(paths.out, file);
  return within(stagesRoot(paths.out), path) ? path : null;
}
