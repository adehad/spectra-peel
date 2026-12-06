import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AudioInfo, Trim } from "./ffmpeg";
import { renameReplacing } from "./replace";

/** Bump when a build setting changes (target, bitrate, fades) so every track rebuilds. */
export const PIPELINE_VERSION = 2;

export type FieldStatus = "source" | "estimated" | "confirmed";

export interface Field<T> {
  value: T;
  status: FieldStatus;
  confidence?: number;
}

export interface Tags {
  title?: Field<string>;
  titleArabic?: Field<string>;
  performer?: Field<string>;
  poet?: Field<string>;
  collection?: Field<string>;
  track?: Field<number>;
  genre?: Field<string>;
  year?: Field<number>;
  maqam?: Field<string>;
  cover?: Field<string>;
}

export interface Stages {
  chimeTrim: boolean;
  loudness: boolean;
  leveller: boolean;
  denoise: boolean;
  singerSplit: boolean;
}

export const DEFAULT_STAGES: Stages = {
  chimeTrim: true,
  loudness: true,
  leveller: false,
  denoise: false,
  singerSplit: false,
};

export interface Download {
  file: string;
  durationSec: number;
  codec: string;
  status: "used" | "length-mismatch" | "failed";
  error?: string;
}

export interface BuildResult {
  output: string;
  key: string;
  trim: Trim;
  inputLufs: number | null;
  gainDb: number;
  /** Gain reduction in dB the limiter provides; absent when no limiter ran. */
  limitDb?: number;
  capped: boolean;
}

export interface Track {
  id: string;
  raw: string;
  category: string;
  prefix?: string;
  sourceUrl?: string;
  description?: string;
  /** Uploader or channel name from the metadata fetch; not a tag and not user-editable. */
  channel?: string;
  info: AudioInfo;
  download?: Download;
  tags: Tags;
  stages: Stages;
  result?: BuildResult;
  /** 2, 3, ... when another track builds to the same path; only the file name changes. */
  outputSuffix?: number;
  flags: string[];
}

export interface Manifest {
  version: 1;
  tracks: Track[];
}

const TAG_FLAGS: Record<keyof Tags, true> = {
  title: true,
  titleArabic: true,
  performer: true,
  poet: true,
  collection: true,
  track: true,
  genre: true,
  year: true,
  maqam: true,
  cover: true,
};

function isTagKey(key: string): key is keyof Tags {
  return Object.hasOwn(TAG_FLAGS, key);
}

export const TAG_KEYS = Object.keys(TAG_FLAGS).filter(isTagKey);

export function trackId(rawRelativePath: string): string {
  return createHash("sha256").update(rawRelativePath.replaceAll("\\", "/")).digest("hex").slice(0, 12);
}

export function mergeField<T>(current: Field<T> | undefined, incoming: Field<T>): Field<T> {
  if (current === undefined || incoming.status === "confirmed") return incoming;
  if (current.status === "confirmed" || incoming.status === "source") return current;
  return incoming;
}

export function mergeTags(current: Tags, incoming: Tags): Tags {
  const out: Tags = { ...current };
  for (const key of TAG_KEYS) {
    const field = incoming[key];
    if (field !== undefined) Object.assign(out, { [key]: mergeField<unknown>(out[key], field) });
  }
  return out;
}

export function setFlag(track: Track, flag: string, on: boolean): void {
  const has = track.flags.includes(flag);
  if (on && !has) track.flags.push(flag);
  if (!on && has) track.flags = track.flags.filter((f) => f !== flag);
}

/** `stamps` fingerprint the files a build reads (input, cover, templates) so edits to them force a rebuild. */
export function buildKey(
  track: Track,
  inputPath: string,
  templates: readonly string[],
  stamps: readonly string[],
): string {
  const values = Object.fromEntries(TAG_KEYS.map((key) => [key, track.tags[key]?.value]));
  return createHash("sha256")
    .update(
      JSON.stringify([
        PIPELINE_VERSION,
        inputPath,
        track.stages,
        values,
        track.channel,
        track.sourceUrl,
        templates.toSorted(),
        stamps.toSorted(),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isManifest(value: unknown): value is Manifest {
  return isRecord(value) && value["version"] === 1 && Array.isArray(value["tracks"]);
}

export async function loadManifest(path: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { version: 1, tracks: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON`, { cause: error });
  }
  if (!isManifest(parsed)) throw new Error(`${path} is not a version 1 manifest`);
  return parsed;
}

let saveCount = 0;
const pendingSaves = new Map<string, Promise<void>>();

async function writeManifest(path: string, manifest: Manifest): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const part = `${path}.${process.pid}.${saveCount}.part`;
  saveCount += 1;
  await writeFile(part, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await renameReplacing(part, path);
}

/** Saves to one path run one after another: concurrent renames onto the same file fail with EPERM on Windows. */
export function saveManifest(path: string, manifest: Manifest): Promise<void> {
  const save = (pendingSaves.get(path) ?? Promise.resolve()).then(() => writeManifest(path, manifest));
  pendingSaves.set(
    path,
    save.catch(() => undefined),
  );
  return save;
}
