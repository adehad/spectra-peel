import type { Trim } from "./ffmpeg";
import type { Duck, Edits, Track } from "./manifest";

export const RAMP_SEC = 0.02;

/** The duration of the file analyse and build read: the downloaded source when it is used, else the raw file. */
export const inputDuration = (track: Pick<Track, "download" | "info">): number =>
  track.download?.status === "used" ? track.download.durationSec : track.info.durationSec;

export function effectiveTrim(chime: Trim, edits: Edits | undefined): Trim {
  return { startSec: edits?.trimStartSec ?? chime.startSec, endSec: edits?.trimEndSec ?? chime.endSec };
}

export function splitDucks(ducks: readonly Duck[], trim: Trim): { kept: Duck[]; skipped: Duck[] } {
  const kept: Duck[] = [];
  const skipped: Duck[] = [];
  for (const d of ducks)
    (d.endSec < d.startSec || d.endSec <= trim.startSec || d.startSec >= trim.endSec ? skipped : kept).push(
      d,
    );
  return { kept, skipped };
}

/** Edits made against another input are not applied; `stale` reports them. */
export function appliedEdits(
  edits: Edits | undefined,
  inputStamp: string,
): { edits?: Edits; stale: boolean } {
  if (edits === undefined) return { stale: false };
  return edits.inputStamp === inputStamp ? { edits, stale: false } : { stale: true };
}

interface Span {
  start: number;
  end: number;
  gain: number;
}

function gainOver(spans: readonly Span[], t: number): number {
  let gain = 1;
  for (const s of spans) {
    if (t <= s.start - RAMP_SEC || t >= s.end + RAMP_SEC) continue;
    const g =
      t < s.start
        ? 1 + (s.gain - 1) * ((t - s.start + RAMP_SEC) / RAMP_SEC)
        : t <= s.end
          ? s.gain
          : s.gain + (1 - s.gain) * ((t - s.end) / RAMP_SEC);
    gain = Math.min(gain, g);
  }
  return gain;
}

/** Full duck gain over [start, end], with linear ramps just outside it. */
export class DuckEnvelope {
  private readonly spans: Span[];
  private readonly trimStartSec: number;
  private readonly rate: number;

  constructor(ducks: readonly Duck[], trimStartSec: number, rate: number) {
    this.spans = ducks
      .filter((d) => d.endSec >= d.startSec)
      .map((d) => ({ start: d.startSec, end: d.endSec, gain: 10 ** (d.gainDb / 20) }));
    this.trimStartSec = trimStartSec;
    this.rate = rate;
  }

  gainAt(timeSec: number): number {
    return gainOver(this.spans, timeSec);
  }

  apply(planes: readonly Float32Array[], firstFrame: number, extraGain = 1): void {
    const n = planes[0]?.length ?? 0;
    const from = this.trimStartSec + firstFrame / this.rate;
    const to = this.trimStartSec + (firstFrame + n) / this.rate;
    const active = this.spans.filter((s) => s.start - RAMP_SEC < to && s.end + RAMP_SEC > from);
    for (let i = 0; i < n; i++) {
      const g = extraGain * gainOver(active, this.trimStartSec + (firstFrame + i) / this.rate);
      if (g === 1) continue;
      for (const plane of planes) plane[i] = (plane[i] ?? 0) * g;
    }
  }
}
