import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BANDS, CHIME_RATE, HOP, bandFeatures } from "./chime";
import { analyseInput } from "./analyse";
import {
  CoarseFingerprinter,
  bestLag,
  candidateScore,
  centreRows,
  findCandidates,
  judgePair,
  loadMatches,
  matchTracks,
  nativeFeatures,
  normalizeName,
  readFingerprint,
  saveMatches,
  type FingerprintTrack,
  type Match,
} from "./fingerprint";
import { lcg, writeAudio } from "./testing/audio";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-fingerprint-"));
afterAll(() => removeTemp(dir));

function noise(seconds: number, seed: number): Float32Array {
  let s = seed;
  return Float32Array.from({ length: Math.round(seconds * CHIME_RATE) }, () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return (s / 2 ** 31 - 0.5) * 0.2;
  });
}

describe("CoarseFingerprinter", () => {
  it("averages band features into half-second steps with each band's mean removed", () => {
    const pcm = noise(5, 3);
    const fp = new CoarseFingerprinter();
    fp.push(pcm);
    const got = fp.finish();
    expect(got.length).toBe(10 * BANDS);
    const frames = bandFeatures(pcm);
    const rowMean = (row: number, band: number): number => {
      const members = frames.filter((_, f) => Math.floor((f * HOP) / 8000) === row);
      return members.reduce((sum, m) => sum + (m[band] ?? 0), 0) / members.length;
    };
    for (const band of [0, 13, 31]) {
      const overall =
        Array.from({ length: 10 }, (_, row) => rowMean(row, band)).reduce((a, b) => a + b, 0) / 10;
      expect(got[band]).toBeCloseTo(rowMean(0, band) - overall, 4);
      let column = 0;
      for (let row = 0; row < 10; row++) column += got[row * BANDS + band] ?? 0;
      expect(column).toBeCloseTo(0, 4);
    }
  });

  it("gives the same fingerprint however the samples are split", () => {
    const pcm = noise(3, 4);
    const whole = new CoarseFingerprinter();
    whole.push(pcm);
    const pieces = new CoarseFingerprinter();
    for (let at = 0; at < pcm.length; at += 777) pieces.push(pcm.subarray(at, at + 777));
    expect(pieces.finish()).toEqual(whole.finish());
  });
});

describe("readFingerprint", () => {
  it("reads whole rows and rejects a truncated file", async () => {
    const fp = Float32Array.from({ length: 2 * BANDS }, (_, i) => i);
    const good = join(dir, "good.fp.f32");
    writeFileSync(good, new Uint8Array(fp.buffer));
    expect(await readFingerprint(good)).toEqual(fp);
    const bad = join(dir, "bad.fp.f32");
    writeFileSync(bad, new Uint8Array(12));
    await expect(readFingerprint(bad)).rejects.toThrow("is not a fingerprint");
  });
});

const randomRows = (rows: number, seed: number): Float32Array => {
  const r = lcg(seed);
  return centreRows(Float32Array.from({ length: rows * BANDS }, () => r()));
};

const fpTrack = (id: string, title: string, coarse: Float32Array): FingerprintTrack => ({
  id,
  title,
  performer: "P",
  input: "",
  trim: { startSec: 0, endSec: 100 },
  coarse,
});

const shifted = (found: { lag: number; score: number; overlap: number }): [number, number, number] => [
  found.lag,
  Math.round(found.score * 1e6) / 1e6,
  found.overlap,
];

const native = (t: FingerprintTrack): Promise<Float32Array> => nativeFeatures(t.input, t.trim);

describe("bestLag", () => {
  it("finds the row shift between two copies", () => {
    const a = randomRows(50, 7);
    const b = a.slice(3 * BANDS);
    expect(shifted(bestLag(a, b, -10, 10, 5))).toEqual([-3, 1, 47]);
  });

  it("ignores a trailing partial row", () => {
    const a = randomRows(50, 7);
    const b = a.slice(3 * BANDS);
    const ragged = new Float32Array(b.length + BANDS / 2);
    ragged.set(b);
    expect(shifted(bestLag(a, ragged, -10, 10, 5))).toEqual([-3, 1, 47]);
  });
});

describe("candidateScore", () => {
  it("scores -1 when the overlap is under ten seconds", () => {
    expect(candidateScore(randomRows(19, 1), randomRows(19, 2))).toBe(-1);
    expect(candidateScore(randomRows(20, 1), randomRows(20, 2))).toBeGreaterThan(-1);
  });
});

describe("normalizeName", () => {
  it("ignores diacritics, case, ayn marks and punctuation", () => {
    expect(normalizeName("Ṭala' al-Badru ʿAlaynā")).toBe("tala al badru alayna");
    expect(normalizeName("Tala al Badru 'Alayna")).toBe("tala al badru alayna");
  });
});

describe("findCandidates", () => {
  it("pairs matching names and matching audio, and nothing else", () => {
    const base = randomRows(200, 1);
    const candidates = findCandidates([
      fpTrack("a", "One", base),
      fpTrack("b", "Two", base.slice(4 * BANDS)),
      fpTrack("c", "One!", randomRows(200, 2)),
      fpTrack("d", "Three", randomRows(200, 3)),
    ]);
    expect(candidates.map((c) => [c.a.id, c.b.id, c.reasons])).toEqual([
      ["a", "b", ["audio"]],
      ["a", "c", ["name"]],
    ]);
  });
});

/** Noise and tones that change every 250 ms, so every band carries a pattern to align on. */
function music(seconds: number, seed: number): Float32Array {
  const rand = lcg(seed);
  const rate = 48_000;
  const out = new Float32Array(seconds * rate);
  const segment = rate / 4;
  for (let s = 0; s * segment < out.length; s++) {
    const level = 0.05 + 0.45 * (rand() + 0.5);
    const hz = 200 + 3800 * (rand() + 0.5);
    for (let i = s * segment; i < Math.min(out.length, (s + 1) * segment); i++) {
      out[i] = level * rand() + 0.3 * Math.sin((2 * Math.PI * hz * i) / rate);
    }
  }
  return out;
}

async function analysed(id: string, file: string, seconds: number): Promise<FingerprintTrack> {
  const trim = { startSec: 0, endSec: seconds };
  const analysis = await analyseInput({
    id,
    input: file,
    inputStamp: file,
    durationSec: seconds,
    trim,
    trimKey: "none",
    outDir: dir,
    targetLufs: -16,
    ceilingDbtp: -2,
  });
  return {
    id,
    title: id,
    performer: "",
    input: file,
    trim,
    coarse: await readFingerprint(join(dir, analysis.fingerprint)),
  };
}

describe("judgePair", () => {
  // Three encodes, three analyses and three native-rate decodes, about 6 s on an idle machine: each ffmpeg
  // start can take seconds on a busy one.
  it("finds a 5 s trim across codecs to within 16 ms and calls it the same recording", async () => {
    const pcm = music(16, 11);
    writeAudio(join(dir, "full.mp3"), pcm, 48_000, ["-c:a", "libmp3lame", "-b:a", "128k"]);
    writeAudio(join(dir, "cut.opus"), pcm.subarray(5 * 48_000), 48_000, ["-c:a", "libopus", "-b:a", "96k"]);
    writeAudio(join(dir, "other.mp3"), music(16, 12), 48_000, ["-c:a", "libmp3lame", "-b:a", "128k"]);
    const full = await analysed("full", join(dir, "full.mp3"), 16);
    const cut = await analysed("cut", join(dir, "cut.opus"), 11);
    const other = await analysed("other", join(dir, "other.mp3"), 16);
    const decoded = new Map<string, Promise<Float32Array>>();
    const nativeOnce = (t: FingerprintTrack): Promise<Float32Array> => {
      const features = decoded.get(t.id) ?? native(t);
      decoded.set(t.id, features);
      return features;
    };
    const verdict = await judgePair(full, cut, nativeOnce);
    expect(Math.abs(verdict.offsetSec + 5)).toBeLessThanOrEqual(0.016);
    expect(verdict.overlap).toBeGreaterThan(0.95);
    expect(verdict.same).toBe(true);
    expect((await judgePair(full, other, nativeOnce)).same).toBe(false);
  }, 120_000);
});

describe("matches file", () => {
  it("round-trips and reads a missing file as none", async () => {
    const path = join(dir, "analysis", "matches.json");
    expect(await loadMatches(path)).toBeUndefined();
    const match: Match = {
      a: "a",
      b: "b",
      reasons: ["name"],
      coarseScore: 0.85,
      score: 0.97,
      offsetSec: -5,
      overlap: 1,
      same: true,
    };
    await saveMatches(path, { at: "2026-12-06T10:00:00.000Z", matches: [match] });
    expect(await loadMatches(path)).toEqual({ at: "2026-12-06T10:00:00.000Z", matches: [match] });
    expect(readdirSync(join(dir, "analysis")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("matchTracks", () => {
  const coarse = randomRows(120, 5);
  const tracks = ["a", "b", "c"].map((id) => fpTrack(id, "Same", coarse));

  it("keeps the other verdicts when one track fails to load, and loads each track once", async () => {
    const loads: string[] = [];
    const failures: string[] = [];
    const matches = await matchTracks(
      tracks,
      (t) => {
        loads.push(t.id);
        if (t.id === "c") return Promise.reject(new Error("decode failed"));
        return Promise.resolve(randomRows(200, 9));
      },
      { onFailure: (a, b) => failures.push(`${a}${b}`) },
    );
    expect(matches.map((m) => `${m.a}${m.b}`)).toEqual(["ab"]);
    expect(failures).toEqual(["ac", "bc"]);
    expect(loads).toEqual(["a", "b", "c"]);
  });

  it("only compares the focused track against the others", async () => {
    const matches = await matchTracks(tracks, () => Promise.resolve(randomRows(200, 9)), { focus: "c" });
    expect(matches.map((m) => `${m.a}${m.b}`)).toEqual(["ac", "bc"]);
  });
});
