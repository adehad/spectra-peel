import type { Track } from "../../src/manifest";
import { STAGE_ROWS } from "../../src/server/wire";
import { patchTrack, reportOutcome } from "./actions";
import { STAGE_PANELS } from "./extensions";
import { cx } from "./format";
import { useLibrary } from "./store";

/** One toggle per `STAGE_ROWS` entry; the server's `summary.stages` says which can run here. */
export function StagesRow({ track }: { track: Track }) {
  const statuses = useLibrary((s) => s.summary.stages);
  return (
    <fieldset className="stages">
      <legend>Stages</legend>
      {STAGE_ROWS.map((stage) => {
        const Panel = STAGE_PANELS[stage.key];
        const on = track.stages[stage.key];
        const { live, hint } = statuses[stage.key];
        return (
          <div key={stage.key} className="stage">
            <label className={cx("inline", !live && "disabled")}>
              <input
                type="checkbox"
                checked={on}
                disabled={!live}
                onChange={(e) =>
                  void patchTrack(track.id, { stages: { [stage.key]: e.target.checked } }).then(reportOutcome)
                }
              />
              {stage.label}
              {hint !== undefined && <span className="hint"> ({hint})</span>}
            </label>
            {on && Panel !== undefined && <Panel trackId={track.id} />}
          </div>
        );
      })}
    </fieldset>
  );
}
