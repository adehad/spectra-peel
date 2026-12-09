import { appliedEdits, effectiveTrim } from "../../src/envelope";
import type { Trim } from "../../src/ffmpeg";
import type { Track } from "../../src/manifest";

/** Seconds on the input timeline. */
export interface View {
  start: number;
  end: number;
}

const ZOOM_HALF_SEC = 3;
const MIN_VIEW_SEC = 0.05;

export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const span = (view: View): number => Math.max(1e-6, view.end - view.start);
export const timeToX = (t: number, view: View, width: number): number =>
  ((t - view.start) / span(view)) * width;
export const xToTime = (x: number, view: View, width: number): number =>
  view.start + (x / Math.max(1, width)) * span(view);

export function clampView(start: number, length: number, duration: number): View {
  const len = Math.min(Math.max(length, MIN_VIEW_SEC), duration);
  const from = clamp(start, 0, Math.max(0, duration - len));
  return { start: from, end: from + len };
}

export const zoomAround = (t: number, duration: number, half = ZOOM_HALF_SEC): View =>
  clampView(t - half, 2 * half, duration);

export function zoomBy(view: View, factor: number, duration: number): View {
  const length = span(view) * factor;
  return clampView((view.start + view.end) / 2 - length / 2, length, duration);
}

export function greyRegions(trim: Trim, duration: number): View[] {
  const out: View[] = [];
  if (trim.startSec > 0) out.push({ start: 0, end: Math.min(trim.startSec, duration) });
  if (trim.endSec < duration) out.push({ start: Math.max(0, trim.endSec), end: duration });
  return out;
}

/** `staleTrim` is the trim the user set against an older input, drawn greyed until re-applied or discarded. */
export function trimsOf(
  track: Pick<Track, "analysis" | "edits">,
  duration: number,
): { trim: Trim; staleTrim: Trim | undefined } {
  const analysis = track.analysis;
  if (analysis === undefined) return { trim: { startSec: 0, endSec: duration }, staleTrim: undefined };
  const applied = appliedEdits(track.edits, analysis.inputStamp);
  return {
    trim: effectiveTrim(analysis.trim, applied.edits),
    staleTrim:
      applied.stale && track.edits !== undefined ? effectiveTrim(analysis.trim, track.edits) : undefined,
  };
}

/** Where to centre a stroke `lineWidth` device pixels wide near `x` so it covers whole pixels. */
export const crisp = (x: number, lineWidth: number): number => Math.round(x - lineWidth / 2) + lineWidth / 2;

export const editsStale = (track: Pick<Track, "analysis" | "edits">): boolean =>
  track.analysis !== undefined && appliedEdits(track.edits, track.analysis.inputStamp).stale;
