/** The client imports this file, so it may only import types. */
import type { EqBand, Stages, Track } from "./manifest";
import type { CleanupPlan } from "./tape";

export interface ParamChoice {
  value: string | number | null;
  label: string;
}

export interface StageParamMeta {
  key: string;
  label: string;
  /**
   * Set when the stored value under `key` is an object, or null for off: a choice sets this field of it, and a
   * null choice turns it off. Its other fields are kept, and the server fills any it lacks.
   */
  field?: string;
  choices: ParamChoice[];
}

/** A stage's parameter choices and defaults, which the server reports with the stage's status. */
export interface StageOptions {
  params: StageParamMeta[];
  defaults: Record<string, string | number | null>;
  /** Shown under the stage while it is on. */
  warning?: string;
}

export interface LevellerCurveData {
  hopSec: number;
  /** Output time of the first gain. */
  offsetSec: number;
  gainsDb: number[];
  minDb: number;
  maxDb: number;
}

export function isLevellerCurve(value: unknown): value is LevellerCurveData {
  if (typeof value !== "object" || value === null) return false;
  const v: Record<string, unknown> = { ...value };
  const gains = v["gainsDb"];
  return (
    typeof v["hopSec"] === "number" &&
    typeof v["offsetSec"] === "number" &&
    typeof v["minDb"] === "number" &&
    typeof v["maxDb"] === "number" &&
    Array.isArray(gains) &&
    gains.every((g) => typeof g === "number")
  );
}

const fmt = (x: number): string => String(Math.round(x * 100) / 100);

/**
 * SVG polyline points over [fromSec, toSec] of the output; 0 dB at mid height, ±rangeDb at the edges. Gains
 * hold at the ends, so the line runs flat to x = 0 and x = width where the curve starts late or ends early.
 */
export function curvePoints(
  curve: LevellerCurveData,
  fromSec: number,
  toSec: number,
  width: number,
  height: number,
  rangeDb: number,
): string {
  const points: [number, number][] = [];
  for (const [k, g] of curve.gainsDb.entries()) {
    const t = curve.offsetSec + k * curve.hopSec;
    if (t < fromSec - curve.hopSec || t > toSec + curve.hopSec) continue;
    const x = ((t - fromSec) / (toSec - fromSec)) * width;
    points.push([x, height / 2 - (g / rangeDb) * (height / 2)]);
  }
  const first = points[0];
  const last = points.at(-1);
  if (first !== undefined && first[0] > 0) points.unshift([0, first[1]]);
  if (last !== undefined && last[0] < width) points.push([width, last[1]]);
  return points.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
}

/** The steps of a cleanup plan in words, in the order the stage applies them. */
export function cleanupSteps(plan: CleanupPlan): string[] {
  const steps: string[] = [];
  if (plan.declip) steps.push("declip");
  if (plan.monoFold) steps.push("mono fold");
  if (plan.notchHz.length > 0) {
    steps.push(`hum notches at ${plan.notchHz.map((hz) => String(Math.round(hz))).join(", ")} Hz`);
  }
  if (plan.denoise !== undefined) steps.push(`hiss reduced by up to ${plan.denoise.nr} dB`);
  return steps;
}

/** EQ bands in words, e.g. "3700 Hz Q 2 -3.5 dB, 155 Hz Q 4 -3 dB". */
export const eqText = (eq: readonly EqBand[]): string =>
  eq.map((b) => `${b.hz} Hz Q ${b.q} ${b.gainDb > 0 ? "+" : ""}${b.gainDb} dB`).join(", ");

/** What the tape detector found that the cleanup stage would fix; empty when nothing or not yet measured. */
export function cleanupFindings(track: Track): string[] {
  const plan = track.detection?.plan;
  if (plan === undefined) return [];
  return [
    plan.declip ? "hard clipping (declip)" : undefined,
    plan.denoise === undefined ? undefined : "tape hiss",
    plan.notchHz.length === 0 ? undefined : "mains hum",
    plan.monoFold ? "mono source" : undefined,
  ].filter((f) => f !== undefined);
}

function stageParamsOf(track: Track, id: keyof Stages): Record<string, unknown> {
  const params = track.stageParams;
  return id === "leveller" || id === "denoise" || id === "singerSplit" ? { ...params?.[id] } : {};
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** What the parameter's `<select>` shows: the stored value, or its `field` when it has one. */
function shownValue(track: Track, stage: keyof Stages, options: StageOptions, key: string): unknown {
  const value = stageParamsOf(track, stage)[key] ?? options.defaults[key] ?? null;
  const field = options.params.find((p) => p.key === key)?.field;
  if (field === undefined) return value;
  return isObject(value) ? (value[field] ?? null) : null;
}

/** The choice's value as text, as the panel's `<select>` holds it. */
export function paramValue(track: Track, stage: keyof Stages, options: StageOptions, key: string): string {
  const value = shownValue(track, stage, options, key);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * The choices for one parameter, plus the stored value when it is not among them (the CLI accepts values
 * the app does not offer), so the panel's `<select>` never shows a value the track does not have.
 */
export function paramChoices(
  track: Track,
  stage: keyof Stages,
  options: StageOptions,
  key: string,
): ParamChoice[] {
  const choices = options.params.find((p) => p.key === key)?.choices ?? [];
  const stored = shownValue(track, stage, options, key);
  if ((typeof stored !== "string" && typeof stored !== "number") || choices.some((c) => c.value === stored)) {
    return choices;
  }
  const like = choices.find((c) => typeof c.value === "number" && c.label.includes(String(c.value)));
  const text = like === undefined ? String(stored) : like.label.replace(String(like.value), String(stored));
  return [...choices, { value: stored, label: `${text} (set from the CLI)` }];
}

/** The `stageParams` value for a PATCH that sets one choice; the server validates it. */
export function stageParamPatch(
  track: Track,
  stage: keyof Stages,
  options: StageOptions,
  key: string,
  raw: string,
): Record<string, unknown> {
  const meta = options.params.find((p) => p.key === key);
  const choice = meta?.choices.find((c) => String(c.value) === raw);
  if (choice === undefined) throw new Error(`${stage} has no ${key} choice ${raw}`);
  const stored = stageParamsOf(track, stage);
  const field = meta?.field;
  const current = stored[key];
  const value =
    field === undefined || choice.value === null
      ? choice.value
      : { ...(isObject(current) ? current : {}), [field]: choice.value };
  return { ...track.stageParams, [stage]: { ...options.defaults, ...stored, [key]: value } };
}

/** Stages that turn the input into a new audio file, in build order. */
export const AUDIO_STAGE_NAMES = ["cleanup", "denoise"] as const satisfies readonly (keyof Stages)[];
export type AudioStageName = (typeof AUDIO_STAGE_NAMES)[number];
export const isAudioStageName = (value: unknown): value is AudioStageName =>
  AUDIO_STAGE_NAMES.some((n) => n === value);

export interface StageProgressView {
  fraction: number;
  etaSeconds: number | null;
}

/**
 * One line on where an audio stage stands for this track. `outdated` says its result was made under other
 * settings or another input, as the server reports in the row.
 */
export function stageState(
  track: Track,
  stage: AudioStageName,
  live: StageProgressView | undefined,
  outdated: boolean,
): string {
  if (!track.stages[stage]) return "off";
  if (live !== undefined) {
    const eta = live.etaSeconds === null ? "" : `, about ${Math.round(live.etaSeconds)} s left`;
    return `running, ${Math.round(live.fraction * 100)}%${eta}`;
  }
  const result = track.stageResults?.[stage];
  if (result === undefined) return "not run";
  if (outdated) return "out of date, runs again on the next build";
  if (result.error !== undefined) return `failed: ${result.error}`;
  return `done in ${result.seconds} s on ${result.device}`;
}
