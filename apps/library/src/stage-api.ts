import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { inputPath, within, type Paths } from "./build";
import { LEVELLER_HOP_SEC, LEVELLER_OFFSET_SEC } from "./leveller";
import type { Track } from "./manifest";
import { AUDIO_STAGES } from "./audiostages";
import { effectiveStageFile, stagesRoot } from "./stages";
import type { LevellerCurveData } from "./stage-view";

/**
 * `GET /api/tracks/:id/leveller`: the gains that shaped the track's current output. Null when it has none,
 * when its envelope belongs to another build, or when the file is gone or lies outside the stages folder.
 * Stage files are replaced by rename, so a read sees a whole old or new file.
 */
export async function levellerCurve(track: Track, outDir: string): Promise<LevellerCurveData | null> {
  const result = track.stageResults?.leveller;
  if (result === undefined || track.result?.key !== result.buildKey) return null;
  const path = join(outDir, result.envelope);
  if (!within(stagesRoot(outDir), path)) return null;
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return null;
  }
  const usable = bytes.byteLength - (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT);
  const gains = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + usable));
  return {
    hopSec: LEVELLER_HOP_SEC,
    offsetSec: LEVELLER_OFFSET_SEC,
    gainsDb: Array.from(gains, (g) => Math.round(g * 100) / 100),
    minDb: result.minDb,
    maxDb: result.maxDb,
  };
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
