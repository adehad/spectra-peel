import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { access, mkdir, readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative as relativeTo, resolve, sep } from "node:path";
import type { LoudnessResult } from "@spectra-peel/engine";
import { analyseInput, peaksCurrent, peaksFile, saveOutputPeaks } from "./analyse";
import { AUDIO_STAGES } from "./audiostages";
import { CHIME_DETECTOR_VERSION, detectTrim, type loadTemplates } from "./chime";
import { DuckEnvelope, appliedEdits, effectiveTrim, inputDuration, splitDucks } from "./envelope";
import {
  PCM_RATE,
  coverJpeg,
  encodeOpus,
  encodeOpusFromPcm,
  measureLoudness,
  type PcmStage,
  type Trim,
} from "./ffmpeg";
import { allocatePath } from "./ledger";
import { LEVELLER_VERSION, LevellerGain, levelTrack } from "./leveller";
import {
  buildKey,
  levellerParams,
  setFlag,
  type Analysis,
  type Duck,
  type KeyEdits,
  type LevellerParams,
  type LevellerResult,
  type Manifest,
  type Track,
} from "./manifest";
import { safeFileName } from "./names";
import { PeaksBuilder } from "./peaks";
import type { AudioStageName } from "./stage-view";
import { loadOrt, type OrtLoader } from "./ort";
import { renameReplacing } from "./replace";
import {
  chainFailures,
  effectiveInput,
  resolvedStageKey,
  stageRunNeeded,
  unavailableStages,
  type AudioStage,
  type ChainContext,
  type StageProgress,
  type StageStep,
} from "./stages";
import { TAPE_FLAGS } from "./tape";
import { ENCODE_HEADROOM_DB, LOUDNESS_TARGET, TRUE_PEAK_CEILING } from "./targets";
import { writeTags } from "./tagger";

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

export const MAX_ENCODE_TRIES = 3;
const LIMIT_RETRY_MARGIN_DB = 0.2;
const GAIN_RETRY_MARGIN_DB = 0.1;

export interface EncodeSettings {
  gainDb: number;
  limitDbfs?: number;
}

export interface PeakChecked {
  settings: EncodeSettings;
  measured: LoudnessResult;
  tries: number;
  over: boolean;
}

/**
 * Encodes until the output's true peak is at or under `TRUE_PEAK_CEILING`, lowering the limiter's limit (or
 * the gain, when there is no limiter) by the overshoot each time. `over` is set when the last try still
 * overshoots.
 */
export async function encodeWithPeakCheck(
  first: EncodeSettings,
  encode: (settings: EncodeSettings) => Promise<LoudnessResult>,
): Promise<PeakChecked> {
  let settings = first;
  for (let tries = 1; ; tries++) {
    const measured = await encode(settings);
    if (!Number.isFinite(measured.truePeak)) return { settings, measured, tries, over: false };
    const overshoot = measured.truePeak - TRUE_PEAK_CEILING;
    if (overshoot <= 0 || tries === MAX_ENCODE_TRIES)
      return { settings, measured, tries, over: overshoot > 0 };
    settings =
      settings.limitDbfs === undefined
        ? { gainDb: settings.gainDb - overshoot - GAIN_RETRY_MARGIN_DB }
        : { ...settings, limitDbfs: settings.limitDbfs - overshoot - LIMIT_RETRY_MARGIN_DB };
  }
}

/** The leveller, then the ducks, then `gainDb`, per sample; undefined when neither shapes the audio. */
export function shapingStage(
  leveller: LevellerGain | undefined,
  ducks: DuckEnvelope | undefined,
  gainDb: number,
): PcmStage | undefined {
  if (leveller === undefined && ducks === undefined) return undefined;
  const gain = 10 ** (gainDb / 20);
  return (planes, frame) => {
    leveller?.apply(planes, frame);
    if (ducks !== undefined) {
      ducks.apply(planes, frame, gain);
      return;
    }
    if (gain === 1) return;
    for (const plane of planes) for (let i = 0; i < plane.length; i++) plane[i] = (plane[i] ?? 0) * gain;
  };
}

export interface Paths {
  raw: string;
  out: string;
}

/** True when `path` lies strictly inside `dir`, after resolving both; never touches the disk. */
export function within(dir: string, path: string): boolean {
  const rel = relativeTo(resolve(dir), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export type LoadedTemplates = Awaited<ReturnType<typeof loadTemplates>>;

/** Flags that analysis and builds set, and so the only ones a job result may change. */
export const PIPELINE_FLAGS = [
  "edits-stale",
  "loudness-capped",
  "limited",
  "silent",
  "peak-over",
  "stage-failed",
  "stages-unavailable",
  ...TAPE_FLAGS,
] as const;

export interface BuildContext {
  manifest: Manifest;
  paths: Paths;
  templates: LoadedTemplates;
  log?: (message: string) => void;
  /** Audio stages in build order; tests pass their own, everything else takes the default. */
  stages?: readonly AudioStage[];
  ort?: OrtLoader;
  progress?: (event: StageProgress) => void;
  /** Stops a running audio stage. */
  signal?: AbortSignal;
}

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

export function inputPath(track: Track, paths: Paths): string {
  return track.download?.status === "used" ? track.download.file : join(paths.raw, track.raw);
}

const analysisLoudness = (analysis: Analysis): LoudnessResult => ({
  integrated: analysis.integratedLufs ?? -Infinity,
  truePeak: analysis.truePeakDbtp ?? -Infinity,
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Size and modification time, so a file keeps its stamp when its folder moves; callers key on the path themselves. */
export async function stamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/**
 * The file a track's cover art comes from: the cover tag, else the collection's shared cover, else the input.
 * Only files inside the input or output folder qualify; a cover tag pointing anywhere else gives undefined,
 * checked before the disk is touched, so the tag cannot reach other files or network shares.
 */
export async function coverFile(track: Track, paths: Paths): Promise<string | undefined> {
  const allowed = (path: string): boolean => within(paths.raw, path) || within(paths.out, path);
  const chosen = track.tags.cover?.value;
  if (chosen !== undefined) {
    const path = resolve(chosen);
    if (!allowed(path)) return undefined;
    if (await exists(path)) return path;
  }
  const collection = track.tags.collection?.value;
  if (collection !== undefined) {
    const shared = resolve(coversDir(paths), `${safeFileName(collection)}.jpg`);
    if (allowed(shared) && (await exists(shared))) return shared;
  }
  const raw = resolve(paths.raw, track.raw);
  return allowed(raw) ? raw : undefined;
}

async function coverStamp(track: Track, paths: Paths): Promise<string> {
  const cover = await coverFile(track, paths);
  return cover === undefined ? "none" : stamp(cover);
}

async function trimKey(track: Track, paths: Paths, templates: LoadedTemplates): Promise<string> {
  if (!track.stages.chimeTrim) return "off";
  const stamps = await Promise.all(
    templates.names.map(async (name) => [name, await stamp(join(templatesDir(paths), `${name}.f32`))]),
  );
  return createHash("sha256")
    .update(JSON.stringify([CHIME_DETECTOR_VERSION, stamps]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Reanalyses when the input, chime stage, detector or templates changed since the stored analysis, or its
 * peaks are missing or in an older format.
 */
export async function analyseTrack(
  track: Track,
  paths: Paths,
  templates: LoadedTemplates,
  force = false,
  knownStamp?: string,
): Promise<Analysis> {
  const input = inputPath(track, paths);
  const inputStamp = knownStamp ?? (await stamp(input));
  const key = await trimKey(track, paths, templates);
  const current = track.analysis;
  if (
    !force &&
    current !== undefined &&
    current.inputStamp === inputStamp &&
    current.trimKey === key &&
    (await peaksCurrent(join(paths.out, peaksFile(track.id))))
  ) {
    return current;
  }
  const durationSec = inputDuration(track);
  const trim: Trim = track.stages.chimeTrim
    ? await detectTrim(input, durationSec, templates.templates)
    : { startSec: 0, endSec: durationSec };
  const analysis = await analyseInput({
    id: track.id,
    input,
    inputStamp,
    durationSec,
    trim,
    trimKey: key,
    outDir: paths.out,
    targetLufs: LOUDNESS_TARGET,
    ceilingDbtp: TRUE_PEAK_CEILING - ENCODE_HEADROOM_DB,
  });
  track.analysis = analysis;
  setFlag(track, "edits-stale", appliedEdits(track.edits, analysis.inputStamp).stale);
  return analysis;
}

/** What a build key reads besides the track: the folders, the chime templates and the audio stages. */
export type KeyContext = Pick<BuildContext, "paths" | "templates" | "stages">;

/** The audio stages a context runs: its own, else the default. */
const stagesOf = (ctx: Pick<BuildContext, "stages">): readonly AudioStage[] => ctx.stages ?? AUDIO_STAGES;

/** Whether any audio stage is on for this track, so a caller runs its `stages` job before its build. */
export const audioStagesOn = (track: Track, ctx: Pick<BuildContext, "stages"> = {}): boolean =>
  stagesOf(ctx).some((stage) => stage.enabled(track));

/**
 * Whether a build would run an audio stage that has no output yet. A caller that runs `stages` jobs in a
 * model lane runs one first only when this holds, so a track whose outputs are cached never waits on the lane.
 */
export async function stagesPending(
  track: Track,
  ctx: Pick<BuildContext, "paths" | "stages">,
): Promise<boolean> {
  if (!audioStagesOn(track, ctx)) return false;
  const input = inputPath(track, ctx.paths);
  return stageRunNeeded(track, { file: input, key: await stamp(input) }, stagesOf(ctx), ctx.paths.out);
}

/** One line per enabled audio stage that failed under the track's current settings and analysed input. */
export function stageFailures(track: Track, ctx: Pick<BuildContext, "stages"> = {}): string[] {
  const inputStamp = track.analysis?.inputStamp;
  if (inputStamp === undefined) return [];
  return chainFailures(track, inputStamp, stagesOf(ctx)).map(
    ({ stage, error }) => `${stage} failed: ${error}`,
  );
}

/** A key context with the audio stages whose models are not here, which the build passes over. */
export interface KeyPartContext extends KeyContext {
  unavailable: ReadonlySet<AudioStageName>;
}

/** One processing stage's part of the build key; `undefined` when the stage is off, so it adds nothing. */
export type StageKeyPart = (track: Track, analysis: Analysis, ctx: KeyPartContext) => unknown;

/**
 * Every stage that changes the output adds its part here. This is a static list, not a registration at
 * import time, so the server's build state and the build always see the same parts.
 */
export const levellerKeyPart: StageKeyPart = (track) =>
  track.stages.leveller ? { version: LEVELLER_VERSION, ...levellerParams(track) } : undefined;

const STAGE_KEY_PARTS: Readonly<Record<string, StageKeyPart>> = {
  input: (track, analysis, ctx) =>
    resolvedStageKey(track, analysis.inputStamp, stagesOf(ctx), ctx.unavailable) ?? undefined,
  leveller: levellerKeyPart,
};

function stageKeyParts(track: Track, analysis: Analysis, ctx: KeyPartContext): Record<string, unknown> {
  const parts: Record<string, unknown> = {};
  for (const [stage, part] of Object.entries(STAGE_KEY_PARTS)) {
    const value = part(track, analysis, ctx);
    if (value !== undefined) parts[stage] = value;
  }
  return parts;
}

interface EditPlan {
  stale: boolean;
  trim: Trim;
  kept: Duck[];
  skipped: Duck[];
  applied: KeyEdits;
}

/** The trim and ducks a build applies from the track's edits against `analysis`. */
function editPlan(track: Track, analysis: Analysis): EditPlan {
  const { edits, stale } = appliedEdits(track.edits, analysis.inputStamp);
  const trim = effectiveTrim(analysis.trim, edits);
  const { kept, skipped } = splitDucks(edits?.ducks ?? [], trim);
  return { stale, trim, kept, skipped, applied: { trim, ducks: kept } };
}

/**
 * The key a build of this track records. `buildTrack` and the server's build state both call this, so a
 * `result.key` that differs means the track is stale.
 */
export async function buildKeyFor(track: Track, ctx: KeyContext, analysis: Analysis): Promise<string> {
  const { paths, templates } = ctx;
  const input = inputPath(track, paths);
  const templateNames = track.stages.chimeTrim ? templates.names : [];
  const stamps = await Promise.all([
    stamp(input),
    coverStamp(track, paths),
    ...templateNames.map((name) => stamp(join(templatesDir(paths), `${name}.f32`))),
  ]);
  const { applied } = editPlan(track, analysis);
  return buildKey(
    track,
    input,
    templateNames,
    stamps,
    analysis.inputStamp,
    applied,
    stageKeyParts(track, analysis, {
      ...ctx,
      unavailable: await unavailableStages(stagesOf(ctx), paths.out),
    }),
  );
}

/** True when either folder is the other or sits inside it; compared lower-cased like `pruneStale`. */
export function foldersOverlap(a: string, b: string): boolean {
  const x = resolve(a).toLowerCase();
  const y = resolve(b).toLowerCase();
  return x === y || x.startsWith(y + sep) || y.startsWith(x + sep);
}

/** Runs or reuses the leveller when `params` is given. Leaves the track's recorded result alone. */
function levelFor(
  track: Track,
  paths: Paths,
  input: string,
  inputKey: string,
  trim: Trim,
  params: LevellerParams | undefined,
): Promise<{ gain: LevellerGain; result: Omit<LevellerResult, "buildKey"> } | undefined> {
  if (params === undefined) return Promise.resolve(undefined);
  return levelTrack({
    id: track.id,
    outDir: paths.out,
    input,
    inputKey,
    trim,
    params,
    targetLufs: track.stages.loudness ? LOUDNESS_TARGET : null,
    ceilingDbtp: TRUE_PEAK_CEILING - ENCODE_HEADROOM_DB,
    previous: track.stageResults?.leveller,
  });
}

function chainContext(ctx: BuildContext, force: boolean, until?: AudioStageName): ChainContext {
  return {
    outDir: ctx.paths.out,
    stages: stagesOf(ctx),
    ort: ctx.ort ?? loadOrt,
    force,
    log: ctx.log ?? (() => undefined),
    progress: ctx.progress ?? (() => undefined),
    ...(until === undefined ? {} : { until }),
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  };
}

/** Runs the audio stages a build would, without building. */
export async function precomputeStages(
  track: Track,
  ctx: BuildContext,
  force: boolean,
  until?: AudioStageName,
): Promise<StageStep> {
  const analysis = await analyseTrack(track, ctx.paths, ctx.templates);
  return effectiveInput(
    track,
    { file: inputPath(track, ctx.paths), key: analysis.inputStamp, durationSec: inputDuration(track) },
    chainContext(ctx, force, until),
  );
}

/**
 * Records the leveller result of a finished build, or drops it when the build was not levelled. Only a
 * build that wrote its output calls this, so the recorded envelope is always the one the output was built
 * with, and pruning keeps it.
 */
function recordLeveller(
  track: Track,
  result: Omit<LevellerResult, "buildKey"> | undefined,
  key: string,
): void {
  if (result !== undefined) {
    track.stageResults = { ...track.stageResults, leveller: { ...result, buildKey: key } };
    return;
  }
  if (track.stageResults === undefined) return;
  delete track.stageResults.leveller;
  if (Object.keys(track.stageResults).length === 0) delete track.stageResults;
}

export async function buildTrack(
  track: Track,
  ctx: BuildContext,
  force = false,
): Promise<"built" | "unchanged"> {
  const { manifest, paths } = ctx;
  const input = inputPath(track, paths);
  const analysis = await analyseTrack(track, paths, ctx.templates, false, await stamp(input));
  const { stale, trim, kept, skipped } = editPlan(track, analysis);
  setFlag(track, "edits-stale", stale);
  const coverSource = await coverFile(track, paths);
  const key = await buildKeyFor(track, ctx, analysis);
  const relative = allocatePath(manifest, track);
  const output = join(libraryDir(paths), relative);
  if (!force && track.result?.key === key && track.result.output === relative && (await exists(output))) {
    return "unchanged";
  }

  // Build `--force` re-encodes but reuses cached stage outputs; only `stages run --force` reruns them.
  const source = await effectiveInput(
    track,
    { file: input, key: analysis.inputStamp, durationSec: inputDuration(track) },
    chainContext(ctx, false),
  );
  // A stage that failed during this build changes the input part, so the key is taken again.
  const builtKey = await buildKeyFor(track, ctx, analysis);
  for (const duck of skipped)
    ctx.log?.(`${track.id}: duck ${duck.eventId} lies outside the trim and was skipped`);
  const ducks = kept.length === 0 ? undefined : new DuckEnvelope(kept, trim.startSec, PCM_RATE);
  const levelling = track.stages.leveller ? levellerParams(track) : undefined;
  const levelled = await levelFor(track, paths, source.file, source.key, trim, levelling);
  const leveller = levelled?.gain;
  const shaping = shapingStage(leveller, ducks, 0);
  const sameRegion = trim.startSec === analysis.trim.startSec && trim.endSec === analysis.trim.endSec;
  const measured =
    shaping === undefined && sameRegion && source.file === input
      ? analysisLoudness(analysis)
      : await measureLoudness(source.file, trim, shaping);
  const silent = !Number.isFinite(measured.integrated);
  const plan: LoudnessPlan =
    track.stages.loudness && !silent ? loudnessPlan(measured) : { gainDb: 0, capped: false };
  const { gainDb, limitDbfs, limitDb, capped } = plan;
  setFlag(track, "loudness-capped", capped);
  setFlag(track, "limited", limitDb !== undefined);
  setFlag(track, "silent", silent);

  await mkdir(dirname(output), { recursive: true });
  const art = coverSource === undefined ? undefined : await coverJpeg(coverSource);
  const part = output.replace(/\.opus$/, ".part.opus");
  // A worker that died mid-build leaves its part file, and its ffmpeg may still hold it open; on Windows
  // this fails the build instead of letting two encoders write one file.
  await rm(part, { force: true });
  const lengthSec = trim.endSec - trim.startSec;
  const channels = Math.max(1, Math.min(track.info.channels, 2));
  // Stage outputs are always stereo, so a mono source is mixed back to mono.
  const encodeChannels = source.file === input ? {} : { channels };
  let outputPeaks = new PeaksBuilder(PCM_RATE);
  try {
    const done = await encodeWithPeakCheck(
      { gainDb, ...(limitDbfs === undefined ? {} : { limitDbfs }) },
      async (settings) => {
        const stage = shapingStage(leveller, ducks, settings.gainDb);
        if (stage === undefined) {
          await encodeOpus({ input: source.file, output: part, trim, ...encodeChannels, ...settings });
        } else {
          await encodeOpusFromPcm({
            input: source.file,
            output: part,
            trim,
            channels,
            stage,
            ...(settings.limitDbfs === undefined ? {} : { limitDbfs: settings.limitDbfs }),
          });
        }
        // Peaks of the decoded output, so they match what the peaks route would decode from the file.
        const peaks = new PeaksBuilder(PCM_RATE);
        outputPeaks = peaks;
        return measureLoudness(part, { startSec: 0, endSec: lengthSec + 1 }, (planes) => peaks.push(planes));
      },
    );
    const final = done.measured;
    const outputLufs = Number.isFinite(final.integrated) ? final.integrated : null;
    writeTags(part, vorbisTags(track, final.integrated), art);
    await renameReplacing(part, output);
    await saveOutputPeaks(paths.out, track.id, builtKey, outputPeaks.finish());
    setFlag(track, "peak-over", done.over);
    recordLeveller(track, levelled?.result, builtKey);
    track.result = {
      output: relative,
      key: builtKey,
      trim,
      inputLufs: silent ? null : measured.integrated,
      gainDb: silent || outputLufs === null ? done.settings.gainDb : outputLufs - measured.integrated,
      ...(limitDb === undefined
        ? {}
        : { limitDb: limitDb + (limitDbfs ?? 0) - (done.settings.limitDbfs ?? limitDbfs ?? 0) }),
      capped,
      outputLufs,
      truePeakDbtp: Number.isFinite(final.truePeak) ? final.truePeak : null,
    };
  } finally {
    await rm(part, { force: true }).catch(() => undefined);
  }
  return "built";
}

/**
 * Removes `.opus` files under the library folder that no kept track's current output claims, then the
 * folders left empty (reported with a trailing `/`).
 * Run after every build has finished: a renamed track's old path may be another track's new one,
 * and on a case-insensitive file system two spellings are the same file, so paths compare lower-cased.
 */
export async function pruneStale(manifest: Manifest, paths: Paths): Promise<string[]> {
  const dir = libraryDir(paths);
  const claimed = new Set(
    manifest.tracks.flatMap((t) =>
      t.result === undefined || t.excluded === true ? [] : [resolve(dir, t.result.output).toLowerCase()],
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
      !within(dir, path) ||
      claimed.has(resolve(path).toLowerCase())
    ) {
      continue;
    }
    await rm(path, { force: true });
    removed.push(relativeTo(dir, path).replaceAll("\\", "/"));
  }
  const folders = entries
    .filter((e) => e.isDirectory() && within(dir, join(e.parentPath, e.name)))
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
