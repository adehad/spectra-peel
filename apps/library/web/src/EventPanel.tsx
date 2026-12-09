import { useState } from "react";
import type { EditCommand } from "../../src/curate";
import type { PeakEvent, Track } from "../../src/manifest";
import { eventStatuses, type EventStatus } from "../../src/server/wire";
import { patchTrack, reportOutcome } from "./actions";
import { cx, formatDb, formatTime } from "./format";
import { editsStale } from "./geometry";
import { defaultDuckDb, suggestAction, trimFor, type Suggested } from "./suggest";

const SUGGESTION: Readonly<Record<Suggested, string>> = {
  trim: "trim it off, since it sits at the edge",
  duck: "duck it, since it is short",
  ignore: "leave it to the limiter, since it is long",
};

const STATUS_TEXT: Readonly<Record<Exclude<EventStatus, "ducked">, string>> = {
  ignored: "ignored, left to the limiter",
  trimmed: "trimmed away",
  limiter: "not handled, left to the limiter",
};

const statusText = (status: EventStatus, gainDb: number | undefined): string =>
  status === "ducked" ? `ducked ${formatDb(gainDb ?? 0)}` : STATUS_TEXT[status];

function EventActions({ track, event }: { track: Track; event: PeakEvent }) {
  const duck = track.edits?.ducks.find((d) => d.eventId === event.id);
  const [gain, setGain] = useState(() => String(duck?.gainDb ?? defaultDuckDb(event)));
  const [touched, setTouched] = useState(false);
  const status = eventStatuses(track).get(event.id) ?? "limiter";
  const suggested = suggestAction(event);
  const trim = trimFor(event);
  const stale = editsStale(track);
  const gainDb = Number(gain);
  // The field shows the overshoot rounded; left as it is, the server ducks by the exact overshoot instead.
  const exact = !touched && duck === undefined && event.overCeilingDb > 0;
  // A duck must lower the level: the edit API refuses 0 dB.
  const validGain = exact || (gain.trim() !== "" && Number.isFinite(gainDb) && gainDb < 0);
  const run = (edits: EditCommand[]): void => {
    void patchTrack(track.id, { edits }).then(reportOutcome);
  };
  return (
    <section className="event-panel" aria-label="Loud event">
      <h3>Event at {formatTime(event.startSec, 2)}</h3>
      <dl className="facts">
        <dt>Over the ceiling</dt>
        <dd>{formatDb(event.overCeilingDb)}</dd>
        <dt>Where</dt>
        <dd>{event.position}</dd>
        <dt>Kind</dt>
        <dd>
          {event.kind}, {Math.round((event.endSec - event.startSec) * 1000)} ms
        </dd>
        <dt>Now</dt>
        <dd>{statusText(status, duck?.gainDb)}</dd>
      </dl>
      <div className="actions">
        {trim !== undefined && (
          <button
            type="button"
            className={cx(suggested === "trim" && "suggested")}
            disabled={stale}
            onClick={() => run([trim])}
          >
            Trim here
          </button>
        )}
        <label className="inline">
          Duck gain
          <input
            type="number"
            className="gain"
            step="0.1"
            max="-0.1"
            value={gain}
            onChange={(e) => {
              setTouched(true);
              setGain(e.target.value);
            }}
          />
          dB
        </label>
        <button
          type="button"
          className={cx(suggested === "duck" && "suggested")}
          disabled={stale || !validGain}
          onClick={() =>
            run([exact ? { kind: "duck", eventId: event.id } : { kind: "duck", eventId: event.id, gainDb }])
          }
        >
          Duck
        </button>
        <button
          type="button"
          className={cx(suggested === "ignore" && "suggested")}
          disabled={stale}
          onClick={() => run([{ kind: "ignore", eventId: event.id }])}
        >
          Ignore
        </button>
        {(status === "ducked" || status === "ignored") && (
          <button type="button" disabled={stale} onClick={() => run([{ kind: "unset", eventId: event.id }])}>
            Clear
          </button>
        )}
      </div>
      <p className="hint">Suggested: {SUGGESTION[suggested]}.</p>
      {!validGain && <p className="hint">The duck gain must be below 0 dB.</p>}
      {stale && <p className="hint">Re-apply or discard the old edits before changing this one.</p>}
    </section>
  );
}

export function EventPanel({ track, eventId }: { track: Track; eventId: string | null }) {
  const event = eventId === null ? undefined : track.analysis?.events.find((e) => e.id === eventId);
  if (event === undefined) {
    const count = track.analysis?.events.length ?? 0;
    return (
      <p className="hint event-panel">
        {count === 0 ? "No loud events in this track." : "Select a marker to handle its loud event."}
      </p>
    );
  }
  return <EventActions key={event.id} track={track} event={event} />;
}
