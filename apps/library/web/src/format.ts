import type { BuildResult } from "../../src/manifest";
import type { TrackRow } from "../../src/server/wire";

/** "m:ss.f", rounded to `digits` decimals before splitting so 59.96 reads "1:00.0". */
export function formatTime(sec: number, digits = 1): string {
  const scale = 10 ** digits;
  const rounded = Math.round(Math.max(0, sec) * scale) / scale;
  const minutes = Math.floor(rounded / 60);
  const seconds = (rounded - minutes * 60).toFixed(digits).padStart(digits > 0 ? 3 + digits : 2, "0");
  return `${minutes}:${seconds}`;
}

/** Seconds from "62.4", "1:02.4" or "1:00:03"; undefined for anything else. */
export function parseTime(text: string): number | undefined {
  const parts = text.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return undefined;
  return parts.reduce((sum, p) => sum * 60 + Number(p), 0);
}

export function formatDb(db: number): string {
  const sign = db > 0 ? "+" : db < 0 ? "−" : "";
  return `${sign}${Math.abs(db).toFixed(1)} dB`;
}

export const cx = (...names: (string | false | undefined)[]): string => names.filter(Boolean).join(" ");

const baseName = (raw: string): string => raw.split("/").at(-1) ?? raw;

/** The title, else the Arabic title, else the input's file name. */
export const rowTitle = (row: Pick<TrackRow, "tags" | "raw">): string =>
  row.tags.title?.value ?? row.tags.titleArabic?.value ?? baseName(row.raw);

const measured = (value: number | null | undefined, unit: string): string[] =>
  value === undefined || value === null ? [] : [`${value.toFixed(1)} ${unit}`];

/**
 * What the drawer says about a build. A result built before output loudness was measured has neither
 * `outputLufs` nor `truePeakDbtp`; `null` in them means the output was silent.
 */
export function buildFacts(result: BuildResult, flags: readonly string[]): string[] {
  const unmeasured = result.outputLufs === undefined && result.truePeakDbtp === undefined;
  return [
    ...(result.outputLufs === null ? ["silent"] : measured(result.outputLufs, "LUFS")),
    ...measured(result.truePeakDbtp, "dBTP"),
    ...(unmeasured ? [`gain ${formatDb(result.gainDb)}`, "rebuild to measure the output"] : []),
    ...(result.limitDb === undefined ? [] : [`limiter ${result.limitDb.toFixed(1)} dB`]),
    ...(flags.includes("peak-over") ? ["peak over −1 dBTP"] : []),
  ];
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** What a build's cleanup removed, or null when it removed nothing. */
export function prunedText(outputs: number, stageFiles: number): string | null {
  const parts = [
    ...(outputs > 0 ? [count(outputs, "old output file")] : []),
    ...(stageFiles > 0
      ? [count(stageFiles, "unused stage file or folder", "unused stage files or folders")]
      : []),
  ];
  return parts.length === 0 ? null : `Removed ${parts.join(" and ")}`;
}
