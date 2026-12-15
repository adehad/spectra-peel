import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AudioInfo, Trim } from "./ffmpeg";
import { renameReplacing } from "./replace";
import type { CleanupPlan, TapeMeasures } from "./tape";

/** Bump when a build setting changes (target, bitrate, fades) so every track rebuilds. */
export const PIPELINE_VERSION = 4;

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
  cleanup: boolean;
  denoise: boolean;
  singerSplit: boolean;
}

export const DEFAULT_STAGES: Stages = {
  chimeTrim: true,
  loudness: true,
  leveller: false,
  cleanup: false,
  denoise: false,
  singerSplit: false,
};

/** Stored stages with any stage they lack at its default; a manifest may predate a stage. */
export const withDefaultStages = (stored: Partial<Stages>): Stages => ({ ...DEFAULT_STAGES, ...stored });

export type LevellerSpeed = "slow" | "medium" | "fast";

export interface LevellerParams {
  /** Largest boost or cut, in dB. */
  rangeDb: number;
  speed: LevellerSpeed;
}

export interface VocalRide {
  /** The vocal stem's K-weighted loudness over the accompaniment's that the ride lifts it towards, in dB. */
  targetDb: number;
  /** The largest lift, in dB. */
  maxDb: number;
}

export interface DenoiseParams {
  /** Attenuation limit in dB; null is unlimited and 0 leaves the vocal stem unfiltered. */
  limitDb: number | null;
  /** Lifts the vocal stem where the accompaniment covers it; null is off. */
  vocalRide: VocalRide | null;
}

export interface SingerSplitParams {
  people: number;
  /** Voice index in the split result; null until the user picks one. */
  lead: number | null;
  leadGainDb: number;
}

/** A peaking (bell) filter: ffmpeg's equalizer with its width as Q. */
export interface EqBand {
  hz: number;
  q: number;
  gainDb: number;
}

export interface CleanupParams {
  /** Set by hand, never by the detector; applied in order after the detected steps. Never empty. */
  eq: EqBand[];
}

/** User-owned. A missing entry means that stage's defaults. */
export interface StageParams {
  leveller?: LevellerParams;
  cleanup?: CleanupParams;
  /** Partial: stored before the vocal ride, a track has no `vocalRide`. */
  denoise?: Partial<DenoiseParams>;
  singerSplit?: SingerSplitParams;
}

export const LEVELLER_DEFAULTS: LevellerParams = { rangeDb: 6, speed: "medium" };

export function levellerParams(track: Track): LevellerParams {
  return { ...LEVELLER_DEFAULTS, ...track.stageParams?.leveller };
}

export const cleanupEq = (track: Track): EqBand[] => track.stageParams?.cleanup?.eq ?? [];

export const DENOISE_DEFAULTS: DenoiseParams = { limitDb: 12, vocalRide: null };

export const VOCAL_RIDE_DEFAULTS: VocalRide = { targetDb: 9, maxDb: 6 };

export function denoiseParams(track: Track): DenoiseParams {
  return { ...DENOISE_DEFAULTS, ...track.stageParams?.denoise };
}

export interface LevellerResult {
  key: string;
  /** Relative to the output root: float32 gains in dB, one per 100 ms on the output timeline. */
  envelope: string;
  minDb: number;
  maxDb: number;
  /** The build key of the output this envelope shaped; the envelope describes the output only while it equals `result.key`. */
  buildKey: string;
}

/** Pipeline-owned: written by stage runs and builds only, never bumps `rev`. */
export interface StageResult {
  key: string;
  /** Relative to the output root; "" when the stage passed its input through or failed. */
  file: string;
  seconds: number;
  device: string;
  error?: string;
}

/** With the vocal ride on, `file` is the ride's output. */
export interface DenoiseResult extends StageResult {
  /**
   * The split's output and its current vocal stem, under the key the stage has with the ride off. Kept so a
   * change to the ride reruns only the ride.
   */
  split?: { key: string; file: string; vocals: string };
  /** Relative to the output root: float32 ride gains in dB, one per 100 ms on the input timeline. */
  rideEnvelope?: string;
}

export interface StageResults {
  leveller?: LevellerResult;
  cleanup?: StageResult;
  denoise?: DenoiseResult;
}

export const MAQAM_FAMILIES = [
  "Rast",
  "Bayati",
  "Sikah",
  "Hijaz",
  "Saba",
  "Nahawand",
  "Ajam",
  "Kurd",
] as const;
export type MaqamFamily = (typeof MAQAM_FAMILIES)[number];

export type TonicSource = "final" | "drone" | "histogram";

export interface TonicCandidate {
  /** Cents above the pitch tracker's lowest frequency, not folded, so the octave is kept. */
  cents: number;
  source: TonicSource;
}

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
  /** Loudness and true peak of the encoded file; gain tags are written from these. */
  outputLufs?: number | null;
  truePeakDbtp?: number | null;
}

export interface Duck {
  eventId: string;
  startSec: number;
  endSec: number;
  gainDb: number;
}

/** Times are on the timeline of the input whose stamp is `inputStamp`. */
export interface Edits {
  inputStamp: string;
  trimStartSec?: number;
  trimEndSec?: number;
  ducks: Duck[];
  ignored: string[];
}

export type EventPosition = "head" | "tail" | "middle";
export type EventKind = "click" | "burst" | "sustained";

export interface PeakEvent {
  id: string;
  startSec: number;
  endSec: number;
  peakDbtp: number;
  overCeilingDb: number;
  position: EventPosition;
  kind: EventKind;
}

export interface Analysis {
  inputStamp: string;
  /** Identifies the chime stage and templates that produced `trim`. */
  trimKey: string;
  trim: Trim;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  events: PeakEvent[];
  /** Relative to the output root. */
  fingerprint: string;
}

/** Pipeline-owned: what the tape detector measured, and the cleanup it suggests from that. */
export interface Detection {
  /** Names the detector version, input and trim the measurements were taken under. */
  key: string;
  measures: TapeMeasures;
  plan: CleanupPlan;
}

export interface Pair {
  a: string;
  b: string;
  verdict: "same" | "different";
  offsetSec?: number;
  score?: number;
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
  /** Bumped only when a user-owned field changes: tags, stages, stageParams, edits, excluded, versionLabel, reviewedAt. */
  rev: number;
  excluded?: boolean;
  versionLabel?: string;
  edits?: Edits;
  analysis?: Analysis;
  detection?: Detection;
  reviewedAt?: string;
  buildError?: string;
  stageParams?: StageParams;
  stageResults?: StageResults;
  flags: string[];
}

export interface Manifest {
  version: 2;
  tracks: Track[];
  /** Lower-cased output path to the id of the track whose audio it has held. Entries are never removed. */
  paths: Record<string, string>;
  pairs: Pair[];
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

export function newManifest(tracks: Track[] = []): Manifest {
  return { version: 2, tracks, paths: {}, pairs: [] };
}

export function bumpRev(track: Track): void {
  track.rev += 1;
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

/** What processing stages add to a build's key, by stage name; a stage that is off adds nothing. */
export type StageKeyParts = Readonly<Record<string, unknown>>;

/** What a build cuts and shapes: the trim it applies, chime or user, and the ducks inside that trim. */
export interface KeyEdits {
  trim: Trim;
  ducks: readonly Duck[];
}

/**
 * The stages a build key hashes, in a fixed order. `cleanup` counts only while on, so tracks stored without it
 * keep their keys; its effect on the audio reaches the key through the input part anyway.
 */
const keyedStages = ({ chimeTrim, loudness, leveller, denoise, singerSplit, cleanup }: Stages): object => ({
  chimeTrim,
  loudness,
  leveller,
  denoise,
  singerSplit,
  ...(cleanup ? { cleanup } : {}),
});

/**
 * `stamps` fingerprint the files a build reads (input, cover, templates) so edits to them force a rebuild.
 * `analysisStamp` is the input stamp of the analysis the build uses. Edits that change nothing in the
 * output add nothing, so ignoring an event or a duck outside the trim keeps the key.
 */
export function buildKey(
  track: Track,
  inputPath: string,
  templates: readonly string[],
  stamps: readonly string[],
  analysisStamp: string,
  applied: KeyEdits,
  stages: StageKeyParts = {},
): string {
  const values = Object.fromEntries(TAG_KEYS.map((key) => [key, track.tags[key]?.value]));
  return createHash("sha256")
    .update(
      JSON.stringify([
        PIPELINE_VERSION,
        inputPath,
        keyedStages(track.stages),
        values,
        track.channel,
        track.sourceUrl,
        track.versionLabel ?? null,
        applied,
        analysisStamp,
        templates.toSorted(),
        stamps.toSorted(),
        ...(Object.keys(stages).length === 0 ? [] : [stages]),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type StoredTrack = Omit<Track, "rev" | "stages"> & {
  rev?: number;
  outputSuffix?: number;
  stages: Partial<Stages>;
};

interface StoredManifest {
  version: 1 | 2;
  tracks: StoredTrack[];
  paths?: Record<string, string>;
  pairs?: Pair[];
}

const isPair = (value: unknown): value is Pair =>
  isRecord(value) &&
  typeof value["a"] === "string" &&
  typeof value["b"] === "string" &&
  (value["verdict"] === "same" || value["verdict"] === "different");

/** Why `value` is not a stored manifest, or `undefined` when it is one. Version 2 must have `paths` and `pairs`. */
function storedManifestProblem(value: unknown): string | undefined {
  if (!isRecord(value) || (value["version"] !== 1 && value["version"] !== 2)) {
    return "is not a version 1 or 2 manifest";
  }
  if (!Array.isArray(value["tracks"])) return "has no tracks array";
  const { paths, pairs } = value;
  if (value["version"] === 1 && paths === undefined && pairs === undefined) return undefined;
  if (!isRecord(paths) || Array.isArray(paths)) return "has no paths object";
  for (const [key, id] of Object.entries(paths)) {
    if (typeof id !== "string") return `has paths[${JSON.stringify(key)}] that is not a track id string`;
  }
  if (!Array.isArray(pairs)) return "has no pairs array";
  const bad = pairs.findIndex((pair) => !isPair(pair));
  if (bad >= 0) return `has pairs[${bad}] that is not { a, b, verdict: "same" | "different" }`;
  return undefined;
}

function isStoredManifest(value: unknown): value is StoredManifest {
  return storedManifestProblem(value) === undefined;
}

/**
 * Built outputs always seed the ledger, so a version 1 file keeps the names it already wrote, including
 * numbered ones.
 */
function upgrade(stored: StoredManifest): Manifest {
  const tracks = stored.tracks.map((t): Track => {
    const track: Track = {
      ...t,
      stages: withDefaultStages(t.stages),
      rev: t.rev ?? 0,
      flags: t.flags.filter((f) => f !== "duplicate"),
    };
    Reflect.deleteProperty(track, "outputSuffix");
    return track;
  });
  const paths: Record<string, string> = { ...stored.paths };
  for (const t of tracks) {
    if (t.result !== undefined) paths[t.result.output.toLowerCase()] ??= t.id;
  }
  return { version: 2, tracks, paths, pairs: stored.pairs ?? [] };
}

export async function loadManifest(path: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return newManifest();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON`, { cause: error });
  }
  if (!isStoredManifest(parsed))
    throw new Error(`${path} ${storedManifestProblem(parsed) ?? "is malformed"}`);
  return upgrade(parsed);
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
