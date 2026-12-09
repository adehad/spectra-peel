import type { Track } from "../../src/manifest";
import { abGainDb, matchText } from "./ab";
import type { AbState } from "./useAb";

export function AbControls({ ab, stale, track }: { ab: AbState; stale: boolean; track: Track }) {
  const match = ab.hasB ? matchText(abGainDb(track.result, track.analysis)) : null;
  return (
    <fieldset className="ab" aria-label="Compare input and build">
      <button
        type="button"
        aria-pressed={ab.side === "A"}
        onClick={() => {
          if (ab.side !== "A") ab.switchSide();
        }}
      >
        A input
      </button>
      <button
        type="button"
        aria-pressed={ab.side === "B"}
        disabled={!ab.hasB}
        onClick={() => {
          if (ab.side !== "B") ab.switchSide();
        }}
      >
        B {stale ? "previous build" : "build"}
      </button>
      <button type="button" onClick={ab.toggle}>
        {ab.playing ? "Pause" : "Play"}
      </button>
      {match !== null && <span className="hint">{match}</span>}
    </fieldset>
  );
}
