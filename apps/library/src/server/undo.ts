import { appliedEdits } from "../envelope";
import { labelOwner } from "../ledger";
import { setFlag, type Manifest, type Track } from "../manifest";
import { canonical, setField, snapshot } from "./fields";
import { HttpError } from "./http";
import type { JournalChange, JournalEntry } from "./journal";
import type { SkippedChange } from "./wire";

export interface UndoOutcome {
  /** Tracks whose fields were reverted; each one's `rev` went up by one. */
  ids: string[];
  skipped: SkippedChange[];
}

const fieldName = (change: JournalChange): string =>
  change.key === undefined ? change.field : `${change.field}.${change.key}`;

function currentValue(track: Track, change: JournalChange): unknown {
  return change.key === undefined ? snapshot(track)[change.field] : (track.tags[change.key] ?? null);
}

function revert(track: Track, change: JournalChange): void {
  const { key } = change;
  if (key === undefined) {
    setField(track, change.field, change.before);
    return;
  }
  const others = Object.entries(track.tags).filter(([k]) => k !== key);
  setField(
    track,
    "tags",
    Object.fromEntries(change.before === null ? others : [...others, [key, change.before]]),
  );
}

/**
 * Restores the `before` value of every field and tag in the entry that still holds its `after` value,
 * and raises the `rev` of each track it touches. Only the keys the entry names are compared. Anything that
 * changed since is left alone and reported in `skipped`; when nothing is left to revert, `409 changed`.
 * It changes `manifest` in place and may throw part way, so it must run inside `ManifestStore.mutate`, which
 * puts every track back when it throws.
 */
export function undoEntry(manifest: Manifest, entry: JournalEntry): UndoOutcome {
  const byId = new Map(manifest.tracks.map((t) => [t.id, t]));
  const skipped: SkippedChange[] = [];
  const touched = new Map<string, Track>();
  for (const change of entry.changes) {
    const track = byId.get(change.id);
    if (track === undefined || canonical(currentValue(track, change)) !== canonical(change.after)) {
      skipped.push({ ids: [change.id], field: fieldName(change) });
      continue;
    }
    revert(track, change);
    touched.set(track.id, track);
    if (change.field === "edits" && track.analysis !== undefined) {
      setFlag(track, "edits-stale", appliedEdits(track.edits, track.analysis.inputStamp).stale);
    }
  }
  for (const track of touched.values()) {
    const label = track.excluded === true ? undefined : track.versionLabel;
    const owner = label === undefined ? undefined : labelOwner(manifest, track, label);
    if (owner !== undefined) {
      throw new HttpError(409, {
        error: "label-taken",
        message: `${owner} now uses "${label ?? ""}"`,
        owner,
      });
    }
  }
  if (touched.size === 0) throw new HttpError(409, { error: "changed", skipped });
  for (const track of touched.values()) track.rev += 1;
  return { ids: [...touched.keys()], skipped };
}
