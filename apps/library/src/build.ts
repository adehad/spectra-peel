import type { Dirent } from "node:fs";
import { access, mkdir, readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join, relative as relativeTo, resolve, sep } from "node:path";
import type { LoudnessResult } from "@spectra-peel/engine";
import { detectTrim, type loadTemplates } from "./chime";
import { coverJpeg, encodeOpus, measureLoudness, type Trim } from "./ffmpeg";
import { buildKey, setFlag, type Manifest, type Track } from "./manifest";
import { outputPath, safeFileName } from "./names";

export const LOUDNESS_TARGET = -16;
export const TRUE_PEAK_CEILING = -1;
/** Opus decoding overshoots true peak by up to ~1 dB. */
export const ENCODE_HEADROOM_DB = 1;
export const MAX_LIMIT_DB = 6;
const LIMITER_MARGIN_DB = 0.5;
const R128_REFERENCE = -23;
const REPLAYGAIN_REFERENCE = -18;

export interface LoudnessPlan {
  gainDb: number;
  limitDbfs?: number;
  limitDb?: number;
  capped: boolean;
}

/**
 * Gain to reach `LOUDNESS_TARGET` without the true peak passing the internal ceiling. When the peak
 * blocks it, a limiter provides up to `MAX_LIMIT_DB` of reduction; a track that needs more stays quieter.
 */
export function loudnessPlan(measured: LoudnessResult): LoudnessPlan {
  if (!Number.isFinite(measured.integrated)) return { gainDb: 0, capped: false };
  const wanted = LOUDNESS_TARGET - measured.integrated;
  const ceiling = TRUE_PEAK_CEILING - ENCODE_HEADROOM_DB;
  const peakRoom = Number.isFinite(measured.truePeak) ? ceiling - measured.truePeak : Infinity;
  if (wanted <= peakRoom) return { gainDb: wanted, capped: false };
  const gainDb = Math.min(wanted, peakRoom + MAX_LIMIT_DB);
  return {
    gainDb,
    limitDbfs: ceiling - LIMITER_MARGIN_DB,
    limitDb: gainDb - peakRoom,
    capped: gainDb < wanted - 0.05,
  };
}

export interface Paths {
  raw: string;
  out: string;
}

export type LoadedTemplates = Awaited<ReturnType<typeof loadTemplates>>;

export const libraryDir = (paths: Paths): string => join(paths.out, "library");
export const sourcesDir = (paths: Paths): string => join(paths.out, "sources");
export const templatesDir = (paths: Paths): string => join(paths.out, "templates");
export const coversDir = (paths: Paths): string => join(paths.out, "covers");
export const binDir = (paths: Paths): string => join(paths.out, "bin");
export const metaDir = (paths: Paths): string => join(paths.out, "meta");

export function vorbisTags(track: Track, outputLufs: number): [string, string][] {
  const t = track.tags;
  const out: [string, string][] = [];
  const add = (key: string, value: string | number | undefined): void => {
    if (value !== undefined && String(value).length > 0) out.push([key, String(value)]);
  };
  add("TITLE", t.title?.value ?? t.titleArabic?.value);
  add("TITLE_AR", t.titleArabic?.value);
  add("ARTIST", t.performer?.value);
  add("LYRICIST", t.poet?.value);
  add("ALBUM", t.collection?.value ?? "Singles");
  add("TRACKNUMBER", t.track?.value);
  add("GENRE", t.genre?.value);
  add("DATE", t.year?.value);
  add("MAQAM", t.maqam?.value);
  add("SOURCE_URL", track.sourceUrl);
  add("CHANNEL", track.channel);
  if (Number.isFinite(outputLufs)) {
    add("R128_TRACK_GAIN", Math.round((R128_REFERENCE - outputLufs) * 256));
    add("REPLAYGAIN_TRACK_GAIN", `${(REPLAYGAIN_REFERENCE - outputLufs).toFixed(2)} dB`);
  }
  return out;
}

/** The output path ignoring `outputSuffix`. */
export function trackBasePath(track: Track): string {
  const t = track.tags;
  return outputPath({
    category: track.category,
    title: t.title?.value ?? t.titleArabic?.value ?? track.id,
    ...(t.collection === undefined ? {} : { collection: t.collection.value }),
    ...(t.track === undefined ? {} : { track: t.track.value }),
    ...(t.performer === undefined ? {} : { performer: t.performer.value }),
  });
}

export function trackOutputPath(track: Track): string {
  const base = trackBasePath(track);
  return track.outputSuffix === undefined ? base : base.replace(/\.opus$/, ` (${track.outputSuffix}).opus`);
}

export function inputPath(track: Track, paths: Paths): string {
  return track.download?.status === "used" ? track.download.file : join(paths.raw, track.raw);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function stamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${path}:${info.size}:${info.mtimeMs}`;
  } catch {
    return `${path}:missing`;
  }
}

async function coverFile(track: Track, paths: Paths): Promise<string> {
  const chosen = track.tags.cover?.value;
  if (chosen !== undefined && (await exists(chosen))) return chosen;
  const collection = track.tags.collection?.value;
  if (collection !== undefined) {
    const shared = join(coversDir(paths), `${safeFileName(collection)}.jpg`);
    if (await exists(shared)) return shared;
  }
  return join(paths.raw, track.raw);
}

function isInside(dir: string, path: string): boolean {
  return resolve(path).startsWith(resolve(dir) + sep);
}

/** True when either folder is the other or sits inside it; compared lower-cased like `pruneStale`. */
export function foldersOverlap(a: string, b: string): boolean {
  const x = resolve(a).toLowerCase();
  const y = resolve(b).toLowerCase();
  return x === y || x.startsWith(y + sep) || y.startsWith(x + sep);
}

export async function buildTrack(
  track: Track,
  paths: Paths,
  templates: LoadedTemplates,
  force = false,
): Promise<"built" | "unchanged"> {
  const input = inputPath(track, paths);
  const coverSource = await coverFile(track, paths);
  const templateNames = track.stages.chimeTrim ? templates.names : [];
  const stamps = await Promise.all([
    stamp(input),
    stamp(coverSource),
    ...templateNames.map((name) => stamp(join(templatesDir(paths), `${name}.f32`))),
  ]);
  const key = buildKey(track, input, templateNames, stamps);
  const relative = trackOutputPath(track);
  const output = join(libraryDir(paths), relative);
  if (!force && track.result?.key === key && track.result.output === relative && (await exists(output))) {
    return "unchanged";
  }

  const duration = track.download?.status === "used" ? track.download.durationSec : track.info.durationSec;
  const trim: Trim = track.stages.chimeTrim
    ? await detectTrim(input, duration, templates.templates)
    : { startSec: 0, endSec: duration };
  const measured = await measureLoudness(input, trim);
  const silent = !Number.isFinite(measured.integrated);
  const plan: LoudnessPlan =
    track.stages.loudness && !silent ? loudnessPlan(measured) : { gainDb: 0, capped: false };
  const { gainDb, limitDbfs, limitDb, capped } = plan;
  setFlag(track, "loudness-capped", capped);
  setFlag(track, "limited", limitDb !== undefined);
  setFlag(track, "silent", silent);

  await mkdir(dirname(output), { recursive: true });
  const art = await coverJpeg(coverSource);
  await encodeOpus({
    input,
    output,
    trim,
    gainDb,
    ...(limitDbfs === undefined ? {} : { limitDbfs }),
    tags: vorbisTags(track, measured.integrated + gainDb),
    ...(art === undefined ? {} : { cover: art }),
  });
  track.result = {
    output: relative,
    key,
    trim,
    inputLufs: silent ? null : measured.integrated,
    gainDb,
    ...(limitDb === undefined ? {} : { limitDb }),
    capped,
  };
  return "built";
}

/**
 * Removes `.opus` files under the library folder that no track's current output claims, then the
 * folders left empty (reported with a trailing `/`).
 * Run after every build has finished: a renamed track's old path may be another track's new one,
 * and on a case-insensitive file system two spellings are the same file, so paths compare lower-cased.
 */
export async function pruneStale(manifest: Manifest, paths: Paths): Promise<string[]> {
  const dir = libraryDir(paths);
  const claimed = new Set(
    manifest.tracks.flatMap((t) =>
      t.result === undefined ? [] : [resolve(dir, t.result.output).toLowerCase()],
    ),
  );
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    if (
      !entry.isFile() ||
      !entry.name.toLowerCase().endsWith(".opus") ||
      !isInside(dir, path) ||
      claimed.has(resolve(path).toLowerCase())
    ) {
      continue;
    }
    await rm(path, { force: true });
    removed.push(relativeTo(dir, path).replaceAll("\\", "/"));
  }
  const folders = entries
    .filter((e) => e.isDirectory() && isInside(dir, join(e.parentPath, e.name)))
    .map((e) => join(e.parentPath, e.name))
    .toSorted((a, b) => b.length - a.length);
  for (const folder of folders) {
    try {
      await rmdir(folder);
      removed.push(`${relativeTo(dir, folder).replaceAll("\\", "/")}/`);
    } catch {
      // not empty
    }
  }
  return removed;
}

export async function pool<T>(
  items: readonly T[],
  jobs: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
}
