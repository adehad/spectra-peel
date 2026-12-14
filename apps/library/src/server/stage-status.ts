import type { Paths } from "../build";
import type { Stages } from "../manifest";
import { cleanupCheck, denoiseCheck, levellerCheck } from "../stage-meta";
import type { StageStatus, StageStatuses } from "./wire";

/** Whether a stage can run on this server: its code ships, and any model and runtime it needs are here. */
export type StatusCheck = (paths: Paths) => Promise<StageStatus>;

const ready: StatusCheck = () => Promise.resolve({ live: true });
const comingLater: StatusCheck = () => Promise.resolve({ live: false, hint: "coming later" });

/** One check per stage. A processing stage replaces its check when it ships. */
export const STAGE_CHECKS: Readonly<Record<keyof Stages, StatusCheck>> = {
  chimeTrim: ready,
  loudness: ready,
  leveller: levellerCheck,
  cleanup: cleanupCheck,
  denoise: denoiseCheck,
  singerSplit: comingLater,
};

/** The statuses `GET /api/tracks` reports and `PATCH` checks a stage toggle against. */
export async function stageStatuses(paths: Paths): Promise<StageStatuses> {
  const [chimeTrim, loudness, leveller, cleanup, denoise, singerSplit] = await Promise.all([
    STAGE_CHECKS.chimeTrim(paths),
    STAGE_CHECKS.loudness(paths),
    STAGE_CHECKS.leveller(paths),
    STAGE_CHECKS.cleanup(paths),
    STAGE_CHECKS.denoise(paths),
    STAGE_CHECKS.singerSplit(paths),
  ]);
  return { chimeTrim, loudness, leveller, cleanup, denoise, singerSplit };
}
