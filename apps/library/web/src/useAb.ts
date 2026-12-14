import { useCallback, useEffect, useMemo, useState } from "react";
import type { Track } from "../../src/manifest";
import { AUDIO_STAGE_NAMES } from "../../src/stage-view";
import { AUDITION_SEC, abGainDb, toInput, toOutput, type Side } from "./ab";
import { errorText, notify } from "./actions";
import { inputUrl, outputUrl, stageUrl } from "./api";
import { Deck } from "./deck";
import { useLibrary } from "./store";
import { inputDuration } from "../../src/envelope";
import { trimsOf } from "./geometry";
import { registerPlayer } from "./player";

export interface AbState {
  side: Side;
  playing: boolean;
  hasB: boolean;
  /** Whether an audio stage is on, so S differs from A. */
  hasS: boolean;
  /** Input-timeline seconds of the active side, whether or not it is playing. */
  inputTime: () => number | null;
  toggle: () => void;
  /** Toggles between A and B; from S it goes to A. */
  switchSide: () => void;
  choose: (side: Side) => void;
  seek: (inputSec: number) => void;
  audition: (cutSec: number) => void;
}

const NO_BUILD = "There is no build to compare yet";

/** A pause or a new source interrupting `play()` rejects it with an AbortError, which is not a failure. */
function reportPlayError(error: unknown): void {
  if (error instanceof DOMException && error.name === "AbortError") return;
  notify(errorText(error));
}

const sideOf = (key: string | undefined): Side => (key === "B" || key === "S" ? key : "A");

/**
 * B is the last good build. While the track is stale it is labelled "previous build", and it still maps
 * through that build's own trim and gain, so positions line up. S sits on the input timeline and plays at
 * A's gain. Nothing measures S itself, since the build's input loudness is taken after the leveller and
 * ducks, so a stage that changes the level, as cleanup and denoise do, plays louder or quieter on S.
 */
export function useAb(track: Track): AbState {
  const deck = useMemo(() => new Deck(), []);
  useEffect(() => () => deck.dispose(), [deck]);
  const result = track.result;
  const [side, setSide] = useState<Side>("A");
  const [playing, setPlaying] = useState(false);
  const gains = abGainDb(result, track.analysis);
  const start = trimsOf(track, inputDuration(track)).trim.startSec;
  const hasS = AUDIO_STAGE_NAMES.some((name) => track.stages[name]);
  const outdated = useLibrary((s) => (s.rows.get(track.id)?.outdatedStages?.length ?? 0) > 0);
  // The server serves the input in place of an outdated output, so the element must load again either way.
  const stageVersion = outdated
    ? "input"
    : AUDIO_STAGE_NAMES.map((name) => track.stageResults?.[name]?.file ?? "").join("|");

  useEffect(() => {
    deck.set("A", inputUrl(track.id), gains.a);
    if (result !== undefined) deck.set("B", outputUrl(track.id, result.key), gains.b);
    if (hasS) deck.set("S", stageUrl(track.id, stageVersion), gains.a);
  }, [deck, track.id, result, gains.a, gains.b, hasS, stageVersion]);

  useEffect(
    () =>
      deck.onChange(() => {
        setPlaying(deck.playing());
        setSide(sideOf(deck.position()?.key));
      }),
    [deck],
  );

  useEffect(() => {
    const pos = deck.position();
    if (hasS || pos?.key !== "S") return;
    if (deck.playing()) void deck.play("A", pos.sec).catch(reportPlayError);
    else deck.cue("A", pos.sec);
  }, [deck, hasS]);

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
      const until = untilInputSec === undefined ? undefined : at(s, untilInputSec);
      void deck.play(s, at(s, inputSec), until).catch(reportPlayError);
    },
    [deck, result, at],
  );

  const toggle = useCallback(() => {
    if (deck.playing()) deck.pause();
    else startAt(side, inputTime() ?? start);
  }, [deck, side, inputTime, start, startAt]);

  const choose = useCallback(
    (next: Side) => {
      if (next === side) return;
      if (next === "B" && result === undefined) {
        notify(NO_BUILD);
        return;
      }
      const now = inputTime() ?? start;
      if (deck.playing()) {
        startAt(next, now);
        return;
      }
      deck.cue(next, at(next, now));
    },
    [deck, side, result, inputTime, start, startAt, at],
  );

  const switchSide = useCallback(() => choose(side === "A" ? "B" : "A"), [choose, side]);

  const seek = useCallback(
    (inputSec: number) => {
      if (deck.playing()) startAt(side, inputSec);
      else if (side !== "B" || result !== undefined) deck.cue(side, at(side, inputSec));
    },
    [deck, side, result, startAt, at],
  );

  const audition = useCallback(
    (cutSec: number) => startAt("A", Math.max(0, cutSec - AUDITION_SEC), cutSec + AUDITION_SEC),
    [startAt],
  );

  useEffect(() => registerPlayer({ toggle, switchSide }), [toggle, switchSide]);

  return {
    side,
    playing,
    hasB: result !== undefined,
    hasS,
    inputTime,
    toggle,
    switchSide,
    choose,
    seek,
    audition,
  };
}
