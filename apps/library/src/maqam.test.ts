import { describe, expect, it } from "vitest";
import { MAQAM_FAMILIES } from "./manifest";
import {
  DRAFT_TEMPLATES,
  HIST_BINS,
  analysePitch,
  circularDistance,
  findDrone,
  rankFamilies,
  templateVector,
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
