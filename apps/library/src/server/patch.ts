import { applyEdit, undropTrack, type DroppedEdit } from "../curate";
import { appliedEdits } from "../envelope";
import { LabelTakenError, labelOwner, setVersionLabel } from "../ledger";
import { setFlag, type Manifest, type Tags, type Track } from "../manifest";
import { diff, restore, snapshot, type FieldChange } from "./fields";
import { HttpError } from "./http";
import { TAG_ORDER, type TagValues, type TrackPatch } from "./wire";

export interface AppliedPatch {
  changes: FieldChange[];
  dropped: DroppedEdit[];
}

/** A curate or ledger rule (an edit, a label, an un-drop) refused the request. Anything else those calls throw is a fault. */
class RuleError extends Error {}

/** The curate and ledger rules refuse with a plain `Error` (or `LabelTakenError`); a `TypeError` and the like mean bad data. */
function rule<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw new RuleError(error.message);
    throw error;
  }
}

/** Typed values are stored as written; user input is never folded to plain Latin. */
function setTags(track: Track, values: TagValues): void {
  const tags: Tags = { ...track.tags };
  for (const key of TAG_ORDER) {
    const value = values[key];
    if (value === undefined) continue;
    if (value === null) {
      delete tags[key];
      continue;
    }
    const current = tags[key];
    if (current?.value === value && current.status === "confirmed") continue;
    Object.assign(tags, { [key]: { value, status: "confirmed" } });
  }
  track.tags = tags;
}

function applyParts(manifest: Manifest, track: Track, patch: TrackPatch, now: () => Date): DroppedEdit[] {
  const dropped: DroppedEdit[] = [];
  const label = patch.versionLabel;
  if (label !== undefined) {
    rule(() => {
      setVersionLabel(manifest, track, label ?? undefined);
    });
  }
  if (patch.tags !== undefined) setTags(track, patch.tags);
  for (const key of patch.confirm ?? []) {
    const field = track.tags[key];
    if (field !== undefined && field.status !== "confirmed") {
      Object.assign(track.tags, { [key]: { value: field.value, status: "confirmed" } });
    }
  }
  if (patch.stages !== undefined) track.stages = { ...track.stages, ...patch.stages };
  if (patch.stageParams !== undefined) {
    if (Object.keys(patch.stageParams).length === 0) delete track.stageParams;
    else track.stageParams = patch.stageParams;
  }
  for (const command of patch.edits ?? []) {
    dropped.push(...rule(() => applyEdit(track, command)));
  }
  if (patch.reviewed === true) track.reviewedAt = now().toISOString();
  if (patch.reviewed === false) delete track.reviewedAt;
  if (patch.excluded === false) {
    rule(() => {
      undropTrack(manifest, track);
    });
  }
  return dropped;
}

/** Who holds the label a refused patch needed: the label it set, else the track's own label on an un-drop. */
function labelHolder(manifest: Manifest, track: Track, patch: TrackPatch): string | undefined {
  const label = typeof patch.versionLabel === "string" ? patch.versionLabel.trim() : track.versionLabel;
  return label === undefined || label === "" ? undefined : labelOwner(manifest, track, label);
}

/**
 * Applies the whole patch or none of it, and returns the user-owned fields it changed and the edits a
 * `reapply` could not place. User-written tags are stored as confirmed. `rev` goes up by exactly one when
 * anything changed.
 */
export function applyPatch(
  manifest: Manifest,
  track: Track,
  patch: TrackPatch,
  now: () => Date = () => new Date(),
): AppliedPatch {
  const rev = track.rev;
  const before = snapshot(track);
  let dropped: DroppedEdit[];
  try {
    dropped = applyParts(manifest, track, patch, now);
  } catch (error) {
    restore(track, before);
    track.rev = rev;
    if (error instanceof LabelTakenError) {
      const owner = labelHolder(manifest, track, patch);
      throw new HttpError(409, {
        error: "label-taken",
        message: error.message,
        ...(owner === undefined ? {} : { owner }),
      });
    }
    if (error instanceof RuleError) throw new HttpError(400, { error: error.message });
    throw error;
  }
  if (patch.edits !== undefined && track.analysis !== undefined) {
    setFlag(track, "edits-stale", appliedEdits(track.edits, track.analysis.inputStamp).stale);
  }
  const changes = diff(track.id, before, snapshot(track));
  track.rev = rev + (changes.length > 0 ? 1 : 0);
  return { changes, dropped };
}
