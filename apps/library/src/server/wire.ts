/**
 * Types and pure helpers shared by the server and the client bundle. Imports from Node-using modules must
 * stay `import type`, or Node code reaches the browser.
 */
import type { DroppedEdit, EditCommand } from "../curate";
import { appliedEdits, effectiveTrim } from "../envelope";
import type { StageParams, Stages, Tags, Track } from "../manifest";
import { isAudioStageName, type AudioStageName, type StageOptions } from "../stage-view";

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
  /** Audio stages that are on with a result made under other settings or another input; absent when none. */
  outdatedStages?: AudioStageName[];
}

export interface Summary {
  pendingRemovals: number;
  stages: StageStatuses;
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

/** Fields only the user changes. Each change raises the track's `rev`, is journaled and can conflict. */
export const USER_FIELDS = [
  "tags",
  "stages",
  "stageParams",
  "edits",
  "excluded",
  "versionLabel",
  "reviewedAt",
] as const;
export type UserField = (typeof USER_FIELDS)[number];
export type UserFields = Pick<Track, UserField>;

export interface StageRow {
  key: keyof Stages;
  label: string;
}

/** The one list of stages, in drawing order. Whether each can run comes from the server's `StageStatus`. */
export const STAGE_ROWS: readonly StageRow[] = [
  { key: "chimeTrim", label: "Chime trim" },
  { key: "loudness", label: "Loudness" },
  { key: "leveller", label: "Leveller" },
  { key: "cleanup", label: "Cleanup" },
  { key: "denoise", label: "Denoise" },
  { key: "singerSplit", label: "Singer split" },
];

/** What the server reports about a stage. One that is not live is drawn disabled and cannot be patched. */
export interface StageStatus {
  live: boolean;
  /** Why the stage cannot run here, shown beside its toggle. */
  hint?: string;
  /** The stage's parameter choices, for its panel. */
  options?: StageOptions;
}

export type StageStatuses = Readonly<Record<keyof Stages, StageStatus>>;

/** What the client draws before the first tracks response: every toggle disabled. */
export const STAGES_UNREPORTED: StageStatuses = {
  chimeTrim: { live: false },
  loudness: { live: false },
  leveller: { live: false },
  cleanup: { live: false },
  denoise: { live: false },
  singerSplit: { live: false },
};

export type TagValue = string | number;
/** `null` removes the tag. */
export type TagValues = Partial<Record<TagKey, TagValue | null>>;

export interface TrackPatch {
  tags?: TagValues;
  confirm?: TagKey[];
  stages?: Partial<Stages>;
  /** Replaces the track's stage parameters; `{}` clears them. */
  stageParams?: StageParams;
  edits?: EditCommand[];
  versionLabel?: string | null;
  reviewed?: boolean;
  excluded?: false;
}

/**
 * Who made a write. `clientId` owns the undo history and survives reloads; `tabId` names one open page, so a
 * page can tell its own `changed` events from those of another tab sharing its `clientId`.
 */
export interface Origin {
  clientId: string;
  tabId?: string;
}

export interface PatchRequest extends Origin {
  rev: number;
  patch: TrackPatch;
}

export interface StaleTrack {
  id: string;
  rev: number;
  fields: UserFields;
}

/** The 409 a PATCH gets when its `rev` is not the track's. A type alias, so it fits an HttpError body. */
export type StaleReply = { error: "stale"; current: StaleTrack };

export interface BulkRequest extends Origin {
  revs: Record<string, number>;
  patch: TagValues;
  includeConfirmed: boolean;
  dryRun: boolean;
}

export interface FieldCount {
  changes: number;
  skippedConfirmed: number;
}

export interface BulkResult {
  fields: Partial<Record<TagKey, FieldCount>>;
  rows: TrackRow[];
}

/** `dropped` is present only when a `reapply` left ducks or ignores with no event to sit on. */
export interface PatchReply extends TrackDetail {
  dropped?: DroppedEdit[];
}

export const errorCode = (body: unknown): string | undefined =>
  isRecord(body) && typeof body["error"] === "string" ? body["error"] : undefined;

export type JobKind = "build" | "download" | "stages";

export interface JobStatus {
  kind: JobKind;
  done: number;
  total: number;
  failures: number;
}

export type TrackOutcome = "built" | "unchanged" | "downloaded" | "staged" | "failed";

export type ServerEvent =
  | { type: "hello"; blocked: boolean; job: JobStatus | null }
  | { type: "manifest"; blocked: boolean }
  | { type: "changed"; ids: string[]; clientId: string; tabId?: string }
  | { type: "job-start"; kind: JobKind; total: number }
  | {
      type: "track";
      kind: JobKind;
      id: string;
      done: number;
      total: number;
      outcome: TrackOutcome;
      error?: string;
    }
  | { type: "log"; message: string }
  /** `paths` are old outputs under the library folder; `stages` are stage files no track uses. */
  | { type: "pruned"; paths: string[]; stages: string[] }
  | { type: "job-done"; kind: JobKind; failures: number }
  | {
      type: "stage-progress";
      id: string;
      stage: AudioStageName;
      fraction: number;
      etaSeconds: number | null;
    };

const isJobKind = (value: unknown): value is JobKind =>
  value === "build" || value === "download" || value === "stages";

const isTrackOutcome = (value: unknown): value is TrackOutcome =>
  value === "built" ||
  value === "unchanged" ||
  value === "downloaded" ||
  value === "staged" ||
  value === "failed";

const isTextList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === "string");

const isJobStatus = (value: unknown): value is JobStatus =>
  isRecord(value) &&
  isJobKind(value["kind"]) &&
  typeof value["done"] === "number" &&
  typeof value["total"] === "number" &&
  typeof value["failures"] === "number";

export function isServerEvent(value: unknown): value is ServerEvent {
  if (!isRecord(value)) return false;
  switch (value["type"]) {
    case "hello":
      return typeof value["blocked"] === "boolean" && (value["job"] === null || isJobStatus(value["job"]));
    case "manifest":
      return typeof value["blocked"] === "boolean";
    case "changed":
      return (
        isTextList(value["ids"]) &&
        typeof value["clientId"] === "string" &&
        (value["tabId"] === undefined || typeof value["tabId"] === "string")
      );
    case "job-start":
      return isJobKind(value["kind"]) && typeof value["total"] === "number";
    case "track":
      return (
        isJobKind(value["kind"]) &&
        typeof value["id"] === "string" &&
        typeof value["done"] === "number" &&
        typeof value["total"] === "number" &&
        isTrackOutcome(value["outcome"]) &&
        (value["error"] === undefined || typeof value["error"] === "string")
      );
    case "log":
      return typeof value["message"] === "string";
    case "pruned":
      return isTextList(value["paths"]) && isTextList(value["stages"]);
    case "job-done":
      return isJobKind(value["kind"]) && typeof value["failures"] === "number";
    case "stage-progress":
      return (
        typeof value["id"] === "string" &&
        isAudioStageName(value["stage"]) &&
        typeof value["fraction"] === "number" &&
        (value["etaSeconds"] === null || typeof value["etaSeconds"] === "number")
      );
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

export const isUserField = (value: unknown): value is UserField =>
  typeof value === "string" && USER_FIELDS.some((field) => field === value);

/** A change an undo left alone because it changed after the entry was written: `tags.title`, `edits`. */
export interface SkippedChange {
  ids: string[];
  field: string;
}

export interface UndoResponse {
  rows: TrackRow[];
  skipped: SkippedChange[];
}

const isSkippedChange = (value: unknown): value is SkippedChange =>
  isRecord(value) &&
  typeof value["field"] === "string" &&
  Array.isArray(value["ids"]) &&
  value["ids"].every((id: unknown) => typeof id === "string");

export const isUndoResponse = (value: unknown): value is UndoResponse =>
  isRecord(value) &&
  allRows(value["rows"]) &&
  Array.isArray(value["skipped"]) &&
  value["skipped"].every(isSkippedChange);

export const isBulkResult = (value: unknown): value is BulkResult =>
  isRecord(value) && isRecord(value["fields"]) && allRows(value["rows"]);

const isDroppedEdit = (value: unknown): value is DroppedEdit =>
  isRecord(value) &&
  (value["kind"] === "duck" || value["kind"] === "ignore") &&
  typeof value["eventId"] === "string" &&
  (value["startSec"] === undefined || typeof value["startSec"] === "number");

export const isPatchReply = (value: unknown): value is PatchReply =>
  isRecord(value) &&
  isTrackDetail(value) &&
  (value["dropped"] === undefined ||
    (Array.isArray(value["dropped"]) && value["dropped"].every(isDroppedEdit)));
