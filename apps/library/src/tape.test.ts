import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PCM_RATE } from "./ffmpeg";
import {
  AFFTDN_FLOOR_OFFSET_DB,
  AFFTDN_GAIN_SMOOTHING,
  CLIP_RUNS_PER_SEC,
  CLIP_SHARE,
  HISS_FLOOR_DB,
  HISS_SPREAD_DB,
  HISS_TARGET_DB,
  HISS_TILT_DB,
  HUM_MIN_LINES,
  HUM_PERSISTENCE,
  MONO_HIGH_COHERENCE,
  MONO_LOW_COHERENCE,
  MONO_SIDE_SPREAD_DB,
  NR_MAX_DB,
  NR_MIN_DB,
  SMOOTHING_NR_CREDIT_DB,
  TapeMeter,
  cleanupPlan,
  measureTape,
  tapeFlags,
  type TapeMeasures,
} from "./tape";
import { lcg, writeAudio } from "./testing/audio";
import { removeTemp } from "./testing/temp";

const SECONDS = 20;
const N = SECONDS * PCM_RATE;

const noise = (seed: number, level: number): Float32Array => {
  const next = lcg(seed);
  // lcg gives uniform values in [-0.5, 0.5), whose standard deviation is 1/sqrt(12).
  const scale = level * Math.sqrt(12);
  return Float32Array.from({ length: N }, () => next() * scale);
};

/**
 * A voice-like programme: ten harmonics of a fundamental, nothing above 3 kHz, in 1 s phrases that fade in
 * and out over 50 ms, with 0.4 s of digital silence between them. `seed` shifts the fundamental, so two seeds give unrelated channels.
 */
function programme(seed: number): Float32Array {
  const f0 = 130 + seed * 0.37;
  return Float32Array.from({ length: N }, (_, i) => {
    const t = i / PCM_RATE;
    const inPhrase = t % 1.4;
    if (inPhrase >= 1) return 0;
    const fade = Math.sin((Math.PI / 2) * Math.min(1, inPhrase / 0.05, (1 - inPhrase) / 0.05)) ** 2;
    let v = 0;
    for (let h = 1; h <= 10; h++) v += (0.05 / h) * Math.sin(2 * Math.PI * f0 * h * t + seed * h);
    return v * fade;
  });
}

const sines = (freqs: readonly number[], amplitude: number): Float32Array =>
  Float32Array.from({ length: N }, (_, i) =>
    freqs.reduce((sum, f) => sum + amplitude * Math.sin((2 * Math.PI * f * i) / PCM_RATE), 0),
  );

const add = (...parts: Float32Array[]): Float32Array =>
  Float32Array.from({ length: N }, (_, i) => parts.reduce((sum, p) => sum + (p[i] ?? 0), 0));

/** Feeds the meter in uneven blocks, as ffmpeg's pipe does. */
function measure(left: Float32Array, right: Float32Array): TapeMeasures {
  const meter = new TapeMeter();
  for (let at = 0, size = 1000; at < N; at += size, size = size === 1000 ? 4321 : 1000) {
    meter.push([left.subarray(at, at + size), right.subarray(at, at + size)]);
  }
  return meter.finish();
}

describe("TapeMeter hiss", () => {
  it("reads a white noise floor at its level, and well above a clean programme's", () => {
    const speech = programme(1);
    const clean = measure(speech, speech);
    const hissy = measure(add(speech, noise(2, 0.003)), add(speech, noise(3, 0.003)));
    expect(hissy.hiss.levelDbfs).toBeCloseTo(20 * Math.log10(0.003), 0);
    expect(hissy.hiss.floorDb - clean.hiss.floorDb).toBeGreaterThan(30);
  });

  it("finds the mid channel's floor 3 dB under the sides' when the hiss differs per channel", () => {
    const speech = programme(4);
    const m = measure(add(speech, noise(5, 0.003)), add(speech, noise(6, 0.003)));
    expect(m.hiss.floorDb - m.hiss.midFloorDb).toBeCloseTo(3, 0);
  });
});

describe("TapeMeter hum", () => {
  it("finds a steady 60 Hz family and its harmonics, at their frequencies", () => {
    const speech = programme(7);
    const hum = sines([60.05, 120.1, 240.2], 0.002);
    const m = measure(add(speech, hum, noise(8, 0.001)), add(speech, hum, noise(9, 0.001)));
    expect(m.hum.mainsHz).toBe(60);
    const steady = m.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE);
    expect(steady.map((l) => l.harmonic)).toEqual([1, 2, 4]);
    for (const line of steady) expect(line.hz).toBeCloseTo(60.05 * line.harmonic, 1);
  });

  it("tells 50 Hz mains from 60 Hz", () => {
    const speech = programme(10);
    const hum = sines([50, 100, 150], 0.002);
    const m = measure(add(speech, hum, noise(11, 0.001)), add(speech, hum, noise(12, 0.001)));
    expect(m.hum.mainsHz).toBe(50);
    expect(m.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE).length).toBe(3);
  });

  it("does not take a bass line that moves between notes for hum", () => {
    const notes = [55, 61.7, 65.4, 73.4, 82.4, 58.3];
    const bass = Float32Array.from({ length: N }, (_, i) => {
      const f = notes[Math.floor(i / PCM_RATE) % notes.length] ?? 55;
      return 0.05 * Math.sin((2 * Math.PI * f * i) / PCM_RATE);
    });
    const m = measure(add(bass, noise(13, 0.001)), add(bass, noise(14, 0.001)));
    expect(m.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE)).toEqual([]);
  });
});

/** A 220 Hz sine hard-clipped at full scale for its first `seconds`, then digital silence. */
const clipped = (amplitude: number, seconds = SECONDS): Float32Array =>
  sines([220], amplitude).map((v, i) => (i < seconds * PCM_RATE ? Math.max(-1, Math.min(1, v)) : 0));

describe("TapeMeter clipping", () => {
  it("finds the flat tops of a hard-clipped sine in every second", () => {
    const wave = clipped(2);
    const { clip } = measure(wave, wave);
    // A sine at twice full scale sits clipped for a third of each cycle, once per half cycle.
    expect(clip.nearFullShare).toBeGreaterThan(0.3);
    expect(clip.flatRuns).toBe(2 * 2 * 220 * SECONDS);
    expect(clip.flatSeconds).toBe(SECONDS);
    expect(clip.peakDbfs).toBeCloseTo(0, 2);
  });

  it("finds none in the same sine below full scale", () => {
    const wave = sines([220], 0.9);
    const { clip } = measure(wave, wave);
    expect(clip.peakDbfs).toBeCloseTo(20 * Math.log10(0.9), 2);
    expect([clip.nearFullShare, clip.flatRuns, clip.flatSeconds]).toEqual([0, 0, 0]);
  });

  it("counts only the seconds that hold flat tops", () => {
    const wave = clipped(2, 5);
    expect(measure(wave, wave).clip.flatSeconds).toBe(5);
  });
});

describe("TapeMeter stereo", () => {
  it("sees a mono programme under hiss that differs per channel", () => {
    const speech = programme(15);
    const m = measure(add(speech, noise(16, 0.003)), add(speech, noise(17, 0.003)));
    expect(m.mono.lowCoherence).toBeGreaterThan(MONO_LOW_COHERENCE);
    expect(m.mono.highCoherence).toBeLessThan(MONO_HIGH_COHERENCE);
    expect(m.mono.sideSpreadDb).toBeLessThan(MONO_SIDE_SPREAD_DB);
  });

  it("sees out-of-phase treble that comes and goes with the phrases as programme, not noise", () => {
    const speech = programme(24);
    const air = Float32Array.from(sines([7000, 8500, 10_000], 0.01), (v, i) => (speech[i] === 0 ? 0 : v));
    const antiphase = air.map((v) => -v);
    const m = measure(add(speech, air, noise(25, 0.003)), add(speech, antiphase, noise(26, 0.003)));
    expect(m.mono.lowCoherence).toBeGreaterThan(MONO_LOW_COHERENCE);
    expect(m.mono.sideSpreadDb).toBeGreaterThan(MONO_SIDE_SPREAD_DB);
  });

  it("sees identical channels as coherent everywhere", () => {
    const signal = add(programme(18), noise(19, 0.003));
    const m = measure(signal, signal);
    expect(m.mono.lowCoherence).toBeGreaterThan(0.99);
    expect(m.mono.highCoherence).toBeGreaterThan(0.99);
  });

  it("sees a stereo programme as incoherent in the low band", () => {
    const m = measure(programme(20), programme(21));
    expect(m.mono.lowCoherence).toBeLessThan(MONO_LOW_COHERENCE);
  });
});

interface Over {
  floorDb?: number;
  midFloorDb?: number;
  spreadDb?: number;
  tiltDb?: number;
  levelDbfs?: number;
  lines?: { harmonic: number; persistence: number }[];
  low?: number;
  high?: number | null;
  sideSpread?: number;
  clipShare?: number;
  flatRuns?: number;
}

const measures = (over: Over): TapeMeasures => ({
  seconds: 60,
  hiss: {
    floorDb: over.floorDb ?? -80,
    midFloorDb: over.midFloorDb ?? over.floorDb ?? -80,
    spreadDb: over.spreadDb ?? 20,
    tiltDb: over.tiltDb ?? -20,
    levelDbfs: over.levelDbfs ?? -60,
  },
  hum: {
    mainsHz: 60,
    lines: (over.lines ?? []).map(({ harmonic, persistence }) => ({
      harmonic,
      persistence,
      hz: 60 * harmonic + 0.01,
      prominenceDb: 15,
    })),
  },
  mono: {
    lowCoherence: over.low ?? 0.5,
    highCoherence: over.high === undefined ? 0.5 : over.high,
    sideSpreadDb: over.sideSpread ?? 3,
  },
  clip: { peakDbfs: -1, nearFullShare: over.clipShare ?? 0, flatRuns: over.flatRuns ?? 0, flatSeconds: 0 },
});

/** Hiss that passes every test by a margin, so a test can move one measurement to its threshold. */
const hissy = (over: Over = {}): TapeMeasures =>
  measures({ floorDb: HISS_FLOOR_DB + 5, tiltDb: 0, spreadDb: 5, levelDbfs: -40, ...over });

const steadyLines = (count: number): { harmonic: number; persistence: number }[] =>
  Array.from({ length: count }, (_, i) => ({ harmonic: i + 1, persistence: HUM_PERSISTENCE }));

describe("cleanupPlan", () => {
  it("has no steps for a clean modern track", () => {
    const plan = cleanupPlan(measures({}));
    expect(plan).toEqual({ declip: false, monoFold: false, notchHz: [] });
    expect(tapeFlags(plan)).toEqual([]);
  });

  it("notches the steady lines once the family has enough of them", () => {
    const lines = [...steadyLines(HUM_MIN_LINES), { harmonic: 8, persistence: HUM_PERSISTENCE - 0.01 }];
    expect(cleanupPlan(measures({ lines })).notchHz).toEqual(
      steadyLines(HUM_MIN_LINES).map((l) => 60 * l.harmonic + 0.01),
    );
    expect(cleanupPlan(measures({ lines: steadyLines(HUM_MIN_LINES - 1) })).notchHz).toEqual([]);
  });

  it("folds to mono only when the low band is coherent and the treble the fold removes is steady noise", () => {
    expect(cleanupPlan(measures({ low: MONO_LOW_COHERENCE, high: MONO_HIGH_COHERENCE })).monoFold).toBe(true);
    expect(cleanupPlan(measures({ low: MONO_LOW_COHERENCE - 0.001, high: 0.1 })).monoFold).toBe(false);
    expect(cleanupPlan(measures({ low: 0.999, high: MONO_HIGH_COHERENCE + 0.001 })).monoFold).toBe(false);
    expect(cleanupPlan(measures({ low: 0.999, high: null })).monoFold).toBe(false);
    expect(cleanupPlan(measures({ low: 0.999, high: 0.1, sideSpread: MONO_SIDE_SPREAD_DB })).monoFold).toBe(
      true,
    );
    expect(
      cleanupPlan(measures({ low: 0.999, high: 0.1, sideSpread: MONO_SIDE_SPREAD_DB + 0.1 })).monoFold,
    ).toBe(false);
  });

  it("declips only when samples pile up at full scale in flat tops", () => {
    const runs = 60 * CLIP_RUNS_PER_SEC;
    expect(cleanupPlan(measures({ clipShare: CLIP_SHARE, flatRuns: runs })).declip).toBe(true);
    expect(cleanupPlan(measures({ clipShare: CLIP_SHARE * 0.9, flatRuns: runs })).declip).toBe(false);
    expect(cleanupPlan(measures({ clipShare: CLIP_SHARE, flatRuns: runs - 1 })).declip).toBe(false);
  });

  it("takes hiss only when its floor is high, flat and steady", () => {
    expect(cleanupPlan(hissy({ floorDb: HISS_FLOOR_DB })).denoise).toBeDefined();
    expect(cleanupPlan(hissy({ tiltDb: HISS_TILT_DB })).denoise).toBeDefined();
    expect(cleanupPlan(hissy({ spreadDb: HISS_SPREAD_DB })).denoise).toBeDefined();
    expect(cleanupPlan(hissy({ floorDb: HISS_FLOOR_DB - 0.1 })).denoise).toBeUndefined();
    expect(cleanupPlan(hissy({ tiltDb: HISS_TILT_DB - 0.1 })).denoise).toBeUndefined();
    expect(cleanupPlan(hissy({ spreadDb: HISS_SPREAD_DB + 0.1 })).denoise).toBeUndefined();
  });

  it("reduces the hiss towards the target floor, within afftdn's useful range, less what smoothing adds", () => {
    expect(cleanupPlan(hissy({ floorDb: HISS_TARGET_DB + 20 })).denoise).toMatchObject({
      nr: 20 - SMOOTHING_NR_CREDIT_DB,
      gs: AFFTDN_GAIN_SMOOTHING,
    });
    expect(cleanupPlan(hissy({ floorDb: HISS_FLOOR_DB, levelDbfs: -50 })).denoise?.nr).toBe(
      Math.max(NR_MIN_DB, Math.min(NR_MAX_DB, HISS_FLOOR_DB - HISS_TARGET_DB)) - SMOOTHING_NR_CREDIT_DB,
    );
    expect(cleanupPlan(hissy({ floorDb: 0 })).denoise?.nr).toBe(NR_MAX_DB - SMOOTHING_NR_CREDIT_DB);
    expect(cleanupPlan(hissy({ levelDbfs: -50 })).denoise?.nf).toBe(-50 + AFFTDN_FLOOR_OFFSET_DB);
    expect(cleanupPlan(hissy({ levelDbfs: -10 })).denoise?.nf).toBe(-20);
  });

  it("aims at the hiss a mono fold leaves when it folds", () => {
    const folded = cleanupPlan(
      hissy({
        floorDb: HISS_TARGET_DB + 20,
        midFloorDb: HISS_TARGET_DB + 17,
        levelDbfs: -40,
        low: 1,
        high: 0.2,
      }),
    );
    expect(folded.monoFold).toBe(true);
    expect(folded.denoise).toEqual({
      nr: 17 - SMOOTHING_NR_CREDIT_DB,
      nf: -40 - 3 + AFFTDN_FLOOR_OFFSET_DB,
      gs: AFFTDN_GAIN_SMOOTHING,
    });
  });

  it("flags each step that fired", () => {
    const plan = cleanupPlan(
      hissy({ low: 1, high: 0.2, lines: steadyLines(HUM_MIN_LINES), clipShare: 1, flatRuns: 1e6 }),
    );
    expect(tapeFlags(plan)).toEqual(["clipped", "tape-hiss", "mains-hum", "mono-source"]);
  });
});

describe("measureTape", () => {
  const dir = mkdtempSync(join(tmpdir(), "library-tape-"));
  afterAll(() => removeTemp(dir));

  it("measures only the trimmed region of a file", async () => {
    const file = join(dir, "hum-then-clean.wav");
    const humPart = add(programme(22), sines([60, 120, 180], 0.003)).subarray(0, 10 * PCM_RATE);
    const cleanPart = programme(23).subarray(0, 10 * PCM_RATE);
    const pcm = new Float32Array(20 * PCM_RATE);
    pcm.set(humPart, 0);
    pcm.set(cleanPart, 10 * PCM_RATE);
    writeAudio(file, pcm, PCM_RATE, ["-c:a", "pcm_f32le"]);
    const whole = await measureTape(file, { startSec: 0, endSec: 20 });
    const clean = await measureTape(file, { startSec: 10, endSec: 20 });
    expect(whole.seconds).toBeCloseTo(20, 0);
    expect(clean.seconds).toBeCloseTo(10, 0);
    expect(whole.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE).length).toBe(3);
    expect(clean.hum.lines.filter((l) => l.persistence >= HUM_PERSISTENCE)).toEqual([]);
  });
});
