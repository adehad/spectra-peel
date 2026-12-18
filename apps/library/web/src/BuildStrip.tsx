import { useEffect, useMemo } from "react";
import type { BuildResult, Track } from "../../src/manifest";
import { peaksForRange, type Peaks } from "../../src/peaks";
import { PEAKS_RATE, STAGE_ROWS } from "../../src/server/wire";
import { bandChanges, bandEdges, changeRamp, changeShade, drawBands } from "./bands";
import { BUILD_OVERLAYS, type OutputGeometry } from "./extensions";
import { inputDuration } from "../../src/envelope";
import { usePalette, type Palette } from "./palette";
import { useCanvas } from "./useCanvas";
import { usePeaks, type PeaksState } from "./usePeaks";
import { WAITING_TEXT } from "./Waveform";

function waitingText(state: PeaksState): string | null {
  if (state.kind === "loading" || state.kind === "busy" || state.kind === "offline")
    return WAITING_TEXT[state.kind];
  if (state.kind === "error") return `The waveform failed to load: ${state.message}`;
  return null;
}

const ramps = (palette: Palette): string[][] => [
  changeRamp(palette["quieter-low"], palette["band-low"], palette["louder-low"]),
  changeRamp(palette["quieter-mid"], palette["band-mid"], palette["louder-mid"]),
  changeRamp(palette["quieter-high"], palette["band-high"], palette["louder-high"]),
];

interface Props {
  track: Track;
  /** The input's peaks, which the output is compared with and whose band balance it is drawn on. */
  source: Peaks;
}

function BuildStripBody({ track, source, result }: Props & { result: BuildResult }) {
  const state = usePeaks(track.id, "out", result.key);
  const [ref, size] = useCanvas();
  const palette = usePalette();
  const shades = useMemo(() => ramps(palette), [palette]);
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
    const outSamples = state.peaks.totalSamples;
    const columns = Math.min(size.width - x0, Math.round((outSamples / PEAKS_RATE / duration) * size.width));
    if (columns <= 0) return;
    const built = peaksForRange(state.peaks, 0, outSamples, columns);
    const from = Math.round(result.trim.startSec * PEAKS_RATE);
    const changes = bandChanges(built, peaksForRange(source, from, from + outSamples, columns));
    const edges = bandEdges(built, source.typical);
    drawBands(ctx, edges, x0, size.height / 2, (band, c) => {
      const ramp = shades[band] ?? [];
      return ramp[changeShade(changes[c * 3 + band] ?? 0)] ?? palette["band-mid"];
    });
  }, [ref, size, state, source, result, duration, shades, palette]);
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

/**
 * The built output drawn on the input timeline, so ducks and the trim show against the overview. Each band is
 * red where the build made it louder than the input and blue where quieter, beyond the build's overall gain.
 */
export function BuildStrip({ track, source }: Props) {
  return track.result === undefined ? null : (
    <BuildStripBody track={track} source={source} result={track.result} />
  );
}
