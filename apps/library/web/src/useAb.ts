import { useCallback, useEffect, useMemo, useState } from "react";
import type { Track } from "../../src/manifest";
import { AUDITION_SEC, abGainDb, toInput, toOutput, type Side } from "./ab";
import { errorText, notify } from "./actions";
import { inputUrl, outputUrl } from "./api";
import { Deck } from "./deck";
import { inputDuration } from "../../src/envelope";
import { trimsOf } from "./geometry";
import { registerPlayer } from "./player";

export interface AbState {
  side: Side;
  playing: boolean;
  hasB: boolean;
  /** Input-timeline seconds of the active side, whether or not it is playing. */
  inputTime: () => number | null;
  toggle: () => void;
  switchSide: () => void;
  seek: (inputSec: number) => void;
  audition: (cutSec: number) => void;
}

const NO_BUILD = "There is no build to compare yet";

/** A pause or a new source interrupting `play()` rejects it with an AbortError, which is not a failure. */
function reportPlayError(error: unknown): void {
  if (error instanceof DOMException && error.name === "AbortError") return;
  notify(errorText(error));
}

/**
 * B is the last good build. While the track is stale it is labelled "previous build", and it still maps
 * through that build's own trim and gain, so positions line up.
 */
export function useAb(track: Track): AbState {
  const deck = useMemo(() => new Deck(), []);
  useEffect(() => () => deck.dispose(), [deck]);
  const result = track.result;
  const [side, setSide] = useState<Side>("A");
  const [playing, setPlaying] = useState(false);
  const gains = abGainDb(result, track.analysis);
  const start = trimsOf(track, inputDuration(track)).trim.startSec;

  useEffect(() => {
    deck.set("A", inputUrl(track.id), gains.a);
    if (result !== undefined) deck.set("B", outputUrl(track.id, result.key), gains.b);
  }, [deck, track.id, result, gains.a, gains.b]);

  useEffect(() => deck.onChange(() => setPlaying(deck.playing())), [deck]);

  const at = useCallback(
    (s: Side, inputSec: number): number =>
      s === "B" && result !== undefined ? toOutput(inputSec, result) : inputSec,
    [result],
  );

  const inputTime = useCallback((): number | null => {
    const pos = deck.position();
    if (pos === null) return null;
    return pos.key === "B" && result !== undefined ? toInput(pos.sec, result) : pos.sec;
  }, [deck, result]);

  const startAt = useCallback(
    (s: Side, inputSec: number, untilInputSec?: number): void => {
      if (s === "B" && result === undefined) {
        notify(NO_BUILD);
        return;
      }
      setSide(s);
      const until = untilInputSec === undefined ? undefined : at(s, untilInputSec);
      void deck.play(s, at(s, inputSec), until).catch(reportPlayError);
    },
    [deck, result, at],
  );

  const toggle = useCallback(() => {
    if (deck.playing()) deck.pause();
    else startAt(side, inputTime() ?? start);
  }, [deck, side, inputTime, start, startAt]);

  const switchSide = useCallback(() => {
    const next: Side = side === "A" ? "B" : "A";
    if (next === "B" && result === undefined) {
      notify(NO_BUILD);
      return;
    }
    const now = inputTime() ?? start;
    if (deck.playing()) {
      startAt(next, now);
      return;
    }
    setSide(next);
    deck.cue(next, at(next, now));
  }, [deck, side, result, inputTime, start, startAt, at]);

  const seek = useCallback(
    (inputSec: number) => {
      if (deck.playing()) startAt(side, inputSec);
      else if (side === "A" || result !== undefined) deck.cue(side, at(side, inputSec));
    },
    [deck, side, result, startAt, at],
  );

  const audition = useCallback(
    (cutSec: number) => startAt("A", Math.max(0, cutSec - AUDITION_SEC), cutSec + AUDITION_SEC),
    [startAt],
  );

  useEffect(() => registerPlayer({ toggle, switchSide }), [toggle, switchSide]);

  return { side, playing, hasB: result !== undefined, inputTime, toggle, switchSide, seek, audition };
}
