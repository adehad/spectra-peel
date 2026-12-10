import { access } from "node:fs/promises";
import { join } from "node:path";
import { buildKeyFor, libraryDir, type LoadedTemplates, type Paths } from "../build";
import type { Track } from "../manifest";
import type { WorkerSetup } from "../track-work";
import { stageStatuses } from "./stage-status";
import { eventStatuses, type BuildState, type TrackRow, type TracksResponse } from "./wire";

/** What the server's builds and its build state run with, so the two agree on every build key. */
export function serverSetup(paths: Paths, templates: LoadedTemplates): Required<WorkerSetup> {
  // No stages job or model lane here, so a build must not run a model on every worker thread at once.
  return { paths, templates, stages: [] };
}

async function buildState(track: Track, paths: Paths, templates: LoadedTemplates): Promise<BuildState> {
  if (track.buildError !== undefined) return "failed";
  const { result, analysis } = track;
  if (result === undefined || analysis === undefined) return "stale";
  return (await buildKeyFor(track, serverSetup(paths, templates), analysis)) === result.key
    ? "built"
    : "stale";
}

function trackRow(track: Track, state: BuildState): TrackRow {
  const statuses = [...eventStatuses(track).values()];
  return {
    id: track.id,
    rev: track.rev,
    raw: track.raw,
    category: track.category,
    tags: track.tags,
    flags: track.flags,
    state,
    excluded: track.excluded === true,
    eventCount: statuses.length,
    handledEvents: statuses.filter((s) => s !== "limiter").length,
    coverUrl: `/cover/${encodeURIComponent(track.id)}?size=64`,
    ...(track.buildError === undefined ? {} : { buildError: track.buildError }),
    ...(track.versionLabel === undefined ? {} : { versionLabel: track.versionLabel }),
    ...(track.reviewedAt === undefined ? {} : { reviewedAt: track.reviewedAt }),
  };
}

export async function rowFor(track: Track, paths: Paths, templates: LoadedTemplates): Promise<TrackRow> {
  return trackRow(track, await buildState(track, paths, templates));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A dropped track's output counts as a pending removal until a build prunes it. */
export async function tracksResponse(
  tracks: readonly Track[],
  paths: Paths,
  templates: LoadedTemplates,
): Promise<TracksResponse> {
  const rows = await Promise.all(tracks.map((t) => rowFor(t, paths, templates)));
  const pending = await Promise.all(
    tracks.map((t) =>
      t.excluded === true && t.result !== undefined
        ? exists(join(libraryDir(paths), t.result.output))
        : Promise.resolve(false),
    ),
  );
  return {
    rows,
    summary: { pendingRemovals: pending.filter(Boolean).length, stages: await stageStatuses(paths) },
  };
}
