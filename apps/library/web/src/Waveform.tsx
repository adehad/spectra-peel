import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Trim } from "../../src/ffmpeg";
import type { PeakEvent, Track } from "../../src/manifest";
import { peaksForRange, type Peaks } from "../../src/peaks";
import { PEAKS_RATE, eventStatuses, type EventStatus } from "../../src/server/wire";
import { errorText, notify, refreshTrack, retryDownload } from "./actions";
import { bandEdges } from "./bands";
import { cx, formatDb, formatTime } from "./format";
import {
  clamp,
  clampView,
  crisp,
  greyRegions,
  span,
  timeToX,
  trimsOf,
  xToTime,
  zoomAround,
  zoomBy,
  type View,
} from "./geometry";
import { usePalette, type Palette } from "./palette";
import { useCanvas, useFrame, type CanvasSize } from "./useCanvas";
import { usePeaks } from "./usePeaks";

const STATUS_TEXT: Readonly<Record<EventStatus, string>> = {
  ducked: "ducked",
  ignored: "ignored",
  trimmed: "trimmed away",
  limiter: "left to the limiter",
};

export const WAITING_TEXT: Readonly<Record<"loading" | "busy" | "offline", string>> = {
  loading: "Loading the waveform…",
  busy: "The waveform loads when the running job finishes.",
  offline: "The waveform loads when the server is back.",
};

const NO_EVENTS: readonly PeakEvent[] = [];
const noop = (): void => undefined;

function drawWave(
  canvas: HTMLCanvasElement,
  size: CanvasSize,
  peaks: Peaks,
  view: View,
  trim: Trim,
  staleTrim: Trim | undefined,
  box: View | undefined,
  palette: Palette,
): void {
  const ctx = canvas.getContext("2d");
  const { width, height, dpr } = size;
  if (ctx === null || width === 0) return;
  const duration = peaks.totalSamples / PEAKS_RATE;
  ctx.clearRect(0, 0, width, height);
  const from = clamp(Math.floor(view.start * PEAKS_RATE), 0, peaks.totalSamples);
  const to = clamp(Math.ceil(view.end * PEAKS_RATE), 0, peaks.totalSamples);
  const x0 = Math.round(timeToX(from / PEAKS_RATE, view, width));
  const columns = Math.round(timeToX(to / PEAKS_RATE, view, width)) - x0;
  if (columns > 0 && to > from) {
    const edges = bandEdges(peaksForRange(peaks, from, to, columns), peaks.typical);
    const mid = height / 2;
    const colours = [palette["band-low"], palette["band-mid"], palette["band-high"]];
    for (const [band, colour] of colours.entries()) {
      ctx.fillStyle = colour;
      for (let c = 0; c < columns; c++) {
        const outer = (edges[c * 3 + band] ?? 0) * mid;
        const inner = band === 0 ? 0 : (edges[c * 3 + band - 1] ?? 0) * mid;
        if (outer <= inner) continue;
        ctx.fillRect(x0 + c, mid - outer, 1, outer - inner);
        ctx.fillRect(x0 + c, mid + inner, 1, outer - inner);
      }
    }
  }
  ctx.fillStyle = palette.trimmed;
  for (const region of greyRegions(trim, duration)) {
    const a = timeToX(region.start, view, width);
    const b = timeToX(region.end, view, width);
    if (b > 0 && a < width) ctx.fillRect(a, 0, b - a, height);
  }
  const line = Math.max(1, Math.round(dpr));
  ctx.lineWidth = line;
  if (staleTrim !== undefined) {
    ctx.strokeStyle = palette["marker-done"];
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    for (const t of [staleTrim.startSec, staleTrim.endSec]) {
      const x = crisp(timeToX(t, view, width), line);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  if (box !== undefined) {
    const a = timeToX(box.start, view, width);
    const b = timeToX(box.end, view, width);
    const left = Math.max(line / 2, crisp(a, line));
    const right = Math.min(width - line / 2, crisp(Math.max(b, a + 2 * line), line));
    ctx.strokeStyle = palette.accent;
    ctx.strokeRect(left, line / 2, right - left, height - line);
  }
}

interface MarkerProps {
  event: PeakEvent;
  view: View;
  status: EventStatus;
  selected: boolean;
  onSelect: (event: PeakEvent) => void;
}

function Marker({ event, view, status, selected, onSelect }: MarkerProps) {
  const pct = (((event.startSec + event.endSec) / 2 - view.start) / span(view)) * 100;
  const style = useMemo(() => ({ left: `${pct}%` }), [pct]);
  if (pct < 0 || pct > 100) return null;
  const label =
    `Event at ${formatTime(event.startSec)}, ${formatDb(event.overCeilingDb)} over, ` +
    `${event.position} ${event.kind}, ${STATUS_TEXT[status]}`;
  return (
    <button
      type="button"
      className={cx("marker", status !== "limiter" && "handled", selected && "selected")}
      style={style}
      aria-pressed={selected}
      aria-label={label}
      title={label}
      onClick={() => onSelect(event)}
    />
  );
}

interface StripProps {
  label: string;
  className: string;
  peaks: Peaks;
  view: View;
  trim: Trim;
  staleTrim: Trim | undefined;
  box: View | undefined;
  events: readonly PeakEvent[];
  statuses: ReadonlyMap<string, EventStatus>;
  selected: string | null;
  onSelect: (event: PeakEvent) => void;
  onPick: (sec: number) => void;
  playhead: (() => number | null) | undefined;
  children?: ReactNode;
}

function Strip(props: StripProps) {
  const { peaks, view, trim, staleTrim, box, playhead } = props;
  const [waveRef, waveSize] = useCanvas();
  const [headRef, headSize] = useCanvas();
  const palette = usePalette();
  useEffect(() => {
    const canvas = waveRef.current;
    if (canvas !== null) drawWave(canvas, waveSize, peaks, view, trim, staleTrim, box, palette);
  }, [waveRef, waveSize, peaks, view, trim, staleTrim, box, palette]);
  useFrame(() => {
    const canvas = headRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas === null || ctx === null || ctx === undefined || headSize.width === 0) return;
    ctx.clearRect(0, 0, headSize.width, headSize.height);
    const at = playhead?.() ?? null;
    if (at === null || at < view.start || at > view.end) return;
    ctx.fillStyle = palette.playhead;
    ctx.fillRect(Math.round(timeToX(at, view, headSize.width)), 0, 2 * headSize.dpr, headSize.height);
  });
  return (
    <figure className={`strip ${props.className}`} aria-label={props.label}>
      <canvas
        ref={waveRef}
        className="strip-canvas"
        aria-hidden="true"
        onPointerDown={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          props.onPick(xToTime(e.clientX - r.left, view, r.width));
        }}
      />
      <canvas ref={headRef} className="strip-head" aria-hidden="true" />
      {props.events.map((event) => (
        <Marker
          key={event.id}
          event={event}
          view={view}
          status={props.statuses.get(event.id) ?? "limiter"}
          selected={props.selected === event.id}
          onSelect={props.onSelect}
        />
      ))}
      {props.children}
    </figure>
  );
}

export interface WaveformProps {
  track: Track;
  selected: string | null;
  onSelect: (eventId: string) => void;
  /** Input-timeline seconds of whatever is playing, or null. */
  playhead?: (() => number | null) | undefined;
  onSeek?: ((sec: number) => void) | undefined;
  /** Drawn right under the overview, on the same whole-track scale. */
  underOverview?: ReactNode;
  /** Drawn inside the zoomed strip; receives its view so it can position itself. */
  children?: ((view: View, duration: number) => ReactNode) | undefined;
}

function WaveformBody({
  track,
  peaks,
  selected,
  onSelect,
  playhead,
  onSeek,
  underOverview,
  children,
}: WaveformProps & { peaks: Peaks }) {
  const duration = peaks.totalSamples / PEAKS_RATE;
  const whole = useMemo<View>(() => ({ start: 0, end: duration }), [duration]);
  const [view, setView] = useState<View>(whole);
  const { trim, staleTrim } = useMemo(() => trimsOf(track, duration), [track, duration]);
  const statuses = useMemo(() => eventStatuses(track), [track]);
  const events = track.analysis?.events ?? NO_EVENTS;
  const select = useCallback(
    (event: PeakEvent) => {
      onSelect(event.id);
      setView(zoomAround((event.startSec + event.endSec) / 2, duration));
    },
    [onSelect, duration],
  );
  const recentre = useCallback(
    (sec: number) => setView((v) => clampView(sec - span(v) / 2, span(v), duration)),
    [duration],
  );
  return (
    <div className="wave">
      <Strip
        label="Whole input, trimmed regions greyed"
        className="overview"
        peaks={peaks}
        view={whole}
        trim={trim}
        staleTrim={staleTrim}
        box={view}
        events={events}
        statuses={statuses}
        selected={selected}
        onSelect={select}
        onPick={recentre}
        playhead={playhead}
      />
      {underOverview}
      <div className="zoom-tools">
        <button type="button" onClick={() => setView((v) => zoomBy(v, 0.5, duration))}>
          Zoom in
        </button>
        <button type="button" onClick={() => setView((v) => zoomBy(v, 2, duration))}>
          Zoom out
        </button>
        <button type="button" onClick={() => setView(whole)}>
          Whole track
        </button>
        <span className="hint">
          {formatTime(view.start)} to {formatTime(view.end)}
        </span>
      </div>
      <Strip
        label="Zoomed view"
        className="zoom"
        peaks={peaks}
        view={view}
        trim={trim}
        staleTrim={staleTrim}
        box={undefined}
        events={events}
        statuses={statuses}
        selected={selected}
        onSelect={select}
        onPick={onSeek ?? noop}
        playhead={playhead}
      >
        {children?.(view, duration)}
      </Strip>
    </div>
  );
}

function NoAudio({ track }: { track: Track }) {
  return (
    <div className="wave no-audio">
      <p>No audio to draw</p>
      {track.sourceUrl !== undefined && (
        <button type="button" onClick={() => void retryDownload(track.id)}>
          Retry download
        </button>
      )}
    </div>
  );
}

export function Waveform(props: WaveformProps) {
  const { track } = props;
  const state = usePeaks(track.id, "input", track.analysis?.inputStamp ?? "");
  const unanalysed = track.analysis === undefined;
  // The peaks route analyses an input it has not seen, which changes the track without a `changed` event.
  useEffect(() => {
    if (state.kind === "ok" && unanalysed) {
      void refreshTrack(track.id).catch((error: unknown) => notify(errorText(error)));
    }
  }, [state.kind, unanalysed, track.id]);
  if (state.kind === "ok") {
    return <WaveformBody key={`${track.id}:${state.peaks.totalSamples}`} {...props} peaks={state.peaks} />;
  }
  if (state.kind === "missing") return <NoAudio track={track} />;
  if (state.kind === "error")
    return <p className="wave empty error">The waveform failed to load: {state.message}</p>;
  return <p className="wave empty">{WAITING_TEXT[state.kind]}</p>;
}
