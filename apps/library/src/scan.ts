import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { probe, type Probe } from "./ffmpeg";
import { DEFAULT_STAGES, trackId, type Manifest, type Tags, type Track } from "./manifest";
import { assignTrackNumbers, hasArabic, hasLatin, parseRawName, plainLatin } from "./names";

const AUDIO = /\.(mp3|m4a|opus|webm|flac|wav|ogg)$/i;
const DESCRIPTION_MAX = 500;

export interface ScanFailure {
  raw: string;
  message: string;
}

export function initialTrack(rawRelative: string, probed: Probe): Track {
  const raw = rawRelative.replaceAll("\\", "/");
  const segments = raw.split("/");
  const fileName = segments.at(-1) ?? raw;
  const parsed = parseRawName(fileName);
  const tags: Tags = {};
  const titleField = hasArabic(parsed.title) && !hasLatin(parsed.title) ? "titleArabic" : "title";
  const plain = plainLatin(parsed.title);
  const title = parsed.variant === undefined ? plain : `${plain} (Version ${parsed.variant})`;
  tags[titleField] = { value: title, status: "source" };
  if (segments.length >= 3) tags.collection = { value: segments.at(-2) ?? "", status: "source" };
  const artist = probed.tags["artist"];
  if (artist !== undefined && artist.length > 0) tags.performer = { value: artist, status: "source" };
  const year = /^\d{4}/.exec(probed.tags["date"] ?? "");
  if (year !== null) tags.year = { value: Number(year[0]), status: "source" };

  const comment = probed.tags["comment"];
  const sourceUrl = probed.tags["purl"] ?? (comment?.startsWith("http") === true ? comment : undefined);
  const description = (probed.tags["description"] ?? probed.tags["synopsis"])?.slice(0, DESCRIPTION_MAX);
  const track: Track = {
    id: trackId(raw),
    raw,
    category: segments[0] ?? "Library",
    info: {
      codec: probed.codec,
      sampleRate: probed.sampleRate,
      channels: probed.channels,
      bitRate: probed.bitRate,
      durationSec: probed.durationSec,
    },
    tags,
    stages: { ...DEFAULT_STAGES },
    rev: 0,
    flags: [],
  };
  if (parsed.prefix !== undefined) track.prefix = parsed.prefix;
  if (sourceUrl !== undefined) track.sourceUrl = sourceUrl;
  if (description !== undefined) track.description = description;
  return track;
}

export function numberCollections(manifest: Manifest): void {
  const groups = new Map<string, Track[]>();
  for (const t of manifest.tracks) {
    if (t.prefix === undefined || t.tags.collection === undefined) continue;
    const key = `${t.category}\u0000${t.tags.collection.value}`;
    const group = groups.get(key) ?? [];
    group.push(t);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const numbers = assignTrackNumbers(group.map((t) => ({ id: t.id, prefix: t.prefix ?? "" })));
    for (const t of group) {
      const n = numbers.get(t.id);
      if (n === undefined) continue;
      if (t.tags.track === undefined || t.tags.track.status === "source") {
        t.tags.track = { value: n, status: "source" };
      }
    }
  }
}

const byName = (a: Dirent, b: Dirent): number => (a.name < b.name ? -1 : Number(a.name > b.name));

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of (await readdir(dir, { withFileTypes: true })).toSorted(byName)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (AUDIO.test(entry.name)) yield path;
  }
}

/** A file that fails to probe is skipped and left out of the manifest, so the next scan retries it. */
export async function scan(
  rawRoot: string,
  manifest: Manifest,
  probeFile: (path: string) => Promise<Probe> = probe,
): Promise<{ added: number; failed: ScanFailure[] }> {
  const known = new Set(manifest.tracks.map((t) => t.id));
  let added = 0;
  const failed: ScanFailure[] = [];
  for await (const path of walk(rawRoot)) {
    const raw = relative(rawRoot, path).replaceAll("\\", "/");
    if (known.has(trackId(raw))) continue;
    try {
      manifest.tracks.push(initialTrack(raw, await probeFile(path)));
      added++;
    } catch (error) {
      failed.push({ raw, message: error instanceof Error ? error.message : String(error) });
    }
  }
  numberCollections(manifest);
  return { added, failed };
}
