import type { DroppedEdit } from "../../src/curate";
import type { Track } from "../../src/manifest";
import { patchTrack, reportOutcome } from "./actions";
import { formatDb, formatTime } from "./format";
import { editsStale } from "./geometry";

export function StaleEdits({
  track,
  onResolved,
}: {
  track: Track;
  /** Called after a re-apply or discard is saved, with what it left out (empty when nothing). */
  onResolved: (dropped: DroppedEdit[]) => void;
}) {
  const edits = track.edits;
  if (edits === undefined || !editsStale(track)) return null;
  const run = async (kind: "reapply" | "discard"): Promise<void> => {
    const outcome = await patchTrack(track.id, { edits: [{ kind }] });
    reportOutcome(outcome);
    if (!outcome.ok) return;
    onResolved(outcome.dropped ?? []);
    // The panel goes with the stale edits, so focus moves to the trim it gave back rather than to the page.
    document.getElementById("trim-start")?.focus();
  };
  return (
    <section className="stale-edits" aria-label="Edits for an older input">
      <p>
        <strong>These edits were made against a different input file.</strong> The build leaves them out until
        you re-apply or discard them.
      </p>
      <ul className="greyed">
        {edits.trimStartSec !== undefined && <li>Trim start at {formatTime(edits.trimStartSec, 3)}</li>}
        {edits.trimEndSec !== undefined && <li>Trim end at {formatTime(edits.trimEndSec, 3)}</li>}
        {edits.ducks.map((d) => (
          <li key={d.eventId}>
            Duck {formatDb(d.gainDb)} at {formatTime(d.startSec, 2)}
          </li>
        ))}
        {edits.ignored.length > 0 && (
          <li>
            {edits.ignored.length} ignored event{edits.ignored.length === 1 ? "" : "s"}
          </li>
        )}
      </ul>
      <div className="actions">
        <button type="button" onClick={() => void run("reapply")}>
          Re-apply
        </button>
        <button type="button" onClick={() => void run("discard")}>
          Discard
        </button>
      </div>
    </section>
  );
}

/** What a re-apply left out: ducks and ignores with no event of the new input within `REMAP_WITHIN_SEC` of them. */
export function DroppedEdits({ dropped, onDismiss }: { dropped: DroppedEdit[]; onDismiss: () => void }) {
  return (
    <section className="stale-edits" aria-live="polite" aria-label="Edits not re-applied">
      <p>
        <strong>Some edits had no matching event in the new input and were left out.</strong> Set them again
        on the waveform if they are still needed.
      </p>
      <ul className="greyed">
        {dropped.map((d) => (
          <li key={`${d.kind}:${d.eventId}`}>
            {d.kind === "duck" ? "Duck" : "Ignored event"}
            {d.startSec === undefined ? " (position unknown)" : ` at ${formatTime(d.startSec, 2)}`}
          </li>
        ))}
      </ul>
      <div className="actions">
        <button type="button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}
