import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BANDS, CHIME_RATE, HOP, bandFeatures } from "./chime";
import { CoarseFingerprinter, readFingerprint } from "./fingerprint";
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
