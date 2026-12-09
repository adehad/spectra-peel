import type { Track } from "../manifest";
import type { Deps } from "./app";
import { applyBulk, bulkCounts } from "./bulk";
import { userFields, type FieldChange } from "./fields";
import { HttpError, param, readJson, sendJson } from "./http";
import { applyPatch } from "./patch";
import { detail, findTrack, rowsFor } from "./read";
import { stageStatuses } from "./stage-status";
import { parseBulk, parsePatch } from "./validate";
import type { PatchReply } from "./wire";

/** Runs after every saved user write. */
export function commit(deps: Deps, clientId: string, changes: readonly FieldChange[]): Promise<void> {
  const ids = [...new Set(changes.map((c) => c.id))];
  if (ids.length > 0) deps.hub.broadcast({ type: "changed", ids, clientId });
  return Promise.resolve();
}

export function registerWrites(deps: Deps): void {
  const { router, store } = deps;

  router.add("PATCH", "/api/tracks/:id", async (ctx) => {
    const id = param(ctx, "id");
    const body = parsePatch(await readJson(ctx.req), await stageStatuses(deps.paths));
    const { changes, dropped } = await store.mutate((manifest) => {
      const track = findTrack(deps, id);
      if (track.rev !== body.rev) {
        throw new HttpError(409, {
          error: "stale",
          current: { id, rev: track.rev, fields: userFields(track) },
        });
      }
      return applyPatch(manifest, track, body.patch);
    });
    await commit(deps, body.clientId, changes);
    const reply: PatchReply = {
      ...(await detail(deps, findTrack(deps, id))),
      ...(dropped.length === 0 ? {} : { dropped }),
    };
    sendJson(ctx.res, 200, reply);
  });

  router.add("POST", "/api/bulk", async ({ req, res }) => {
    const body = parseBulk(await readJson(req));
    /** Looked up per use: the store swaps in a fresh manifest when it refuses a save. */
    const current = (): Track[] => {
      const tracks = Object.keys(body.revs).map((id) => findTrack(deps, id));
      const stale = tracks.filter((t) => t.rev !== body.revs[t.id]).map((t) => t.id);
      if (stale.length > 0) throw new HttpError(409, { error: "stale", stale });
      return tracks;
    };
    if (body.dryRun) {
      const fields = bulkCounts(current(), body.patch, body.includeConfirmed);
      sendJson(res, 200, { fields, rows: [] });
      return;
    }
    const { fields, changes } = await store.mutate((manifest) => {
      const tracks = current();
      return {
        fields: bulkCounts(tracks, body.patch, body.includeConfirmed),
        changes: applyBulk(manifest, tracks, body.patch, body.includeConfirmed),
      };
    });
    await commit(deps, body.clientId, changes);
    sendJson(res, 200, {
      fields,
      rows: await rowsFor(
        deps,
        changes.map((c) => c.id),
      ),
    });
  });
}
