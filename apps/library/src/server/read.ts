import type { Track } from "../manifest";
import type { Deps } from "./app";
import { HttpError, param, sendJson } from "./http";
import { rowFor, tracksResponse } from "./rows";
import type { TrackDetail, TrackRow } from "./wire";

export function findTrack(deps: Pick<Deps, "store">, id: string): Track {
  const track = deps.store.track(id);
  if (track === undefined) throw new HttpError(404, { error: `no track ${id}` });
  return track;
}

export async function detail(deps: Deps, track: Track): Promise<TrackDetail> {
  return { track, row: await rowFor(track, deps.paths, deps.templates) };
}

export function rowsFor(deps: Deps, ids: Iterable<string>): Promise<TrackRow[]> {
  const tracks = [...new Set(ids)].flatMap((id) => {
    const track = deps.store.track(id);
    return track === undefined ? [] : [track];
  });
  return Promise.all(tracks.map((t) => rowFor(t, deps.paths, deps.templates)));
}

export function registerRead(deps: Deps): void {
  const { router, store } = deps;
  router.add("GET", "/api/tracks", async ({ res }) => {
    sendJson(res, 200, await tracksResponse(store.manifest.tracks, deps.paths, deps.templates));
  });
  router.add("GET", "/api/tracks/:id", async (ctx) => {
    sendJson(ctx.res, 200, await detail(deps, findTrack(deps, param(ctx, "id"))));
  });
}
