import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import { DECLIP_HEADROOM_DB, cleanupFilters, cleanupStage } from "./cleanup";
import { PCM_RATE, filterToFlac, streamPcm } from "./ffmpeg";
import { DEFAULT_STAGES, type EqBand, type Track } from "./manifest";
import type { CleanupPlan } from "./tape";
import { lcg } from "./testing/audio";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-cleanup-"));
afterAll(() => removeTemp(dir));

const SECONDS = 4;
const N = SECONDS * PCM_RATE;

function writeStereo(path: string, left: Float32Array, right: Float32Array): void {
  const interleaved = new Float32Array(2 * N);
  for (let i = 0; i < N; i++) {
    interleaved[2 * i] = left[i] ?? 0;
    interleaved[2 * i + 1] = right[i] ?? 0;
  }
  execFileSync(
    FFMPEG,
    [
      "-v",
      "error",
      "-y",
      "-f",
      "f32le",
      "-ar",
      String(PCM_RATE),
      "-ac",
      "2",
      "-i",
      "pipe:0",
      "-c:a",
      "pcm_f32le",
      path,
    ],
    { input: Buffer.from(interleaved.buffer) },
  );
}

async function readStereo(path: string): Promise<[Float32Array, Float32Array]> {
  const left: number[] = [];
  const right: number[] = [];
  await streamPcm(path, { startSec: 0, endSec: Infinity }, 2, PCM_RATE, ([l, r]) => {
    left.push(...(l ?? []));
    right.push(...(r ?? []));
  });
  return [Float32Array.from(left), Float32Array.from(right)];
}

/** Sharp clicks every half second, which line up only at the true lag, over hiss that differs per channel. */
function clicksOverHiss(seed: number): Float32Array {
  const next = lcg(seed);
  return Float32Array.from({ length: N }, (_, i) => (i % (PCM_RATE / 2) < 48 ? 0.5 : 0) + next() * 0.02);
}

const hum = (hz: number): Float32Array =>
  Float32Array.from({ length: N }, (_, i) => 0.05 * Math.sin((2 * Math.PI * hz * i) / PCM_RATE));

const add = (a: Float32Array, b: Float32Array): Float32Array => a.map((v, i) => v + (b[i] ?? 0));

const rms = (x: Float32Array, from = 0, to = x.length): number => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += (x[i] ?? 0) ** 2;
  return Math.sqrt(sum / (to - from));
};

const peakOf = (x: Float32Array): number => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

function bestLag(a: Float32Array, b: Float32Array, range: number): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let lag = -range; lag <= range; lag++) {
    let score = 0;
    for (let i = range; i < a.length - range; i++) score += (a[i] ?? 0) * (b[i + lag] ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = lag;
    }
  }
  return best;
}

/** Level of one frequency over the whole signal, by correlation with a sine and cosine. */
function toneLevel(x: Float32Array, hz: number): number {
  let s = 0;
  let c = 0;
  for (let i = 0; i < x.length; i++) {
    s += (x[i] ?? 0) * Math.sin((2 * Math.PI * hz * i) / PCM_RATE);
    c += (x[i] ?? 0) * Math.cos((2 * Math.PI * hz * i) / PCM_RATE);
  }
  return (2 * Math.hypot(s, c)) / x.length;
}

async function filtered(
  name: string,
  left: Float32Array,
  right: Float32Array,
  plan: CleanupPlan,
  inputPeakDbfs = -1,
  eq: readonly EqBand[] = [],
) {
  const input = join(dir, `${name}.wav`);
  const output = join(dir, `${name}.flac`);
  writeStereo(input, left, right);
  const filters = cleanupFilters(plan, inputPeakDbfs, eq);
  if (filters === undefined) throw new Error("the plan has no steps");
  await filterToFlac({ input, output, filters, signal: new AbortController().signal });
  return readStereo(output);
}

describe("cleanupFilters through ffmpeg", () => {
  it("reduces hiss and keeps the output aligned with the input, sample for sample", async () => {
    const left = clicksOverHiss(1);
    const right = clicksOverHiss(2);
    const [outLeft, outRight] = await filtered("hiss", left, right, {
      declip: false,
      monoFold: false,
      notchHz: [],
      denoise: { nr: 20, nf: -40, gs: 10 },
    });
    expect(outLeft.length).toBe(N);
    expect(outRight.length).toBe(N);
    expect(Math.abs(bestLag(left, outLeft, 2400))).toBeLessThanOrEqual(1);
    // Between two clicks, where only hiss is left.
    const pause: [number, number] = [PCM_RATE + 4800, PCM_RATE + 19_200];
    expect(rms(outLeft, ...pause) / rms(left, ...pause)).toBeLessThan(0.3);
  });

  it("notches the mains lines and leaves a nearby tone", async () => {
    const signal = add(add(hum(60), hum(120)), hum(90));
    const [out] = await filtered("hum", signal, signal, {
      declip: false,
      monoFold: false,
      notchHz: [60, 120],
    });
    expect(toneLevel(out, 60)).toBeLessThan(0.05 * 0.1);
    expect(toneLevel(out, 120)).toBeLessThan(0.05 * 0.1);
    expect(toneLevel(out, 90)).toBeGreaterThan(0.05 * 0.9);
  });

  it("folds both channels to their mean", async () => {
    const left = clicksOverHiss(3);
    const right = clicksOverHiss(4);
    const [outLeft, outRight] = await filtered("fold", left, right, {
      declip: false,
      monoFold: true,
      notchHz: [],
    });
    expect(outLeft).toEqual(outRight);
    expect(outLeft[1000]).toBeCloseTo(((left[1000] ?? 0) + (right[1000] ?? 0)) / 2, 4);
  });

  it("rebuilds hard-clipped peaks from the first sample, aligned, and lowers the output to keep them", async () => {
    // Three unrelated partials peak above full scale only now and then, as a loud mix does.
    const clean = Float32Array.from({ length: N }, (_, i) => {
      const t = i / PCM_RATE;
      return (
        0.5 * Math.sin(2 * Math.PI * 220 * t) +
        0.4 * Math.sin(2 * Math.PI * 331 * t + 1) +
        0.35 * Math.sin(2 * Math.PI * 497 * t + 2)
      );
    });
    const clipped = clean.map((v) => Math.max(-1, Math.min(1, v)));
    const [out] = await filtered("declip", clipped, clipped, { declip: true, monoFold: false, notchHz: [] });
    expect(out.length).toBe(N);
    const restored = out.map((v) => v * 10 ** (DECLIP_HEADROOM_DB / 20));
    expect(Math.abs(bestLag(clipped, restored, 2400))).toBeLessThanOrEqual(1);
    let peak = 0;
    for (const v of restored) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(1.05);
    // Where nothing clipped, the samples pass through at the headroom gain, from the very start.
    const unclipped = [0, 1, 2, 3, 4].map((i) => i * 997).filter((i) => Math.abs(clean[i] ?? 0) < 0.8);
    expect(unclipped.length).toBeGreaterThan(0);
    for (const i of unclipped) expect(restored[i]).toBeCloseTo(clipped[i] ?? 0, 2);
  });

  it("lowers the output of an input that peaks above full scale, so the FLAC keeps its overshoot", async () => {
    // A lossy decode's overshoot: clicks at 1.4 over hiss.
    const loud = clicksOverHiss(9).map((v) => v * 2.8);
    const plan: CleanupPlan = { declip: false, monoFold: true, notchHz: [] };
    const [kept] = await filtered("overshoot", loud, loud, plan, 20 * Math.log10(peakOf(loud)));
    expect(peakOf(kept) * 10 ** (DECLIP_HEADROOM_DB / 20)).toBeCloseTo(peakOf(loud), 2);
    const [level] = await filtered("in-range", loud, loud, plan, -1);
    expect(peakOf(level)).toBeCloseTo(1, 3);
  });

  it("cuts each EQ band by its gain at its centre and leaves other frequencies", async () => {
    const signal = add(add(hum(155), hum(3700)), hum(1000));
    const nothing: CleanupPlan = { declip: false, monoFold: false, notchHz: [] };
    const eq = [
      { hz: 3700, q: 2, gainDb: -3.5 },
      { hz: 155, q: 4, gainDb: -3 },
    ];
    expect(cleanupFilters(nothing, -1, eq)).toBe(
      "equalizer=f=3700:t=q:w=2:g=-3.5,equalizer=f=155:t=q:w=4:g=-3",
    );
    const [out] = await filtered("eq", signal, signal, nothing, -1, eq);
    expect(out.length).toBe(N);
    const db = (hz: number): number => 20 * Math.log10(toneLevel(out, hz) / 0.05);
    expect(db(3700)).toBeCloseTo(-3.5, 0);
    expect(db(155)).toBeCloseTo(-3, 0);
    expect(Math.abs(db(1000))).toBeLessThan(0.5);
  });

  it("puts the EQ after the detected steps, and lowers the output when a band boosts", () => {
    const plan: CleanupPlan = { declip: false, monoFold: true, notchHz: [50] };
    expect(cleanupFilters(plan, -1, [{ hz: 1000, q: 1, gainDb: -2 }])?.split(",")).toEqual([
      "pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1",
      "bandreject=f=50:width_type=h:width=2",
      "equalizer=f=1000:t=q:w=1:g=-2",
    ]);
    expect(cleanupFilters(plan, -1, [{ hz: 1000, q: 1, gainDb: 2 }])).toMatch(
      new RegExp(`equalizer=f=1000:t=q:w=1:g=2,volume=-${DECLIP_HEADROOM_DB}dB$`),
    );
  });

  it("stops ffmpeg on abort and leaves no file", async () => {
    const input = join(dir, "abort.wav");
    writeStereo(input, clicksOverHiss(5), clicksOverHiss(6));
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    const output = join(dir, "abort.flac");
    await expect(
      filterToFlac({ input, output, filters: "anull", signal: controller.signal }),
    ).rejects.toThrow("stopped");
    expect(readdirSync(dir).filter((f) => f.startsWith("abort.") && f.endsWith(".flac"))).toEqual([]);
  });
});

const EQ = [{ hz: 3700, q: 2, gainDb: -3.5 }];

const track = (plan: CleanupPlan | undefined, eq?: EqBand[]): Track => ({
  id: "cleanup1",
  raw: "Dhikr/cleanup1.wav",
  category: "Dhikr",
  info: { codec: "pcm_f32le", sampleRate: PCM_RATE, channels: 2, bitRate: 0, durationSec: SECONDS },
  tags: {},
  stages: { ...DEFAULT_STAGES, cleanup: true },
  rev: 0,
  flags: [],
  ...(eq === undefined ? {} : { stageParams: { cleanup: { eq } } }),
  ...(plan === undefined
    ? {}
    : {
        detection: {
          key: "k",
          plan,
          measures: {
            seconds: SECONDS,
            hiss: { floorDb: -20, midFloorDb: -23, spreadDb: 5, tiltDb: 0, levelDbfs: -40 },
            hum: { mainsHz: 60, lines: [] },
            mono: { lowCoherence: 1, highCoherence: 0.2, sideSpreadDb: 3 },
            clip: { peakDbfs: -1, nearFullShare: 0, flatRuns: 0, flatSeconds: 0 },
          },
        },
      }),
});

describe("cleanupStage", () => {
  const input = join(dir, "stage-in.wav");
  const outDir = join(dir, "out");
  const context = (t: Track, key: string) => ({
    track: t,
    outDir,
    input: { file: input, key: "in", durationSec: SECONDS },
    key,
    ort: null,
    progress: () => undefined,
    log: () => undefined,
    signal: new AbortController().signal,
  });

  it("writes the plan's output and finds it again under its key", async () => {
    writeStereo(input, clicksOverHiss(7), clicksOverHiss(8));
    const t = track({ declip: false, monoFold: true, notchHz: [], denoise: { nr: 12, nf: -40, gs: 10 } });
    const step = await cleanupStage.run(context(t, "a".repeat(64)));
    expect(step.file).not.toBe(input);
    expect(existsSync(step.file)).toBe(true);
    expect(t.stageResults?.cleanup?.file).toMatch(/^stages\/cleanup1\/cleanup-a{12}\.flac$/);
    expect(await cleanupStage.cached(t, "a".repeat(64), { file: input, key: "in" }, outDir)).toEqual(step);
    expect(await cleanupStage.cached(t, "b".repeat(64), { file: input, key: "in" }, outDir)).toBeUndefined();
  });

  it("passes the input through when the analysis found nothing, or has not run", async () => {
    for (const t of [track({ declip: false, monoFold: false, notchHz: [] }), track(undefined)]) {
      const step = await cleanupStage.run(context(t, "c".repeat(64)));
      expect(step).toEqual({ file: input, key: "c".repeat(64) });
      expect(t.stageResults?.cleanup?.file).toBe("");
      expect(await cleanupStage.cached(t, "c".repeat(64), { file: input, key: "in" }, outDir)).toEqual(step);
    }
  });

  it("applies the EQ when the analysis found nothing, or has not run", async () => {
    for (const [i, t] of [
      track({ declip: false, monoFold: false, notchHz: [] }, EQ),
      track(undefined, EQ),
    ].entries()) {
      const key = String(i).repeat(64);
      const step = await cleanupStage.run(context(t, key));
      expect(step.file).not.toBe(input);
      expect(existsSync(step.file)).toBe(true);
      expect(await cleanupStage.cached(t, key, { file: input, key: "in" }, outDir)).toEqual(step);
    }
  });

  it("keys on the EQ only when there is one", () => {
    const plan: CleanupPlan = { declip: false, monoFold: true, notchHz: [] };
    expect(cleanupStage.params(track(plan))).toEqual({ plan, headroomDb: 0 });
    expect(cleanupStage.params(track(plan, EQ))).toEqual({ plan, headroomDb: 0, eq: EQ });
    expect(cleanupStage.params(track(undefined))).toBeNull();
    // An unmeasured input may already peak above full scale.
    expect(cleanupStage.params(track(undefined, EQ))).toEqual({
      plan: { declip: false, monoFold: false, notchHz: [] },
      headroomDb: DECLIP_HEADROOM_DB,
      eq: EQ,
    });
  });

  it("keys on the plan and the headroom, so a new detection runs it again", () => {
    const folded = track({ declip: false, monoFold: true, notchHz: [] });
    expect(cleanupStage.params(folded)).not.toEqual(
      cleanupStage.params(track({ declip: false, monoFold: true, notchHz: [60] })),
    );
    const overshooting = track({ declip: false, monoFold: true, notchHz: [] });
    if (overshooting.detection !== undefined) overshooting.detection.measures.clip.peakDbfs = 0.5;
    expect(cleanupStage.params(overshooting)).not.toEqual(cleanupStage.params(folded));
  });
});
