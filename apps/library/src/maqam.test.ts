import { describe, expect, it } from "vitest";
import { MAQAM_FAMILIES } from "./manifest";
import {
  DRAFT_TEMPLATES,
  HIST_BINS,
  analysePitch,
  calibratedAccuracy,
  calibrationFrom,
  circularDistance,
  findDrone,
  gatePasses,
  leaveOneOut,
  rankFamilies,
  templateVector,
  type EvalSample,
} from "./maqam";
import { PITCH_RATE, hzToCents, pitchTrack } from "./pitch";
import { chant } from "./testing/chant";
import { lcg } from "./testing/audio";

describe("templateVector", () => {
  it("sums to one and peaks at the tonic", () => {
    const v = templateVector(DRAFT_TEMPLATES.Hijaz);
    expect(v.length).toBe(HIST_BINS);
    expect(v.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(v.indexOf(Math.max(...v))).toBe(0);
  });
});

describe("findDrone", () => {
  it("finds a pitch held by most voiced frames", () => {
    const cents = Float32Array.from({ length: 100 }, (_, i) => (i < 60 ? 1000 + (i % 3) : 1500 + i));
    const track = { cents, salience: new Float32Array(100).fill(1), contour: new Int32Array(100) };
    expect(findDrone(track)).toBeCloseTo(1001, 0);
    track.cents = Float32Array.from({ length: 100 }, (_, i) => 1000 + 10 * i);
    expect(findDrone(track)).toBeUndefined();
  });
});

describe("rankFamilies on synthetic chants (self-consistency: the chants are drawn from the templates they are scored against)", () => {
  const rand = lcg(7);
  for (const [i, family] of MAQAM_FAMILIES.entries()) {
    const tonicHz = 140 + (rand() + 0.5) * 120;
    const drone = i % 2 === 1;
    it(`recognises ${family}${drone ? " over a drone" : ""} and its tonic`, () => {
      const { histogram, tonics } = analysePitch(pitchTrack(chant(family, tonicHz, rand, drone)));
      const ranked = rankFamilies(histogram, tonics, DRAFT_TEMPLATES);
      expect(ranked.map((r) => r.family).slice(0, 3)).toContain(family);
      expect(ranked[0]?.family).toBe(family);
      expect(circularDistance(ranked[0]?.tonic.cents ?? 0, hzToCents(tonicHz))).toBeLessThan(20);
      expect(ranked.reduce((s, r) => s + r.probability, 0)).toBeCloseTo(1, 9);
    });
  }

  it("ranks nothing without a voiced frame", () => {
    const { histogram, tonics } = analysePitch(pitchTrack(new Float32Array(PITCH_RATE * 2)));
    expect(rankFamilies(histogram, tonics, DRAFT_TEMPLATES)).toEqual([]);
  });
});

const sample = (family: "Hijaz" | "Kurd", predicted: "Hijaz" | "Kurd", probability: number): EvalSample => ({
  family,
  ranked: [
    { family: predicted, score: 0.9, probability, tonic: { cents: 0, source: "final" } },
    {
      family: predicted === "Hijaz" ? "Kurd" : "Hijaz",
      score: 0.8,
      probability: 1 - probability,
      tonic: { cents: 0, source: "final" },
    },
  ],
});

describe("calibration", () => {
  it("measures accuracy per confidence bin and needs five tracks in a bin", () => {
    const samples = [
      ...Array.from({ length: 8 }, () => sample("Hijaz", "Hijaz", 0.7)),
      ...Array.from({ length: 2 }, () => sample("Kurd", "Hijaz", 0.7)),
      sample("Hijaz", "Hijaz", 0.3),
    ];
    const c = calibrationFrom(samples, "t");
    expect(c.bins.map((b) => [b.from, b.to])).toEqual([
      [0, 0.2],
      [0.2, 0.4],
      [0.4, 0.6],
      [0.6, 0.8],
      [0.8, 1],
    ]);
    expect(calibratedAccuracy(c, 0.65)).toBeCloseTo(0.8, 9);
    expect(calibratedAccuracy(c, 0.3)).toBeNull();
  });
});

describe("leaveOneOut", () => {
  it("never lets a track's own label shape the confidence it is judged at", () => {
    const five = [
      ...Array.from({ length: 4 }, () => sample("Hijaz", "Hijaz", 0.7)),
      sample("Kurd", "Hijaz", 0.7),
    ];
    expect(calibratedAccuracy(calibrationFrom(five, "t"), 0.7)).toBeCloseTo(0.8, 9);
    const summary = leaveOneOut(five);
    expect(summary).toEqual({ total: 5, top1: 4, tagged: 0, taggedCorrect: 0 });
    expect(gatePasses(summary)).toBe(false);
  });

  it("passes the gate when enough held-out tracks clear the threshold and most are right", () => {
    const six = [
      ...Array.from({ length: 5 }, () => sample("Hijaz", "Hijaz", 0.7)),
      sample("Kurd", "Hijaz", 0.7),
    ];
    const summary = leaveOneOut(six);
    expect(summary).toEqual({ total: 6, top1: 5, tagged: 6, taggedCorrect: 5 });
    expect(gatePasses(summary)).toBe(true);
  });

  it("fails the gate when the held-out calibration says the estimates are mostly wrong", () => {
    const six = [
      ...Array.from({ length: 3 }, () => sample("Hijaz", "Hijaz", 0.9)),
      ...Array.from({ length: 3 }, () => sample("Kurd", "Hijaz", 0.9)),
    ];
    expect(gatePasses(leaveOneOut(six))).toBe(false);
  });
});
