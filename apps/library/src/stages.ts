import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  LEVELLER_DEFAULTS,
  bumpRev,
  levellerParams,
  type LevellerParams,
  type LevellerSpeed,
  type Manifest,
  type StageParams,
  type Stages,
  type Track,
} from "./manifest";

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
  const leveller = track.stageResults?.leveller;
  return leveller === undefined ? [] : [basename(leveller.envelope)];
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

const STAGE_NAMES: readonly StageName[] = ["chimeTrim", "loudness", "leveller", "denoise", "singerSplit"];
const AVAILABLE: ReadonlySet<StageName> = new Set<StageName>(["chimeTrim", "loudness", "leveller"]);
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
};

function setter(stage: StageName, key: string): ParamSetter {
  const params = PARAMS[stage];
  if (params === undefined) throw new Error(`${stage} has no parameters`);
  const set = params[key];
  if (set === undefined) throw new Error(`${stage} has no parameter ${key}`);
  return set;
}

const settingsOf = (track: Track): string => JSON.stringify([track.stages, track.stageParams ?? null]);

/**
 * `tokens` are `stage=on|off`, each followed by that stage's `param=value` pairs. All or nothing: a bad
 * token throws before the track changes. Bumps `rev` once when anything changed and returns whether it did.
 */
export function applyStageSettings(track: Track, tokens: readonly string[]): boolean {
  const before = settingsOf(track);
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
  if (settingsOf(track) === before) return false;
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
  return [
    `chimeTrim ${on("chimeTrim")}`,
    `loudness ${on("loudness")}`,
    `leveller ${on("leveller")} (range ${l.rangeDb} dB, ${l.speed})`,
    `denoise ${on("denoise")}`,
    `singerSplit ${on("singerSplit")}`,
  ].join(", ");
}
