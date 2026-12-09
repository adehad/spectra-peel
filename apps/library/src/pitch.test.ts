import { describe, expect, it } from "vitest";
import { PITCH_HOP, PITCH_RATE, PitchTracker, hzToCents, pitchTrack } from "./pitch";

/** A harmonic tone (5 harmonics at 1/h) per detuned voice, summed; `hzAt` may vary over time. */
function voice(
  hzAt: (t: number) => number,
  seconds: number,
  detuneCents: readonly number[] = [0],
): Float32Array {
  const n = Math.round(seconds * PITCH_RATE);
  const out = new Float32Array(n);
  for (const detune of detuneCents) {
    const ratio = 2 ** (detune / 1200);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += (2 * Math.PI * hzAt(i / PITCH_RATE) * ratio) / PITCH_RATE;
      let x = 0;
      for (let h = 1; h <= 5; h++) x += Math.sin(h * phase) / h;
      out[i] = (out[i] ?? 0) + (0.1 * x) / detuneCents.length;
    }
  }
  return out;
}

const join = (...parts: Float32Array[]): Float32Array => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const voiced = (cents: Float32Array): number[] => Array.from(cents).filter((c) => !Number.isNaN(c));
const median = (xs: readonly number[]): number =>
  xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Number.NaN;

/** 220 Hz with a 25-cent, 5.5 Hz vibrato. */
const vibrato = (t: number): number => 220 * 2 ** ((25 * Math.sin(2 * Math.PI * 5.5 * t)) / 1200);

describe("pitchTrack", () => {
  it("follows a steady harmonic tone within 10 cents in one contour", () => {
    const track = pitchTrack(voice(() => 220, 2));
    const found = voiced(track.cents);
    expect(found.length).toBeGreaterThanOrEqual(0.9 * track.cents.length);
    expect(Math.abs(median(found) - hzToCents(220))).toBeLessThan(10);
    expect(new Set(Array.from(track.contour).filter((c) => c >= 0)).size).toBe(1);
  });

  it("finds the centre of a detuned unison chorus with vibrato", () => {
    const found = voiced(pitchTrack(voice(vibrato, 3, [-8, 0, 8])).cents);
    expect(Math.abs(median(found) - hzToCents(220))).toBeLessThan(15);
  });

  it("leaves silence unvoiced", () => {
    const track = pitchTrack(
      join(
        new Float32Array(PITCH_RATE),
        voice(() => 220, 2),
      ),
    );
    for (let f = 0; f < 80; f++) expect(track.cents[f]).toBeNaN();
  });

  it("drops a blip shorter than a contour", () => {
    const pcm = join(
      voice(() => 220, 2),
      new Float32Array(PITCH_RATE),
      voice(() => 440, 0.02),
      new Float32Array(PITCH_RATE),
    );
    const near440 = voiced(pitchTrack(pcm).cents).filter((c) => Math.abs(c - hzToCents(440)) < 50);
    expect(near440).toEqual([]);
  });

  it("leaves a silent frame unvoiced when it shares an FFT with a voiced one", () => {
    // Frame 80 is the last all-zero 2048-sample window and is analysed beside frame 81 (181 frames in all).
    const track = pitchTrack(
      join(
        new Float32Array(2048 + 80 * PITCH_HOP),
        voice(() => 220, 1),
      ),
    );
    expect(track.cents.length).toBe(181);
    expect(track.salience[80]).toBe(0);
    expect(track.salience[81]).toBeGreaterThan(0);
  });
});

describe("PitchTracker", () => {
  it("gives the whole-signal result when pushed in uneven chunks", () => {
    const pcm = join(new Float32Array(PITCH_RATE / 2), voice(vibrato, 2.3), new Float32Array(777));
    const tracker = new PitchTracker();
    const sizes = [1, 159, 2047, 3000, 5, 160, 10_000];
    let at = 0;
    for (let i = 0; at < pcm.length; i++) {
      const size = sizes[i % sizes.length] ?? 1;
      tracker.push(pcm.subarray(at, at + size));
      at += size;
    }
    expect(tracker.finish()).toEqual(pitchTrack(pcm));
  });
});
