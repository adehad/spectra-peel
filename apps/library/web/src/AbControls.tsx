import type { Track } from "../../src/manifest";
import { abGainDb, matchText } from "./ab";
import type { AbState } from "./useAb";

export function AbControls({ ab, stale, track }: { ab: AbState; stale: boolean; track: Track }) {
  const match = ab.hasB ? matchText(abGainDb(track.result, track.analysis)) : null;
  return (
    <fieldset className="ab" aria-label="Compare input and build">
      <button type="button" aria-pressed={ab.side === "A"} onClick={() => ab.choose("A")}>
        A input
      </button>
      {ab.hasS && (
        <button
          type="button"
          aria-pressed={ab.side === "S"}
          title="The input after the audio stages, which the build starts from"
          onClick={() => ab.choose("S")}
        >
          S
        </button>
      )}
      <button type="button" aria-pressed={ab.side === "B"} disabled={!ab.hasB} onClick={() => ab.choose("B")}>
        B {stale ? "previous build" : "build"}
      </button>
      <button type="button" onClick={ab.toggle}>
        {ab.playing ? "Pause" : "Play"}
      </button>
      {match !== null && <span className="hint">{match}</span>}
    </fieldset>
  );
}
