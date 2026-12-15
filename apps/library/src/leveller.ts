import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TruePeakDetector, kWeighting } from "@spectra-peel/engine";
import { PCM_RATE, streamPcm, type Trim } from "./ffmpeg";
import type { LevellerParams, LevellerResult, LevellerSpeed } from "./manifest";
import { renameReplacing } from "./replace";
import { stageFile, stageKey } from "./stages";

export const LEVELLER_VERSION = 1;
export const LEVELLER_HOP_SEC = 0.1;
export const LEVELLER_BLOCK_SEC = 0.4;
/** Envelope point k sits at the centre of block k. */
export const LEVELLER_OFFSET_SEC = LEVELLER_BLOCK_SEC / 2;
/** EBU short-term loudness span. */
const WINDOW_SEC = 3;
/** How far the smoothed gain may sit above the look-ahead fall, so a loud entry is not boosted. */
const LOOKAHEAD_MARGIN_DB = 1;
const GATE_ABSOLUTE_LUFS = -50;
const GATE_RELATIVE_LU = 20;

export const LEVELLER_SPEEDS: Record<LevellerSpeed, { riseSec: number; fallSec: number }> = {
  slow: { riseSec: 6, fallSec: 3 },
  medium: { riseSec: 3, fallSec: 1.5 },
  fast: { riseSec: 1, fallSec: 0.5 },
};

export interface BlockScan {
  hopSec: number;
  blockSec: number;
  /** Mean square of the K-weighted signal per block, summed over channels. Block k starts at k * hopSec. */
  energies: Float64Array;
  /** True peak per block in dBTP; -Infinity for digital silence. */
  peaksDb: Float64Array;
}

export const blockLufs = (energy: number): number => -0.691 + 10 * Math.log10(energy);

/** K-weighted block energies and true peaks, BS.1770 style, over overlapping blocks. */
export class BlockScanner {
  private readonly shelves: ReturnType<typeof kWeighting>[0][];
  private readonly highPasses: ReturnType<typeof kWeighting>[1][];
  private readonly detector: TruePeakDetector;
  private readonly hopFrames: number;
  private readonly hopsPerBlock: number;
  private readonly hopSec: number;
  private readonly blockSec: number;
  private readonly hopEnergy: number[] = [];
  private readonly hopPeak: number[] = [];
  private energy = 0;
  private fill = 0;

  constructor(rate: number, channels: number, hopSec = LEVELLER_HOP_SEC, blockSec = LEVELLER_BLOCK_SEC) {
    const filters = Array.from({ length: channels }, () => kWeighting(rate));
    this.shelves = filters.map(([shelf]) => shelf);
    this.highPasses = filters.map(([, highPass]) => highPass);
    this.detector = new TruePeakDetector(channels);
    this.hopFrames = Math.round(rate * hopSec);
    this.hopsPerBlock = Math.round(blockSec / hopSec);
    this.hopSec = hopSec;
    this.blockSec = blockSec;
  }

  push(planes: readonly Float32Array[]): void {
    const n = planes[0]?.length ?? 0;
    let i = 0;
    while (i < n) {
      const end = Math.min(n, i + this.hopFrames - this.fill);
      for (let c = 0; c < this.shelves.length; c++) {
        const plane = planes[c];
        const shelf = this.shelves[c];
        const highPass = this.highPasses[c];
        if (shelf === undefined || highPass === undefined) continue;
        let energy = 0;
        for (let j = i; j < end; j++) {
          const x = plane?.[j] ?? 0;
          const y = highPass.run(shelf.run(x));
          energy += y * y;
          this.detector.sample(c, x);
        }
        this.energy += energy;
      }
      this.fill += end - i;
      i = end;
      if (this.fill === this.hopFrames) {
        this.hopEnergy.push(this.energy);
        this.hopPeak.push(this.detector.peak());
        this.detector.reset();
        this.energy = 0;
        this.fill = 0;
      }
    }
  }

  finish(): BlockScan {
    const count = Math.max(0, this.hopEnergy.length - this.hopsPerBlock + 1);
    const energies = new Float64Array(count);
    const peaksDb = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      let energy = 0;
      let peak = 0;
      for (let h = k; h < k + this.hopsPerBlock; h++) {
        energy += this.hopEnergy[h] ?? 0;
        peak = Math.max(peak, this.hopPeak[h] ?? 0);
      }
      energies[k] = energy / (this.hopsPerBlock * this.hopFrames);
      peaksDb[k] = 20 * Math.log10(peak);
    }
    return { hopSec: this.hopSec, blockSec: this.blockSec, energies, peaksDb };
  }
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** BS.1770 gated loudness of the blocks: absolute gate at -70 LUFS, relative gate 10 LU under. */
export function gatedLoudness(energies: Float64Array): number | null {
  const absolute = Array.from(energies).filter((z) => blockLufs(z) > -70);
  if (absolute.length === 0) return null;
  const relative = blockLufs(mean(absolute)) - 10;
  const gated = absolute.filter((z) => blockLufs(z) > relative);
  return gated.length === 0 ? null : blockLufs(mean(gated));
}

/**
 * Per block, the gated loudness (as `gatedLoudness` measures the whole track) of the blocks the leveller's
 * gate keeps in a window of `WINDOW_SEC` centred on it; NaN for a block the gate drops.
 */
function shortTermLevels(scan: BlockScan, reference: number): Float64Array {
  const n = scan.energies.length;
  const floor = Math.max(GATE_ABSOLUTE_LUFS, reference - GATE_RELATIVE_LU);
  const kept = Array.from(scan.energies, (z) => blockLufs(z) >= floor);
  const half = Math.max(0, Math.round((WINDOW_SEC - scan.blockSec) / scan.hopSec / 2));
  const levels = new Float64Array(n).fill(Number.NaN);
  for (let k = 0; k < n; k++) {
    if (kept[k] !== true) continue;
    const from = Math.max(0, k - half);
    const window = scan.energies
      .subarray(from, Math.min(n, k + half + 1))
      .filter((_, j) => kept[from + j] === true);
    levels[k] = gatedLoudness(window) ?? Number.NaN;
  }
  return levels;
}

export interface EnvelopeRequest {
  params: LevellerParams;
  /** The build's loudness target; null when the loudness stage is off, so no gain is planned. */
  targetLufs: number | null;
  ceilingDbtp: number;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/**
 * Per block, the gain that brings it to the track's gated loudness, within the range. Quiet blocks hold
 * the previous gain. A boost never takes a block's true peak, plus the planned loudness gain, over the
 * ceiling. Smoothed forward then backward so a turn has no lag, with the fall faster than the rise, and
 * held under a look-ahead of the falls so the gain is already down when a loud passage starts.
 *
 * A block's level is a short-term window, not the block alone, because syllables swing single blocks by
 * several dB and smoothing those swings in dB follows the loud ones.
 */
export function levellerEnvelope(
  scan: BlockScan,
  req: EnvelopeRequest,
): { gainsDb: Float32Array; referenceLufs: number | null } {
  const n = scan.energies.length;
  const reference = gatedLoudness(scan.energies);
  if (reference === null) return { gainsDb: new Float32Array(n), referenceLufs: null };
  const planned = req.targetLufs === null ? 0 : req.targetLufs - reference;
  const range = req.params.rangeDb;
  const caps = new Float64Array(n);
  for (let k = 0; k < n; k++)
    caps[k] = Math.max(0, req.ceilingDbtp - planned - (scan.peaksDb[k] ?? -Infinity));
  const levels = shortTermLevels(scan, reference);
  const target = new Float64Array(n).fill(Number.NaN);
  for (let k = 0; k < n; k++) {
    const level = levels[k] ?? Number.NaN;
    if (!Number.isNaN(level)) target[k] = Math.min(clamp(reference - level, -range, range), caps[k] ?? 0);
  }
  const first = target.find((x) => !Number.isNaN(x)) ?? 0;
  let held = first;
  for (let k = 0; k < n; k++) {
    const x = target[k] ?? Number.NaN;
    if (Number.isNaN(x)) target[k] = held;
    else held = x;
  }

  const { riseSec, fallSec } = LEVELLER_SPEEDS[req.params.speed];
  const rise = 1 - Math.exp(-scan.hopSec / riseSec);
  const fall = 1 - Math.exp(-scan.hopSec / fallSec);
  const forward = new Float64Array(n);
  let y = target[0] ?? 0;
  for (let k = 0; k < n; k++) {
    const x = target[k] ?? 0;
    y += (x > y ? rise : fall) * (x - y);
    forward[k] = y;
  }
  const reach = Math.round(scan.blockSec / scan.hopSec / 2);
  const gainsDb = new Float32Array(n);
  y = forward[n - 1] ?? 0;
  let lookahead = target[n - 1] ?? 0;
  for (let k = n - 1; k >= 0; k--) {
    y += fall * ((forward[k] ?? 0) - y);
    const x = target[k] ?? 0;
    lookahead = x > lookahead ? lookahead + fall * (x - lookahead) : x;
    let cap = Infinity;
    for (let j = Math.max(0, k - reach); j <= Math.min(n - 1, k + reach); j++)
      cap = Math.min(cap, caps[j] ?? 0);
    gainsDb[k] = Math.min(y, lookahead + LOOKAHEAD_MARGIN_DB, cap);
  }
  return { gainsDb, referenceLufs: reference };
}

/** The envelope as a per-sample gain; `firstFrame` counts from the output's start. */
export class LevellerGain {
  private readonly gainsDb: Float32Array;
  private readonly rate: number;

  constructor(gainsDb: Float32Array, rate: number) {
    this.gainsDb = gainsDb;
    this.rate = rate;
  }

  gainDbAt(outputSec: number): number {
    const n = this.gainsDb.length;
    if (n === 0) return 0;
    const x = (outputSec - LEVELLER_OFFSET_SEC) / LEVELLER_HOP_SEC;
    if (x <= 0) return this.gainsDb[0] ?? 0;
    if (x >= n - 1) return this.gainsDb[n - 1] ?? 0;
    const i = Math.floor(x);
    const f = x - i;
    return (this.gainsDb[i] ?? 0) * (1 - f) + (this.gainsDb[i + 1] ?? 0) * f;
  }

  /** Exact dB-linear interpolation, stepping the linear gain by a constant ratio between envelope points. */
  apply(planes: readonly Float32Array[], firstFrame: number): void {
    const n = planes[0]?.length ?? 0;
    const points = this.gainsDb.length;
    let i = 0;
    while (i < n) {
      const x = ((firstFrame + i) / this.rate - LEVELLER_OFFSET_SEC) / LEVELLER_HOP_SEC;
      const segment = x <= 0 ? -1 : Math.min(Math.floor(x), points - 1);
      const inside = segment >= 0 && segment < points - 1;
      const endSec = LEVELLER_OFFSET_SEC + (segment + 1) * LEVELLER_HOP_SEC;
      const end =
        segment >= points - 1 ? n : Math.min(n, Math.max(i + 1, Math.ceil(endSec * this.rate) - firstFrame));
      const slopeDb = inside
        ? ((this.gainsDb[segment + 1] ?? 0) - (this.gainsDb[segment] ?? 0)) / (LEVELLER_HOP_SEC * this.rate)
        : 0;
      const ratio = 10 ** (slopeDb / 20);
      let g = 10 ** (this.gainDbAt((firstFrame + i) / this.rate) / 20);
      if (g === 1 && ratio === 1) {
        i = end;
        continue;
      }
      for (; i < end; i++) {
        for (const plane of planes) plane[i] = (plane[i] ?? 0) * g;
        g *= ratio;
      }
    }
  }
}

export interface LevelRequest extends EnvelopeRequest {
  id: string;
  outDir: string;
  /** The file the build decodes. */
  input: string;
  /** Chains the stage cache to the input. */
  inputKey: string;
  trim: Trim;
  previous: LevellerResult | undefined;
}

async function readEnvelope(path: string): Promise<Float32Array | undefined> {
  try {
    const bytes = await readFile(path);
    if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return undefined;
    return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  } catch {
    return undefined;
  }
}

/** Writes float32 gains in dB; the file appears under its name only once complete. */
export async function writeEnvelope(file: string, gainsDb: Float32Array): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  try {
    await writeFile(part, new Uint8Array(gainsDb.buffer, gainsDb.byteOffset, gainsDb.byteLength));
    await renameReplacing(part, file);
  } finally {
    await rm(part, { force: true });
  }
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

function extent(gainsDb: Float32Array): { minDb: number; maxDb: number } {
  if (gainsDb.length === 0) return { minDb: 0, maxDb: 0 };
  let minDb = Infinity;
  let maxDb = -Infinity;
  for (const g of gainsDb) {
    minDb = Math.min(minDb, g);
    maxDb = Math.max(maxDb, g);
  }
  return { minDb: round2(minDb), maxDb: round2(maxDb) };
}

/** Pass 0 of a levelled build: the cached envelope when its key still matches, else a scan of the trimmed input. */
export async function levelTrack(
  req: LevelRequest,
): Promise<{ gain: LevellerGain; result: Omit<LevellerResult, "buildKey"> }> {
  const key = stageKey(
    "leveller",
    LEVELLER_VERSION,
    req.inputKey,
    { params: req.params, trim: req.trim, targetLufs: req.targetLufs, ceilingDbtp: req.ceilingDbtp },
    [],
  );
  const relative = stageFile(req.id, "leveller", key, ".f32");
  const file = join(req.outDir, relative);
  if (req.previous?.key === key) {
    const cached = await readEnvelope(file);
    if (cached !== undefined) return { gain: new LevellerGain(cached, PCM_RATE), result: req.previous };
  }
  const scanner = new BlockScanner(PCM_RATE, 2);
  await streamPcm(req.input, req.trim, 2, PCM_RATE, (planes) => scanner.push(planes));
  const { gainsDb } = levellerEnvelope(scanner.finish(), req);
  await writeEnvelope(file, gainsDb);
  return {
    gain: new LevellerGain(gainsDb, PCM_RATE),
    result: { key, envelope: relative, ...extent(gainsDb) },
  };
}
