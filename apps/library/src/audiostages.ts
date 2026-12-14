import { cleanupStage } from "./cleanup";
import { denoiseStage } from "./denoise";
import type { AudioStage } from "./stages";

/** In build order. */
export const AUDIO_STAGES: readonly AudioStage[] = [cleanupStage, denoiseStage];
