import type { TrackDetail, TrackRow } from "../../src/server/wire";
import { OfflineError, api } from "./api";
import { viewIds } from "./filters";
import { useLibrary, type Filters, type Tab } from "./store";

export function notify(text: string): void {
  useLibrary.setState({ notice: text });
}

export function errorText(error: unknown): string {
  if (error instanceof OfflineError) return "The server is unreachable; retrying";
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

export function applyRows(rows: readonly TrackRow[]): void {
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

export function openTrack(id: string): void {
  useLibrary.setState({ openId: id });
  void refreshTrack(id).catch((error: unknown) => notify(errorText(error)));
}

export function closeTrack(): void {
  useLibrary.setState({ openId: null });
}

export function focusRow(id: string): void {
  document.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus();
}
