import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { inputPath, within, type Paths } from "./build";
import { appliedEdits, effectiveTrim, inputDuration } from "./envelope";
import { PCM_RATE, cutFlac, streamPcm, type Trim } from "./ffmpeg";
import { BlockScanner, blockLufs, type BlockScan } from "./leveller";
import type { Track } from "./manifest";

export const TRIAL_EXCERPT_SEC = 90;
/** Recordings the user listens to before saying go or no-go. */
export const TRIAL_MIN_TRACKS = 5;
const SHORT_TERM_SEC = 3;
const SHORT_TERM_HOP_SEC = 0.1;
const STEP_SEC = 1;
const SPREAD_GATE_LUFS = -50;
const MIN_LEVELS = 10;

export const trialDir = (outDir: string): string => join(outDir, "trials", "split");

export interface TrialExcerpt {
  id: string;
  title: string;
  file: string;
  startSec: number;
}

function std(xs: readonly number[]): number {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
}

/** The start, in whole seconds, of the window whose short-term loudness varies most. */
export function widestSpread(scan: BlockScan, durationSec: number, excerptSec = TRIAL_EXCERPT_SEC): number {
  if (durationSec <= excerptSec) return 0;
  const levels = Array.from(scan.energies, blockLufs);
  let best = 0;
  let bestSpread = -1;
  for (let start = 0; start + excerptSec <= durationSec; start += STEP_SEC) {
    const first = Math.ceil(start / scan.hopSec - 1e-9);
    const last = Math.floor((start + excerptSec - scan.blockSec) / scan.hopSec + 1e-9);
    const inside = levels.slice(first, last + 1).filter((l) => l > SPREAD_GATE_LUFS);
    const spread = inside.length < MIN_LEVELS ? 0 : std(inside);
    if (spread > bestSpread) {
      best = start;
      bestSpread = spread;
    }
  }
  return best;
}

export function parseAt(text: string | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of (text ?? "").split(",").map((s) => s.trim())) {
    if (part === "") continue;
    const [id, sec] = part.split("=");
    const n = Number(sec);
    if (id === undefined || id === "" || sec === undefined || !Number.isFinite(n) || n < 0) {
      throw new Error(`--at takes id=seconds pairs, got ${part}`);
    }
    out.set(id, n);
  }
  return out;
}

function excerptFile(outDir: string, id: string): string {
  const dir = trialDir(outDir);
  const file = join(dir, `${id}.flac`);
  if (!within(dir, file)) throw new Error(`track id ${id} would write outside ${dir}`);
  return file;
}

/**
 * Cuts each track's excerpt into `trials/split/<id>.flac`, replacing an earlier cut of the same track. The
 * automatic start stays inside the track's effective trim; a start from `at` is seconds into the raw input.
 */
export async function exportTrial(
  tracks: readonly Track[],
  paths: Paths,
  at: ReadonlyMap<string, number>,
): Promise<TrialExcerpt[]> {
  for (const [id, sec] of at) {
    const track = tracks.find((t) => t.id === id);
    if (track === undefined) throw new Error(`--at names ${id}, which is not in --ids`);
    if (sec >= inputDuration(track)) {
      throw new Error(`--at ${id}=${sec} is past the track's end at ${inputDuration(track)} s`);
    }
  }
  const cuts = tracks.map((track) => ({ track, file: excerptFile(paths.out, track.id) }));
  await mkdir(trialDir(paths.out), { recursive: true });
  const entries: TrialExcerpt[] = [];
  for (const { track, file } of cuts) {
    const input = inputPath(track, paths);
    const durationSec = inputDuration(track);
    let cut: Trim;
    const atSec = at.get(track.id);
    if (atSec === undefined) {
      const { analysis } = track;
      const edits = analysis === undefined ? undefined : appliedEdits(track.edits, analysis.inputStamp).edits;
      const kept = effectiveTrim(analysis?.trim ?? { startSec: 0, endSec: durationSec }, edits);
      const scanner = new BlockScanner(PCM_RATE, 2, SHORT_TERM_HOP_SEC, SHORT_TERM_SEC);
      await streamPcm(input, kept, 2, PCM_RATE, (planes) => scanner.push(planes));
      const startSec = kept.startSec + widestSpread(scanner.finish(), kept.endSec - kept.startSec);
      cut = { startSec, endSec: Math.min(kept.endSec, startSec + TRIAL_EXCERPT_SEC) };
    } else {
      cut = { startSec: atSec, endSec: Math.min(durationSec, atSec + TRIAL_EXCERPT_SEC) };
    }
    await cutFlac(input, file, cut);
    entries.push({ id: track.id, title: track.tags.title?.value ?? track.raw, file, startSec: cut.startSec });
  }
  return entries;
}
