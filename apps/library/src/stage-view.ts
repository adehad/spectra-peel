/** The client imports this file, so it may only import types. */
import type { Stages, Track } from "./manifest";

export interface ParamChoice {
  value: string | number | null;
  label: string;
}

export interface StageParamMeta {
  key: string;
  label: string;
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

/** SVG polyline points over [fromSec, toSec] of the output; 0 dB at mid height, ±rangeDb at the edges. */
export function curvePoints(
  curve: LevellerCurveData,
  fromSec: number,
  toSec: number,
  width: number,
  height: number,
  rangeDb: number,
): string {
  const points: string[] = [];
  for (const [k, g] of curve.gainsDb.entries()) {
    const t = curve.offsetSec + k * curve.hopSec;
    if (t < fromSec - curve.hopSec || t > toSec + curve.hopSec) continue;
    const x = ((t - fromSec) / (toSec - fromSec)) * width;
    const y = height / 2 - (g / rangeDb) * (height / 2);
    points.push(`${fmt(x)},${fmt(y)}`);
  }
  return points.join(" ");
}

function stageParamsOf(track: Track, id: keyof Stages): Record<string, unknown> {
  const params = track.stageParams;
  return id === "leveller" || id === "denoise" || id === "singerSplit" ? { ...params?.[id] } : {};
}

/** The choice's value as text, as the panel's `<select>` holds it. */
export function paramValue(track: Track, stage: keyof Stages, options: StageOptions, key: string): string {
  const value = stageParamsOf(track, stage)[key] ?? options.defaults[key] ?? null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The `stageParams` value for a PATCH that sets one choice; the server validates it. */
export function stageParamPatch(
  track: Track,
  stage: keyof Stages,
  options: StageOptions,
  key: string,
  raw: string,
): Record<string, unknown> {
  const choice = options.params.find((p) => p.key === key)?.choices.find((c) => String(c.value) === raw);
  if (choice === undefined) throw new Error(`${stage} has no ${key} choice ${raw}`);
  return {
    ...track.stageParams,
    [stage]: { ...options.defaults, ...stageParamsOf(track, stage), [key]: choice.value },
  };
}
