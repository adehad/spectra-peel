import { DEMUCS, Resampler, SampleQueue } from "@spectra-peel/engine";

/** A streaming mono filter whose output, once finished, lines up with its input sample for sample. */
export interface VocalFilter {
  push(samples: Float32Array): Promise<Float32Array>;
  finish(): Promise<Float32Array>;
}

const VOCALS = DEMUCS.sources.indexOf("vocals");

/** Per channel, the remixed track and the vocal stem less what the filter removed from it. */
export interface Remixed {
  mix: Float32Array[];
  vocals: Float32Array[];
}
const lengths = (queues: readonly SampleQueue[]): number[] => queues.map((q) => q.length);

/**
 * Subtracts from the original what the filter removed from HT-Demucs' vocal stem, scaled for `limitDb`:
 * `original - (dry - wet) * (1 - 10^(-limitDb / 20))`. Everything the filter leaves alone, including every
 * other stem and the split's own error, comes out bit for bit as the original.
 *
 * The original arrives at `to` Hz and the stems at `from` Hz. The vocal stem is resampled to `to` Hz before
 * the filter, one per channel, so the removed part lines up with the original sample for sample provided
 * the stems line up with the original at time zero.
 */
export class VocalRemix {
  private readonly filters: readonly VocalFilter[];
  private readonly strength: number;
  private readonly vocalsUp: Resampler[];
  private readonly original: SampleQueue[];
  private readonly dry: SampleQueue[];
  private readonly wet: SampleQueue[];

  constructor(filters: readonly VocalFilter[], limitDb: number | null, from: number, to: number) {
    this.filters = filters;
    this.strength = limitDb === null ? 1 : 1 - 10 ** (-limitDb / 20);
    const each = <T>(make: () => T): T[] => filters.map(make);
    this.vocalsUp = each(() => new Resampler(from, to));
    this.original = each(() => new SampleQueue());
    this.dry = each(() => new SampleQueue());
    this.wet = each(() => new SampleQueue());
  }

  /**
   * `original` is per channel; `stems` is per source in HT-Demucs' order, per channel. The two need not
   * cover the same span. Returns whatever is now final.
   */
  async push(
    original: readonly Float32Array[],
    stems: readonly (readonly Float32Array[])[],
  ): Promise<Remixed> {
    for (let c = 0; c < this.filters.length; c++) {
      this.original[c]?.push(original[c] ?? new Float32Array(0));
      const vocals = stems[VOCALS]?.[c] ?? new Float32Array(0);
      await this.add(c, this.vocalsUp[c]?.push(vocals) ?? vocals);
    }
    return this.drain(false);
  }

  /** Flushes the resamplers and filters and returns the rest, so the output is as long as the original. */
  async finish(): Promise<Remixed> {
    for (let c = 0; c < this.filters.length; c++) {
      await this.add(c, this.vocalsUp[c]?.finish() ?? new Float32Array(0));
      this.wet[c]?.push((await this.filters[c]?.finish()) ?? new Float32Array(0));
    }
    return this.drain(true);
  }

  private async add(c: number, vocals: Float32Array): Promise<void> {
    this.dry[c]?.push(vocals);
    this.wet[c]?.push((await this.filters[c]?.push(vocals)) ?? new Float32Array(0));
  }

  private drain(last: boolean): Remixed {
    const n = Math.min(
      ...lengths(this.original),
      ...(last ? [] : [...lengths(this.dry), ...lengths(this.wet)]),
    );
    const mix: Float32Array[] = [];
    const vocals: Float32Array[] = [];
    for (const [c, q] of this.original.entries()) {
      const out = q.take(n);
      const dry = this.dry[c]?.take(n) ?? new Float32Array(n);
      const wet = this.wet[c]?.take(n) ?? new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const removed = ((dry[i] ?? 0) - (wet[i] ?? 0)) * this.strength;
        out[i] = (out[i] ?? 0) - removed;
        dry[i] = (dry[i] ?? 0) - removed;
      }
      mix.push(out);
      vocals.push(dry);
    }
    return { mix, vocals };
  }
}
