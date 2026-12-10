import type { Analysis, BuildResult } from "../../src/manifest";
import { formatDb } from "./format";

/** A is the input, B the build, S the input after the audio stages, on the input timeline. */
export type Side = "A" | "B" | "S";

export const AUDITION_SEC = 2;

export function toOutput(inputSec: number, result: Pick<BuildResult, "trim">): number {
  return Math.min(Math.max(0, inputSec - result.trim.startSec), result.trim.endSec - result.trim.startSec);
}

export const toInput = (outputSec: number, result: Pick<BuildResult, "trim">): number =>
  outputSec + result.trim.startSec;

export interface AbGains {
  a: number;
  b: number;
}

/**
 * Level-matches A and B by their measured loudness so neither wins by being louder: the louder side is cut
 * by the difference and nothing is ever boosted, so neither can clip. Without both measurements it falls
 * back to the build gain, which is measured against the stage output rather than the input.
 */
export function abGainDb(
  result: Pick<BuildResult, "gainDb" | "outputLufs"> | undefined,
  analysis: Pick<Analysis, "integratedLufs"> | undefined,
): AbGains {
  if (result === undefined) return { a: 0, b: 0 };
  const source = analysis?.integratedLufs;
  const output = result.outputLufs;
  const diff = source == null || output == null ? result.gainDb : output - source;
  return { a: diff < 0 ? diff : 0, b: diff > 0 ? -diff : 0 };
}

/** Says which side was lowered and by how much, or null when the cut would show as 0.0 dB. */
export function matchText(gains: AbGains): string | null {
  const [side, db, other]: [Side, number, Side] =
    gains.a < gains.b ? ["A", gains.a, "B"] : ["B", gains.b, "A"];
  return Number(db.toFixed(1)) === 0 ? null : `${side} ${formatDb(db)} to match ${other}'s loudness`;
}
