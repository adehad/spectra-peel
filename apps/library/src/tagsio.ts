import { readFileSync } from "node:fs";
import { join } from "node:path";
import { trackBasePath, trackOutputPath } from "./build";
import { bumpRev, mergeTags, TAG_KEYS, type Field, type Manifest, type Track } from "./manifest";
import { plainLatin } from "./names";
import { pickMeta, type VideoMeta } from "./ytdlp";

/** `cover` is a filesystem path that `buildTrack` reads, so it never travels through the AI pass. */
const IMPORTABLE_KEYS = TAG_KEYS.filter((key) => key !== "cover");
const NUMERIC_KEYS = new Set<string>(["track", "year"]);
const MIN_YEAR = 600;
const MAX_YEAR = 2100;
const DUPLICATE_FLAG = "duplicate";

export interface Rejection {
  id: string;
  key: string;
  reason: string;
}

function readMeta(metaDir: string, id: string): VideoMeta | undefined {
  try {
    return pickMeta(JSON.parse(readFileSync(join(metaDir, `${id}.json`), "utf8")));
  } catch {
    return undefined;
  }
}

/** With `metaDir`, rows also carry the fetched title and full description so an AI pass can read them. */
export function exportRows(manifest: Manifest, metaDir?: string): string {
  return manifest.tracks
    .map((t) => {
      const tags: Record<string, unknown> = {};
      for (const key of IMPORTABLE_KEYS) {
        const field = t.tags[key];
        if (field !== undefined) tags[key] = field.value;
      }
      const row: Record<string, unknown> = { id: t.id, raw: t.raw };
      if (t.sourceUrl !== undefined) row["sourceUrl"] = t.sourceUrl;
      if (t.description !== undefined) row["description"] = t.description;
      if (t.channel !== undefined) row["channel"] = t.channel;
      const meta = metaDir === undefined ? undefined : readMeta(metaDir, t.id);
      if (meta?.title !== undefined) row["metaTitle"] = meta.title;
      if (meta?.description !== undefined) row["metaDescription"] = meta.description;
      row["tags"] = tags;
      return `${JSON.stringify(row)}\n`;
    })
    .join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRow(line: string, lineNo: number): { id: string; tags: Record<string, unknown> } {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    throw new Error(`line ${lineNo} is not valid JSON`);
  }
  if (!isRecord(row) || typeof row["id"] !== "string") throw new Error(`line ${lineNo} has no string id`);
  const tags = row["tags"] ?? {};
  if (!isRecord(tags)) throw new Error(`line ${lineNo} tags must be an object`);
  return { id: row["id"], tags };
}

function parseField(key: string, raw: unknown): Field<string | number> | string {
  if (!isRecord(raw)) return "must be { value, confidence? }";
  const { value, confidence } = raw;
  if (confidence !== undefined && typeof confidence !== "number") return "confidence must be a number";
  const field = (v: string | number): Field<string | number> => ({
    value: v,
    status: "estimated",
    ...(confidence === undefined ? {} : { confidence }),
  });
  if (NUMERIC_KEYS.has(key)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
      return "must be a positive integer";
    if (key === "year" && (value < MIN_YEAR || value > MAX_YEAR)) {
      return `year must be ${MIN_YEAR}..${MAX_YEAR}`;
    }
    return field(value);
  }
  if (typeof value !== "string" || value.trim().length === 0) return "must be a non-empty string";
  return field(value);
}

function plainTitle(field: Field<string | number>): Field<string | number> {
  return typeof field.value === "string" ? { ...field, value: plainLatin(field.value) } : field;
}

/** Folds every title that is not confirmed to plain Latin, keeping its status. Returns how many changed. */
export function foldTitles(manifest: Manifest): number {
  let changed = 0;
  for (const t of manifest.tracks) {
    const title = t.tags.title;
    if (title === undefined || title.status === "confirmed") continue;
    const value = plainLatin(title.value);
    if (value === title.value) continue;
    t.tags.title = { ...title, value };
    changed++;
    bumpRev(t);
  }
  return changed;
}

/** Rows merge as `estimated`, with titles folded to plain Latin; confirmed fields are never overwritten. A bad field is rejected without dropping its row. */
export function importRows(
  manifest: Manifest,
  jsonl: string,
): { updated: number; unknown: string[]; rejected: Rejection[] } {
  const byId = new Map(manifest.tracks.map((t) => [t.id, t]));
  const unknown: string[] = [];
  const rejected: Rejection[] = [];
  let updated = 0;
  for (const [index, line] of jsonl.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue;
    const row = parseRow(line, index + 1);
    const track = byId.get(row.id);
    if (track === undefined) {
      unknown.push(row.id);
      continue;
    }
    const incoming: Record<string, Field<string | number>> = {};
    for (const [key, raw] of Object.entries(row.tags)) {
      if (key === "cover") {
        rejected.push({ id: row.id, key, reason: "ignored: cover is a file path" });
      } else if (!IMPORTABLE_KEYS.some((k) => k === key)) {
        rejected.push({ id: row.id, key, reason: "unknown tag" });
      } else {
        const parsed = parseField(key, raw);
        if (typeof parsed === "string") rejected.push({ id: row.id, key, reason: parsed });
        else incoming[key] = key === "title" ? plainTitle(parsed) : parsed;
      }
    }
    const before = JSON.stringify(track.tags);
    track.tags = mergeTags(track.tags, incoming);
    if (JSON.stringify(track.tags) !== before) {
      updated++;
      bumpRev(track);
    }
  }
  return { updated, unknown, rejected };
}

/** Paths compare lower-cased because Windows file names are case-insensitive. */
export function findCollisions(manifest: Manifest): string[][] {
  const groups = new Map<string, string[]>();
  for (const t of manifest.tracks) {
    const path = trackOutputPath(t).toLowerCase();
    groups.set(path, [...(groups.get(path) ?? []), t.id]);
  }
  return [...groups.values()].filter((ids) => ids.length > 1);
}

/**
 * Numbers tracks that share a base path (2, 3, ... in id order, the first stays plain) and flags them
 * `duplicate`; tracks that no longer collide lose both. Returns how many tracks changed.
 */
export function assignOutputSuffixes(manifest: Manifest): number {
  const groups = new Map<string, Track[]>();
  for (const t of manifest.tracks) {
    const key = trackBasePath(t).toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const wanted = new Map<Track, number | undefined>();
  for (const members of groups.values()) {
    const sorted = members.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const [index, t] of sorted.entries()) wanted.set(t, index === 0 ? undefined : index + 1);
  }

  // A suffixed name can equal another track's real title, e.g. "X (2)".
  const taken = new Set<string>();
  for (const t of manifest.tracks) if (wanted.get(t) === undefined) taken.add(trackBasePath(t).toLowerCase());
  for (const t of manifest.tracks) {
    let suffix = wanted.get(t);
    if (suffix === undefined) continue;
    while (taken.has(trackOutputPath({ ...t, outputSuffix: suffix }).toLowerCase())) suffix++;
    taken.add(trackOutputPath({ ...t, outputSuffix: suffix }).toLowerCase());
    wanted.set(t, suffix);
  }

  let changed = 0;
  for (const t of manifest.tracks) {
    const suffix = wanted.get(t);
    const flagged = t.flags.includes(DUPLICATE_FLAG);
    if (t.outputSuffix === suffix && flagged === (suffix !== undefined)) continue;
    changed++;
    if (suffix === undefined) {
      delete t.outputSuffix;
      t.flags = t.flags.filter((f) => f !== DUPLICATE_FLAG);
    } else {
      t.outputSuffix = suffix;
      if (!flagged) t.flags = [...t.flags, DUPLICATE_FLAG];
    }
  }
  return changed;
}
