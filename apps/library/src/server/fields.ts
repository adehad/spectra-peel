import {
  DEFAULT_STAGES,
  withDefaultStages,
  type Edits,
  type StageParams,
  type Stages,
  type Tags,
  type Track,
} from "../manifest";
import { parseStageParams } from "../stages";
import { TAG_KINDS, USER_FIELDS, isRecord, isTagKey, type UserField, type UserFields } from "./wire";

export interface FieldChange {
  id: string;
  field: UserField;
  before: unknown;
  after: unknown;
}

/** Copies of the user-owned fields; an absent field is `null`. */
export interface FieldSnapshot {
  readonly tags: Tags;
  readonly stages: Stages;
  readonly stageParams: StageParams | null;
  readonly edits: Edits | null;
  readonly excluded: boolean | null;
  readonly versionLabel: string | null;
  readonly reviewedAt: string | null;
}

const sortKeys = (value: unknown): unknown =>
  isRecord(value)
    ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))))
    : value;

/** JSON with object keys sorted, so equal values compare equal whatever order their keys were set in. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key: string, v: unknown) => sortKeys(v));

const copy = <T>(value: T | undefined): T | null => (value === undefined ? null : structuredClone(value));

export function snapshot(track: Track): FieldSnapshot {
  return {
    tags: structuredClone(track.tags),
    stages: structuredClone(track.stages),
    stageParams: copy(track.stageParams),
    edits: copy(track.edits),
    excluded: copy(track.excluded),
    versionLabel: copy(track.versionLabel),
    reviewedAt: copy(track.reviewedAt),
  };
}

export function userFields(track: Track): UserFields {
  return {
    tags: track.tags,
    stages: track.stages,
    ...(track.stageParams === undefined ? {} : { stageParams: track.stageParams }),
    ...(track.edits === undefined ? {} : { edits: track.edits }),
    ...(track.excluded === undefined ? {} : { excluded: track.excluded }),
    ...(track.versionLabel === undefined ? {} : { versionLabel: track.versionLabel }),
    ...(track.reviewedAt === undefined ? {} : { reviewedAt: track.reviewedAt }),
  };
}

const STATUSES: ReadonlySet<unknown> = new Set(["source", "estimated", "confirmed"]);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function isField(value: unknown, kind: "text" | "number"): boolean {
  if (!isRecord(value) || !STATUSES.has(value["status"])) return false;
  const v = value["value"];
  const typed = kind === "number" ? typeof v === "number" : typeof v === "string";
  return typed && (value["confidence"] === undefined || isNumber(value["confidence"]));
}

function isTags(value: unknown): value is Tags {
  return (
    isRecord(value) && Object.entries(value).every(([key, f]) => isTagKey(key) && isField(f, TAG_KINDS[key]))
  );
}

/** Every stage present is a boolean; a snapshot taken before a stage existed lacks it. */
function isStoredStages(value: unknown): value is Partial<Stages> {
  return (
    isRecord(value) &&
    Object.keys(DEFAULT_STAGES).every((key) => value[key] === undefined || typeof value[key] === "boolean")
  );
}

function isDuck(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value["eventId"] === "string" &&
    isNumber(value["startSec"]) &&
    isNumber(value["endSec"]) &&
    isNumber(value["gainDb"])
  );
}

function isEdits(value: unknown): value is Edits {
  if (!isRecord(value) || typeof value["inputStamp"] !== "string") return false;
  const { ducks, ignored, trimStartSec, trimEndSec } = value;
  return (
    Array.isArray(ducks) &&
    ducks.every(isDuck) &&
    Array.isArray(ignored) &&
    ignored.every((id: unknown) => typeof id === "string") &&
    (trimStartSec === undefined || isNumber(trimStartSec)) &&
    (trimEndSec === undefined || isNumber(trimEndSec))
  );
}

function invalid(field: UserField): never {
  throw new Error(`invalid ${field} value`);
}

/** Sets one user-owned field from a snapshot value; `null` removes an optional field. */
export function setField(track: Track, field: UserField, value: unknown): void {
  switch (field) {
    case "tags":
      if (!isTags(value)) invalid(field);
      track.tags = structuredClone(value);
      return;
    case "stages":
      if (!isStoredStages(value)) invalid(field);
      track.stages = withDefaultStages(value);
      return;
    case "stageParams":
      if (value === null) delete track.stageParams;
      else track.stageParams = parseStageParams(value);
      return;
    case "edits":
      if (value === null) delete track.edits;
      else if (isEdits(value)) track.edits = structuredClone(value);
      else invalid(field);
      return;
    case "excluded":
      if (value === null || value === false) delete track.excluded;
      else if (value === true) track.excluded = true;
      else invalid(field);
      return;
    case "versionLabel":
      if (value === null) delete track.versionLabel;
      else if (typeof value === "string") track.versionLabel = value;
      else invalid(field);
      return;
    case "reviewedAt":
      if (value === null) delete track.reviewedAt;
      else if (typeof value === "string") track.reviewedAt = value;
      else invalid(field);
      return;
  }
}

/** Puts back a snapshot of this same track as it was, without checking it: it may hold values a check would refuse. */
export function restore(track: Track, saved: FieldSnapshot): void {
  track.tags = structuredClone(saved.tags);
  track.stages = structuredClone(saved.stages);
  if (saved.stageParams === null) delete track.stageParams;
  else track.stageParams = structuredClone(saved.stageParams);
  if (saved.edits === null) delete track.edits;
  else track.edits = structuredClone(saved.edits);
  if (saved.excluded === null) delete track.excluded;
  else track.excluded = saved.excluded;
  if (saved.versionLabel === null) delete track.versionLabel;
  else track.versionLabel = saved.versionLabel;
  if (saved.reviewedAt === null) delete track.reviewedAt;
  else track.reviewedAt = saved.reviewedAt;
}

export function diff(id: string, before: FieldSnapshot, after: FieldSnapshot): FieldChange[] {
  return USER_FIELDS.filter((field) => canonical(before[field]) !== canonical(after[field])).map((field) => ({
    id,
    field,
    before: before[field],
    after: after[field],
  }));
}
