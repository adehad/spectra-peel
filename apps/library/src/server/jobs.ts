import {
  audioStagesOn,
  binDir,
  pool,
  pruneStale,
  sourcesDir,
  stageFailures,
  stagesPending,
  templatesDir,
} from "../build";
import { loadTemplates } from "../chime";
import { downloadTrack, isFetchableUrl } from "../download";
import { allocatePath, assignPaths } from "../ledger";
import { setFlag, type Manifest, type Track } from "../manifest";
import { ModelLane, pruneStages, stageSettings, type StageProgress } from "../stages";
import { TrackJobError, applyTrackOutput, type TrackOutput, type WorkerSetup } from "../track-work";
import { ensureYtDlp } from "../ytdlp";
import type { Deps } from "./app";
import { HttpError, errorMessage, readJson, sendJson } from "./http";
import { findTrack } from "./read";
import { ManifestChangedError } from "./store";
import { parseId, parseIds } from "./validate";
import type { JobKind, JobStatus, TrackOutcome } from "./wire";

export type JobDeps = Omit<Deps, "runner">;

const DOWNLOAD_FLAGS = ["download-failed", "length-mismatch"] as const;

/**
 * Runs one job at a time inside the server, so the manifest never has a second writer. Signal processing runs
 * on the worker pool against a copy of each track; results are applied here, looked up by id, through
 * `store.mutate`. Jobs write pipeline-owned fields only and never touch `rev`, so edits made during a job keep
 * working. Once the store refuses a save, or the runner is closed, the job sends no more tracks, stops the
 * audio stages still running and drops the results of those still running.
 */
export class JobRunner {
  private readonly deps: JobDeps;
  private current: Promise<void> = Promise.resolve();
  private readonly beside = new Set<Promise<unknown>>();
  /** Worker threads each have their own lane, so this one keeps model stages to one at a time across them. */
  private readonly lane = new ModelLane();
  private closed = false;
  /** Aborted when the running job halts, so its audio stages stop instead of running to a discarded end. */
  private stop = new AbortController();
  status: JobStatus | null = null;

  constructor(deps: JobDeps) {
    this.deps = deps;
  }

  get running(): boolean {
    return this.status !== null;
  }

  start(kind: JobKind, ids?: readonly string[]): void {
    if (this.closed) throw new HttpError(503, { error: "the server is shutting down" });
    if (this.status !== null) throw new HttpError(409, { error: "busy", job: this.status });
    const status: JobStatus = { kind, done: 0, total: 0, failures: 0 };
    this.status = status;
    this.current = this.run(status, ids);
  }

  /**
   * Runs per-track work that must not overlap a job's work on the same track. Answers busy while a job runs;
   * a job started meanwhile waits for it to finish first.
   */
  async whileIdle<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new HttpError(503, { error: "the server is shutting down" });
    if (this.status !== null) throw new HttpError(409, { error: "busy", job: this.status });
    const pending = work();
    this.beside.add(pending);
    try {
      return await pending;
    } finally {
      this.beside.delete(pending);
    }
  }

  /** Resolves when the running job, if any, and any work started through `whileIdle` have finished. */
  async idle(): Promise<void> {
    await this.current;
    await Promise.allSettled(this.beside);
  }

  /** Stops the running job from saving anything more, so nothing is written once the lock is released. */
  close(): void {
    this.closed = true;
    this.stop.abort(new Error("the server is shutting down"));
  }

  private get halted(): boolean {
    return this.closed || this.deps.store.blocked;
  }

  private async run(status: JobStatus, ids: readonly string[] | undefined): Promise<void> {
    const { hub, store } = this.deps;
    this.stop = new AbortController();
    const stop = this.stop;
    const unwatch = store.onBlocked((blocked) => {
      if (blocked) stop.abort(new ManifestChangedError());
    });
    try {
      await Promise.allSettled(this.beside);
      await this.reloadTemplates();
      if (status.kind === "build") await this.build(status, ids);
      else if (status.kind === "stages") await this.stages(status, ids);
      else await this.download(status, ids ?? []);
      if (this.halted)
        throw this.closed ? new Error("the server is shutting down") : new ManifestChangedError();
    } catch (error) {
      status.failures += 1;
      hub.broadcast({ type: "log", message: `${status.kind} stopped: ${errorMessage(error)}` });
    } finally {
      unwatch();
    }
    this.status = null;
    hub.broadcast({ type: "job-done", kind: status.kind, failures: status.failures });
  }

  private begin(status: JobStatus, total: number): void {
    status.total = total;
    this.deps.hub.broadcast({ type: "job-start", kind: status.kind, total });
  }

  private report(status: JobStatus, id: string, outcome: TrackOutcome, error?: string): void {
    status.done += 1;
    if (outcome === "failed") status.failures += 1;
    this.deps.hub.broadcast({
      type: "track",
      kind: status.kind,
      id,
      done: status.done,
      total: status.total,
      outcome,
      ...(error === undefined ? {} : { error }),
    });
  }

  /**
   * Applies `change` to the live track and saves, resolving to what `change` returned. Resolves undefined,
   * without applying, when the job is halted or the track is gone. A refused save halts the job instead of
   * failing the track.
   */
  private async apply<T>(
    id: string,
    change: (track: Track, manifest: Manifest) => T,
  ): Promise<{ value: T } | undefined> {
    if (this.halted) return undefined;
    try {
      return await this.deps.store.mutate((manifest) => {
        const track = manifest.tracks.find((t) => t.id === id);
        return track === undefined ? undefined : { value: change(track, manifest) };
      });
    } catch (error) {
      if (error instanceof ManifestChangedError) return undefined;
      throw error;
    }
  }

  private async reloadTemplates(): Promise<void> {
    const templates = await loadTemplates(templatesDir(this.deps.paths));
    this.deps.templates = templates;
    for (const name of templates.skipped) {
      this.deps.hub.broadcast({ type: "log", message: `template ${name} is corrupt and was skipped` });
    }
  }

  private setup(): WorkerSetup {
    return { paths: this.deps.paths, templates: this.deps.templates };
  }

  private log = (line: string): void => this.deps.hub.broadcast({ type: "log", message: line });

  private progress = (event: StageProgress): void =>
    this.deps.hub.broadcast({ type: "stage-progress", ...event });

  /** Runs one track's step; a failure outside the step's own handling still counts against that track. */
  private async guard(status: JobStatus, id: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.report(status, id, "failed", errorMessage(error));
    }
  }

  /**
   * Paths are claimed here, on the manifest's own thread, and each build goes to a worker with a copy of the
   * track and of the ledger taken together, so the worker's build lands on the path the server recorded.
   */
  private async build(status: JobStatus, ids: readonly string[] | undefined): Promise<void> {
    const { store, paths } = this.deps;
    const todo = await store.mutate((manifest) => {
      assignPaths(manifest);
      return manifest.tracks
        .filter((t) => t.excluded !== true && (ids === undefined || ids.includes(t.id)))
        .map((t) => t.id);
    });
    this.begin(status, todo.length);
    const setup = this.setup();
    await pool(todo, this.deps.jobs, (id) => this.guard(status, id, () => this.buildOne(status, id, setup)));
    if (this.halted) return;
    this.deps.hub.broadcast({
      type: "pruned",
      paths: await pruneStale(store.manifest, paths),
      stages: await pruneStages(store.manifest, paths.out),
    });
  }

  /**
   * Runs the track's audio stages first when a build would otherwise run one itself. When the stage settings
   * changed while its stages job ran, it goes round again, so a build never runs a model stage outside the lane.
   */
  private async buildOne(status: JobStatus, id: string, setup: WorkerSetup): Promise<void> {
    const { paths } = this.deps;
    let job: { track: Track; ledger: Record<string, string> } | undefined;
    while (job === undefined) {
      const live = this.deps.store.track(id);
      if (live === undefined || this.halted) return;
      let ranUnder: string | undefined;
      if (await stagesPending(live, { paths })) {
        try {
          ranUnder = await this.stageOne(id, setup);
        } catch (error) {
          await this.failBuild(status, id, error);
          return;
        }
        if (ranUnder === undefined) return;
      }
      const claimed = await this.apply(id, (track, manifest) => {
        allocatePath(manifest, track);
        return { track: structuredClone(track), ledger: { ...manifest.paths } };
      });
      if (claimed === undefined) return;
      const { track } = claimed.value;
      const stale =
        ranUnder === undefined ? await stagesPending(track, { paths }) : stageSettings(track) !== ranUnder;
      if (!stale) job = claimed.value;
    }
    let output: TrackOutput;
    try {
      output = await this.deps.workers.run(
        { kind: "build", ...job, force: false },
        setup,
        this.log,
        this.progress,
        this.stop.signal,
      );
    } catch (error) {
      await this.failBuild(status, id, error);
      return;
    }
    const saved = await this.apply(id, (track) => {
      applyTrackOutput(track, output);
      delete track.buildError;
    });
    if (saved !== undefined) this.report(status, id, output.outcome === "unchanged" ? "unchanged" : "built");
  }

  /** Keeps what the failed job computed, such as a fresh analysis, and records why on the track. */
  private async failBuild(status: JobStatus, id: string, error: unknown): Promise<void> {
    const reason = errorMessage(error);
    const saved = await this.apply(id, (track) => {
      if (error instanceof TrackJobError && error.partial !== undefined)
        applyTrackOutput(track, error.partial);
      track.buildError = reason;
    });
    if (saved !== undefined) this.report(status, id, "failed", reason);
  }

  /**
   * Runs one track's audio stages on the worker pool behind the runner's lane, then applies their results,
   * so the build that follows finds every stage output cached. The track is copied once its turn in the lane
   * comes, so edits made while it waited are run. A job that throws applies what it computed and rethrows.
   * Resolves to the `stageSettings` it ran under, or undefined when the job is halted, before or while it
   * waits for the lane, or the track is gone.
   */
  private async stageOne(id: string, setup: WorkerSetup): Promise<string | undefined> {
    let ran: { settings: string; output: TrackOutput } | undefined;
    try {
      ran = await this.lane.run(async () => {
        const live = this.deps.store.track(id);
        if (this.halted || live === undefined) return undefined;
        const track = structuredClone(live);
        const settings = stageSettings(track);
        const job = { kind: "stages", track, force: false } as const;
        const output = await this.deps.workers.run(job, setup, this.log, this.progress, this.stop.signal);
        return { settings, output };
      });
    } catch (error) {
      if (error instanceof TrackJobError && error.partial !== undefined) {
        const partial = error.partial;
        await this.apply(id, (t) => applyTrackOutput(t, partial));
      }
      throw error;
    }
    if (ran === undefined) return undefined;
    const { settings, output } = ran;
    return (await this.apply(id, (t) => applyTrackOutput(t, output))) === undefined ? undefined : settings;
  }

  /**
   * Runs the audio stages of the kept tracks that have one on, without building. It writes pipeline-owned
   * fields only, so it never touches `rev`. A track counts as failed when a stage failed under its settings.
   */
  private async stages(status: JobStatus, ids: readonly string[] | undefined): Promise<void> {
    const todo = this.deps.store.manifest.tracks
      .filter((t) => t.excluded !== true && (ids === undefined || ids.includes(t.id)) && audioStagesOn(t))
      .map((t) => t.id);
    this.begin(status, todo.length);
    const setup = this.setup();
    for (const id of todo) {
      if (this.halted) return;
      await this.guard(status, id, async () => {
        if ((await this.stageOne(id, setup)) === undefined) return;
        const live = this.deps.store.track(id);
        const failures = live === undefined ? [] : stageFailures(live);
        if (failures.length === 0) this.report(status, id, "staged");
        else this.report(status, id, "failed", failures.join("; "));
      });
    }
  }

  /** Analysis after a download sets `edits-stale` when the track has edits, so it rejoins the review queue. */
  private async download(status: JobStatus, ids: readonly string[]): Promise<void> {
    this.begin(status, ids.length);
    const ytDlp = await ensureYtDlp(binDir(this.deps.paths));
    for (const id of ids) {
      if (this.halted) return;
      await this.guard(status, id, () => this.downloadOne(status, id, ytDlp));
    }
  }

  private async downloadOne(status: JobStatus, id: string, ytDlp: string): Promise<void> {
    const { store, paths, workers } = this.deps;
    const track = store.track(id);
    if (track === undefined) return;
    const copy = structuredClone(track);
    const download = await downloadTrack(copy, sourcesDir(paths), ytDlp);
    const saved = await this.apply(id, (live) => {
      live.download = download;
      for (const flag of DOWNLOAD_FLAGS) setFlag(live, flag, copy.flags.includes(flag));
    });
    if (saved === undefined) return;
    if (download.status === "failed") {
      this.report(status, id, "failed", download.error ?? "download failed");
      return;
    }
    const downloaded = store.track(id);
    if (downloaded === undefined) return;
    let output: TrackOutput;
    try {
      output = await workers.run(
        { kind: "analyse", track: structuredClone(downloaded), force: false, detect: true },
        this.setup(),
        undefined,
        undefined,
        this.stop.signal,
      );
    } catch (error) {
      if (!this.halted) this.report(status, id, "failed", errorMessage(error));
      return;
    }
    const analysed = await this.apply(id, (live) => applyTrackOutput(live, output));
    if (analysed !== undefined) this.report(status, id, "downloaded");
  }
}

export function registerJobs(deps: Deps): void {
  const { router, runner } = deps;
  router.add("POST", "/api/build", async ({ req, res }) => {
    const ids = parseIds(await readJson(req));
    for (const id of ids ?? []) findTrack(deps, id);
    runner.start("build", ids);
    sendJson(res, 202, { started: "build" });
  });
  router.add("POST", "/api/download", async ({ req, res }) => {
    const track = findTrack(deps, parseId(await readJson(req)));
    if (track.sourceUrl === undefined || !isFetchableUrl(track.sourceUrl)) {
      throw new HttpError(400, { error: "this track has no source URL to download from" });
    }
    runner.start("download", [track.id]);
    sendJson(res, 202, { started: "download" });
  });
}
