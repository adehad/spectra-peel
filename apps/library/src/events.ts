import { createHash } from "node:crypto";
import type { Trim } from "./ffmpeg";
import type { EventKind, EventPosition, PeakEvent } from "./manifest";

export const EVENT_WINDOW_MS = 50;
export const EVENT_WINDOW_SEC = EVENT_WINDOW_MS / 1000;
export const EVENT_MERGE_MS = 300;
export const EDGE_SEC = 10;
export const MAX_EVENTS = 20;
const CLICK_UNDER_MS = 200;
const BURST_UP_TO_MS = 2000;

export interface FindEventsRequest {
  trim: Trim;
  wantedGainDb: number;
  ceilingDbtp: number;
  inputStamp: string;
}

export function eventId(inputStamp: string, startSec: number): string {
  return createHash("sha256")
    .update(`${inputStamp}|${Math.round(startSec * 100)}`)
    .digest("hex")
    .slice(0, 12);
}

const round = (x: number, places: number): number => Math.round(x * 10 ** places) / 10 ** places;

function kindOf(durationMs: number): EventKind {
  if (durationMs < CLICK_UNDER_MS) return "click";
  return durationMs <= BURST_UP_TO_MS ? "burst" : "sustained";
}

function positionOf(startSec: number, endSec: number, trim: Trim): EventPosition {
  if (startSec - trim.startSec < EDGE_SEC) return "head";
  if (trim.endSec - endSec < EDGE_SEC) return "tail";
  return "middle";
}

/**
 * A window is hot when its true peak plus `wantedGainDb` passes `ceilingDbtp`. Hot windows with less than
 * `EVENT_MERGE_MS` between them form one event. Durations are counted in whole windows so the kind
 * boundaries are exact.
 */
export function findEvents(windowPeaksDb: ArrayLike<number>, req: FindEventsRequest): PeakEvent[] {
  if (!Number.isFinite(req.wantedGainDb)) return [];
  const runs: { first: number; last: number; peak: number }[] = [];
  const mergeWindows = EVENT_MERGE_MS / EVENT_WINDOW_MS;
  for (let w = 0; w < windowPeaksDb.length; w++) {
    const peak = windowPeaksDb[w] ?? -Infinity;
    if (!(peak + req.wantedGainDb > req.ceilingDbtp)) continue;
    const previous = runs.at(-1);
    if (previous !== undefined && w - previous.last - 1 < mergeWindows) {
      previous.last = w;
      previous.peak = Math.max(previous.peak, peak);
    } else {
      runs.push({ first: w, last: w, peak });
    }
  }
  const events = runs.map((run): PeakEvent => {
    const startSec = round(req.trim.startSec + run.first * EVENT_WINDOW_SEC, 3);
    const endSec = Math.min(round(req.trim.startSec + (run.last + 1) * EVENT_WINDOW_SEC, 3), req.trim.endSec);
    return {
      id: eventId(req.inputStamp, startSec),
      startSec,
      endSec,
      peakDbtp: round(run.peak, 2),
      overCeilingDb: round(run.peak + req.wantedGainDb - req.ceilingDbtp, 2),
      position: positionOf(startSec, endSec, req.trim),
      kind: kindOf((run.last - run.first + 1) * EVENT_WINDOW_MS),
    };
  });
  return events
    .toSorted((a, b) => b.overCeilingDb - a.overCeilingDb)
    .slice(0, MAX_EVENTS)
    .toSorted((a, b) => a.startSec - b.startSec);
}
