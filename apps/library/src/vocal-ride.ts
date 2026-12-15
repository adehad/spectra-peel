import { Biquad, SampleQueue, kWeighting } from "@spectra-peel/engine";
import { PCM_RATE, PcmSink, pcmBlocks } from "./ffmpeg";
import { LEVELLER_BLOCK_SEC, LEVELLER_HOP_SEC, LevellerGain, gatedLoudness, writeEnvelope } from "./leveller";
import type { VocalRide } from "./manifest";
import { ENCODE_HEADROOM_DB, LOUDNESS_TARGET, TRUE_PEAK_CEILING } from "./targets";

export const VOCAL_RIDE_VERSION = 1;
const HOP_SEC = LEVELLER_HOP_SEC;
const HOPS_PER_BLOCK = Math.round(LEVELLER_BLOCK_SEC / HOP_SEC);
/** Span of the vocal-to-accompaniment loudness ratio, centred on each block. */
const WINDOW_SEC = 6;
const RISE_SEC = 5;
const FALL_SEC = 3;
/** A vocal pause up to this long holds the lift; a longer one releases it, so drum-only passages are not lifted. */
const HOLD_SEC = 3;
export const MAX_SLEW_DB_PER_SEC = 1;
/** A block counts as singing when the vocal stem's voice-band level is within this of its median. */
const SINGING_WITHIN_DB = 12;
/** Blocks this far under the loudest voice-band block are left out of that median. */
const MEDIAN_FLOOR_DB = 60;
export const VOICE_BAND_HZ = { lo: 300, hi: 3000 };
const VOICE_BAND_ORDER = 4;
/** How far the smoothed lift may sit above the look-ahead of its falls, as in the leveller. */
const LOOKAHEAD_MARGIN_DB = 1;
/** The grid the peak cap is found on. */
export const PEAK_STEP_DB = 0.25;
const CHANNELS = 2;

type Complex = [number, number];
const add = (a: Complex, b: Complex): Complex => [a[0] + b[0], a[1] + b[1]];
const sub = (a: Complex, b: Complex): Complex => [a[0] - b[0], a[1] - b[1]];
const mul = (a: Complex, b: Complex): Complex => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const div = (a: Complex, b: Complex): Complex => {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
};
const sqrt = ([re, im]: Complex): Complex => {
  const r = Math.hypot(re, im);
  const y = Math.sqrt((r - re) / 2);
  return [Math.sqrt((r + re) / 2), im < 0 ? -y : y];
};

/**
 * A Butterworth band-pass of an even `order` as cascaded sections, designed as scipy's
 * `butter(order, [lo, hi], "band", fs=rate, output="sos")` designs it: prewarped edges and a bilinear transform.
 */
export function butterworthBandPass(order: number, loHz: number, hiHz: number, rate: number): Biquad[] {
  const bilinear = 4;
  const warp = (hz: number): number => bilinear * Math.tan((Math.PI * hz) / rate);
  const lo = warp(loHz);
  const hi = warp(hiHz);
  const width = hi - lo;
  const poles: Complex[] = [];
  for (let m = 1 - order; m < 0; m += 2) {
    const theta = (Math.PI * m) / (2 * order);
    const lowPass: Complex = [(-Math.cos(theta) * width) / 2, (-Math.sin(theta) * width) / 2];
    const spread = sqrt(sub(mul(lowPass, lowPass), [lo * hi, 0]));
    poles.push(add(lowPass, spread), sub(lowPass, spread));
  }
  let gain = (width * bilinear) ** order;
  const sections = poles.map((s) => {
    gain /= (bilinear - s[0]) ** 2 + s[1] ** 2;
    const z = div([bilinear + s[0], s[1]], [bilinear - s[0], -s[1]]);
    return [1, -2 * z[0], z[0] ** 2 + z[1] ** 2] satisfies [number, number, number];
  });
  return sections.map((a, i) => new Biquad(i === 0 ? [gain, 0, -gain] : [1, 0, -1], a));
}

/** Per hop of `LEVELLER_HOP_SEC`, what the ride's envelope is built from. Each is summed over channels. */
export interface RideScan {
  /** Mean squares of the K-weighted mix, vocal stem and accompaniment (the mix less the vocal stem). */
  mix: Float64Array;
  vocals: Float64Array;
  accompaniment: Float64Array;
  /** Mean of the K-weighted mix times the K-weighted vocal stem. */
  cross: Float64Array;
  /** Mean square of the vocal stem in `VOICE_BAND_HZ`. */
  voice: Float64Array;
  /** `peaks[s][h]`: hop h's sample peak of `mix + (10^(a / 20) - 1) * vocals` for `a = s * PEAK_STEP_DB`. */
  peaks: Float64Array[];
}

const peakSteps = (maxDb: number): number => Math.floor(maxDb / PEAK_STEP_DB + 1e-9) + 1;
const HOP_SUMS = ["mix", "vocals", "accompaniment", "cross", "voice"] as const;
type HopSum = (typeof HOP_SUMS)[number];
const perSum = <T>(make: () => T): Record<HopSum, T> => ({
  mix: make(),
  vocals: make(),
  accompaniment: make(),
  cross: make(),
  voice: make(),
});

/** Builds a `RideScan` from the mix and its vocal stem, pushed in blocks of the same length. */
export class RideScanner {
  private readonly kMix = Array.from({ length: CHANNELS }, () => kWeighting(PCM_RATE));
  private readonly kVocals = Array.from({ length: CHANNELS }, () => kWeighting(PCM_RATE));
  private readonly band = Array.from({ length: CHANNELS }, () =>
    butterworthBandPass(VOICE_BAND_ORDER, VOICE_BAND_HZ.lo, VOICE_BAND_HZ.hi, PCM_RATE),
  );
  private readonly lifts: number[];
  private readonly hopFrames = Math.round(PCM_RATE * HOP_SEC);
  private readonly sums = perSum(() => 0);
  private readonly peak: number[];
  private readonly hops = perSum((): number[] => []);
  private readonly hopPeaks: number[][];
  private fill = 0;

  constructor(maxDb: number) {
    this.lifts = Array.from({ length: peakSteps(maxDb) }, (_, s) => 10 ** ((s * PEAK_STEP_DB) / 20) - 1);
    this.peak = this.lifts.map(() => 0);
    this.hopPeaks = this.lifts.map(() => []);
  }

  push(mix: readonly Float32Array[], vocals: readonly Float32Array[]): void {
    const n = mix[0]?.length ?? 0;
    const sums = this.sums;
    let i = 0;
    while (i < n) {
      const end = Math.min(n, i + this.hopFrames - this.fill);
      for (let c = 0; c < CHANNELS; c++) {
        const m = mix[c];
        const v = vocals[c];
        const [mShelf, mHigh] = this.kMix[c] ?? [];
        const [vShelf, vHigh] = this.kVocals[c] ?? [];
        const band = this.band[c] ?? [];
        if (m === undefined || v === undefined || !mShelf || !mHigh || !vShelf || !vHigh) continue;
        for (let j = i; j < end; j++) {
          const x = m[j] ?? 0;
          const y = v[j] ?? 0;
          const km = mHigh.run(mShelf.run(x));
          const kv = vHigh.run(vShelf.run(y));
          const ka = km - kv;
          sums.mix += km * km;
          sums.vocals += kv * kv;
          sums.accompaniment += ka * ka;
          sums.cross += km * kv;
          let b = y;
          for (const section of band) b = section.run(b);
          sums.voice += b * b;
          for (let s = 0; s < this.lifts.length; s++) {
            const p = Math.abs(x + (this.lifts[s] ?? 0) * y);
            if (p > (this.peak[s] ?? 0)) this.peak[s] = p;
          }
        }
      }
      this.fill += end - i;
      i = end;
      if (this.fill === this.hopFrames) this.closeHop();
    }
  }

  private closeHop(): void {
    for (const key of HOP_SUMS) {
      this.hops[key].push(this.sums[key] / this.hopFrames);
      this.sums[key] = 0;
    }
    for (let s = 0; s < this.peak.length; s++) {
      this.hopPeaks[s]?.push(this.peak[s] ?? 0);
      this.peak[s] = 0;
    }
    this.fill = 0;
  }

  /** The scan over every whole hop; a partial last hop is left out. */
  finish(): RideScan {
    return {
      mix: Float64Array.from(this.hops.mix),
      vocals: Float64Array.from(this.hops.vocals),
      accompaniment: Float64Array.from(this.hops.accompaniment),
      cross: Float64Array.from(this.hops.cross),
      voice: Float64Array.from(this.hops.voice),
      peaks: this.hopPeaks.map((p) => Float64Array.from(p)),
    };
  }
}

const dbOf = (power: number): number => 10 * Math.log10(Math.max(power, 1e-30));
function largest(xs: Iterable<number>): number {
  let most = -Infinity;
  for (const x of xs) most = Math.max(most, x);
  return most;
}
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Per block, the vocal stem's K-weighted loudness over the accompaniment's across `WINDOW_SEC` centred on it. */
function windowRatios(scan: RideScan, blocks: number): Float64Array {
  const half = Math.floor(Math.round(WINDOW_SEC / HOP_SEC) / 2);
  const centre = Math.round(HOPS_PER_BLOCK / 2);
  const last = scan.vocals.length - 1;
  return Float64Array.from({ length: blocks }, (_, k) => {
    let vocals = 0;
    let accompaniment = 0;
    for (let h = k + centre - half; h < k + centre + half; h++) {
      const at = clamp(h, 0, last);
      vocals += scan.vocals[at] ?? 0;
      accompaniment += scan.accompaniment[at] ?? 0;
    }
    return accompaniment > 0 ? dbOf(vocals / accompaniment) : Infinity;
  });
}

function median(xs: readonly number[]): number {
  const sorted = xs.toSorted((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 1
    ? (sorted[Math.floor(mid)] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Per block, whether the vocal stem's voice-band level says someone is singing. */
function singingBlocks(scan: RideScan, blocks: number): boolean[] {
  const levels = Array.from({ length: blocks }, (_, k) => {
    let sum = 0;
    for (let h = k; h < k + HOPS_PER_BLOCK; h++) sum += scan.voice[h] ?? 0;
    return dbOf(sum / HOPS_PER_BLOCK);
  });
  const floor = largest(levels) - MEDIAN_FLOOR_DB;
  const reference = median(levels.filter((l) => l > floor));
  return levels.map((l) => l >= reference - SINGING_WITHIN_DB);
}

function onePole(x: Float64Array, rise: number, fall: number): Float64Array {
  let y = x[0] ?? 0;
  return x.map((v) => {
    y += (v > y ? rise : fall) * (v - y);
    return y;
  });
}

/**
 * The lift that brings each block's ratio to the target, within the cap and `caps`. A vocal pause holds it for
 * `HOLD_SEC`, then releases it. Smoothed forward and backward, rising slower than it falls, and held under a
 * look-ahead of the falls so it is already down where a clear passage or a pause starts. The slew limit only
 * ever lowers the gain, so no cap is undone.
 */
function rideGains(
  ride: VocalRide,
  ratios: Float64Array,
  singing: readonly boolean[],
  caps: Float64Array,
): Float64Array {
  const n = ratios.length;
  const target = ratios.map((r, k) => Math.min(clamp(ride.targetDb - r, 0, ride.maxDb), caps[k] ?? 0));
  const hold = Math.round(HOLD_SEC / HOP_SEC);
  let held = 0;
  let since = hold + 1;
  for (let k = 0; k < n; k++) {
    if (singing[k] === true) {
      held = target[k] ?? 0;
      since = 0;
    } else {
      since++;
      target[k] = since <= hold ? held : 0;
    }
  }
  const rise = 1 - Math.exp(-HOP_SEC / RISE_SEC);
  const fall = 1 - Math.exp(-HOP_SEC / FALL_SEC);
  const smooth = onePole(onePole(target, rise, fall).toReversed(), rise, fall).toReversed();
  const reach = Math.round(HOPS_PER_BLOCK / 2);
  const gains = new Float64Array(n);
  let lookahead = target[n - 1] ?? 0;
  for (let k = n - 1; k >= 0; k--) {
    const x = target[k] ?? 0;
    lookahead = x > lookahead ? lookahead + fall * (x - lookahead) : x;
    let cap = Infinity;
    for (let j = Math.max(0, k - reach); j <= Math.min(n - 1, k + reach); j++)
      cap = Math.min(cap, caps[j] ?? 0);
    gains[k] = clamp(Math.min(smooth[k] ?? 0, lookahead + LOOKAHEAD_MARGIN_DB, cap), 0, ride.maxDb);
  }
  const step = MAX_SLEW_DB_PER_SEC * HOP_SEC;
  for (let k = 1; k < n; k++) gains[k] = Math.min(gains[k] ?? 0, (gains[k - 1] ?? 0) + step);
  for (let k = n - 2; k >= 0; k--) gains[k] = Math.min(gains[k] ?? 0, (gains[k + 1] ?? 0) + step);
  return gains;
}

/**
 * Per block, the largest lift on the `PEAK_STEP_DB` grid that keeps every hop's sample peak under the allowance:
 * the build's internal ceiling less the gain it will plan once `uncapped` has raised the track's loudness, but
 * never under the current peak, so a track the build already limits gets no new peak to limit. Undefined for a
 * silent track.
 */
function peakCaps(scan: RideScan, blocks: number, uncapped: Float64Array): Float64Array | undefined {
  const gain = new LevellerGain(Float32Array.from(uncapped), PCM_RATE);
  let before = 0;
  let after = 0;
  for (let h = 0; h < scan.mix.length; h++) {
    const a = 10 ** (gain.gainDbAt((h + 0.5) * HOP_SEC) / 20) - 1;
    const mix = scan.mix[h] ?? 0;
    before += mix;
    after += mix + 2 * a * (scan.cross[h] ?? 0) + a * a * (scan.vocals[h] ?? 0);
  }
  const energies = Float64Array.from({ length: blocks }, (_, k) => {
    let sum = 0;
    for (let h = k; h < k + HOPS_PER_BLOCK; h++) sum += scan.mix[h] ?? 0;
    return sum / HOPS_PER_BLOCK;
  });
  const lufs = gatedLoudness(energies);
  if (lufs === null) return undefined;
  const planned = LOUDNESS_TARGET - (lufs + dbOf(after / before));
  const peakNow = largest(scan.peaks[0] ?? []);
  // The stage's FLAC clips at full scale, so no lift may take a sample past it.
  const allowanceDb = Math.min(
    0,
    Math.max(20 * Math.log10(peakNow), TRUE_PEAK_CEILING - ENCODE_HEADROOM_DB - planned),
  );
  const allowance = 10 ** (allowanceDb / 20) + 1e-6;
  const hopCaps = Float64Array.from(scan.mix, (_, h) => {
    let cap = 0;
    for (const [s, peaks] of scan.peaks.entries()) {
      if ((peaks[h] ?? Infinity) > allowance) break;
      cap = s * PEAK_STEP_DB;
    }
    return cap;
  });
  return Float64Array.from({ length: blocks }, (_, k) => {
    let cap = Infinity;
    for (let h = k; h < k + HOPS_PER_BLOCK; h++) cap = Math.min(cap, hopCaps[h] ?? 0);
    return cap;
  });
}

/**
 * The ride's gains in dB, one per block centre as the leveller's envelope: a lift of the vocal stem wherever
 * the accompaniment covers it, towards `ride.targetDb` and up to `ride.maxDb`.
 */
export function rideEnvelope(scan: RideScan, ride: VocalRide): Float32Array {
  const blocks = Math.max(0, scan.mix.length - HOPS_PER_BLOCK + 1);
  if (blocks === 0) return new Float32Array(0);
  const ratios = windowRatios(scan, blocks);
  const singing = singingBlocks(scan, blocks);
  const uncapped = rideGains(ride, ratios, singing, new Float64Array(blocks).fill(ride.maxDb));
  const caps = peakCaps(scan, blocks, uncapped);
  if (caps === undefined) return new Float32Array(blocks);
  return Float32Array.from(rideGains(ride, ratios, singing, caps));
}

interface Decoding {
  blocks: AsyncGenerator<Float32Array[]>;
  queues: SampleQueue[];
  done: boolean;
}

const decoding = (file: string): Decoding => ({
  blocks: pcmBlocks(file, CHANNELS, PCM_RATE),
  queues: Array.from({ length: CHANNELS }, () => new SampleQueue()),
  done: false,
});

const queued = (d: Decoding): number => d.queues[0]?.length ?? 0;

/** Two files of the same length decoded side by side, in blocks of equal length. */
async function* pairedBlocks(
  first: string,
  second: string,
): AsyncGenerator<[Float32Array[], Float32Array[]]> {
  const a = decoding(first);
  const b = decoding(second);
  try {
    for (;;) {
      const behind = queued(b) < queued(a) ? b : a;
      if (behind.done) return;
      const next = await behind.blocks.next();
      if (next.done === true) behind.done = true;
      else for (const [c, plane] of next.value.entries()) behind.queues[c]?.push(plane);
      const n = Math.min(queued(a), queued(b));
      if (n > 0) yield [a.queues.map((q) => q.take(n)), b.queues.map((q) => q.take(n))];
    }
  } finally {
    await Promise.all([a.blocks.return(undefined), b.blocks.return(undefined)]);
  }
}

export interface RideFileRequest {
  /** The split's output and its current vocal stem, 48 kHz stereo and the same length. */
  mix: string;
  vocals: string;
  output: string;
  envelope: string;
  ride: VocalRide;
  /** Checked before each decoded block. */
  signal: AbortSignal;
}

/**
 * Writes `mix + (g - 1) * vocals` to `output` as 48 kHz stereo 24-bit FLAC, with g the ride's gain
 * interpolated between block centres, and the gains to `envelope`. Reads both files twice: once to scan them,
 * once to apply the ride. An aborted `signal` rejects with its reason and leaves no output file.
 */
export async function rideFile(req: RideFileRequest): Promise<Float32Array> {
  const scanner = new RideScanner(req.ride.maxDb);
  for await (const [mix, vocals] of pairedBlocks(req.mix, req.vocals)) {
    req.signal.throwIfAborted();
    scanner.push(mix, vocals);
  }
  const gainsDb = rideEnvelope(scanner.finish(), req.ride);
  const gain = new LevellerGain(gainsDb, PCM_RATE);
  const sink = new PcmSink(req.output, CHANNELS);
  try {
    let frame = 0;
    for await (const [mix, vocals] of pairedBlocks(req.mix, req.vocals)) {
      req.signal.throwIfAborted();
      const lifted = vocals.map((p) => p.slice());
      gain.apply(lifted, frame);
      for (const [c, plane] of mix.entries()) {
        const v = vocals[c];
        const l = lifted[c];
        if (v === undefined || l === undefined) continue;
        for (let i = 0; i < plane.length; i++) plane[i] = (plane[i] ?? 0) + (l[i] ?? 0) - (v[i] ?? 0);
      }
      await sink.write(mix);
      frame += mix[0]?.length ?? 0;
    }
    await sink.finish();
  } catch (error) {
    await sink.abort();
    throw error;
  }
  await writeEnvelope(req.envelope, gainsDb);
  return gainsDb;
}
