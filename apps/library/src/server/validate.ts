import type { EditCommand } from "../curate";
import type { StageParams, Stages } from "../manifest";
import { parseStageParams } from "../stages";
import { HttpError } from "./http";
import {
  STAGE_ROWS,
  TAG_KINDS,
  isRecord,
  isTagKey,
  type BulkRequest,
  type Origin,
  type PatchRequest,
  type StageStatuses,
  type TagKey,
  type TagValues,
  type TrackPatch,
} from "./wire";

export function bad(message: string): never {
  throw new HttpError(400, { error: message });
}

export function object(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) bad(`${what} must be an object`);
  return value;
}

export function text(value: unknown, what: string, max = 500): string {
  if (typeof value !== "string" || value.length > max)
    bad(`${what} must be text of at most ${max} characters`);
  return value;
}

function wholeNumber(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    bad(`${what} must be a whole number`);
  return value;
}

function finite(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) bad(`${what} must be a number`);
  return value;
}

function bool(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") bad(`${what} must be true or false`);
  return value;
}

function originOf(record: Record<string, unknown>): Origin {
  const clientId = text(record["clientId"], "clientId", 100);
  if (clientId === "") bad("clientId must not be empty");
  if (record["tabId"] === undefined) return { clientId };
  return { clientId, tabId: text(record["tabId"], "tabId", 100) };
}

function parseRevs(value: unknown): Record<string, number> {
  const entries = Object.entries(object(value, "revs"));
  if (entries.length === 0) bad("revs must name at least one track");
  return Object.fromEntries(entries.map(([id, rev]) => [id, wholeNumber(rev, `revs.${id}`)]));
}

/** Text is trimmed, and empty text removes the tag like `null`. */
function parseTagValues(value: unknown): TagValues {
  const out: TagValues = {};
  for (const [key, raw] of Object.entries(object(value, "tags"))) {
    if (!isTagKey(key)) bad(`unknown tag ${key}`);
    if (raw === null) {
      out[key] = null;
    } else if (TAG_KINDS[key] === "number") {
      out[key] = wholeNumber(raw, key);
    } else {
      const trimmed = text(raw, key).trim();
      out[key] = trimmed === "" ? null : trimmed;
    }
  }
  return out;
}

function parseStages(value: unknown, statuses: StageStatuses): Partial<Stages> {
  const out: Partial<Stages> = {};
  for (const [key, raw] of Object.entries(object(value, "stages"))) {
    const row = STAGE_ROWS.find((s) => s.key === key);
    if (row === undefined) bad(`unknown stage ${key}`);
    const on = bool(raw, key);
    const { live, hint } = statuses[row.key];
    if (on && !live)
      bad(`the ${row.label.toLowerCase()} stage is not available${hint === undefined ? "" : ` (${hint})`}`);
    out[row.key] = on;
  }
  return out;
}

function parseEdit(value: unknown, at: number): EditCommand {
  const record = object(value, `edits[${at}]`);
  const kind = text(record["kind"], "kind", 20);
  switch (kind) {
    case "trim-start":
    case "trim-end": {
      const sec = record["sec"];
      if (sec === null || sec === undefined) return { kind, sec: undefined };
      const n = finite(sec, "sec");
      if (n < 0) bad("sec must not be negative");
      return { kind, sec: n };
    }
    case "duck": {
      const eventId = text(record["eventId"], "eventId", 100);
      const gainDb = record["gainDb"];
      return gainDb === undefined ? { kind, eventId } : { kind, eventId, gainDb: finite(gainDb, "gainDb") };
    }
    case "ignore":
    case "unset":
      return { kind, eventId: text(record["eventId"], "eventId", 100) };
    case "reapply":
    case "discard":
      return { kind };
    default:
      return bad(`unknown edit kind ${kind}`);
  }
}

/** Every field a `PATCH` may carry. */
const PATCH_KEYS: ReadonlySet<string> = new Set([
  "tags",
  "confirm",
  "stages",
  "stageParams",
  "edits",
  "versionLabel",
  "reviewed",
  "excluded",
]);

function tagList(value: unknown): TagKey[] {
  if (!Array.isArray(value)) bad("confirm must be a list of tags");
  return value.map((item: unknown) => {
    const key = text(item, "confirm", 50);
    if (!isTagKey(key)) bad(`unknown tag ${key}`);
    return key;
  });
}

function stageParamsOf(value: unknown): StageParams {
  try {
    return parseStageParams(value);
  } catch (error) {
    return bad(error instanceof Error ? error.message : String(error));
  }
}

/** `statuses` are the server's current stage statuses; a toggle of a stage that is not live is refused. */
export function parsePatch(body: unknown, statuses: StageStatuses): PatchRequest {
  const record = object(body, "body");
  const raw = object(record["patch"], "patch");
  for (const key of Object.keys(raw)) if (!PATCH_KEYS.has(key)) bad(`unknown patch field ${key}`);
  const patch: TrackPatch = {};
  if (raw["tags"] !== undefined) patch.tags = parseTagValues(raw["tags"]);
  if (raw["confirm"] !== undefined) patch.confirm = tagList(raw["confirm"]);
  if (raw["stages"] !== undefined) patch.stages = parseStages(raw["stages"], statuses);
  if (raw["stageParams"] !== undefined) patch.stageParams = stageParamsOf(raw["stageParams"]);
  const edits = raw["edits"];
  if (edits !== undefined) {
    if (!Array.isArray(edits)) bad("edits must be a list");
    patch.edits = edits.map((item: unknown, i) => parseEdit(item, i));
  }
  const label = raw["versionLabel"];
  if (label !== undefined) patch.versionLabel = label === null ? null : text(label, "versionLabel", 100);
  if (raw["reviewed"] !== undefined) patch.reviewed = bool(raw["reviewed"], "reviewed");
  if (raw["excluded"] !== undefined) {
    if (raw["excluded"] !== false) bad("use the CLI `drop` command to drop a track");
    patch.excluded = false;
  }
  return { ...originOf(record), rev: wholeNumber(record["rev"], "rev"), patch };
}

export function parseBulk(body: unknown): BulkRequest {
  const record = object(body, "body");
  const patch = parseTagValues(record["patch"]);
  if (Object.keys(patch).length === 0) bad("patch must change at least one tag");
  return {
    ...originOf(record),
    revs: parseRevs(record["revs"]),
    patch,
    includeConfirmed: bool(record["includeConfirmed"], "includeConfirmed"),
    dryRun: bool(record["dryRun"], "dryRun"),
  };
}

export function parseOrigin(body: unknown): Origin {
  return originOf(object(body, "body"));
}

/**
 * Absent means every track; an empty list builds none and only prunes. Duplicates are dropped, so no track
 * is queued twice in one job.
 */
export function parseIds(body: unknown): string[] | undefined {
  const ids = object(body, "body")["ids"];
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids)) bad("ids must be a list of ids");
  return [...new Set(ids.map((item: unknown) => text(item, "ids", 100)))];
}

export function parseId(body: unknown): string {
  return text(object(body, "body")["id"], "id", 100);
}
