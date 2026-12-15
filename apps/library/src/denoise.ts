import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEMUCS, Dfn3Stream, Resampler, SeparationStream, type SeparationModel } from "@spectra-peel/engine";
import { OrtDemucs, OrtDfn3 } from "@spectra-peel/ort-models";
import { PCM_RATE, PcmSink, pcmBlocks } from "./ffmpeg";
import { denoiseParams, type DenoiseResult, type Track } from "./manifest";
import { STAGE_MODELS, modelDirs } from "./models";
import { createNodeSession, ortDevice } from "./ort";
import {
  ORT_MISSING_HINT,
  modelHashes,
  stageFile,
  stageKey,
  type AudioStage,
  type StageRunContext,
  type StageStep,
} from "./stages";
import { VocalRemix, type Remixed, type VocalFilter } from "./vocal-remix";
import { VOCAL_RIDE_VERSION, rideFile } from "./vocal-ride";

export const DENOISE_VERSION = 2;
export const DENOISE_WARNING =
  "HT-Demucs splits the track into drums, bass, other and vocals, and DeepFilterNet3 removes noise from the vocals only. " +
  "Only what it removes is taken out of the track: everything else is left exactly as it was, noise included. DeepFilterNet3 was trained on speech: it can smear held notes and melisma. " +
  "It runs on the CPU and takes longer than the track plays. " +
  "Voice forward lifts the vocal stem where the accompaniment covers it, and drum hits the split left in the vocal stem rise with it. " +
  "Listen before keeping it.";
const CHANNELS = 2;
const PROGRESS_FRAMES = 10 * PCM_RATE;

export interface DenoiseFileRequest {
  input: string;
  output: string;
  /** Where to write the vocal stem less what the filter removed, lined up with `output`. */
  vocalsOutput?: string;
  /** Attenuation limit in dB for the vocal stem; null removes as much as the filter does. */
  limitDb: number | null;
  /** Four stems in HT-Demucs' order, at its sample rate, lined up with its input. */
  separator: SeparationModel;
  /** One per channel, run on the vocal stem at 48 kHz. */
  vocalFilter: () => VocalFilter;
  /** Output frames at 48 kHz, for progress. */
  totalFrames: number;
  progress: (fraction: number) => void;
  /** Checked before each decoded block, so a stop lands within one HT-Demucs segment. */
  signal: AbortSignal;
}

/**
 * Splits the whole file into stems, filters the vocal stem and subtracts what the filter removed from the
 * file itself, mixed back at `limitDb`, to 48 kHz stereo 24-bit FLAC. Streams throughout, so memory does not
 * grow with the file's length. An aborted `signal` rejects with its reason and leaves no output file.
 */
export async function denoiseFile(req: DenoiseFileRequest): Promise<void> {
  const stems = new SeparationStream(req.separator);
  const down = Array.from({ length: CHANNELS }, () => new Resampler(PCM_RATE, DEMUCS.sampleRate));
  const filters = Array.from({ length: CHANNELS }, () => req.vocalFilter());
  const remix = new VocalRemix(filters, req.limitDb, DEMUCS.sampleRate, PCM_RATE);
  const sink = new PcmSink(req.output, CHANNELS);
  const vocals = req.vocalsOutput === undefined ? undefined : new PcmSink(req.vocalsOutput, CHANNELS);
  let emitted = 0;
  let reported = 0;
  const write = async (out: Remixed): Promise<void> => {
    await sink.write(out.mix);
    await vocals?.write(out.vocals);
    emitted += out.mix[0]?.length ?? 0;
    if (emitted - reported >= PROGRESS_FRAMES) {
      reported = emitted;
      req.progress(Math.min(1, emitted / req.totalFrames));
    }
  };
  const split = (planes: Float32Array[]): Promise<Float32Array[][]> => {
    const [left = new Float32Array(0), right = left] = planes;
    return stems.push(left, right);
  };
  try {
    for await (const planes of pcmBlocks(req.input, CHANNELS, PCM_RATE)) {
      req.signal.throwIfAborted();
      await write(
        await remix.push(planes, await split(down.map((r, c) => r.push(planes[c] ?? new Float32Array(0))))),
      );
    }
    req.signal.throwIfAborted();
    await write(await remix.push([], await split(down.map((r) => r.finish()))));
    await write(await remix.push([], await stems.finish()));
    await write(await remix.finish());
    await sink.finish();
    await vocals?.finish();
  } catch (error) {
    await sink.abort();
    await vocals?.abort();
    throw error;
  }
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

const unfiltered = (): VocalFilter => ({
  push: (samples) => Promise.resolve(samples),
  finish: () => Promise.resolve(new Float32Array(0)),
});

/** Runs the split and the vocal filter over the stage's input, writing the remix and, when named, the vocal stem. */
export type SplitRunner = (ctx: StageRunContext, files: { output: string; vocals?: string }) => Promise<void>;

const modelSplit: SplitRunner = async (ctx, files) => {
  const { ort } = ctx;
  if (ort === null) throw new Error(ORT_MISSING_HINT);
  const { limitDb } = denoiseParams(ctx.track);
  const dirs = modelDirs(ctx.outDir);
  const separator = await createNodeSession(ort, "htdemucs-stems", dirs);
  try {
    const voice = limitDb === 0 ? undefined : await createNodeSession(ort, "dfn3-stream", dirs);
    try {
      await denoiseFile({
        input: ctx.input.file,
        output: files.output,
        ...(files.vocals === undefined ? {} : { vocalsOutput: files.vocals }),
        limitDb,
        separator: new OrtDemucs(ort, separator),
        vocalFilter: voice === undefined ? unfiltered : () => new Dfn3Stream(new OrtDfn3(ort, voice)),
        totalFrames: Math.round(ctx.input.durationSec * PCM_RATE),
        progress: ctx.progress,
        signal: ctx.signal,
      });
    } finally {
      await voice?.release();
    }
  } finally {
    await separator.release();
  }
};

/** The ride adds to the key only while on, so the split's own key is the stage's key with the ride off. */
function keyedParams(track: Track): object {
  const { limitDb, vocalRide } = denoiseParams(track);
  return vocalRide === null ? { limitDb } : { limitDb, vocalRide, ride: VOCAL_RIDE_VERSION };
}

type Split = NonNullable<DenoiseResult["split"]>;

async function keptSplit(
  prior: DenoiseResult | undefined,
  key: string,
  outDir: string,
): Promise<Split | undefined> {
  const split = prior?.split;
  if (split?.key !== key) return undefined;
  const files = await Promise.all([split.file, split.vocals].map((f) => exists(join(outDir, f))));
  return files.every(Boolean) ? split : undefined;
}

/**
 * HT-Demucs and DeepFilterNet3 on the vocal stem, then the vocal ride when it is on. The split keeps its own
 * output and vocal stem under the key it has with the ride off, so a change to the ride reruns only the ride.
 */
export function makeDenoiseStage(split: SplitRunner): AudioStage {
  return {
    name: "denoise",
    version: DENOISE_VERSION,
    models: STAGE_MODELS.denoise,
    flags: [],
    enabled: (track) => track.stages.denoise,
    params: keyedParams,
    async cached(track, key, _input, outDir): Promise<StageStep | undefined> {
      const r = track.stageResults?.denoise;
      if (r?.key !== key || r.error !== undefined) return undefined;
      const file = join(outDir, r.file);
      return (await exists(file)) ? { file, key } : undefined;
    },
    async run(ctx) {
      const started = performance.now();
      const { id } = ctx.track;
      const { limitDb, vocalRide } = denoiseParams(ctx.track);
      const at = (relative: string): string => join(ctx.outDir, relative);
      const record = (result: Omit<DenoiseResult, "seconds" | "device">): StageStep => {
        ctx.track.stageResults = {
          ...ctx.track.stageResults,
          denoise: { ...result, seconds: round1((performance.now() - started) / 1000), device: ortDevice() },
        };
        return { file: at(result.file), key: result.key };
      };
      const splitKey = stageKey(
        "denoise",
        DENOISE_VERSION,
        ctx.input.key,
        { limitDb },
        modelHashes(STAGE_MODELS.denoise),
      );
      let kept = await keptSplit(ctx.track.stageResults?.denoise, splitKey, ctx.outDir);
      if (kept === undefined) {
        const file = stageFile(id, "denoise", splitKey, ".flac");
        const vocals = vocalRide === null ? undefined : stageFile(id, "vocals", splitKey, ".flac");
        await mkdir(dirname(at(file)), { recursive: true });
        await split(ctx, { output: at(file), ...(vocals === undefined ? {} : { vocals: at(vocals) }) });
        if (vocals === undefined) return record({ key: splitKey, file });
        kept = { key: splitKey, file, vocals };
      }
      const step = record({ key: splitKey, file: kept.file, split: kept });
      if (vocalRide === null) return step;
      const file = stageFile(id, "ride", ctx.key, ".flac");
      const envelope = stageFile(id, "ride", ctx.key, ".f32");
      await rideFile({
        mix: at(kept.file),
        vocals: at(kept.vocals),
        output: at(file),
        envelope: at(envelope),
        ride: vocalRide,
        signal: ctx.signal,
      });
      return record({ key: ctx.key, file, split: kept, rideEnvelope: envelope });
    },
    failed(track, key, message, seconds) {
      const kept = track.stageResults?.denoise?.split;
      track.stageResults = {
        ...track.stageResults,
        denoise: {
          key,
          file: "",
          seconds,
          device: ortDevice(),
          error: message,
          ...(kept === undefined ? {} : { split: kept }),
        },
      };
    },
  };
}

export const denoiseStage: AudioStage = makeDenoiseStage(modelSplit);
