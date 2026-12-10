import { create } from "zustand";
import type { Track } from "../../src/manifest";
import type { StageProgressView } from "../../src/stage-view";
import {
  STAGES_UNREPORTED,
  type BuildState,
  type FieldCount,
  type JobStatus,
  type Summary,
  type TagKey,
  type TagValue,
  type TrackRow,
} from "../../src/server/wire";

export type Tab = "review" | "library";

export interface Filters {
  text: string;
  collection: string;
  state: BuildState | "";
  flag: string;
}

export const NO_FILTERS: Filters = { text: "", collection: "", state: "", flag: "" };

/**
 * A field value typed but not yet saved. `base` is the saved value when typing began, `null` for no tag.
 * `conflict` marks one whose saved value moved on since, so it is only sent when the user re-applies it.
 */
export interface Draft {
  id: string;
  key: TagKey;
  text: string;
  base: TagValue | null;
  conflict: boolean;
}

/**
 * The bulk bar's inputs and last preview, kept here so they outlive the bar while the editor covers the
 * table. `result` belongs to the request string it answered.
 */
export interface BulkDraft {
  key: TagKey;
  text: string;
  /** An empty value removes the field only when this is ticked, so a forgotten value cannot clear it. */
  clear: boolean;
  includeConfirmed: boolean;
  round: number;
  result: { request: string; count: FieldCount } | null;
}

const NO_BULK: BulkDraft = {
  key: "performer",
  text: "",
  clear: false,
  includeConfirmed: false,
  round: 0,
  result: null,
};

export interface LibraryState {
  loaded: boolean;
  rows: ReadonlyMap<string, TrackRow>;
  order: readonly string[];
  summary: Summary;
  tab: Tab;
  filters: Filters;
  /** The row set as it was when the view was opened, filtered or refreshed. */
  frozen: readonly string[];
  selected: ReadonlySet<string>;
  openId: string | null;
  details: ReadonlyMap<string, Track>;
  drafts: ReadonlyMap<string, Draft>;
  bulk: BulkDraft;
  online: boolean;
  blocked: boolean;
  job: JobStatus | null;
  jobsFinished: number;
  notice: string;
  /** The running audio stage of each track, by track id then stage, until that track's next `track` event. */
  stageProgress: ReadonlyMap<string, Partial<Record<string, StageProgressView>>>;
}

export const useLibrary = create<LibraryState>()(() => ({
  loaded: false,
  rows: new Map(),
  order: [],
  summary: { pendingRemovals: 0, stages: STAGES_UNREPORTED },
  tab: "review",
  filters: NO_FILTERS,
  frozen: [],
  selected: new Set(),
  openId: null,
  details: new Map(),
  drafts: new Map(),
  bulk: NO_BULK,
  online: true,
  blocked: false,
  job: null,
  jobsFinished: 0,
  notice: "",
  stageProgress: new Map(),
}));

export const draftKey = (id: string, key: TagKey): string => `${id}:${key}`;
