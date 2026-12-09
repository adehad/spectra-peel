import { useEffect, useState } from "react";
import { OfflineError, fetchPeaks, type PeaksResult } from "./api";
import { useLibrary } from "./store";

export type PeaksState =
  | PeaksResult
  | { kind: "loading" }
  | { kind: "offline" }
  | { kind: "error"; message: string };

interface Loaded {
  source: string;
  target: string;
  /** The jobs-finished count and connectivity the answer was got under. */
  context: string;
  value: PeaksState;
}

const retries = (value: PeaksState): boolean => value.kind === "busy" || value.kind === "offline";

/**
 * Refetches whenever `version` changes, e.g. a new input stamp or build key. A `busy` or `offline` answer is
 * asked again once a job finishes or the server is back. While a refetch is pending, the last peaks of the
 * same track and source stay drawn. Any failure other than an unreachable server is an `error` with its text.
 */
export function usePeaks(id: string, which: "input" | "out", version: string): PeaksState {
  const finished = useLibrary((s) => s.jobsFinished);
  const online = useLibrary((s) => s.online);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const source = `${id}|${which}`;
  const target = `${source}|${version}`;
  const now = `${finished}|${String(online)}`;
  const settled = loaded !== null && loaded.target === target && !retries(loaded.value);
  const context = settled ? loaded.context : now;
  useEffect(() => {
    let live = true;
    const keep = (value: PeaksState): void => {
      if (live) setLoaded({ source, target, context, value });
    };
    void fetchPeaks(id, which).then(keep, (error: unknown) => {
      if (!live) return;
      if (!(error instanceof OfflineError)) {
        keep({ kind: "error", message: error instanceof Error ? error.message : String(error) });
        return;
      }
      setLoaded((prev) =>
        prev !== null && prev.source === source && prev.value.kind === "ok"
          ? prev
          : { source, target, context, value: { kind: "offline" } },
      );
    });
    return () => {
      live = false;
    };
  }, [id, which, source, target, context]);
  if (loaded === null || loaded.source !== source) return { kind: "loading" };
  if (loaded.target === target || loaded.value.kind === "ok") return loaded.value;
  return { kind: "loading" };
}
