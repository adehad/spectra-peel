import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { MODELS, type ModelId } from "@spectra-peel/engine";
import {
  DENOISE_DEFAULTS,
  LEVELLER_DEFAULTS,
  VOCAL_RIDE_DEFAULTS,
  bumpRev,
  cleanupEq,
  denoiseParams,
  levellerParams,
  setFlag,
  type DenoiseParams,
  type EqBand,
  type LevellerParams,
  type LevellerSpeed,
  type Manifest,
  type StageParams,
  type Stages,
  type Track,
  type VocalRide,
} from "./manifest";
import { modelDirs, unavailableHint } from "./models";
import type { OrtLoader, OrtNode } from "./ort";
import { cleanupSteps, eqText, type AudioStageName } from "./stage-view";

export const stagesRoot = (outDir: string): string => join(outDir, "stages");

/** Relative to the output root. */
export const stageFile = (id: string, stage: string, key: string, ext: string): string =>
  `stages/${id}/${stage}-${key.slice(0, 12)}${ext}`;

/** Chains a stage's output to its input: `prevKey` is the previous stage's key, or the input's stamp. */
export function stageKey(
  stage: string,
  version: number,
  prevKey: string,
  params: unknown,
  models: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([stage, version, prevKey, params, models]))
    .digest("hex");
}

/** File names under `stages/<id>/` that the track's results still use. */
export function stageNames(track: Track): string[] {
  const r = track.stageResults;
  if (r === undefined) return [];
  const names: string[] = [];
  if (r.leveller !== undefined) names.push(basename(r.leveller.envelope));
  for (const result of [r.cleanup, r.denoise]) {
    if (result !== undefined && result.file !== "") names.push(basename(result.file));
  }
  const split = r.denoise?.split;
  if (split !== undefined) names.push(basename(split.file), basename(split.vocals));
  if (r.denoise?.rideEnvelope !== undefined) names.push(basename(r.denoise.rideEnvelope));
  return names;
}

/**
 * Removes stage files and folders no kept track's results use. Returns them relative to the output root.
 * Run only while no build is writing stage files.
 */
export async function pruneStages(manifest: Manifest, outDir: string): Promise<string[]> {
  const root = stagesRoot(outDir);
  let dirs: Dirent[];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const kept = new Map(
    manifest.tracks.filter((t) => t.excluded !== true).map((t) => [t.id, new Set(stageNames(t))]),
  );
  const removed: string[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const names = kept.get(dir.name);
    if (names === undefined) {
      await rm(join(root, dir.name), { recursive: true, force: true });
      removed.push(`stages/${dir.name}`);
      continue;
    }
    for (const entry of await readdir(join(root, dir.name))) {
      if (names.has(entry)) continue;
      await rm(join(root, dir.name, entry), { recursive: true, force: true });
      removed.push(`stages/${dir.name}/${entry}`);
    }
  }
  return removed;
}

type StageName = keyof Stages;

const STAGE_NAMES: readonly StageName[] = [
  "chimeTrim",
  "loudness",
  "leveller",
  "cleanup",
  "denoise",
  "singerSplit",
];
const AVAILABLE: ReadonlySet<StageName> = new Set<StageName>([
  "chimeTrim",
  "loudness",
  "leveller",
  "cleanup",
  "denoise",
]);
export const RANGE_MAX_DB = 12;

const isStageName = (name: string): name is StageName => STAGE_NAMES.some((n) => n === name);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rangeDb(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > RANGE_MAX_DB) {
    throw new Error(`rangeDb must be a number above 0 and at most ${RANGE_MAX_DB}, got ${String(value)}`);
  }
  return n;
}

function speed(value: unknown): LevellerSpeed {
  if (value === "slow" || value === "medium" || value === "fast") return value;
  throw new Error(`speed must be slow, medium or fast, got ${String(value)}`);
}

const levellerOf = (p: StageParams): LevellerParams => ({ ...LEVELLER_DEFAULTS, ...p.leveller });

const LIMIT_MAX_DB = 60;

const isNoLimit = (value: unknown): boolean => value === null || value === "none";

function limitDb(value: unknown): number | null {
  if (isNoLimit(value)) return null;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > LIMIT_MAX_DB) {
    throw new Error(`limitDb must be none or a number from 0 to ${LIMIT_MAX_DB}, got ${String(value)}`);
  }
  return n;
}

export const RIDE_TARGET_MAX_DB = 30;
export const RIDE_MAX_DB = 12;

function decibels(name: string, value: unknown, low: number, high: number): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= low || n > high) {
    throw new Error(`${name} must be a number above ${low} and at most ${high}, got ${String(value)}`);
  }
  return n;
}

const denoiseOf = (p: StageParams): DenoiseParams => ({ ...DENOISE_DEFAULTS, ...p.denoise });
const rideOf = (p: StageParams): VocalRide => denoiseOf(p).vocalRide ?? VOCAL_RIDE_DEFAULTS;

/** Off, on with its current or default settings, or the fields given over those. */
function vocalRide(p: StageParams, value: unknown): VocalRide | null {
  if (value === null || value === "off") return null;
  if (value === "on") return rideOf(p);
  if (!isRecord(value))
    throw new Error(`vocalRide must be on, off or an object, got ${JSON.stringify(value)}`);
  const ride = { ...rideOf(p) };
  for (const [key, v] of Object.entries(value)) {
    if (key === "targetDb") ride.targetDb = decibels("targetDb", v, 0, RIDE_TARGET_MAX_DB);
    else if (key === "maxDb") ride.maxDb = decibels("maxDb", v, 0, RIDE_MAX_DB);
    else throw new Error(`vocalRide has no field ${key}`);
  }
  return ride;
}

export const EQ_HZ_RANGE: readonly [number, number] = [20, 20_000];
export const EQ_Q_MAX = 20;
export const EQ_GAIN_RANGE_DB: readonly [number, number] = [-12, 6];

function eqNumber(name: string, value: unknown, ok: (n: number) => boolean, range: string): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || !ok(n)) {
    throw new Error(`eq ${name} must be ${range}, got ${String(value)}`);
  }
  return n;
}

/** One band, as `hz:q:gainDb` from the CLI or `{ hz, q, gainDb }` from JSON. */
function eqBand(value: unknown): EqBand {
  const parts =
    typeof value === "string"
      ? value.split(":")
      : isRecord(value) && Object.keys(value).length === 3
        ? [value["hz"], value["q"], value["gainDb"]]
        : [];
  if (parts.length !== 3) throw new Error(`each eq band must be hz:q:gainDb, got ${JSON.stringify(value)}`);
  const [hz, q, gainDb] = parts;
  const [lowHz, highHz] = EQ_HZ_RANGE;
  const [lowDb, highDb] = EQ_GAIN_RANGE_DB;
  return {
    hz: eqNumber("hz", hz, (n) => n >= lowHz && n <= highHz, `from ${lowHz} to ${highHz}`),
    q: eqNumber("q", q, (n) => n > 0 && n <= EQ_Q_MAX, `above 0 and at most ${EQ_Q_MAX}`),
    gainDb: eqNumber("gainDb", gainDb, (n) => n >= lowDb && n <= highDb, `from ${lowDb} to ${highDb}`),
  };
}

/** `none` clears the list; otherwise comma-separated `hz:q:gainDb` bands, or an array of them from JSON. */
function eqBands(value: unknown): EqBand[] {
  if (value === null || value === "none") return [];
  if (typeof value === "string") return value.split(",").map(eqBand);
  if (Array.isArray(value)) return value.map(eqBand);
  throw new Error(`eq must be none or hz:q:gainDb bands separated by commas, got ${JSON.stringify(value)}`);
}

type ParamSetter = (params: StageParams, value: unknown) => void;

const PARAMS: Partial<Record<StageName, Record<string, ParamSetter>>> = {
  leveller: {
    rangeDb: (p, v) => {
      p.leveller = { ...levellerOf(p), rangeDb: rangeDb(v) };
    },
    speed: (p, v) => {
      p.leveller = { ...levellerOf(p), speed: speed(v) };
    },
  },
  cleanup: {
    eq: (p, v) => {
      const eq = eqBands(v);
      if (eq.length === 0) delete p.cleanup;
      else p.cleanup = { eq };
    },
  },
  denoise: {
    limitDb: (p, v) => {
      p.denoise = { ...denoiseOf(p), limitDb: limitDb(v) };
    },
    vocalRide: (p, v) => {
      p.denoise = { ...denoiseOf(p), vocalRide: vocalRide(p, v) };
    },
    rideTargetDb: (p, v) => {
      p.denoise = { ...denoiseOf(p), vocalRide: vocalRide(p, { targetDb: v }) };
    },
    rideMaxDb: (p, v) => {
      p.denoise = { ...denoiseOf(p), vocalRide: vocalRide(p, { maxDb: v }) };
    },
  },
};

function setter(stage: StageName, key: string): ParamSetter {
  const params = PARAMS[stage];
  if (params === undefined) throw new Error(`${stage} has no parameters`);
  const set = params[key];
  if (set === undefined) throw new Error(`${stage} has no parameter ${key}`);
  return set;
}

/** Which stages are on and their parameters, as one comparable string. */
export const stageSettings = (track: Track): string =>
  JSON.stringify([track.stages, track.stageParams ?? null]);

/**
 * `tokens` are `stage=on|off`, each followed by that stage's `param=value` pairs. All or nothing: a bad
 * token throws before the track changes. Bumps `rev` once when anything changed and returns whether it did.
 */
export function applyStageSettings(track: Track, tokens: readonly string[]): boolean {
  const before = stageSettings(track);
  const stages: Stages = { ...track.stages };
  const params: StageParams = structuredClone(track.stageParams ?? {});
  let current: StageName | undefined;
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0) throw new Error(`expected name=value, got ${token}`);
    const name = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (isStageName(name)) {
      if (value !== "on" && value !== "off") throw new Error(`${name} must be on or off, got ${value}`);
      if (value === "on" && !AVAILABLE.has(name)) throw new Error(`${name} is not available yet`);
      stages[name] = value === "on";
      current = name;
      continue;
    }
    if (current === undefined)
      throw new Error(`${token} must follow the stage it sets, e.g. leveller=on ${token}`);
    setter(current, name)(params, value);
  }
  track.stages = stages;
  if (Object.keys(params).length > 0) track.stageParams = params;
  else delete track.stageParams;
  if (stageSettings(track) === before) return false;
  bumpRev(track);
  return true;
}

/** Validates a `stageParams` object from JSON; throws naming the bad stage or parameter. */
export function parseStageParams(value: unknown): StageParams {
  if (!isRecord(value)) throw new Error("stageParams must be an object");
  const out: StageParams = {};
  for (const [stage, params] of Object.entries(value)) {
    if (!isStageName(stage)) throw new Error(`unknown stage ${stage}`);
    if (!isRecord(params)) throw new Error(`${stage} parameters must be an object`);
    if (PARAMS[stage] === undefined) throw new Error(`${stage} has no parameters`);
    if (Object.keys(params).length === 0) throw new Error(`${stage} needs at least one parameter`);
    for (const [key, v] of Object.entries(params)) setter(stage, key)(out, v);
  }
  return out;
}

export function formatStages(track: Track): string {
  const on = (name: StageName): string => (track.stages[name] ? "on" : "off");
  const l = levellerParams(track);
  const d = denoiseParams(track);
  return [
    `chimeTrim ${on("chimeTrim")}`,
    `loudness ${on("loudness")}`,
    `leveller ${on("leveller")} (range ${l.rangeDb} dB, ${l.speed})`,
    `cleanup ${on("cleanup")} (${cleanupSummary(track)})`,
    `denoise ${on("denoise")} (${denoiseSummary(d)})`,
    `singerSplit ${on("singerSplit")}`,
  ].join(", ");
}

function denoiseSummary(d: DenoiseParams): string {
  const filter = d.limitDb === null ? "no limit" : d.limitDb === 0 ? "filter off" : `limit ${d.limitDb} dB`;
  const ride = d.vocalRide;
  return ride === null ? filter : `${filter}, voice forward to ${ride.targetDb} dB, up to +${ride.maxDb} dB`;
}

/** What the cleanup stage would do for this track, from its stored detection and its EQ. */
function cleanupSummary(track: Track): string {
  const plan = track.detection?.plan;
  const steps = plan === undefined ? [] : cleanupSteps(plan);
  const found =
    plan === undefined
      ? "not measured: run analyse"
      : steps.length === 0
        ? "nothing found to clean"
        : steps.join(", ");
  const eq = cleanupEq(track);
  return eq.length === 0 ? found : `${found}; EQ ${eqText(eq)}`;
}

/** A file on the input timeline, and the key that names its contents. */
export interface StageStep {
  file: string;
  key: string;
}

export interface StageInput extends StageStep {
  durationSec: number;
}

export interface StageRunContext {
  track: Track;
  outDir: string;
  input: StageInput;
  key: string;
  /** Null for a stage that declares no models, which runs without onnxruntime-node. */
  ort: OrtNode | null;
  progress: (fraction: number) => void;
  log: (message: string) => void;
  /** Aborted when the caller stops the job; the stage throws and leaves no output behind. */
  signal: AbortSignal;
}

/** A stage that turns the whole input timeline into a new audio file of the same length. */
export interface AudioStage {
  readonly name: AudioStageName;
  readonly version: number;
  readonly models: readonly ModelId[];
  /** Flags the stage sets; cleared while it is off. */
  readonly flags: readonly string[];
  enabled(track: Track): boolean;
  params(track: Track): unknown;
  cached(track: Track, key: string, input: StageStep, outDir: string): Promise<StageStep | undefined>;
  run(ctx: StageRunContext): Promise<StageStep>;
  failed(track: Track, key: string, message: string, seconds: number): void;
}

export interface StageProgress {
  id: string;
  stage: AudioStageName;
  fraction: number;
  etaSeconds: number | null;
}

export interface ChainContext {
  outDir: string;
  stages: readonly AudioStage[];
  ort: OrtLoader;
  force: boolean;
  log: (message: string) => void;
  progress: (event: StageProgress) => void;
  /** Stop after this stage. */
  until?: AudioStageName;
  signal?: AbortSignal;
}

/** The models a stage key names, by hash. */
export const modelHashes = (models: readonly ModelId[]): string[] => models.map((id) => MODELS[id].sha256);

const keyFor = (stage: AudioStage, track: Track, prevKey: string): string =>
  stageKey(stage.name, stage.version, prevKey, stage.params(track), modelHashes(stage.models));

const failedUnder = (track: Track, stage: AudioStage, key: string): string | undefined => {
  const prior = track.stageResults?.[stage.name];
  return prior?.key === key ? prior.error : undefined;
};

const resultUnder = (track: Track, stage: AudioStage, key: string): boolean => {
  const prior = track.stageResults?.[stage.name];
  return prior?.key === key && prior.error === undefined;
};

/**
 * Each enabled stage with the key its output has under the current settings, and the effective input's key,
 * as the recorded results stand: a stage that failed under its chained key passes its input's key on, as
 * `effectiveInput` does, and so does one in `unavailable` with no result under its key. `key` is null when no
 * audio stage is on.
 */
function walkChain(
  track: Track,
  inputStamp: string,
  stages: readonly AudioStage[],
  unavailable: ReadonlySet<AudioStageName> = new Set(),
): { key: string | null; steps: [AudioStage, string][] } {
  let key: string | null = null;
  const steps: [AudioStage, string][] = [];
  for (const stage of stages) {
    if (!stage.enabled(track)) continue;
    const prev: string = key ?? inputStamp;
    const next = keyFor(stage, track, prev);
    steps.push([stage, next]);
    const skipped =
      failedUnder(track, stage, next) !== undefined ||
      (unavailable.has(stage.name) && !resultUnder(track, stage, next));
    key = skipped ? prev : next;
  }
  return { key, steps };
}

/**
 * The effective input's key as the recorded stage results stand, with the stages in `unavailable` passed over
 * unless they already have an output. Null when no audio stage is on.
 */
export const resolvedStageKey = (
  track: Track,
  inputStamp: string,
  stages: readonly AudioStage[],
  unavailable?: ReadonlySet<AudioStageName>,
): string | null => walkChain(track, inputStamp, stages, unavailable).key;

/** The stages whose models cannot run here, so `effectiveInput` passes over them without recording anything. */
export async function unavailableStages(
  stages: readonly AudioStage[],
  outDir: string,
): Promise<Set<AudioStageName>> {
  const dirs = modelDirs(outDir);
  const hints = await Promise.all(stages.map((stage) => unavailableHint(stage.models, dirs)));
  return new Set(stages.filter((_, i) => hints[i] !== undefined).map((stage) => stage.name));
}

/** Enabled stages whose recorded result was made under other settings or another input, so it no longer applies. */
export function outdatedStages(track: Track, stages: readonly AudioStage[]): AudioStageName[] {
  const stamp = track.analysis?.inputStamp;
  if (stamp === undefined) return [];
  return walkChain(track, stamp, stages)
    .steps.filter(([stage, key]) => {
      const result = track.stageResults?.[stage.name];
      return result !== undefined && result.key !== key;
    })
    .map(([stage]) => stage.name);
}

/**
 * Runs one job at a time, whatever the callers' concurrency. It holds only within one thread: a caller that
 * hands tracks to several worker threads runs their `stages` jobs through one lane of its own.
 */
export class ModelLane {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * Whether `effectiveInput` would try a stage on `input`: an enabled stage with neither an output nor a failure
 * recorded under its chained key. A caller that runs stages in a lane of its own skips the lane when not.
 */
export async function stageRunNeeded(
  track: Track,
  input: StageStep,
  stages: readonly AudioStage[],
  outDir: string,
): Promise<boolean> {
  let step = input;
  for (const stage of stages) {
    if (!stage.enabled(track)) continue;
    const key = keyFor(stage, track, step.key);
    if (failedUnder(track, stage, key) !== undefined) continue;
    const cached = await stage.cached(track, key, step, outDir);
    if (cached === undefined) return true;
    step = cached;
  }
  return false;
}

/** Each enabled stage whose result under its chained key is a failure, with its message. */
export const chainFailures = (
  track: Track,
  inputStamp: string,
  stages: readonly AudioStage[],
): { stage: AudioStageName; error: string }[] =>
  walkChain(track, inputStamp, stages).steps.flatMap(([stage, key]) => {
    const error = failedUnder(track, stage, key);
    return error === undefined ? [] : [{ stage: stage.name, error }];
  });

const modelLane = new ModelLane();

async function runStage(
  stage: AudioStage,
  track: Track,
  key: string,
  input: StageInput,
  ort: OrtNode | null,
  ctx: ChainContext,
): Promise<StageStep> {
  return modelLane.run(async () => {
    const started = performance.now();
    const elapsed = (): number => (performance.now() - started) / 1000;
    const progress = (fraction: number): void => {
      const eta = fraction > 0.05 ? (elapsed() / fraction) * (1 - fraction) : null;
      ctx.progress({ id: track.id, stage: stage.name, fraction, etaSeconds: eta });
    };
    const signal = ctx.signal ?? new AbortController().signal;
    try {
      signal.throwIfAborted();
      return await stage.run({ track, outDir: ctx.outDir, input, key, ort, progress, log: ctx.log, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      stage.failed(track, key, message, Math.round(elapsed() * 10) / 10);
      setFlag(track, "stage-failed", true);
      ctx.log(`${track.id}: ${stage.name} failed, building from its input: ${message}`);
      return { file: input.file, key: input.key };
    }
  });
}

export const ORT_MISSING_HINT = "onnxruntime-node has no build for this platform";

/**
 * The output of the last enabled audio stage, running any whose output is missing or stale. A stage
 * that fails, or cannot run on this platform, is skipped and its input passes on. Either is recorded as a
 * failure under its key and not retried under that key unless `force` is set. A stage whose model is not
 * here yet is skipped without recording anything, so it runs once the model is added. An aborted
 * `signal` stops the running stage and rejects, recording nothing for it.
 */
export async function effectiveInput(track: Track, input: StageInput, ctx: ChainContext): Promise<StageStep> {
  setFlag(track, "stage-failed", false);
  setFlag(track, "stages-unavailable", false);
  let step: StageStep = { file: input.file, key: input.key };
  let ort: OrtNode | null | undefined;
  for (const stage of ctx.stages) {
    if (!stage.enabled(track)) {
      for (const flag of stage.flags) setFlag(track, flag, false);
    } else {
      const key = keyFor(stage, track, step.key);
      const failure = failedUnder(track, stage, key);
      if (!ctx.force && failure !== undefined) {
        setFlag(track, failure === ORT_MISSING_HINT ? "stages-unavailable" : "stage-failed", true);
        ctx.log(`${track.id}: ${stage.name} failed before with these settings and is skipped: ${failure}`);
      } else {
        const cached = ctx.force ? undefined : await stage.cached(track, key, step, ctx.outDir);
        if (cached !== undefined) {
          step = cached;
        } else if (stage.models.length === 0) {
          step = await runStage(stage, track, key, { ...step, durationSec: input.durationSec }, null, ctx);
        } else {
          const missing = await unavailableHint(stage.models, modelDirs(ctx.outDir));
          if (missing !== undefined) {
            setFlag(track, "stages-unavailable", true);
            ctx.log(`${track.id}: ${stage.name} is skipped: ${missing}`);
          } else {
            ort ??= await ctx.ort();
            if (ort === null) {
              stage.failed(track, key, ORT_MISSING_HINT, 0);
              setFlag(track, "stages-unavailable", true);
              ctx.log(`${track.id}: ${stage.name} is skipped: ${ORT_MISSING_HINT}`);
            } else {
              step = await runStage(stage, track, key, { ...step, durationSec: input.durationSec }, ort, ctx);
            }
          }
        }
      }
    }
    if (stage.name === ctx.until) break;
  }
  return step;
}

/**
 * The output of the last enabled audio stage that wrote one under the current settings, relative to the output
 * root; undefined when the input passes through.
 */
export function effectiveStageFile(track: Track, stages: readonly AudioStage[]): string | undefined {
  const stamp = track.analysis?.inputStamp;
  if (stamp === undefined) return undefined;
  let file: string | undefined;
  for (const [stage, key] of walkChain(track, stamp, stages).steps) {
    const result = track.stageResults?.[stage.name];
    if (result?.key === key && result.error === undefined && result.file !== "") file = result.file;
  }
  return file;
}
