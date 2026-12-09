import type { EditCommand } from "../../src/curate";
import type { PeakEvent } from "../../src/manifest";

export type Suggested = "trim" | "duck" | "ignore";

/** Edge events are usually mic bumps worth cutting; a long loud middle passage is usually the music. */
export function suggestAction(event: PeakEvent): Suggested {
  if (event.position !== "middle") return "trim";
  return event.kind === "sustained" ? "ignore" : "duck";
}

export function trimFor(event: PeakEvent): EditCommand | undefined {
  if (event.position === "head") return { kind: "trim-start", sec: event.endSec };
  if (event.position === "tail") return { kind: "trim-end", sec: event.startSec };
  return undefined;
}

const MIN_SHOWN_DUCK_DB = 0.1;

/**
 * The duck depth shown for an event: its overshoot rounded as `formatDb` shows it, and never less than a tenth
 * of a decibel, so the field never reads 0. Ducking by the default sends no depth, and the server uses the
 * exact overshoot.
 */
export const defaultDuckDb = (event: PeakEvent): number =>
  -Math.max(MIN_SHOWN_DUCK_DB, Number(event.overCeilingDb.toFixed(1)));
