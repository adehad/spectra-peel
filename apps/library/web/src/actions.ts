import type { DroppedEdit } from "../../src/curate";
import type { Stages } from "../../src/manifest";
import { stageParamPatch, type StageOptions } from "../../src/stage-view";
import {
  TAG_LABELS,
  TAG_ORDER,
  type FieldCount,
  type SkippedChange,
  type TagKey,
  type TagValue,
  type TrackDetail,
  type TrackPatch,
  type TrackRow,
} from "../../src/server/wire";
import { ApiError, OfflineError, api, clientId } from "./api";
import { viewIds } from "./filters";
import { draftKey, useLibrary, type Draft, type Filters, type Tab } from "./store";
import { parseTag } from "./tags";
import { isNarrow } from "./useNarrow";

export function notify(text: string): void {
  useLibrary.setState({ notice: text });
}

export const MANIFEST_CHANGED =
  "The manifest was changed outside the app. Changes are not being saved. Restart the server to load it.";

export function errorText(error: unknown): string {
  if (error instanceof OfflineError) return "The server is unreachable; retrying";
  if (error instanceof ApiError && error.code === "manifest-changed") return MANIFEST_CHANGED;
  if (error instanceof ApiError && error.code === "busy")
    return "A build is running; try again when it finishes";
  return error instanceof Error ? error.message : String(error);
}

/**
 * Freezes the row set on the first load only; later loads refresh row data under the frozen set and drop
 * frozen ids the server no longer lists.
 */
export async function loadAll(): Promise<void> {
  const { rows, summary } = await api.tracks();
  useLibrary.setState((s) => {
    const map = new Map(rows.map((r) => [r.id, r]));
    const order = rows.map((r) => r.id);
    return {
      loaded: true,
      rows: map,
      order,
      summary,
      frozen: s.loaded ? s.frozen.filter((id) => map.has(id)) : viewIds(map, order, s.tab, s.filters),
    };
  });
}

/** Re-freezes the row set from the current tab and filters, and clears the selection. */
export function refreshView(): void {
  useLibrary.setState((s) => ({
    frozen: viewIds(s.rows, s.order, s.tab, s.filters),
    selected: new Set<string>(),
  }));
}

export function setTab(tab: Tab): void {
  useLibrary.setState({ tab });
  refreshView();
}

export function setFilters(filters: Filters): void {
  useLibrary.setState({ filters });
  refreshView();
}

export function toggleSelected(id: string): void {
  useLibrary.setState((s) => {
    const selected = new Set(s.selected);
    if (!selected.delete(id)) selected.add(id);
    return { selected };
  });
}

export function selectOnly(ids: readonly string[]): void {
  useLibrary.setState({ selected: new Set(ids) });
}

function applyRows(rows: readonly TrackRow[]): void {
  if (rows.length === 0) return;
  useLibrary.setState((s) => {
    const map = new Map(s.rows);
    for (const row of rows) map.set(row.id, row);
    return { rows: map };
  });
}

function applyDetail(detail: TrackDetail): void {
  useLibrary.setState((s) => {
    const rows = new Map(s.rows);
    rows.set(detail.row.id, detail.row);
    const details = new Map(s.details);
    details.set(detail.track.id, detail.track);
    return { rows, details };
  });
}

export async function refreshTrack(id: string): Promise<void> {
  applyDetail(await api.track(id));
}

/** Rows this tab wrote are not refreshed by their `changed` event, so their open details are fetched here. */
async function refreshOpen(rows: readonly TrackRow[]): Promise<void> {
  const { details } = useLibrary.getState();
  await Promise.all(rows.filter((r) => details.has(r.id)).map((r) => refreshTrack(r.id)));
}

export function openTrack(id: string): void {
  useLibrary.setState({ openId: id });
  void refreshTrack(id).catch((error: unknown) => notify(errorText(error)));
}

function closeTrack(): void {
  useLibrary.setState({ openId: null });
}

function focusRow(id: string): void {
  document.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus();
}

export const EDITOR_BACK_ID = "editor-back";

/**
 * Focuses the open track's row. When the editor covers the table it saves typed values and closes first, or
 * stays open on a value it could not save.
 */
export async function returnToRow(id: string): Promise<void> {
  if (!isNarrow()) {
    focusRow(id);
    return;
  }
  await flushDrafts(id);
  if (stopAtUnsaved(id)) return;
  closeTrack();
  requestAnimationFrame(() => focusRow(id));
}

/** Focuses where the user picks up after moving to a track: its row, or the editor when it covers the table. */
export function focusOpened(id: string): void {
  if (isNarrow()) document.getElementById(EDITOR_BACK_ID)?.focus();
  else focusRow(id);
}

/** Sets one tag on every listed track, or with `dryRun` only counts what that would change. */
export async function bulkEdit(
  ids: readonly string[],
  key: TagKey,
  text: string,
  includeConfirmed: boolean,
  dryRun: boolean,
): Promise<FieldCount> {
  const { rows } = useLibrary.getState();
  const revs = Object.fromEntries(ids.map((id) => [id, rows.get(id)?.rev ?? 0]));
  const result = await api.bulk({
    clientId: clientId(),
    revs,
    patch: { [key]: parseTag(key, text) },
    includeConfirmed,
    dryRun,
  });
  applyRows(result.rows);
  if (!dryRun) await refreshOpen(result.rows);
  return result.fields[key] ?? { changes: 0, skippedConfirmed: 0 };
}

/** Builds the listed tracks only, so a rebuild skips those already built. */
export async function startBuild(ids: readonly string[]): Promise<void> {
  await api.build(ids);
}

/** `dropped` is set when a re-apply left ducks or ignores with no event in the new input. */
export type PatchOutcome =
  | { ok: true; dropped?: DroppedEdit[] }
  | { ok: false; kind: "stale" | "offline" | "error"; message: string };

const chains = new Map<string, Promise<unknown>>();

const STALE_MESSAGE = "Not saved: this track changed elsewhere, so it now shows the saved values";
const OFFLINE_MESSAGE = "Not saved: the server is unreachable";

/**
 * Patches to one track run one after another, so each sends the rev the previous one returned. A function
 * `patch` is called in turn, just before sending, so it can build on what the patches before it saved.
 * `stillValid` runs at the same point; when it says no, nothing is sent and the outcome is `stale`.
 */
export function patchTrack(
  id: string,
  patch: TrackPatch | (() => TrackPatch),
  stillValid?: () => boolean,
): Promise<PatchOutcome> {
  const run = async (): Promise<PatchOutcome> => {
    const rev = useLibrary.getState().rows.get(id)?.rev;
    if (rev === undefined) return { ok: false, kind: "error", message: `no track ${id}` };
    if (stillValid !== undefined && !stillValid())
      return { ok: false, kind: "stale", message: STALE_MESSAGE };
    try {
      const body = typeof patch === "function" ? patch() : patch;
      const reply = await api.patch(id, { clientId: clientId(), rev, patch: body });
      applyDetail(reply);
      return reply.dropped === undefined ? { ok: true } : { ok: true, dropped: reply.dropped };
    } catch (error) {
      if (error instanceof OfflineError) return { ok: false, kind: "offline", message: OFFLINE_MESSAGE };
      if (error instanceof ApiError && error.code === "stale") {
        await refreshTrack(id).catch(() => undefined);
        return { ok: false, kind: "stale", message: STALE_MESSAGE };
      }
      if (error instanceof ApiError && error.code === "manifest-changed")
        useLibrary.setState({ blocked: true });
      return { ok: false, kind: "error", message: errorText(error) };
    }
  };
  const next = (chains.get(id) ?? Promise.resolve()).then(run, run);
  chains.set(id, next);
  return next;
}

/**
 * Sets one stage parameter. The full `stageParams` is built from the saved track at send time, so a second
 * change queued behind the first keeps the first.
 */
export function setStageParam(
  id: string,
  stage: keyof Stages,
  options: StageOptions,
  key: string,
  raw: string,
): Promise<PatchOutcome> {
  return patchTrack(id, () => {
    const track = useLibrary.getState().details.get(id);
    if (track === undefined) throw new Error(`no track ${id}`);
    return { stageParams: stageParamPatch(track, stage, options, key, raw) };
  });
}

export function reportOutcome(outcome: PatchOutcome): void {
  if (!outcome.ok) notify(outcome.message);
}

function updateDrafts(update: (drafts: Map<string, Draft>) => void): void {
  useLibrary.setState((s) => {
    const drafts = new Map(s.drafts);
    update(drafts);
    return { drafts };
  });
}

const savedValue = (id: string, key: TagKey): TagValue | null =>
  useLibrary.getState().details.get(id)?.tags[key]?.value ?? null;

export function setDraft(id: string, key: TagKey, text: string): void {
  updateDrafts((drafts) => {
    const k = draftKey(id, key);
    const kept = drafts.get(k);
    drafts.set(k, {
      id,
      key,
      text,
      base: kept === undefined ? savedValue(id, key) : kept.base,
      conflict: kept?.conflict ?? false,
    });
  });
}

/** Whether the saved value moved since typing began, for a draft not already in conflict. */
function baseMoved(draft: Draft): boolean {
  const current = useLibrary.getState().details.get(draft.id)?.tags[draft.key];
  return !draft.conflict && (current?.value ?? null) !== draft.base;
}

/** Whether reconnecting would send this draft: it is not a conflict and it parses. */
export function isSendable(draft: Draft): boolean {
  if (draft.conflict) return false;
  try {
    parseTag(draft.key, draft.text);
    return true;
  } catch {
    return false;
  }
}

function markConflict(k: string): void {
  updateDrafts((drafts) => {
    const kept = drafts.get(k);
    if (kept !== undefined) drafts.set(k, { ...kept, conflict: true });
  });
}

/**
 * Saves a typed value. It stays a draft while the server is unreachable. It becomes a conflict, and is not
 * sent, when the saved value changed elsewhere since typing began or the track moved on during the save;
 * a conflict is sent only when committed again, so the user can re-apply it over the fresh values.
 */
export async function commitDraft(id: string, key: TagKey): Promise<void> {
  const k = draftKey(id, key);
  const draft = useLibrary.getState().drafts.get(k);
  if (draft === undefined) return;
  let value: TagValue | null;
  try {
    value = parseTag(key, draft.text);
  } catch (error) {
    notify(errorText(error));
    return;
  }
  const current = useLibrary.getState().details.get(id)?.tags[key];
  if (baseMoved(draft)) {
    markConflict(k);
    notify(`${TAG_LABELS[key]} changed elsewhere; your value is kept to re-apply`);
    return;
  }
  const same =
    value === null ? current === undefined : current?.value === value && current.status === "confirmed";
  if (same && !draft.conflict) {
    updateDrafts((drafts) => {
      drafts.delete(k);
    });
    return;
  }
  const outcome = await patchTrack(id, { tags: { [key]: value } }, () => !baseMoved(draft));
  if (outcome.ok) {
    updateDrafts((drafts) => {
      const kept = drafts.get(k);
      if (kept === undefined) return;
      if (kept.text === draft.text) drafts.delete(k);
      else drafts.set(k, { ...kept, base: value, conflict: false });
    });
  } else if (outcome.kind === "stale") {
    markConflict(k);
  } else if (outcome.kind === "error") {
    notify(outcome.message);
  }
}

export async function flushDrafts(id?: string): Promise<void> {
  const pending = [...useLibrary.getState().drafts.values()].filter(
    (d) => (id === undefined || d.id === id) && !d.conflict,
  );
  await Promise.all(pending.map((d) => commitDraft(d.id, d.key)));
}

function nextRow(id: string): string | null {
  const { frozen, rows } = useLibrary.getState();
  const visible = frozen.filter((i) => rows.has(i));
  const at = visible.indexOf(id);
  return at < 0 ? null : (visible[at + 1] ?? null);
}

export const tagInputId = (key: TagKey): string => `tag-${key}`;

/** After `flushDrafts`: focuses the first value still unsaved, if any, and says whether there was one. */
function stopAtUnsaved(id: string): boolean {
  const { drafts } = useLibrary.getState();
  const left = TAG_ORDER.find((key) => drafts.has(draftKey(id, key)));
  if (left === undefined) return false;
  if (drafts.get(draftKey(id, left))?.conflict === true) {
    notify(`${TAG_LABELS[left]} changed elsewhere; re-apply or change it before moving on`);
  }
  document.getElementById(tagInputId(left))?.focus();
  return true;
}

/**
 * Confirms every remaining estimated tag and records the review; events are left as they are. A typed value
 * that could not be saved (it does not parse, it conflicts, or the server is unreachable) stops it, and
 * focus goes to that field.
 */
export async function confirmAndNext(id: string): Promise<void> {
  await flushDrafts(id);
  if (stopAtUnsaved(id)) return;
  const row = useLibrary.getState().rows.get(id);
  if (row === undefined) return;
  const confirm = TAG_ORDER.filter((key) => row.tags[key]?.status === "estimated");
  const outcome = await patchTrack(id, { confirm, reviewed: true });
  if (!outcome.ok) {
    notify(outcome.message);
    return;
  }
  const next = nextRow(id);
  if (next === null) {
    notify("That was the last row in this view");
    return;
  }
  openTrack(next);
  focusOpened(next);
}

/** "title and edits", naming each skipped field once whatever the track. */
function skippedText(skipped: readonly SkippedChange[]): string {
  const names = [...new Set(skipped.map((s) => s.field.replace(/^tags\./, "")))];
  return names.length === 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

const heldEdits = new Set<() => void>();

/**
 * Registers edits the UI holds back before sending, such as a burst of trim nudges. `undo` sends them first,
 * so it undoes the latest edit and not the one before. Returns the function that unregisters `send`.
 */
export function holdEdits(send: () => void): () => void {
  heldEdits.add(send);
  return () => heldEdits.delete(send);
}

/** Sends every held edit and waits for every patch in flight. */
async function settleEdits(): Promise<void> {
  for (const send of heldEdits) send();
  await Promise.all(chains.values());
}

export async function undo(): Promise<void> {
  await settleEdits();
  try {
    const { rows, skipped } = await api.undo();
    applyRows(rows);
    await refreshOpen(rows);
    const done =
      rows.length === 0 ? "Undone" : `Undone on ${rows.length} track${rows.length === 1 ? "" : "s"}`;
    notify(skipped.length === 0 ? done : `${done}; ${skippedText(skipped)} changed since and kept`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notify("Nothing to undo");
    else if (error instanceof ApiError && error.code === "changed") {
      notify("Can't undo that edit: its fields changed since. Undo again for the edit before it");
    } else notify(errorText(error));
  }
}

export async function retryDownload(id: string): Promise<void> {
  try {
    await api.download(id);
    notify("Downloading the source again");
  } catch (error) {
    notify(errorText(error));
  }
}

export function discardDraft(id: string, key: TagKey): void {
  updateDrafts((drafts) => {
    drafts.delete(draftKey(id, key));
  });
}
