import { useEffect, useMemo } from "react";
import type { BuildResult, Track } from "../../src/manifest";
import { PEAK_STRIDE, peaksForRange } from "../../src/peaks";
import { PEAKS_RATE, STAGE_ROWS } from "../../src/server/wire";
import { outline } from "./bands";
import { BUILD_OVERLAYS, type OutputGeometry } from "./extensions";
import { inputDuration } from "../../src/envelope";
import { usePalette } from "./palette";
import { useCanvas } from "./useCanvas";
import { usePeaks, type PeaksState } from "./usePeaks";
import { WAITING_TEXT } from "./Waveform";

function waitingText(state: PeaksState): string | null {
  if (state.kind === "loading" || state.kind === "busy" || state.kind === "offline")
    return WAITING_TEXT[state.kind];
  if (state.kind === "error") return `The waveform failed to load: ${state.message}`;
  return null;
}

function BuildStripBody({ track, result }: { track: Track; result: BuildResult }) {
  const state = usePeaks(track.id, "out", result.key);
  const [ref, size] = useCanvas();
  const palette = usePalette();
  const duration = inputDuration(track);
  const geometry = useMemo((): OutputGeometry | null => {
    if (duration <= 0 || size.width === 0) return null;
    const width = size.width / size.dpr;
    const pxPerSec = width / duration;
    return {
      width,
      height: size.height / size.dpr,
      x0: result.trim.startSec * pxPerSec,
      pxPerSec,
      outSec: result.trim.endSec - result.trim.startSec,
    };
  }, [result, duration, size]);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (canvas === null || ctx === null || ctx === undefined || size.width === 0) return;
    ctx.clearRect(0, 0, size.width, size.height);
    if (state.kind !== "ok" || duration <= 0) return;
    const x0 = Math.round((result.trim.startSec / duration) * size.width);
    const outSec = state.peaks.totalSamples / PEAKS_RATE;
    const columns = Math.min(size.width - x0, Math.round((outSec / duration) * size.width));
    if (columns <= 0) return;
    const cols = peaksForRange(state.peaks, 0, state.peaks.totalSamples, columns);
    const mid = size.height / 2;
    ctx.fillStyle = palette["wave-out"];
    for (let c = 0; c < columns; c++) {
      const reach = outline(cols[c * PEAK_STRIDE] ?? 0) * mid;
      ctx.fillRect(x0 + c, mid - reach, 1, Math.max(1, 2 * reach));
    }
  }, [ref, size, state, result, duration, palette]);
  const waiting = waitingText(state);
  return (
    <figure className="build-strip" aria-label="Built output on the input timeline">
      <canvas ref={ref} aria-hidden="true" />
      {waiting !== null && <figcaption className="build-strip-note">{waiting}</figcaption>}
      {geometry !== null &&
        STAGE_ROWS.map(({ key }) => {
          const Overlay = BUILD_OVERLAYS[key];
          return track.stages[key] && Overlay !== undefined ? (
            <Overlay key={key} trackId={track.id} geometry={geometry} />
          ) : null;
        })}
    </figure>
  );
}

/** The built output drawn on the input timeline, so ducks and the trim show against the overview. */
export function BuildStrip({ track }: { track: Track }) {
  return track.result === undefined ? null : <BuildStripBody track={track} result={track.result} />;
}
