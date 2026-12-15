import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PCM_RATE, filterToFlac } from "./ffmpeg";
import { stageFile, type AudioStage, type StageStep } from "./stages";
import { cleanupEq, type EqBand, type Track } from "./manifest";
import type { CleanupPlan } from "./tape";

export const CLEANUP_VERSION = 1;
/** Each mains notch's bandwidth: wide enough for a line that drifts with tape speed, narrow enough to keep the bass. */
export const NOTCH_WIDTH_HZ = 2;
/** ffmpeg's afftdn delays its output by 25 ms at any sample rate and drops the same length from the end. */
export const AFFTDN_DELAY_SEC = 0.025;
/**
 * Where declipping clamps first: lossy decoding ripples the flat tops across about 0.95 to 1.1, which hides most
 * of them from adeclip's histogram until they are flat again.
 */
export const DECLIP_CLAMP = 0.97;
/** adeclip's autoregression order and window, in ms. */
export const DECLIP_AR_ORDER = 25;
export const DECLIP_WINDOW_MS = 100;
/**
 * The stage's FLAC clips at full scale, so an output that would pass it is lowered by this much: declipping
 * rebuilds peaks to about +5 dBFS, and a lossy input's decode can already overshoot. The build measures the stage
 * output's loudness and makes it up.
 */
export const DECLIP_HEADROOM_DB = 6;
export const CLEANUP_WARNING =
  "Applies only what the analysis found: declipping, a mono fold, notches on the mains hum and hiss reduction with " +
  "ffmpeg's afftdn, then any EQ set from the CLI. Declipping softens hard clipping but cannot rebuild it. " +
  "When it declips, the input peaks above full scale or the EQ boosts, the output is " +
  `${DECLIP_HEADROOM_DB} dB down for the build's loudness to make up. ` +
  "The hiss reduction can soften S sounds. " +
  "Listen before keeping it.";
const DEVICE = "CPU, ffmpeg";

/** How far the stage lowers its output so no sample reaches the FLAC above full scale. */
export const headroomDb = (plan: CleanupPlan, inputPeakDbfs: number, eq: readonly EqBand[]): number =>
  plan.declip || inputPeakDbfs > 0 || eq.some((b) => b.gainDb > 0) ? DECLIP_HEADROOM_DB : 0;

/**
 * The ffmpeg filter graph for a plan's steps and then the EQ bands, for 48 kHz stereo input whose peak is
 * `inputPeakDbfs`; undefined when there are none. The output lines up with the input sample for sample and has
 * the same length.
 */
export function cleanupFilters(
  plan: CleanupPlan,
  inputPeakDbfs: number,
  eq: readonly EqBand[],
): string | undefined {
  const filters: string[] = [];
  // Every later step reshapes the waveform and blurs the flat tops, so declipping goes first.
  if (plan.declip) {
    const lead = Math.round((DECLIP_WINDOW_MS / 1000) * PCM_RATE);
    filters.push(
      // adeclip's overlap-add fades in over its first windows, so it starts on silence that is cut off after.
      `adelay=delays=${lead}S:all=1`,
      `asoftclip=type=hard:threshold=${DECLIP_CLAMP}`,
      `adeclip=a=${DECLIP_AR_ORDER}:w=${DECLIP_WINDOW_MS}`,
      `atrim=start_sample=${lead}`,
      "asetpts=PTS-STARTPTS",
    );
  }
  if (plan.monoFold) filters.push("pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1");
  for (const hz of plan.notchHz) filters.push(`bandreject=f=${hz}:width_type=h:width=${NOTCH_WIDTH_HZ}`);
  if (plan.denoise !== undefined) {
    const delay = Math.round(AFFTDN_DELAY_SEC * PCM_RATE);
    filters.push(
      `apad=pad_len=${delay}`,
      // Noise tracking (tn) drifts over a whole track until afftdn removes nothing, so the floor stays fixed.
      `afftdn=nr=${plan.denoise.nr}:nf=${plan.denoise.nf}:gs=${plan.denoise.gs}`,
      `atrim=start_sample=${delay}`,
      "asetpts=PTS-STARTPTS",
    );
  }
  for (const b of eq) filters.push(`equalizer=f=${b.hz}:t=q:w=${b.q}:g=${b.gainDb}`);
  if (filters.length === 0) return undefined;
  const headroom = headroomDb(plan, inputPeakDbfs, eq);
  if (headroom > 0) filters.push(`volume=-${headroom}dB`);
  return filters.join(",");
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

const NOTHING_FOUND: CleanupPlan = { declip: false, monoFold: false, notchHz: [] };

/** The detected plan and input peak; an unmeasured track has no steps and may peak anywhere. */
function measured(track: Track): { plan: CleanupPlan; peakDbfs: number } {
  const detection = track.detection;
  return detection === undefined
    ? { plan: NOTHING_FOUND, peakDbfs: Infinity }
    : { plan: detection.plan, peakDbfs: detection.measures.clip.peakDbfs };
}

/**
 * Applies the steps the tape detector found for the track: declipping, a mono fold, notches at its mains lines
 * and afftdn at a strength set by its hiss floor, then the track's EQ. With nothing to apply it passes the input
 * through.
 */
export const cleanupStage: AudioStage = {
  name: "cleanup",
  version: CLEANUP_VERSION,
  models: [],
  flags: [],
  enabled: (track) => track.stages.cleanup,
  params: (track) => {
    const eq = cleanupEq(track);
    if (track.detection === undefined && eq.length === 0) return null;
    const { plan, peakDbfs } = measured(track);
    const params = { plan, headroomDb: headroomDb(plan, peakDbfs, eq) };
    return eq.length === 0 ? params : { ...params, eq };
  },
  async cached(track, key, input, outDir): Promise<StageStep | undefined> {
    const r = track.stageResults?.cleanup;
    if (r?.key !== key || r.error !== undefined) return undefined;
    if (r.file === "") return { file: input.file, key };
    const file = join(outDir, r.file);
    return (await exists(file)) ? { file, key } : undefined;
  },
  async run(ctx) {
    const started = performance.now();
    const { plan, peakDbfs } = measured(ctx.track);
    const filters = cleanupFilters(plan, peakDbfs, cleanupEq(ctx.track));
    let step: StageStep = { file: ctx.input.file, key: ctx.key };
    let relative = "";
    if (filters !== undefined) {
      relative = stageFile(ctx.track.id, "cleanup", ctx.key, ".flac");
      const file = join(ctx.outDir, relative);
      await mkdir(dirname(file), { recursive: true });
      await filterToFlac({ input: ctx.input.file, output: file, filters, signal: ctx.signal });
      step = { file, key: ctx.key };
    }
    ctx.progress(1);
    ctx.track.stageResults = {
      ...ctx.track.stageResults,
      cleanup: {
        key: ctx.key,
        file: relative,
        seconds: round1((performance.now() - started) / 1000),
        device: DEVICE,
      },
    };
    return step;
  },
  failed(track, key, message, seconds) {
    track.stageResults = {
      ...track.stageResults,
      cleanup: { key, file: "", seconds, device: DEVICE, error: message },
    };
  },
};
