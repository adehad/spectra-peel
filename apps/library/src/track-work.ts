import { threadId } from "node:worker_threads";
import {
  PIPELINE_FLAGS,
  analyseTrack,
  buildTrack,
  inputPath,
  precomputeStages,
  type LoadedTemplates,
  type Paths,
} from "./build";
import { appliedEdits } from "./envelope";
import {
  newManifest,
  setFlag,
  type Analysis,
  type BuildResult,
  type Detection,
  type Manifest,
  type StageResults,
  type Track,
} from "./manifest";
import { isAudioStageName, type AudioStageName } from "./stage-view";
import type { StageProgress } from "./stages";
import { detectTape } from "./tape";

/**
 * One track's analysis and tape detection, build or audio stages. `track` is a copy. `ledger` is the caller's path ledger after it claimed
 * this track's path, so the build lands where the caller expects.
 */
export type TrackJob =
  /** `detect` also measures tape damage; a caller that only needs the analysis files leaves it off. */
  | { kind: "analyse"; track: Track; force: boolean; detect: boolean }
  | { kind: "build"; track: Track; ledger: Record<string, string>; force: boolean }
  | { kind: "stages"; track: Track; force: boolean; until?: AudioStageName };

export interface WorkerSetup {
  paths: Paths;
  templates: LoadedTemplates;
}

export interface JobMessage extends WorkerSetup {
  id: number;
  job: TrackJob;
}

/** Stops the job with this id if it is still running; its audio stage rejects and leaves no output. */
export interface AbortMessage {
  type: "abort";
  id: number;
}

/** The pipeline-owned fields a job leaves on its copy of the track. */
export interface TrackPartial {
  analysis: Analysis;
  flags: string[];
  /** Present on an analyse job's output only. */
  detection?: Detection;
  result?: BuildResult;
  /** Present on a build's or a stages job's output only, `{}` when the track has none, so a cleared result clears the live one. */
  stageResults?: StageResults;
}

/** What a job computed. `threadId` is the thread that ran it. */
export interface TrackOutput extends TrackPartial {
  outcome: "analysed" | "built" | "unchanged" | "staged";
  threadId: number;
}

export type WorkerReply =
  | { type: "progress"; id: number; line: string }
  | { type: "stage-progress"; id: number; progress: StageProgress }
  | { type: "done"; id: number; output: TrackOutput }
  | { type: "failed"; id: number; message: string; partial?: TrackPartial };

/** A job that threw. `partial` holds what it computed before failing, such as a build's fresh analysis. */
export class TrackJobError extends Error {
  readonly partial: TrackPartial | undefined;

  constructor(message: string, partial?: TrackPartial, options?: ErrorOptions) {
    super(message, options);
    this.name = "TrackJobError";
    this.partial = partial;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPartial = (value: unknown): value is TrackPartial =>
  isObject(value) && isObject(value["analysis"]) && Array.isArray(value["flags"]);

export const isStageProgress = (value: unknown): value is StageProgress =>
  isObject(value) &&
  typeof value["id"] === "string" &&
  isAudioStageName(value["stage"]) &&
  typeof value["fraction"] === "number" &&
  (value["etaSeconds"] === null || typeof value["etaSeconds"] === "number");

export const isAbortMessage = (value: unknown): value is AbortMessage =>
  isObject(value) && value["type"] === "abort" && typeof value["id"] === "number";

export function isJobMessage(value: unknown): value is JobMessage {
  if (!isObject(value) || typeof value["id"] !== "number") return false;
  if (!isObject(value["paths"]) || !isObject(value["templates"])) return false;
  const job = value["job"];
  return (
    isObject(job) &&
    (job["kind"] === "analyse" || job["kind"] === "build" || job["kind"] === "stages") &&
    isObject(job["track"])
  );
}

/** The id of a message that carries a numeric one, so even a malformed job can be answered. */
export const messageId = (value: unknown): number | undefined =>
  isObject(value) && typeof value["id"] === "number" ? value["id"] : undefined;

export function isWorkerReply(value: unknown): value is WorkerReply {
  if (!isObject(value) || typeof value["id"] !== "number") return false;
  switch (value["type"]) {
    case "progress":
      return typeof value["line"] === "string";
    case "stage-progress":
      return isStageProgress(value["progress"]);
    case "done":
      return isObject(value["output"]);
    case "failed":
      return (
        typeof value["message"] === "string" &&
        (value["partial"] === undefined || isPartial(value["partial"]))
      );
    default:
      return false;
  }
}

/** The `failed` reply for a job that threw, carrying its partial fields when it has them. */
export function failedReply(id: number, error: unknown): WorkerReply {
  const message = error instanceof Error ? error.message : String(error);
  const partial = error instanceof TrackJobError ? error.partial : undefined;
  return partial === undefined ? { type: "failed", id, message } : { type: "failed", id, message, partial };
}

const partialOf = (track: Track): TrackPartial | undefined =>
  track.analysis === undefined
    ? undefined
    : {
        analysis: track.analysis,
        flags: track.flags,
        stageResults: track.stageResults ?? {},
        ...(track.result === undefined ? {} : { result: track.result }),
      };

/**
 * Runs one job on the calling thread, against the copy of the track the message carries. A build that
 * fails throws `TrackJobError` with whatever analysis it reached.
 */
export async function runTrackJob(
  message: JobMessage,
  log: (line: string) => void,
  progress: (event: StageProgress) => void = () => undefined,
  signal?: AbortSignal,
): Promise<TrackOutput> {
  const { job, paths, templates } = message;
  const { track } = job;
  if (job.kind === "analyse") {
    const before = track.analysis;
    const analysis = await analyseTrack(track, paths, templates, job.force);
    const detected = job.detect && (await detectTape(track, inputPath(track, paths), analysis, job.force));
    return {
      outcome: analysis === before && !detected ? "unchanged" : "analysed",
      analysis,
      flags: track.flags,
      ...(track.detection === undefined ? {} : { detection: track.detection }),
      threadId,
    };
  }
  const manifest: Manifest = {
    ...newManifest([track]),
    paths: job.kind === "build" ? { ...job.ledger } : {},
  };
  const ctx = { manifest, paths, templates, log, progress, ...(signal === undefined ? {} : { signal }) };
  let outcome: "built" | "unchanged" | "staged";
  try {
    if (job.kind === "build") outcome = await buildTrack(track, ctx, job.force);
    else {
      await precomputeStages(track, ctx, job.force, job.until);
      outcome = "staged";
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new TrackJobError(text, partialOf(track), { cause: error });
  }
  const partial = partialOf(track);
  if (partial === undefined) throw new Error(`${track.id} has no analysis after its ${job.kind} job`);
  return { outcome, ...partial, threadId };
}

/**
 * Copies a job's pipeline-owned fields onto the live track. User-owned fields and flags the pipeline does
 * not own may have changed while the job ran, so they are left alone, and `edits-stale` is derived again
 * from the edits as they are now.
 */
export function applyTrackOutput(track: Track, output: TrackPartial): void {
  track.analysis = output.analysis;
  if (output.detection !== undefined) track.detection = output.detection;
  for (const flag of PIPELINE_FLAGS) setFlag(track, flag, output.flags.includes(flag));
  if (output.result !== undefined) track.result = output.result;
  if (output.stageResults !== undefined) {
    if (Object.keys(output.stageResults).length === 0) delete track.stageResults;
    else track.stageResults = output.stageResults;
  }
  setFlag(track, "edits-stale", appliedEdits(track.edits, output.analysis.inputStamp).stale);
}
