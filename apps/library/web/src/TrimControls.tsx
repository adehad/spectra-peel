import { useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "../../src/manifest";
import { holdEdits, notify, patchTrack, reportOutcome } from "./actions";
import { formatTime, parseTime } from "./format";
import { inputDuration } from "../../src/envelope";
import { clamp, editsStale, span, trimsOf, xToTime, type View } from "./geometry";

const NUDGE_SEC = 0.01;
const SHIFT_NUDGE_SEC = 0.1;
const KEY_COMMIT_MS = 400;
const MIN_KEEP_SEC = 1;

const round3 = (sec: number): number => Math.round(sec * 1000) / 1000;

/** Resolves whether the server took the trim; a refusal has already been shown. */
async function commitTrim(
  id: string,
  kind: "trim-start" | "trim-end",
  sec: number | undefined,
): Promise<boolean> {
  const outcome = await patchTrack(id, {
    edits: [{ kind, sec: sec === undefined ? undefined : round3(sec) }],
  });
  reportOutcome(outcome);
  return outcome.ok;
}

/** The button goes once the trim is back, so focus moves to its field rather than dropping to the page. */
async function backToChime(id: string, kind: "trim-start" | "trim-end"): Promise<void> {
  if (await commitTrim(id, kind, undefined)) document.getElementById(kind)?.focus();
}

interface HandleProps {
  side: "start" | "end";
  sec: number;
  min: number;
  max: number;
  view: View;
  onCommit: (sec: number) => Promise<boolean>;
}

/**
 * Drag, or nudge with the arrow keys. A burst of nudges is saved once the keys go quiet, when focus leaves the
 * handle, when it unmounts, or before an undo, so a nudge is never lost or undone out of order. A drag stays
 * within the view, so the handle is never unmounted under the pointer.
 */
function TrimHandle({ side, sec, min, max, view, onCommit }: HandleProps) {
  const [pending, setPending] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const unsaved = useRef<number | null>(null);
  const dragging = useRef(false);
  const flush = (): void => {
    window.clearTimeout(timer.current);
    const value = unsaved.current;
    unsaved.current = null;
    if (value !== null) void onCommit(value).finally(() => setPending(null));
  };
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  });
  useEffect(() => {
    const release = holdEdits(() => flushRef.current());
    return () => {
      release();
      flushRef.current();
    };
  }, []);
  const shown = pending ?? sec;
  const pct = ((shown - view.start) / span(view)) * 100;
  const style = useMemo(() => ({ left: `${pct}%` }), [pct]);
  if (pct < 0 || pct > 100) return null;
  const hold = (value: number): void => {
    unsaved.current = value;
    setPending(value);
  };
  const endDrag = (): void => {
    if (!dragging.current) return;
    dragging.current = false;
    flush();
  };
  const name = side === "start" ? "Trim start" : "Trim end";
  return (
    <button
      type="button"
      className={`trim-handle trim-${side}`}
      style={style}
      aria-label={`${name} ${formatTime(shown, 3)}; drag, or press the left and right arrows, with Shift for bigger steps`}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const step = (e.shiftKey ? SHIFT_NUDGE_SEC : NUDGE_SEC) * (e.key === "ArrowLeft" ? -1 : 1);
        hold(clamp(round3(shown + step), min, max));
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(flush, KEY_COMMIT_MS);
      }}
      onBlur={flush}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging.current = true;
      }}
      onPointerMove={(e) => {
        const parent = e.currentTarget.parentElement;
        if (!dragging.current || e.buttons === 0 || parent === null) return;
        const r = parent.getBoundingClientRect();
        const t = xToTime(e.clientX - r.left, view, r.width);
        hold(clamp(t, Math.max(min, view.start), Math.min(max, view.end)));
      }}
      onPointerUp={endDrag}
      onLostPointerCapture={endDrag}
      onPointerCancel={() => {
        dragging.current = false;
        unsaved.current = null;
        setPending(null);
      }}
    />
  );
}

/** `duration` is the drawn waveform's; the end handle also stays within the input the server checks against. */
export function TrimHandles({ track, view, duration }: { track: Track; view: View; duration: number }) {
  if (track.analysis === undefined || editsStale(track)) return null;
  const length = Math.floor(Math.min(duration, inputDuration(track)) * 1000) / 1000;
  const { trim } = trimsOf(track, length);
  return (
    <>
      <TrimHandle
        side="start"
        sec={trim.startSec}
        min={0}
        max={Math.max(0, trim.endSec - MIN_KEEP_SEC)}
        view={view}
        onCommit={(sec) => commitTrim(track.id, "trim-start", sec)}
      />
      <TrimHandle
        side="end"
        sec={trim.endSec}
        min={Math.min(length, trim.startSec + MIN_KEEP_SEC)}
        max={length}
        view={view}
        onCommit={(sec) => commitTrim(track.id, "trim-end", sec)}
      />
    </>
  );
}

interface TimeFieldProps {
  id: string;
  label: string;
  sec: number;
  onCommit: (sec: number) => Promise<boolean>;
}

/** Typed text is a draft until committed, so a saved value arriving meanwhile never replaces it. */
function TimeField({ id, label, sec, onCommit }: TimeFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (): void => {
    if (draft === null) return;
    const parsed = parseTime(draft);
    if (parsed === undefined) {
      notify(`${label} must be a time like 0:12.345`);
      setDraft(null);
      return;
    }
    if (Math.abs(parsed - sec) < 0.0005) {
      setDraft(null);
      return;
    }
    // Text typed after this commit started is a newer draft and stays.
    void onCommit(parsed).then(() => setDraft((now) => (now === draft ? null : now)));
  };
  return (
    <label className="inline" htmlFor={id}>
      {label}
      <input
        id={id}
        className="time"
        inputMode="decimal"
        value={draft ?? formatTime(sec, 3)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          commit();
        }}
      />
    </label>
  );
}

export function TrimFields({
  track,
  onAudition,
}: {
  track: Track;
  onAudition?: ((sec: number) => void) | undefined;
}) {
  if (track.analysis === undefined || editsStale(track)) return null;
  const { trim } = trimsOf(track, inputDuration(track));
  const edits = track.edits;
  return (
    <fieldset className="trim-fields">
      <legend>Trim</legend>
      <div className="trim-row">
        <TimeField
          id="trim-start"
          label="Start"
          sec={trim.startSec}
          onCommit={(sec) => commitTrim(track.id, "trim-start", sec)}
        />
        {onAudition !== undefined && (
          <button type="button" onClick={() => onAudition(trim.startSec)}>
            Audition start
          </button>
        )}
        {edits?.trimStartSec !== undefined && (
          <button
            type="button"
            aria-label="Back to chime trim at the start"
            onClick={() => void backToChime(track.id, "trim-start")}
          >
            Back to chime trim
          </button>
        )}
      </div>
      <div className="trim-row">
        <TimeField
          id="trim-end"
          label="End"
          sec={trim.endSec}
          onCommit={(sec) => commitTrim(track.id, "trim-end", sec)}
        />
        {onAudition !== undefined && (
          <button type="button" onClick={() => onAudition(trim.endSec)}>
            Audition end
          </button>
        )}
        {edits?.trimEndSec !== undefined && (
          <button
            type="button"
            aria-label="Back to chime trim at the end"
            onClick={() => void backToChime(track.id, "trim-end")}
          >
            Back to chime trim
          </button>
        )}
      </div>
    </fieldset>
  );
}
