import type { Track } from "../manifest";
import type { Deps } from "./app";
import { applyBulk, bulkCounts } from "./bulk";
import { userFields, type FieldChange } from "./fields";
import { HttpError, param, readJson, sendJson } from "./http";
import { journalChanges, reportJournalError } from "./journal";
import { applyPatch } from "./patch";
import { detail, findTrack, rowsFor } from "./read";
import { stageStatuses } from "./stage-status";
import { parseBulk, parsePatch } from "./validate";
import type { Origin, PatchReply, ServerEvent, StaleReply } from "./wire";

/** Copies only the origin fields, since a request body passed as the origin carries the whole write. */
export const changedEvent = (ids: string[], { clientId, tabId }: Origin): ServerEvent => ({
  type: "changed",
  ids,
  clientId,
  ...(tabId === undefined ? {} : { tabId }),
});

/** Runs after every saved user write: one journal entry, then one `changed` event. */
export async function commit(deps: Deps, origin: Origin, changes: readonly FieldChange[]): Promise<void> {
  try {
    await deps.journal.record({
      at: new Date().toISOString(),
      clientId: origin.clientId,
      changes: journalChanges(changes),
    });
  } catch (error) {
    reportJournalError(error);
  }
  const ids = [...new Set(changes.map((c) => c.id))];
  if (ids.length > 0) deps.hub.broadcast(changedEvent(ids, origin));
}

export function registerWrites(deps: Deps): void {
  const { router, store } = deps;

  router.add("PATCH", "/api/tracks/:id", async (ctx) => {
    const id = param(ctx, "id");
    const body = parsePatch(await readJson(ctx.req), await stageStatuses(deps.paths));
    const { dropped } = await deps.lanes.run(body.clientId, async () => {
      const applied = await store.mutate((manifest) => {
        const track = findTrack(deps, id);
        if (track.rev !== body.rev) {
          const stale: StaleReply = {
            error: "stale",
            current: { id, rev: track.rev, fields: userFields(track) },
          };
          throw new HttpError(409, stale);
        }
        return applyPatch(manifest, track, body.patch);
      });
      await commit(deps, body, applied.changes);
      return applied;
    });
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
    const { fields, changes } = await deps.lanes.run(body.clientId, async () => {
      const applied = await store.mutate((manifest) => {
        const tracks = current();
        return {
          fields: bulkCounts(tracks, body.patch, body.includeConfirmed),
          changes: applyBulk(manifest, tracks, body.patch, body.includeConfirmed),
        };
      });
      await commit(deps, body, applied.changes);
      return applied;
    });
    sendJson(res, 200, {
      fields,
      rows: await rowsFor(
        deps,
        changes.map((c) => c.id),
      ),
    });
  });
}
