import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHIME_RATE,
  HOP,
  MATCH_THRESHOLD,
  MIN_KEPT_SEC,
  TAIL_MARGIN_SEC,
  TAIL_MIN_OVERLAP,
  bandFeatures,
  chimeTrim,
  findTemplate,
  loadTemplates,
  prepareTemplate,
  saveTemplate,
} from "./chime";
import { removeTemp } from "./testing/temp";

function noise(seconds: number, seed: number, level = 0.05): Float32Array {
  let s = seed;
  return Float32Array.from({ length: Math.round(seconds * CHIME_RATE) }, () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return (s / 2 ** 31 - 0.5) * level;
  });
}

/** One-pole low-passed noise: a steep downward spectral tilt like speech. */
function tilted(seconds: number, seed: number): Float32Array {
  let y = 0;
  return noise(seconds, seed, 1).map((x) => (y = 0.97 * y + x) * 0.2);
}

function chirp(seconds: number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * CHIME_RATE) }, (_, i) => {
    const t = i / CHIME_RATE;
    return 0.5 * Math.sin(2 * Math.PI * (2000 * t + 1500 * t * t));
  });
}

function withInsert(base: Float32Array, insert: Float32Array, atSec: number): Float32Array {
  const out = base.slice();
  out.set(insert, Math.round(atSec * CHIME_RATE));
  return out;
}

describe("findTemplate", () => {
  it("finds the chime where it was inserted", () => {
    const chime = chirp(2);
    const signal = withInsert(noise(30, 1), chime, 3);
    const hit = findTemplate(bandFeatures(signal), bandFeatures(chime));
    expect(hit.score).toBeGreaterThan(MATCH_THRESHOLD);
    expect(Math.abs((hit.frame * HOP) / CHIME_RATE - 3)).toBeLessThan(0.05);
  });

  it("scores low when the chime is absent", () => {
    expect(findTemplate(bandFeatures(noise(30, 2)), bandFeatures(chirp(2))).score).toBeLessThan(
      MATCH_THRESHOLD,
    );
  });

  it("is not fooled by spectral tilt alone", () => {
    const chime = chirp(2);
    expect(findTemplate(bandFeatures(tilted(30, 7)), bandFeatures(chime)).score).toBeLessThan(
      MATCH_THRESHOLD,
    );
    const hit = findTemplate(bandFeatures(withInsert(tilted(30, 8), chime, 5)), bandFeatures(chime));
    expect(hit.score).toBeGreaterThan(MATCH_THRESHOLD);
  });

  it("matches a template cut short by the end of the signal only when allowed", () => {
    const chime = chirp(4);
    const signal = withInsert(noise(30, 14), chime.subarray(0, 3 * CHIME_RATE), 27);
    const features = bandFeatures(chime);
    expect(findTemplate(bandFeatures(signal), features).score).toBeLessThan(MATCH_THRESHOLD);
    const hit = findTemplate(bandFeatures(signal), features, Math.ceil(features.length / 2));
    expect(hit.score).toBeGreaterThan(MATCH_THRESHOLD);
    expect(Math.abs((hit.frame * HOP) / CHIME_RATE - 27)).toBeLessThan(0.05);
  });

  it("scores zero for a window shorter than the template", () => {
    expect(findTemplate(bandFeatures(noise(1, 9)), bandFeatures(chirp(2))).score).toBe(0);
  });
});

describe("chimeTrim", () => {
  it("cuts after a head chime and before a tail chime", () => {
    const chime = chirp(2);
    const head = withInsert(noise(30, 3), chime, 0.5);
    const tail = withInsert(noise(30, 4), chime, 26);
    const trim = chimeTrim(600, head, tail, 570, [prepareTemplate(chime)]);
    expect(trim.startSec).toBeCloseTo(2.5, 1);
    expect(trim.endSec).toBeCloseTo(570 + 26 - TAIL_MARGIN_SEC, 1);
  });

  it("cuts before a tail chime that the end of the file cuts short", () => {
    const chime = chirp(4);
    const head = noise(30, 15);
    const tail = withInsert(noise(30, 16), chime.subarray(0, 3 * CHIME_RATE), 27);
    const trim = chimeTrim(600, head, tail, 570, [prepareTemplate(chime)]);
    expect(trim.startSec).toBe(0);
    expect(trim.endSec).toBeCloseTo(570 + 27 - TAIL_MARGIN_SEC, 1);
  });

  it("prefers a whole tail chime to a copy cut short by the end of the file", () => {
    const chime = chirp(4);
    const hiss = noise(4, 21, 0.02);
    const blurred = chime.map((x, i) => x + (hiss[i] ?? 0));
    const tail = withInsert(
      withInsert(noise(30, 19), blurred, 20),
      chime.subarray(0, 2.5 * CHIME_RATE),
      27.5,
    );
    const trim = chimeTrim(600, noise(30, 20), tail, 570, [prepareTemplate(chime)]);
    expect(trim.endSec).toBeCloseTo(570 + 20 - TAIL_MARGIN_SEC, 1);
  });

  it("ignores a tail chime with less than the minimum overlap left before the end", () => {
    const chime = chirp(4);
    const kept = Math.floor(4 * TAIL_MIN_OVERLAP * CHIME_RATE) - CHIME_RATE / 2;
    const tail = withInsert(noise(30, 17), chime.subarray(0, kept), 30 - kept / CHIME_RATE);
    expect(chimeTrim(600, noise(30, 18), tail, 570, [prepareTemplate(chime)]).endSec).toBe(600);
  });

  it("keeps the end margin from cutting closer to the head cut than the minimum kept length", () => {
    const chime = chirp(2);
    const head = withInsert(noise(30, 12), chime, 0.5);
    const tail = withInsert(noise(30, 13), chime, 12.6);
    const trim = chimeTrim(30, head, tail, 0, [prepareTemplate(chime)]);
    expect(trim.startSec).toBeCloseTo(2.5, 1);
    expect(trim.endSec - trim.startSec).toBeCloseTo(MIN_KEPT_SEC, 1);
  });

  it("keeps the whole file without a match", () => {
    expect(chimeTrim(600, noise(30, 5), noise(30, 6), 570, [prepareTemplate(chirp(2))])).toEqual({
      startSec: 0,
      endSec: 600,
    });
  });

  it("ignores a tail match that lies before the head match on a short file", () => {
    const chime = chirp(2);
    const whole = withInsert(noise(20, 10), chime, 1);
    const trim = chimeTrim(20, whole, whole, 0, [prepareTemplate(chime)]);
    expect(trim.startSec).toBeCloseTo(3, 1);
    expect(trim.endSec).toBe(20);
  });

  it("keeps the whole file when the trim would leave too little", () => {
    const chime = chirp(2);
    const whole = withInsert(noise(12, 11), chime, 1);
    expect(chimeTrim(12, whole, whole, 0, [prepareTemplate(chime)])).toEqual({ startSec: 0, endSec: 12 });
  });
});

describe("templates on disk", () => {
  it("round-trips a template and skips a truncated file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chime-"));
    try {
      const pcm = chirp(0.5);
      await saveTemplate(dir, "good", pcm);
      await writeFile(join(dir, "bad.f32"), new Uint8Array(7));
      const loaded = await loadTemplates(dir);
      expect(loaded.names).toEqual(["good"]);
      expect(loaded.skipped).toEqual(["bad"]);
      expect(loaded.pcm[0]).toEqual(pcm);
      expect(loaded.templates[0]?.features).toEqual(bandFeatures(pcm));
    } finally {
      await removeTemp(dir);
    }
  });

  it("returns nothing for a missing directory", async () => {
    expect(await loadTemplates(join(tmpdir(), "chime-does-not-exist"))).toEqual({
      names: [],
      pcm: [],
      templates: [],
      skipped: [],
    });
  });
});
