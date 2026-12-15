import { access } from "node:fs/promises";
import { join } from "node:path";
import { MODELS, type ModelId } from "@spectra-peel/engine";
import { CLEANUP_WARNING } from "./cleanup";
import { DENOISE_WARNING } from "./denoise";
import { DENOISE_DEFAULTS, LEVELLER_DEFAULTS } from "./manifest";
import { STAGE_MODELS, modelDirs } from "./models";
import { loadOrt, type OrtLoader } from "./ort";
import type { StatusCheck } from "./server/stage-status";
import { ORT_MISSING_HINT } from "./stages";
import type { StageOptions } from "./stage-view";

export const LEVELLER_OPTIONS: StageOptions = {
  params: [
    {
      key: "rangeDb",
      label: "Range",
      choices: [
        { value: 4, label: "±4 dB" },
        { value: 6, label: "±6 dB" },
        { value: 9, label: "±9 dB" },
        { value: 12, label: "±12 dB" },
      ],
    },
    {
      key: "speed",
      label: "Speed",
      choices: [
        { value: "slow", label: "Slow" },
        { value: "medium", label: "Medium" },
        { value: "fast", label: "Fast" },
      ],
    },
  ],
  defaults: { rangeDb: LEVELLER_DEFAULTS.rangeDb, speed: LEVELLER_DEFAULTS.speed },
};

/** The leveller is plain DSP, so it runs wherever the server does. */
export const levellerCheck: StatusCheck = () => Promise.resolve({ live: true, options: LEVELLER_OPTIONS });

export const CLEANUP_OPTIONS: StageOptions = { params: [], defaults: {}, warning: CLEANUP_WARNING };

/** Cleanup is ffmpeg filters, so it runs wherever the server does. */
export const cleanupCheck: StatusCheck = () => Promise.resolve({ live: true, options: CLEANUP_OPTIONS });

export const ORT_BROKEN_HINT = "onnxruntime-node failed to load; reinstall the dependencies";

export const DENOISE_OPTIONS: StageOptions = {
  params: [
    {
      key: "limitDb",
      label: "Strength",
      choices: [
        { value: 0, label: "Off, split only" },
        { value: 6, label: "Light, 6 dB" },
        { value: 12, label: "Clear, 12 dB" },
        { value: null, label: "Unlimited" },
      ],
    },
    {
      key: "vocalRide",
      label: "Voice forward",
      field: "maxDb",
      choices: [
        { value: null, label: "Off" },
        { value: 3, label: "Auto, up to +3 dB" },
        { value: 6, label: "Auto, up to +6 dB" },
      ],
    },
  ],
  defaults: { limitDb: DENOISE_DEFAULTS.limitDb, vocalRide: null },
  warning: DENOISE_WARNING,
};

/** A bundled model is installed from the app on first use; any other must already be in the cache. */
async function modelPresent(id: ModelId, cache: string): Promise<boolean> {
  const spec = MODELS[id];
  if (spec.bundled) return true;
  try {
    await access(join(cache, `${spec.sha256}.onnx`));
    return true;
  } catch {
    return false;
  }
}

async function ortLoads(ort: OrtLoader): Promise<boolean | "broken"> {
  try {
    return (await ort()) !== null;
  } catch {
    return "broken";
  }
}

/** How to put the missing models in the cache: fetch the hosted ones, add the others from a file. */
function missingModelsHint(missing: readonly ModelId[]): string {
  const hosted = missing.filter((id) => MODELS[id].url !== null);
  const steps = missing
    .filter((id) => MODELS[id].url === null)
    .map((id) => `${id} is not hosted: run library models add ${id} <file>`);
  if (hosted.length > 0) steps.unshift(`run library models fetch for ${hosted.join(", ")}`);
  return steps.join("; ");
}

/** Live when every model the stage needs is here and onnxruntime-node loads; the hint says what is missing. */
export function modelStageCheck(
  stage: keyof typeof STAGE_MODELS,
  options: StageOptions,
  ort: OrtLoader = loadOrt,
): StatusCheck {
  return async (paths) => {
    const ids = STAGE_MODELS[stage];
    const { cache } = modelDirs(paths.out);
    const present = await Promise.all(ids.map((id) => modelPresent(id, cache)));
    const missing = ids.filter((_, i) => present[i] !== true);
    if (missing.length > 0) return { live: false, hint: missingModelsHint(missing) };
    const loads = await ortLoads(ort);
    if (loads === "broken") return { live: false, hint: ORT_BROKEN_HINT };
    if (!loads) return { live: false, hint: ORT_MISSING_HINT };
    return { live: true, options };
  };
}

export const denoiseCheck: StatusCheck = modelStageCheck("denoise", DENOISE_OPTIONS);
