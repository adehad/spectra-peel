import type { Stages } from "../../../src/manifest";
import { STAGE_ROWS } from "../../../src/server/wire";
import { isAudioStageName, paramChoices, paramValue, stageState } from "../../../src/stage-view";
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
  const progress = useLibrary((s) => s.stageProgress.get(trackId)?.[stage]);
  const outdated = useLibrary(
    (s) => s.rows.get(trackId)?.outdatedStages?.some((name) => name === stage) === true,
  );
  if (track === undefined || options === undefined) return null;
  const label = STAGE_ROWS.find((row) => row.key === stage)?.label ?? stage;
  return (
    <div className="stage-params">
      {isAudioStageName(stage) && (
        <span className="stage-state" data-testid={`stage-state-${stage}`}>
          {stageState(track, stage, progress, outdated)}
        </span>
      )}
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

export function DenoisePanel({ trackId }: TrackPanelProps) {
  return <StageParamsPanel trackId={trackId} stage="denoise" />;
}
