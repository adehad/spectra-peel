import { useSyncExternalStore } from "react";

/** Below 900 px wide the table and the editor never share the screen. */
const NARROW_QUERY = "(max-width: 899px)";

export const isNarrow = (): boolean => window.matchMedia(NARROW_QUERY).matches;

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export const useNarrow = (): boolean => useSyncExternalStore(subscribe, isNarrow);
