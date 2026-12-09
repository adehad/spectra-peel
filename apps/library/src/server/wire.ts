/**
 * Types and pure helpers shared by the server and the client bundle. Imports from Node-using modules must
 * stay `import type`, or Node code reaches the browser.
 */
import { appliedEdits, effectiveTrim } from "../envelope";
import type { Tags, Track } from "../manifest";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type TagKey = keyof Tags;

export const TAG_KINDS: Readonly<Record<TagKey, "text" | "number">> = {
  title: "text",
  titleArabic: "text",
  performer: "text",
  poet: "text",
  collection: "text",
  track: "number",
  genre: "text",
  year: "number",
  maqam: "text",
  cover: "text",
};

export const TAG_ORDER: readonly TagKey[] = [
  "title",
  "titleArabic",
  "performer",
  "poet",
  "collection",
  "track",
  "genre",
  "year",
  "maqam",
  "cover",
];

export const TAG_LABELS: Readonly<Record<TagKey, string>> = {
  title: "Title",
  titleArabic: "Arabic",
  performer: "Performer",
  poet: "Poet",
  collection: "Collection",
  track: "Track",
  genre: "Genre",
  year: "Year",
  maqam: "Maqam",
  cover: "Cover",
};

export const isTagKey = (key: string): key is TagKey => Object.hasOwn(TAG_KINDS, key);

/** Peaks files count samples at the pipeline's decode rate. */
export const PEAKS_RATE = 48_000;

export type BuildState = "built" | "stale" | "failed";

export interface TrackRow {
  id: string;
  rev: number;
  raw: string;
  category: string;
  tags: Tags;
  flags: string[];
  state: BuildState;
  buildError?: string;
  excluded: boolean;
  versionLabel?: string;
  reviewedAt?: string;
  eventCount: number;
  handledEvents: number;
  /** The 64 px cover thumbnail. */
  coverUrl: string;
}

export interface Summary {
  pendingRemovals: number;
}

export interface TracksResponse {
  rows: TrackRow[];
  summary: Summary;
}

export interface TrackDetail {
  track: Track;
  row: TrackRow;
}

export type EventStatus = "ducked" | "ignored" | "trimmed" | "limiter";

/** How the next build treats each analysed event. Edits made against another input count as none. */
export function eventStatuses(track: Pick<Track, "analysis" | "edits">): Map<string, EventStatus> {
  const out = new Map<string, EventStatus>();
  const analysis = track.analysis;
  if (analysis === undefined) return out;
  const { edits } = appliedEdits(track.edits, analysis.inputStamp);
  const trim = effectiveTrim(analysis.trim, edits);
  const ducked = new Set(edits?.ducks.map((d) => d.eventId));
  const ignored = new Set(edits?.ignored);
  for (const e of analysis.events) {
    let status: EventStatus = "limiter";
    if (ducked.has(e.id)) status = "ducked";
    else if (ignored.has(e.id)) status = "ignored";
    else if (e.endSec <= trim.startSec || e.startSec >= trim.endSec) status = "trimmed";
    out.set(e.id, status);
  }
  return out;
}

/** The Review queue: kept tracks with an estimated tag, stale edits, or events and no review yet. */
export function needsReview(row: TrackRow): boolean {
  if (row.excluded) return false;
  return (
    TAG_ORDER.some((key) => row.tags[key]?.status === "estimated") ||
    row.flags.includes("edits-stale") ||
    (row.eventCount > 0 && row.reviewedAt === undefined)
  );
}

export type ServerEvent = { type: "hello"; blocked: boolean } | { type: "manifest"; blocked: boolean };

export function isServerEvent(value: unknown): value is ServerEvent {
  if (!isRecord(value)) return false;
  switch (value["type"]) {
    case "hello":
    case "manifest":
      return typeof value["blocked"] === "boolean";
    default:
      return false;
  }
}

const isTrackRow = (value: unknown): value is TrackRow =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["rev"] === "number" &&
  isRecord(value["tags"]);

const allRows = (value: unknown): boolean => Array.isArray(value) && value.every(isTrackRow);

export const isTracksResponse = (value: unknown): value is TracksResponse =>
  isRecord(value) && allRows(value["rows"]) && isRecord(value["summary"]);

export const isTrackDetail = (value: unknown): value is TrackDetail =>
  isRecord(value) && isRecord(value["track"]) && isTrackRow(value["row"]);
