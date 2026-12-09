import { useSyncExternalStore } from "react";

const TOKENS = ["wave", "wave-out", "trimmed", "marker-done", "accent", "playhead"] as const;
export type Token = (typeof TOKENS)[number];
export type Palette = Readonly<Record<Token, string>>;

const DARK = "(prefers-color-scheme: dark)";

function readPalette(): Palette {
  const style = getComputedStyle(document.documentElement);
  const color = (token: Token): string => style.getPropertyValue(`--${token}`).trim() || "#888888";
  return {
    wave: color("wave"),
    "wave-out": color("wave-out"),
    trimmed: color("trimmed"),
    "marker-done": color("marker-done"),
    accent: color("accent"),
    playhead: color("playhead"),
  };
}

let cached: Palette | null = null;

function subscribe(notify: () => void): () => void {
  const query = matchMedia(DARK);
  const changed = (): void => {
    cached = null;
    notify();
  };
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

const snapshot = (): Palette => (cached ??= readPalette());

/** The colour tokens canvases draw with, read again when the light or dark scheme changes. */
export const usePalette = (): Palette => useSyncExternalStore(subscribe, snapshot);
