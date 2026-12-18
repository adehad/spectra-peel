import { useEffect, useState } from "react";
import { curvePoints, isLevellerCurve, type LevellerCurveData } from "../../../src/stage-view";
import type { BuildOverlayProps } from "../extensions";
import { useLibrary } from "../store";

/**
 * The gain curve served at `/api/tracks/:id/<curve>`. Refetches when `key` (whatever made the curve, such as a
 * build key) changes, and again when the server comes back; null while there is no curve for that key.
 */
export function useGainCurve(
  id: string,
  curve: "leveller" | "ride",
  key: string | undefined,
): LevellerCurveData | null {
  const online = useLibrary((s) => s.online);
  const [loaded, setLoaded] = useState<{ target: string; curve: LevellerCurveData } | null>(null);
  const target = key === undefined ? undefined : `${id}|${curve}|${key}`;
  useEffect(() => {
    const controller = new AbortController();
    if (target !== undefined && online) {
      void fetch(`/api/tracks/${encodeURIComponent(id)}/${curve}`, { signal: controller.signal })
        .then(async (r): Promise<unknown> => (r.ok ? r.json() : null))
        .then((body) => (isLevellerCurve(body) ? setLoaded({ target, curve: body }) : undefined))
        .catch(() => undefined);
    }
    return () => controller.abort();
  }, [id, curve, target, online]);
  return loaded !== null && loaded.target === target ? loaded.curve : null;
}

interface Props {
  curve: LevellerCurveData;
  fromSec: number;
  toSec: number;
  width: number;
  height: number;
}

/**
 * The gain curve as a polyline over a `width` by `height` box; 0 dB at mid height. Gains hold at the ends, so
 * the line runs flat out to `fromSec` and `toSec`. A wider line in the panel colour underneath keeps it
 * visible where it crosses the waveform.
 */
export function LevellerCurve({ curve, fromSec, toSec, width, height }: Props) {
  const rangeDb = Math.max(6, Math.abs(curve.minDb), Math.abs(curve.maxDb));
  const points = curvePoints(curve, fromSec, toSec, width, height, rangeDb);
  return (
    <>
      <polyline className="leveller-halo" points={points} fill="none" />
      <polyline className="leveller-curve" points={points} fill="none" />
    </>
  );
}

const db = (x: number): string => `${x > 0 ? "+" : ""}${Math.round(x * 10) / 10}`;

/** The leveller's gain over `BuildStrip`, from output time 0 at `geometry.x0` to the end of the output. */
export function LevellerOverlay({ trackId, geometry }: BuildOverlayProps) {
  const key = useLibrary((s) => {
    const track = s.details.get(trackId);
    const shaped = track?.stageResults?.leveller?.buildKey;
    return shaped !== undefined && shaped === track?.result?.key ? shaped : undefined;
  });
  const curve = useGainCurve(trackId, "leveller", key);
  if (curve === null) return null;
  return (
    <figure
      className="build-overlay"
      data-testid="leveller-curve"
      aria-label={`Leveller gain, ${db(curve.minDb)} to ${db(curve.maxDb)} dB`}
    >
      <svg width={geometry.width} height={geometry.height} aria-hidden="true">
        <g transform={`translate(${geometry.x0} 0)`}>
          <LevellerCurve
            curve={curve}
            fromSec={0}
            toSec={geometry.outSec}
            width={geometry.outSec * geometry.pxPerSec}
            height={geometry.height}
          />
        </g>
      </svg>
    </figure>
  );
}
