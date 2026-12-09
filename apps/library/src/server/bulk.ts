import type { Field, Manifest, Track } from "../manifest";
import type { FieldChange } from "./fields";
import { applyPatch } from "./patch";
import { TAG_ORDER, type FieldCount, type TagKey, type TagValue, type TagValues } from "./wire";

type Outcome = "change" | "skip" | "same";

function outcome(
  field: Field<string> | Field<number> | undefined,
  value: TagValue | null,
  includeConfirmed: boolean,
): Outcome {
  if (value === null ? field === undefined : field?.value === value && field.status === "confirmed")
    return "same";
  return field?.status === "confirmed" && !includeConfirmed ? "skip" : "change";
}

const keysOf = (values: TagValues): TagKey[] => TAG_ORDER.filter((key) => values[key] !== undefined);

export function bulkCounts(
  tracks: readonly Track[],
  values: TagValues,
  includeConfirmed: boolean,
): Partial<Record<TagKey, FieldCount>> {
  const counts: Partial<Record<TagKey, FieldCount>> = {};
  for (const key of keysOf(values)) {
    const value = values[key] ?? null;
    const count: FieldCount = { changes: 0, skippedConfirmed: 0 };
    for (const t of tracks) {
      const o = outcome(t.tags[key], value, includeConfirmed);
      if (o === "change") count.changes += 1;
      else if (o === "skip") count.skippedConfirmed += 1;
    }
    counts[key] = count;
  }
  return counts;
}

/** The part of a bulk patch that changes this track; confirmed values stay unless `includeConfirmed`. */
function bulkPatchFor(track: Track, values: TagValues, includeConfirmed: boolean): TagValues {
  const out: TagValues = {};
  for (const key of keysOf(values)) {
    const value = values[key] ?? null;
    if (outcome(track.tags[key], value, includeConfirmed) === "change") out[key] = value;
  }
  return out;
}

export function applyBulk(
  manifest: Manifest,
  tracks: readonly Track[],
  values: TagValues,
  includeConfirmed: boolean,
): FieldChange[] {
  return tracks.flatMap((track) => {
    const tags = bulkPatchFor(track, values, includeConfirmed);
    return Object.keys(tags).length === 0 ? [] : applyPatch(manifest, track, { tags }).changes;
  });
}
