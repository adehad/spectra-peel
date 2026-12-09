import { OfflineError, api } from "./api";
import { useLibrary, type Tab } from "./store";

export function notify(text: string): void {
  useLibrary.setState({ notice: text });
}

export function errorText(error: unknown): string {
  if (error instanceof OfflineError) return "The server is unreachable; retrying";
  return error instanceof Error ? error.message : String(error);
}

export async function loadAll(): Promise<void> {
  const { rows, summary } = await api.tracks();
  useLibrary.setState({
    loaded: true,
    rows: new Map(rows.map((r) => [r.id, r])),
    order: rows.map((r) => r.id),
    summary,
  });
}

export function setTab(tab: Tab): void {
  useLibrary.setState({ tab });
}
