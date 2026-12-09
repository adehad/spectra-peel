import { inputDuration } from "./envelope";
import { eventId } from "./events";
import { pairKey } from "./groups";
import { LabelTakenError, labelOwner } from "./ledger";
import {
  TAG_KEYS,
  bumpRev,
  type Duck,
  type Edits,
  type FieldStatus,
  type Manifest,
  type PeakEvent,
  type Tags,
  type Track,
} from "./manifest";

export interface Conflict {
  key: string;
  keep: string;
  drop: string;
}

export class DropConflictError extends Error {
  readonly conflicts: readonly Conflict[];

  constructor(conflicts: readonly Conflict[]) {
    const listed = conflicts.map((c) => `${c.key}: kept "${c.keep}", dropped "${c.drop}"`).join("; ");
    super(
      `confirmed tags differ (${listed}); name each key to take from the dropped track or retain on the kept one`,
    );
    this.conflicts = conflicts;
  }
}

/** Which side wins each conflicting confirmed tag: `take` the dropped value or `retain` the kept one. */
export interface Resolution {
  take?: ReadonlySet<string>;
  retain?: ReadonlySet<string>;
}

/** One field a drop changed, so the drop can be undone. `from` is undefined when the field was absent. */
export interface Change {
  id: string;
  key: string;
  from: unknown;
  to: unknown;
}

const RANK: Record<FieldStatus, number> = { source: 0, estimated: 1, confirmed: 2 };

/**
 * Each field takes the higher-status value, so a confirmed value beats an estimated one, and the kept track
 * wins ties. Two different confirmed values conflict unless the resolution names the key.
 */
export function mergeForDrop(
  keep: Tags,
  drop: Tags,
  resolution: Resolution = {},
): { tags: Tags; conflicts: Conflict[] } {
  const tags: Tags = { ...keep };
  const conflicts: Conflict[] = [];
  for (const key of TAG_KEYS) {
    const k = keep[key];
    const d = drop[key];
    if (d === undefined) continue;
    if (k === undefined) {
      Object.assign(tags, { [key]: d });
    } else if (k.status === "confirmed" && d.status === "confirmed" && k.value !== d.value) {
      if (resolution.take?.has(key) === true) Object.assign(tags, { [key]: d });
      else if (resolution.retain?.has(key) !== true)
        conflicts.push({ key, keep: String(k.value), drop: String(d.value) });
    } else if (RANK[d.status] > RANK[k.status]) {
      Object.assign(tags, { [key]: d });
    }
  }
  return { tags, conflicts };
}

export function recordPair(manifest: Manifest, a: string, b: string, verdict: "same" | "different"): void {
  const key = pairKey(a, b);
  const existing = manifest.pairs.find((p) => pairKey(p.a, p.b) === key);
  if (existing !== undefined) existing.verdict = verdict;
  else manifest.pairs.push(a < b ? { a, b, verdict } : { a: b, b: a, verdict });
}

/** Merges onto `keep` first, so a conflict leaves both tracks untouched. Returns every field it changed. */
export function dropTrack(
  manifest: Manifest,
  drop: Track,
  keep: Track | undefined,
  resolution: Resolution = {},
): Change[] {
  const changes: Change[] = [];
  if (keep !== undefined) {
    if (keep.id === drop.id) throw new Error("a track cannot be kept in place of itself");
    if (keep.excluded === true) throw new Error(`${keep.id} is dropped; keep another track`);
    const key = pairKey(keep.id, drop.id);
    if (manifest.pairs.some((p) => p.verdict === "different" && pairKey(p.a, p.b) === key)) {
      throw new Error(`${drop.id} and ${keep.id} are marked different recordings; their tags will not merge`);
    }
    const both = [...(resolution.take ?? [])].filter((k) => resolution.retain?.has(k) === true);
    if (both.length > 0) throw new Error(`${both.join(", ")} cannot be both taken and retained`);
    const { tags, conflicts } = mergeForDrop(keep.tags, drop.tags, resolution);
    if (conflicts.length > 0) throw new DropConflictError(conflicts);
    for (const tag of TAG_KEYS) {
      if (JSON.stringify(tags[tag]) !== JSON.stringify(keep.tags[tag]))
        changes.push({ id: keep.id, key: tag, from: keep.tags[tag], to: tags[tag] });
    }
    if (changes.length > 0) {
      keep.tags = tags;
      bumpRev(keep);
    }
    recordPair(manifest, keep.id, drop.id, "same");
  }
  if (drop.excluded !== true) {
    changes.push({ id: drop.id, key: "excluded", from: drop.excluded, to: true });
    drop.excluded = true;
    bumpRev(drop);
  }
  return changes;
}

/** Refuses while a kept track holds this track's label for the same title, since labels name output paths. */
export function undropTrack(manifest: Manifest, track: Track): void {
  if (track.excluded !== true) return;
  const label = track.versionLabel;
  const owner = label === undefined ? undefined : labelOwner(manifest, track, label);
  if (owner !== undefined) {
    throw new LabelTakenError(
      `${owner} now has the label "${label}" for this title; clear or change the label on ${track.id} first`,
    );
  }
  delete track.excluded;
  bumpRev(track);
}

export type EditCommand =
  | { kind: "trim-start" | "trim-end"; sec: number | undefined }
  | { kind: "duck"; eventId: string; gainDb?: number }
  | { kind: "ignore" | "unset"; eventId: string }
  | { kind: "reapply" | "discard" };

/** How far an event's start may move between analyses for `reapply` to carry an edit across. */
export const REMAP_WITHIN_SEC = 0.25;

/** A duck or ignored event that `reapply` found no new event for. `startSec` is absent when the id cannot be traced. */
export interface DroppedEdit {
  kind: "duck" | "ignore";
  eventId: string;
  startSec?: number;
}

function nearestEvent(events: readonly PeakEvent[], startSec: number): PeakEvent | undefined {
  let best: PeakEvent | undefined;
  for (const event of events) {
    const distance = Math.abs(event.startSec - startSec);
    if (distance <= REMAP_WITHIN_SEC && (best === undefined || distance < Math.abs(best.startSec - startSec)))
      best = event;
  }
  return best;
}

/** An ignored id stores no start, so this searches the starts near each new event for the one `eventId` hashed. */
function ignoredStart(id: string, oldStamp: string, events: readonly PeakEvent[]): number | undefined {
  const reach = Math.round(REMAP_WITHIN_SEC * 100);
  for (const event of events) {
    const centre = Math.round(event.startSec * 100);
    for (let cs = centre - reach; cs <= centre + reach; cs++) {
      if (eventId(oldStamp, cs / 100) === id) return cs / 100;
    }
  }
  return undefined;
}

/** Moves each duck and ignored id onto the new event whose start is nearest its old one. */
function remapEdits(edits: Edits, events: readonly PeakEvent[]): { edits: Edits; dropped: DroppedEdit[] } {
  const dropped: DroppedEdit[] = [];
  const ducks: Duck[] = [];
  for (const duck of edits.ducks) {
    const event = nearestEvent(events, duck.startSec);
    if (event === undefined || ducks.some((d) => d.eventId === event.id)) {
      dropped.push({ kind: "duck", eventId: duck.eventId, startSec: duck.startSec });
    } else {
      ducks.push({ ...duck, eventId: event.id, startSec: event.startSec, endSec: event.endSec });
    }
  }
  const ignored: string[] = [];
  for (const id of edits.ignored) {
    const startSec = ignoredStart(id, edits.inputStamp, events);
    const event = startSec === undefined ? undefined : nearestEvent(events, startSec);
    if (event === undefined || ignored.includes(event.id) || ducks.some((d) => d.eventId === event.id)) {
      dropped.push({ kind: "ignore", eventId: id, ...(startSec === undefined ? {} : { startSec }) });
    } else {
      ignored.push(event.id);
    }
  }
  return { edits: { ...edits, ducks, ignored }, dropped };
}

function findEvent(events: readonly PeakEvent[], id: string): PeakEvent {
  const event = events.find((e) => e.id === id);
  if (event === undefined) throw new Error(`no event ${id}`);
  return event;
}

/**
 * Edits sit on the analysed input's timeline; edits for an older input must be re-applied or discarded first.
 * Returns the edits `reapply` could not carry onto the current analysis's events.
 */
export function applyEdit(track: Track, command: EditCommand): DroppedEdit[] {
  const analysis = track.analysis;
  if (analysis === undefined) throw new Error(`${track.id} has no analysis; run analyse first`);
  if (command.kind === "discard") {
    if (track.edits === undefined) return [];
    delete track.edits;
    bumpRev(track);
    return [];
  }
  if (command.kind === "reapply") {
    if (track.edits === undefined) throw new Error(`${track.id} has no edits to re-apply`);
    const { edits, dropped } = remapEdits(track.edits, analysis.events);
    track.edits = { ...edits, inputStamp: analysis.inputStamp };
    bumpRev(track);
    return dropped;
  }
  const edits: Edits =
    track.edits === undefined
      ? { inputStamp: analysis.inputStamp, ducks: [], ignored: [] }
      : structuredClone(track.edits);
  if (edits.inputStamp !== analysis.inputStamp) {
    throw new Error(`${track.id} has edits for an older input; reapply or discard them first`);
  }
  switch (command.kind) {
    case "trim-start":
    case "trim-end": {
      const field = command.kind === "trim-start" ? "trimStartSec" : "trimEndSec";
      if (command.sec === undefined) delete edits[field];
      else edits[field] = command.sec;
      const start = edits.trimStartSec ?? analysis.trim.startSec;
      const end = edits.trimEndSec ?? analysis.trim.endSec;
      const duration = inputDuration(track);
      if (!(start >= 0 && end <= duration)) {
        throw new Error(`a trim of ${start}-${end} s is outside the input, which runs 0-${duration} s`);
      }
      if (end <= start) throw new Error(`a trim of ${start}-${end} s leaves no audio`);
      break;
    }
    case "duck": {
      const event = findEvent(analysis.events, command.eventId);
      if (event.endSec <= event.startSec) {
        throw new Error(`event ${event.id} spans ${event.startSec}-${event.endSec} s, which has no length`);
      }
      if (command.gainDb === undefined && !(event.overCeilingDb > 0)) {
        throw new Error(`event ${event.id} does not go over the ceiling; give a depth in dB to duck by`);
      }
      const gainDb = command.gainDb ?? -event.overCeilingDb;
      if (!(gainDb < 0)) throw new Error("a duck lowers the level; give a positive depth in dB to duck by");
      edits.ducks = [
        ...edits.ducks.filter((d) => d.eventId !== event.id),
        { eventId: event.id, startSec: event.startSec, endSec: event.endSec, gainDb },
      ];
      edits.ignored = edits.ignored.filter((id) => id !== event.id);
      break;
    }
    case "ignore": {
      const event = findEvent(analysis.events, command.eventId);
      edits.ducks = edits.ducks.filter((d) => d.eventId !== event.id);
      if (!edits.ignored.includes(event.id)) edits.ignored = [...edits.ignored, event.id];
      break;
    }
    case "unset":
      edits.ducks = edits.ducks.filter((d) => d.eventId !== command.eventId);
      edits.ignored = edits.ignored.filter((id) => id !== command.eventId);
      break;
  }
  track.edits = edits;
  bumpRev(track);
  return [];
}

export function formatTrack(track: Track): string {
  const lines = [`${track.id}  ${track.raw}`];
  if (track.excluded === true) lines.push("dropped");
  if (track.versionLabel !== undefined) lines.push(`label: ${track.versionLabel}`);
  if (track.flags.length > 0) lines.push(`flags: ${track.flags.join(", ")}`);
  if (track.result !== undefined && track.excluded !== true) lines.push(`output: ${track.result.output}`);
  const a = track.analysis;
  if (a === undefined) {
    lines.push("not analysed");
  } else {
    const loudness = a.integratedLufs === null ? "silent" : `${a.integratedLufs.toFixed(1)} LUFS`;
    lines.push(
      `analysis: trim ${a.trim.startSec.toFixed(3)}-${a.trim.endSec.toFixed(3)} s, ${loudness}, ${a.events.length} events`,
    );
    const ducks = new Map((track.edits?.ducks ?? []).map((d) => [d.eventId, d]));
    const ignored = new Set(track.edits?.ignored ?? []);
    for (const e of a.events) {
      const duck = ducks.get(e.id);
      const action =
        duck !== undefined ? `  duck ${duck.gainDb.toFixed(1)} dB` : ignored.has(e.id) ? "  ignored" : "";
      lines.push(
        `  ${e.id}  ${e.startSec.toFixed(2)}-${e.endSec.toFixed(2)} s  ${e.position} ${e.kind}  over ${e.overCeilingDb.toFixed(1)} dB${action}`,
      );
    }
  }
  const edits = track.edits;
  if (edits !== undefined) {
    const parts = [
      ...(edits.trimStartSec === undefined ? [] : [`trim start ${edits.trimStartSec.toFixed(3)} s`]),
      ...(edits.trimEndSec === undefined ? [] : [`trim end ${edits.trimEndSec.toFixed(3)} s`]),
      ...(a !== undefined && edits.inputStamp !== a.inputStamp ? ["made for an older input"] : []),
    ];
    if (parts.length > 0) lines.push(`edits: ${parts.join(", ")}`);
  }
  return lines.map((line) => `${line}\n`).join("");
}
