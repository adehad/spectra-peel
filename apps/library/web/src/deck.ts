interface Source {
  el: HTMLAudioElement;
  gain: GainNode | null;
  gainDb: number;
  /** Pending pause at the end of a fade-out. */
  pausing: number | undefined;
}

const linear = (db: number): number => 10 ** (db / 20);

/** Long enough to hide the click of a cut between sources, short enough not to blur the comparison. */
export const FADE_SEC = 0.015;

/** Pauses wait this long past the ramp, so the ramp has reached the output before the element stops. */
const PAUSE_SLACK_MS = 15;

/**
 * One media element per source, each routed through Web Audio for its gain. Elements stream with Range
 * requests, so no track is decoded whole. The AudioContext is made on first play, inside a user gesture.
 * Every start fades in and every stop or switch fades out, so a cut never clicks.
 */
export class Deck {
  private ctx: AudioContext | null = null;
  private readonly sources = new Map<string, Source>();
  private readonly listeners = new Set<() => void>();
  private active: string | null = null;
  private stopAt: number | null = null;
  private stopTimer: number | undefined;
  /** Counts starts, so a play that resolves after a newer one does not schedule a stop. */
  private starts = 0;

  set(key: string, url: string, gainDb: number): void {
    let source = this.sources.get(key);
    if (source === undefined) {
      const el = new Audio();
      el.preload = "metadata";
      el.addEventListener("play", () => this.emit());
      el.addEventListener("pause", () => this.emit());
      // The scheduled stop runs on the audio clock; this catches a stall that let the media fall behind it.
      el.addEventListener("timeupdate", () => {
        if (this.active === key && this.stopAt !== null && el.currentTime >= this.stopAt) this.stop();
      });
      source = { el, gain: null, gainDb, pausing: undefined };
      this.sources.set(key, source);
    }
    source.gainDb = gainDb;
    if (this.sounding(source)) this.ramp(source, linear(gainDb));
    if (source.el.dataset["url"] !== url) {
      source.el.dataset["url"] = url;
      source.el.src = url;
    }
  }

  /** A media element can be given to `createMediaElementSource` once only, so each is routed once. */
  private route(source: Source): AudioContext {
    this.ctx ??= new AudioContext();
    if (source.gain === null) {
      const gain = this.ctx.createGain();
      gain.gain.value = 0;
      this.ctx.createMediaElementSource(source.el).connect(gain).connect(this.ctx.destination);
      source.gain = gain;
    }
    return this.ctx;
  }

  private sounding(source: Source): boolean {
    return !source.el.paused && source.pausing === undefined;
  }

  private ramp(source: Source, to: number, from?: number): void {
    const gain = source.gain;
    if (gain === null || this.ctx === null) return;
    const now = this.ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(from ?? gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(to, now + FADE_SEC);
  }

  private fadeOut(source: Source): void {
    if (source.el.paused || source.pausing !== undefined) return;
    if (source.gain === null) {
      source.el.pause();
      return;
    }
    this.ramp(source, 0);
    source.pausing = window.setTimeout(
      () => {
        source.pausing = undefined;
        source.el.pause();
      },
      FADE_SEC * 1000 + PAUSE_SLACK_MS,
    );
    this.emit();
  }

  private clearStop(): void {
    window.clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    this.stopAt = null;
  }

  private stop(): void {
    this.clearStop();
    const source = this.active === null ? undefined : this.sources.get(this.active);
    if (source !== undefined) this.fadeOut(source);
  }

  /** Makes `key` the active source and fades the others out; the inactive ones buffer ahead for a switch. */
  private only(key: string): Source {
    const source = this.sources.get(key);
    if (source === undefined) throw new Error(`no audio source ${key}`);
    this.clearStop();
    for (const [k, s] of this.sources) {
      if (k === key) continue;
      this.fadeOut(s);
      s.el.preload = "auto";
    }
    this.active = key;
    this.emit();
    return source;
  }

  /**
   * Starts `key` at `atSec`, and stops it at `untilSec` when given. `resume()` and `play()` are both called
   * before anything is awaited, because iOS allows audio to start only inside the user gesture itself.
   */
  async play(key: string, atSec: number, untilSec?: number): Promise<void> {
    const source = this.only(key);
    const ctx = this.route(source);
    window.clearTimeout(source.pausing);
    source.pausing = undefined;
    source.el.currentTime = atSec;
    const resumed = ctx.resume();
    const started = source.el.play();
    this.ramp(source, linear(source.gainDb), 0);
    this.stopAt = untilSec ?? null;
    const start = ++this.starts;
    await Promise.all([resumed, started]);
    if (untilSec !== undefined && start === this.starts && this.stopAt !== null) {
      this.scheduleStop(source, ctx, untilSec - source.el.currentTime);
    }
  }

  private scheduleStop(source: Source, ctx: AudioContext, remaining: number): void {
    const gain = source.gain;
    if (remaining <= FADE_SEC || gain === null) {
      this.stop();
      return;
    }
    const end = ctx.currentTime + remaining;
    gain.gain.setValueAtTime(linear(source.gainDb), end - FADE_SEC);
    gain.gain.linearRampToValueAtTime(0, end);
    this.stopTimer = window.setTimeout(
      () => {
        this.stopTimer = undefined;
        this.stopAt = null;
        source.el.pause();
      },
      remaining * 1000 + PAUSE_SLACK_MS,
    );
  }

  cue(key: string, atSec: number): void {
    const source = this.only(key);
    source.el.currentTime = atSec;
    this.emit();
  }

  pause(): void {
    this.clearStop();
    for (const source of this.sources.values()) this.fadeOut(source);
  }

  playing(): boolean {
    const source = this.active === null ? undefined : this.sources.get(this.active);
    return source !== undefined && this.sounding(source);
  }

  position(): { key: string; sec: number } | null {
    const source = this.active === null ? undefined : this.sources.get(this.active);
    return this.active === null || source === undefined
      ? null
      : { key: this.active, sec: source.el.currentTime };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.clearStop();
    for (const source of this.sources.values()) {
      window.clearTimeout(source.pausing);
      source.el.pause();
      source.el.removeAttribute("src");
      source.el.load();
    }
    this.sources.clear();
    this.listeners.clear();
    this.active = null;
    void this.ctx?.close();
    this.ctx = null;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
