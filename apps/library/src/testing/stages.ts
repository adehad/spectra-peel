import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelId } from "@spectra-peel/engine";
import { PCM_RATE, PcmSink, pcmBlocks } from "../ffmpeg";
import { stageFile, type AudioStage, type StageStep } from "../stages";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface HalvingStage {
  stage: AudioStage;
  runs: () => number;
  peak: () => number;
  /** Makes later runs throw, or stop throwing; the stage's key does not change. */
  setFailing: (failing: boolean) => void;
}

export interface HalvingOptions {
  /** Models the stage declares; none by default, so it runs anywhere onnxruntime-node loads. */
  models?: readonly ModelId[];
  /** Runs after each block is written, before the stage checks its signal for the next. */
  afterBlock?: () => void;
}

/**
 * Halves the audio under the name "denoise"; `fail` makes every run throw. It checks its signal before
 * each decoded block, as a real stage does.
 */
export function halvingStage(fail = false, options: HalvingOptions = {}): HalvingStage {
  let failing = fail;
  let runs = 0;
  let active = 0;
  let peak = 0;
  const stage: AudioStage = {
    name: "denoise",
    version: 1,
    models: options.models ?? [],
    flags: [],
    enabled: (track) => track.stages.denoise,
    params: (track) => ({ limitDb: track.stageParams?.denoise?.limitDb ?? null }),
    async cached(track, key, _input, outDir): Promise<StageStep | undefined> {
      const r = track.stageResults?.denoise;
      if (r?.key !== key || r.error !== undefined) return undefined;
      const file = join(outDir, r.file);
      return (await exists(file)) ? { file, key } : undefined;
    },
    async run(ctx) {
      runs++;
      active++;
      peak = Math.max(peak, active);
      try {
        if (failing) throw new Error("halving failed");
        const relative = stageFile(ctx.track.id, "denoise", ctx.key, ".flac");
        const file = join(ctx.outDir, relative);
        await mkdir(dirname(file), { recursive: true });
        const sink = new PcmSink(file, 2);
        try {
          for await (const planes of pcmBlocks(ctx.input.file, 2, PCM_RATE)) {
            ctx.signal.throwIfAborted();
            await sink.write(planes.map((p) => p.map((v) => v / 2)));
            options.afterBlock?.();
          }
        } catch (error) {
          await sink.abort();
          throw error;
        }
        await sink.finish();
        ctx.progress(1);
        ctx.track.stageResults = {
          ...ctx.track.stageResults,
          denoise: { key: ctx.key, file: relative, seconds: 0, device: "test" },
        };
        return { file, key: ctx.key };
      } finally {
        active--;
      }
    },
    failed(track, key, message, seconds) {
      track.stageResults = {
        ...track.stageResults,
        denoise: { key, file: "", seconds, device: "test", error: message },
      };
    },
  };
  return {
    stage,
    runs: () => runs,
    peak: () => peak,
    setFailing: (next) => {
      failing = next;
    },
  };
}
