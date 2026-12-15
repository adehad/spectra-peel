import { DEMUCS, concatFloat32 } from "@spectra-peel/engine";
import { describe, expect, it } from "vitest";
import { VocalRemix, type Remixed, type VocalFilter } from "./vocal-remix";

/** Scales by `gain` and holds back `delay` samples until `finish`, as a model with lookahead does. */
class LateGain implements VocalFilter {
  private readonly gain: number;
  private readonly delay: number;
  private held = new Float32Array(0);

  constructor(gain: number, delay: number) {
    this.gain = gain;
    this.delay = delay;
  }

  push(samples: Float32Array): Promise<Float32Array> {
    const all = concatFloat32([this.held, samples]);
    const ready = Math.max(0, all.length - this.delay);
    this.held = all.slice(ready);
    return Promise.resolve(all.slice(0, ready).map((x) => x * this.gain));
  }

  finish(): Promise<Float32Array> {
    const out = this.held.map((x) => x * this.gain);
    this.held = new Float32Array(0);
    return Promise.resolve(out);
  }
}

const VOCALS = DEMUCS.sources.indexOf("vocals");
const ramp = (n: number, scale: number, offset: number): Float32Array =>
  Float32Array.from({ length: n }, (_, i) => Math.sin(i * scale + offset));

/** Four stems of `n` samples on two channels, each source and channel distinct. */
function stems(n: number): Float32Array[][] {
  return DEMUCS.sources.map((_, s) => [0, 1].map((c) => ramp(n, 0.01 * (s + 1), c)));
}

const tone = (n: number, rate: number): Float32Array[] =>
  [0, 1].map((c) => ramp(n, (2 * Math.PI * 5000) / rate, c));

/** Seeded noise on two channels, unrelated to any stem. */
function noise(n: number): Float32Array[] {
  let s = 7;
  const next = (): number => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return s / 2 ** 31 - 0.5;
  };
  return [0, 1].map(() => Float32Array.from({ length: n }, next));
}

const cut = (planes: Float32Array[], from: number, to: number): Float32Array[] =>
  planes.map((p) => p.slice(from, to));
const slice = (block: Float32Array[][], from: number, to: number): Float32Array[][] =>
  block.map((planes) => cut(planes, from, to));

/** The lengths when they differ, else the first few indices where the samples differ. */
function differences(a: Float32Array, b: Float32Array): string[] {
  if (a.length !== b.length) return [`length ${a.length} vs ${b.length}`];
  const out: string[] = [];
  for (let i = 0; i < a.length && out.length < 5; i++)
    if (a[i] !== b[i]) out.push(`${i}: ${a[i]} vs ${b[i]}`);
  return out;
}

/** Pushes `blocks` of original and stems in turn and returns everything the remix emitted, per channel. */
async function run(
  remix: VocalRemix,
  blocks: readonly [Float32Array[], Float32Array[][]][],
): Promise<Remixed> {
  const mix: Float32Array[][] = [[], []];
  const vocals: Float32Array[][] = [[], []];
  const keep = (out: Remixed): void => {
    out.mix.forEach((p, c) => mix[c]?.push(p));
    out.vocals.forEach((p, c) => vocals[c]?.push(p));
  };
  for (const [original, stemBlock] of blocks) keep(await remix.push(original, stemBlock));
  keep(await remix.finish());
  return { mix: mix.map((p) => concatFloat32(p)), vocals: vocals.map((p) => concatFloat32(p)) };
}

describe("VocalRemix", () => {
  it.each([
    { from: 48_000, to: 48_000 },
    { from: 44_100, to: 48_000 },
  ])(
    "gives back the original bit for bit when the filter removes nothing, $from Hz stems to $to Hz",
    async ({ from, to }) => {
      const original = noise(to);
      const all = stems(from);
      const remix = new VocalRemix([new LateGain(1, 700), new LateGain(1, 700)], null, from, to);
      const { mix: out } = await run(remix, [
        [cut(original, 0, 5000), slice(all, 0, 1000)],
        [cut(original, 5000, 5001), slice(all, 1000, 30_000)],
        [cut(original, 5001, to), slice(all, 30_000, from)],
      ]);
      for (let c = 0; c < 2; c++)
        expect(differences(out[c] ?? new Float32Array(0), original[c] ?? new Float32Array(0))).toEqual([]);
    },
  );

  it.each([
    { limitDb: 12, strength: 1 - 10 ** (-12 / 20) },
    { limitDb: null, strength: 1 },
  ])(
    "subtracts what the filter removed from the vocals at limit $limitDb, from the track and the vocal stem alike",
    async ({ limitDb, strength }) => {
      const n = 3000;
      const original = noise(n);
      const all = stems(n);
      const gain = 0.25;
      const remix = new VocalRemix(
        [new LateGain(gain, 700), new LateGain(gain, 700)],
        limitDb,
        48_000,
        48_000,
      );
      const out = await run(remix, [
        [cut(original, 0, 1000), slice(all, 0, 1000)],
        [cut(original, 1000, 2500), slice(all, 1000, 1001)],
        [cut(original, 2500, n), slice(all, 1001, n)],
      ]);
      for (let c = 0; c < 2; c++) {
        expect(out.mix[c]?.length).toBe(n);
        expect(out.vocals[c]?.length).toBe(n);
        let worst = 0;
        for (let i = 0; i < n; i++) {
          const dry = all[VOCALS]?.[c]?.[i] ?? 0;
          const removed = (dry - gain * dry) * strength;
          worst = Math.max(
            worst,
            Math.abs((out.mix[c]?.[i] ?? 0) - ((original[c]?.[i] ?? 0) - removed)),
            Math.abs((out.vocals[c]?.[i] ?? 0) - (dry - removed)),
          );
        }
        expect(worst).toBeLessThan(1e-6);
      }
    },
  );

  it("lines the resampled vocals up with the original to the sample", async () => {
    // At 5 kHz, a one-sample slip at 48 kHz would leave 2 sin(pi 5000 / 48000), about 0.65, behind.
    const vocalsOnly = DEMUCS.sources.map((_, s) =>
      s === VOCALS ? tone(44_100, 44_100) : [new Float32Array(44_100), new Float32Array(44_100)],
    );
    const original = tone(48_000, 48_000);
    const remix = new VocalRemix([new LateGain(0, 4800), new LateGain(0, 4800)], null, 44_100, 48_000);
    const { mix: out } = await run(remix, [
      [cut(original, 0, 30_000), slice(vocalsOnly, 0, 20_000)],
      [cut(original, 30_000, 48_000), slice(vocalsOnly, 20_000, 44_100)],
    ]);
    for (let c = 0; c < 2; c++) {
      expect(out[c]?.length).toBe(48_000);
      let worst = 0;
      for (let i = 1000; i < 47_000; i++) worst = Math.max(worst, Math.abs(out[c]?.[i] ?? 0));
      expect(worst).toBeLessThan(1e-3);
    }
  });
});
