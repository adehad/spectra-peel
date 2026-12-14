import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEMUCS, Dfn3Stream, Resampler, SeparationStream, type SeparationModel } from "@spectra-peel/engine";
import { OrtDemucs, OrtDfn3 } from "@spectra-peel/ort-models";
import { PCM_RATE, PcmSink, pcmBlocks } from "./ffmpeg";
import { denoiseParams } from "./manifest";
import { STAGE_MODELS, modelDirs } from "./models";
import { createNodeSession, ortDevice } from "./ort";
import { ORT_MISSING_HINT, stageFile, type AudioStage, type StageStep } from "./stages";
import { VocalRemix, type VocalFilter } from "./vocal-remix";

export const DENOISE_VERSION = 2;
export const DENOISE_WARNING =
  "HT-Demucs splits the track into drums, bass, other and vocals, and DeepFilterNet3 removes noise from the vocals only. " +
  "Only what it removes is taken out of the track: everything else is left exactly as it was, noise included. DeepFilterNet3 was trained on speech: it can smear held notes and melisma. " +
  "It runs on the CPU and takes longer than the track plays. Listen before keeping it.";
const CHANNELS = 2;
const PROGRESS_FRAMES = 10 * PCM_RATE;

export interface DenoiseFileRequest {
  input: string;
  output: string;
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
  let emitted = 0;
  let reported = 0;
  const write = async (planes: Float32Array[]): Promise<void> => {
    await sink.write(planes);
    emitted += planes[0]?.length ?? 0;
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
  } catch (error) {
    await sink.abort();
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

export const denoiseStage: AudioStage = {
  name: "denoise",
  version: DENOISE_VERSION,
  models: STAGE_MODELS.denoise,
  flags: [],
  enabled: (track) => track.stages.denoise,
  params: (track) => denoiseParams(track),
  async cached(track, key, _input, outDir): Promise<StageStep | undefined> {
    const r = track.stageResults?.denoise;
    if (r?.key !== key || r.error !== undefined) return undefined;
    const file = join(outDir, r.file);
    return (await exists(file)) ? { file, key } : undefined;
  },
  async run(ctx) {
    const { ort } = ctx;
    if (ort === null) throw new Error(ORT_MISSING_HINT);
    const started = performance.now();
    const relative = stageFile(ctx.track.id, "denoise", ctx.key, ".flac");
    const file = join(ctx.outDir, relative);
    await mkdir(dirname(file), { recursive: true });
    const dirs = modelDirs(ctx.outDir);
    const separator = await createNodeSession(ort, "htdemucs-stems", dirs);
    try {
      const voice = await createNodeSession(ort, "dfn3-stream", dirs);
      try {
        await denoiseFile({
          input: ctx.input.file,
          output: file,
          limitDb: denoiseParams(ctx.track).limitDb,
          separator: new OrtDemucs(ort, separator),
          vocalFilter: () => new Dfn3Stream(new OrtDfn3(ort, voice)),
          totalFrames: Math.round(ctx.input.durationSec * PCM_RATE),
          progress: ctx.progress,
          signal: ctx.signal,
        });
      } finally {
        await voice.release();
      }
    } finally {
      await separator.release();
    }
    ctx.track.stageResults = {
      ...ctx.track.stageResults,
      denoise: {
        key: ctx.key,
        file: relative,
        seconds: round1((performance.now() - started) / 1000),
        device: ortDevice(),
      },
    };
    return { file, key: ctx.key };
  },
  failed(track, key, message, seconds) {
    track.stageResults = {
      ...track.stageResults,
      denoise: { key, file: "", seconds, device: ortDevice(), error: message },
    };
  },
};
