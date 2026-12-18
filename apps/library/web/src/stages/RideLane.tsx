import type { Track } from "../../../src/manifest";
import { inputDuration } from "../../../src/envelope";
import { curvePoints } from "../../../src/stage-view";
import { useGainCurve } from "./LevellerCurve";

/** The lane's top; the ride can lift more, which is drawn flat along the top. */
const LANE_DB = 6;
const WIDTH = 1000;
const HEIGHT = 100;

/** The vocal ride's lift from 0 at the bottom to `LANE_DB` at the top, on the overview's whole-input scale. */
export function RideLane({ track }: { track: Track }) {
  const denoise = track.stageResults?.denoise;
  const key = track.stages.denoise && denoise?.rideEnvelope !== undefined ? denoise.key : undefined;
  const curve = useGainCurve(track.id, "ride", key);
  const duration = inputDuration(track);
  if (curve === null || duration <= 0) return null;
  const capped = { ...curve, gainsDb: curve.gainsDb.map((g) => Math.min(LANE_DB, g)) };
  const line = curvePoints(capped, 0, duration, WIDTH, 2 * HEIGHT, LANE_DB);
  return (
    <figure className="ride-lane" aria-label={`Vocal ride gain, 0 to +${LANE_DB} dB`}>
      <span className="ride-lane-label" aria-hidden="true">
        Vocal ride 0 to +{LANE_DB} dB
      </span>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <polygon className="ride-fill" points={`0,${HEIGHT} ${line} ${WIDTH},${HEIGHT}`} />
        <polyline className="ride-line" points={line} fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
    </figure>
  );
}
