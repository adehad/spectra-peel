import { create } from "zustand";
import type { Track } from "../../src/manifest";
import {
  STAGES_UNREPORTED,
  type BuildState,
  type JobStatus,
  type Summary,
  type TagKey,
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

/** A field value typed but not yet saved. `conflict` marks one the server refused because the track moved on. */
export interface Draft {
  id: string;
  key: TagKey;
  text: string;
  conflict: boolean;
}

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
  online: boolean;
  blocked: boolean;
  job: JobStatus | null;
  jobsFinished: number;
  notice: string;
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
  online: true,
  blocked: false,
  job: null,
  jobsFinished: 0,
  notice: "",
}));

export const draftKey = (id: string, key: TagKey): string => `${id}:${key}`;
