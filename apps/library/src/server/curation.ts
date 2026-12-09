import type { Deps } from "./app";
import { HttpError, readJson, sendJson } from "./http";
import { reportJournalError } from "./journal";
import { rowsFor } from "./read";
import { undoEntry, type UndoOutcome } from "./undo";
import { parseOrigin } from "./validate";
import { changedEvent } from "./writes";

export function registerCuration(deps: Deps): void {
  const { router, store, journal, hub, lanes } = deps;

  const forget = (): Promise<void> => journal.flush().catch(reportJournalError);

  /**
   * The entry leaves the journal before the manifest changes, so a second undo picks the next one. A 409
   * means it can never apply, so it stays out; any other failure puts it back to try again.
   */
  const undo = (clientId: string): Promise<UndoOutcome> =>
    lanes.run(clientId, async () => {
      const entry = journal.take(clientId);
      if (entry === undefined) throw new HttpError(404, { error: "nothing to undo" });
      let outcome: UndoOutcome;
      try {
        outcome = await store.mutate((manifest) => undoEntry(manifest, entry));
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) await forget();
        else journal.putBack(entry);
        throw error;
      }
      await forget();
      return outcome;
    });

  router.add("POST", "/api/undo", async ({ req, res }) => {
    const origin = parseOrigin(await readJson(req));
    const outcome = await undo(origin.clientId);
    if (outcome.ids.length > 0) hub.broadcast(changedEvent(outcome.ids, origin));
    sendJson(res, 200, { rows: await rowsFor(deps, outcome.ids), skipped: outcome.skipped });
  });
}
