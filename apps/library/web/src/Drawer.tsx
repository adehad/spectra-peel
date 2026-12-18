import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DroppedEdit } from "../../src/curate";
import type { Track } from "../../src/manifest";
import type { Peaks } from "../../src/peaks";
import type { TrackRow } from "../../src/server/wire";
import { AbControls } from "./AbControls";
import { EDITOR_BACK_ID, returnToRow } from "./actions";
import { BuildStrip } from "./BuildStrip";
import { EventPanel } from "./EventPanel";
import { buildFacts, rowTitle } from "./format";
import { clamp, editsStale } from "./geometry";
import { DroppedEdits, StaleEdits } from "./StaleEdits";
import { RideLane } from "./stages/RideLane";
import { StagesRow } from "./StagesRow";
import { useLibrary } from "./store";
import { TagFields } from "./TagFields";
import { TrimFields, TrimHandles } from "./TrimControls";
import { useAb } from "./useAb";
import { Waveform } from "./Waveform";

const HEIGHT_KEY = "library.drawerHeight";
const MIN_HEIGHT = 200;
const DEFAULT_HEIGHT = 380;
const KEY_STEP = 24;

const maxFor = (innerHeight: number): number => Math.max(MIN_HEIGHT, innerHeight - 160);

function readHeight(): number {
  let stored = DEFAULT_HEIGHT;
  try {
    const value = Number(localStorage.getItem(HEIGHT_KEY) ?? Number.NaN);
    if (Number.isFinite(value)) stored = value;
  } catch {
    stored = DEFAULT_HEIGHT;
  }
  return Math.round(clamp(stored, MIN_HEIGHT, maxFor(window.innerHeight)));
}

const onWindowResize = (notify: () => void): (() => void) => {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
};
const windowHeight = (): number => window.innerHeight;

/**
 * The height is remembered per device, in this browser's localStorage, and kept within the window as it
 * resizes.
 */
function useDrawerHeight(): [number, (height: number) => void] {
  const [height, setHeight] = useState(readHeight);
  const max = maxFor(useSyncExternalStore(onWindowResize, windowHeight));
  const set = useCallback(
    (next: number) => {
      const clamped = Math.round(clamp(next, MIN_HEIGHT, max));
      setHeight(clamped);
      try {
        localStorage.setItem(HEIGHT_KEY, String(clamped));
      } catch {
        return;
      }
    },
    [max],
  );
  return [Math.min(height, max), set];
}

function Resizer({ height, onResize }: { height: number; onResize: (height: number) => void }) {
  const drag = useRef<{ y: number; height: number } | null>(null);
  return (
    <button
      type="button"
      className="resizer"
      aria-label={`Editor height ${height} px; drag, or press the up and down arrows`}
      onKeyDown={(e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        onResize(height + (e.key === "ArrowUp" ? KEY_STEP : -KEY_STEP));
      }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { y: e.clientY, height };
      }}
      onPointerMove={(e) => {
        if (drag.current !== null) onResize(drag.current.height + drag.current.y - e.clientY);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
    />
  );
}

function BuildSummary({ track, row }: { track: Track; row: TrackRow }) {
  const result = track.result;
  if (result === undefined) return <p className="hint">Not built yet</p>;
  return (
    <p className="hint">
      {row.state === "built" ? "Built" : "Previous build"}: {buildFacts(result, row.flags).join(", ")}
    </p>
  );
}

function EditorBody({ track, row }: { track: Track; row: TrackRow }) {
  const [eventId, setEventId] = useState<string | null>(null);
  const [dropped, setDropped] = useState<DroppedEdit[] | null>(null);
  const ab = useAb(track);
  const underOverview = useCallback(
    (source: Peaks) => (
      <>
        <RideLane track={track} />
        <BuildStrip track={track} source={source} />
      </>
    ),
    [track],
  );
  const stale = editsStale(track);
  if (stale && dropped !== null) setDropped(null);
  const number = row.tags.track === undefined ? "" : `${String(row.tags.track.value).padStart(2, "0")} · `;
  return (
    <div className="editor">
      <header className="editor-head">
        <h2 dir="auto">
          {number}
          {rowTitle(row)}
        </h2>
        <BuildSummary track={track} row={row} />
        <AbControls ab={ab} stale={row.state !== "built"} track={track} />
      </header>
      <Waveform
        track={track}
        selected={eventId}
        onSelect={setEventId}
        playhead={ab.inputTime}
        onSeek={ab.seek}
        underOverview={underOverview}
      >
        {(view, duration) => <TrimHandles track={track} view={view} duration={duration} />}
      </Waveform>
      <StaleEdits track={track} onResolved={(list) => setDropped(list.length === 0 ? null : list)} />
      {dropped !== null && <DroppedEdits dropped={dropped} onDismiss={() => setDropped(null)} />}
      <div className="editor-body">
        <EventPanel track={track} eventId={eventId} />
        <TrimFields track={track} onAudition={ab.audition} />
        <StagesRow track={track} />
        <TagFields track={track} />
      </div>
      <p className="keys">
        Enter confirms all remaining estimates and moves on · Space plays or pauses · B switches A and B · Tab
        moves through fields · Esc returns to the table · Ctrl+Z undoes
      </p>
    </div>
  );
}

/** Full screen, the editor covers the table and has a Back button instead of the height resizer. */
export function Drawer({ id, fullScreen = false }: { id: string; fullScreen?: boolean }) {
  const track = useLibrary((s) => s.details.get(id));
  const row = useLibrary((s) => s.rows.get(id));
  const [height, setHeight] = useDrawerHeight();
  const style = useMemo(() => ({ height: `${height}px` }), [height]);
  return (
    <section
      className={fullScreen ? "drawer full" : "drawer"}
      style={fullScreen ? undefined : style}
      aria-label={row === undefined ? "Editor" : `Editor for ${rowTitle(row)}`}
    >
      {fullScreen ? (
        <div className="drawer-bar">
          <button type="button" id={EDITOR_BACK_ID} onClick={() => void returnToRow(id)}>
            ← Back to the table
          </button>
        </div>
      ) : (
        <Resizer height={height} onResize={setHeight} />
      )}
      {track === undefined || row === undefined ? (
        <p className="empty">Loading the track…</p>
      ) : (
        <EditorBody key={track.id} track={track} row={row} />
      )}
    </section>
  );
}
