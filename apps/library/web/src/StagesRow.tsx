import type { Track } from "../../src/manifest";
import { STAGE_ROWS } from "../../src/server/wire";
import { patchTrack, reportOutcome } from "./actions";
import { STAGE_PANELS, STAGE_SUGGESTIONS } from "./extensions";
import { cx } from "./format";
import { useLibrary } from "./store";

/**
 * One toggle per `STAGE_ROWS` entry; the server's `summary.stages` says which can run here. A stage that
 * cannot run stays switchable while it is on, so it can be turned off.
 */
export function StagesRow({ track }: { track: Track }) {
  const statuses = useLibrary((s) => s.summary.stages);
  return (
    <fieldset className="stages">
      <legend>Stages</legend>
      {STAGE_ROWS.map((stage) => {
        const Panel = STAGE_PANELS[stage.key];
        const on = track.stages[stage.key];
        const suggestion = on ? undefined : STAGE_SUGGESTIONS[stage.key]?.(track);
        const { live, hint } = statuses[stage.key];
        return (
          <div key={stage.key} className="stage">
            <label className={cx("inline", !live && !on && "disabled")}>
              <input
                type="checkbox"
                checked={on}
                disabled={!live && !on}
                onChange={(e) =>
                  void patchTrack(track.id, { stages: { [stage.key]: e.target.checked } }).then(reportOutcome)
                }
              />
              {stage.label}
              {hint !== undefined && <span className="hint"> ({hint})</span>}
              {suggestion !== undefined && (
                <span className="suggestion" data-testid={`stage-suggestion-${stage.key}`}>
                  {suggestion}
                </span>
              )}
            </label>
            {on && Panel !== undefined && <Panel trackId={track.id} />}
          </div>
        );
      })}
    </fieldset>
  );
}
