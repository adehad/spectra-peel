import type { Stages } from "../../../src/manifest";
import { STAGE_ROWS } from "../../../src/server/wire";
import { paramChoices, paramValue } from "../../../src/stage-view";
import { reportOutcome, setStageParam } from "../actions";
import type { TrackPanelProps } from "../extensions";
import { useLibrary } from "../store";

interface Props extends TrackPanelProps {
  stage: keyof Stages;
}

/** A stage's parameter choices and warning, from the options the server reports with its status. */
export function StageParamsPanel({ trackId, stage }: Props) {
  const track = useLibrary((s) => s.details.get(trackId));
  const options = useLibrary((s) => s.summary.stages[stage].options);
  if (track === undefined || options === undefined) return null;
  const label = STAGE_ROWS.find((row) => row.key === stage)?.label ?? stage;
  return (
    <div className="stage-params">
      {options.warning !== undefined && <p role="note">{options.warning}</p>}
      {options.params.map((p) => (
        <select
          key={p.key}
          aria-label={`${label} ${p.label}`}
          value={paramValue(track, stage, options, p.key)}
          onChange={(e) =>
            void setStageParam(trackId, stage, options, p.key, e.currentTarget.value).then(reportOutcome)
          }
        >
          {paramChoices(track, stage, options, p.key).map((c) => (
            <option key={String(c.value)} value={String(c.value)}>
              {c.label}
            </option>
          ))}
        </select>
      ))}
    </div>
  );
}

export function LevellerPanel({ trackId }: TrackPanelProps) {
  return <StageParamsPanel trackId={trackId} stage="leveller" />;
}
