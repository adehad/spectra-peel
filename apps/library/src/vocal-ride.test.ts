import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concatFloat32, type Biquad } from "@spectra-peel/engine";
import { afterAll, describe, expect, it } from "vitest";
import { PCM_RATE, pcmBlocks } from "./ffmpeg";
import { LEVELLER_HOP_SEC, LEVELLER_OFFSET_SEC } from "./leveller";
import { VOCAL_RIDE_DEFAULTS } from "./manifest";
import { lcg, writeAudio } from "./testing/audio";
import { removeTemp } from "./testing/temp";
import {
  MAX_SLEW_DB_PER_SEC,
  PEAK_STEP_DB,
  RideScanner,
  VOICE_BAND_HZ,
  butterworthBandPass,
  rideEnvelope,
  rideFile,
  type RideScan,
} from "./vocal-ride";

const dir = mkdtempSync(join(tmpdir(), "library-ride-"));
afterAll(() => removeTemp(dir));
const running = new AbortController().signal;
const hopsPerSec = Math.round(1 / LEVELLER_HOP_SEC);

/** The cascade's gain at `hz`, in dB. */
function responseDb(sections: readonly Biquad[], hz: number): number {
  const w = (2 * Math.PI * hz) / PCM_RATE;
  let magnitude = 1;
  for (const { b, a } of sections) {
    const at = (c0: number, c1: number, c2: number): number =>
      Math.hypot(c0 + c1 * Math.cos(w) + c2 * Math.cos(2 * w), c1 * Math.sin(w) + c2 * Math.sin(2 * w));
    magnitude *= at(b[0], b[1], b[2]) / at(1, a[0], a[1]);
  }
  return 20 * Math.log10(magnitude);
}

describe("butterworthBandPass", () => {
  it("passes the voice band at unity, is 3 dB down at its edges and shuts out the drum's body", () => {
    const band = butterworthBandPass(4, VOICE_BAND_HZ.lo, VOICE_BAND_HZ.hi, PCM_RATE);
    expect(responseDb(band, 949)).toBeCloseTo(0, 3);
    expect(responseDb(band, VOICE_BAND_HZ.lo)).toBeCloseTo(-3.0103, 3);
    expect(responseDb(band, VOICE_BAND_HZ.hi)).toBeCloseTo(-3.0103, 3);
    expect(responseDb(band, 50)).toBeLessThan(-60);
  });
});

const ACCOMPANIMENT = 1e-3;

interface Section {
  ratioDb: number;
  seconds: number;
  singing?: boolean;
}

/**
 * A scan of uncorrelated vocals and accompaniment at each section's ratio. The peaks are `peakDbfs` before any
 * lift and rise with it, as when the vocal stem makes them.
 */
function scanOf(sections: readonly Section[], peakDbfs = -40, maxDb = VOCAL_RIDE_DEFAULTS.maxDb): RideScan {
  const hops = sections.flatMap(({ ratioDb, seconds, singing = true }) =>
    Array.from({ length: seconds * hopsPerSec }, () => ({
      vocals: ACCOMPANIMENT * 10 ** (ratioDb / 10),
      singing,
    })),
  );
  const steps = Math.floor(maxDb / PEAK_STEP_DB) + 1;
  return {
    mix: Float64Array.from(hops, (h) => h.vocals + ACCOMPANIMENT),
    vocals: Float64Array.from(hops, (h) => h.vocals),
    accompaniment: Float64Array.from(hops, () => ACCOMPANIMENT),
    cross: Float64Array.from(hops, (h) => h.vocals),
    voice: Float64Array.from(hops, (h) => (h.singing ? h.vocals : h.vocals * 1e-4)),
    peaks: Array.from({ length: steps }, (_, s) =>
      new Float64Array(hops.length).fill(10 ** ((peakDbfs + s * PEAK_STEP_DB) / 20)),
    ),
  };
}

/** The gain at `sec` into the scan. */
const at = (gains: Float32Array, sec: number): number =>
  gains[Math.round((sec - LEVELLER_OFFSET_SEC) / LEVELLER_HOP_SEC)] ?? Number.NaN;

describe("rideEnvelope", () => {
  it("lifts a covered voice towards the target, up to the cap, and leaves a clear one alone", () => {
    const gains = rideEnvelope(
      scanOf([
        { ratioDb: 5, seconds: 60 },
        { ratioDb: 0, seconds: 60 },
        { ratioDb: 15, seconds: 60 },
      ]),
      VOCAL_RIDE_DEFAULTS,
    );
    expect(at(gains, 30)).toBeCloseTo(VOCAL_RIDE_DEFAULTS.targetDb - 5, 1);
    expect(at(gains, 90)).toBeCloseTo(VOCAL_RIDE_DEFAULTS.maxDb, 1);
    expect(at(gains, 150)).toBeCloseTo(0, 1);
    expect(Math.max(...gains)).toBeLessThanOrEqual(VOCAL_RIDE_DEFAULTS.maxDb);
  });

  it("follows the cap it is given", () => {
    const gains = rideEnvelope(scanOf([{ ratioDb: 0, seconds: 30 }]), { targetDb: 9, maxDb: 3 });
    expect(at(gains, 15)).toBeCloseTo(3, 2);
    expect(Math.max(...gains)).toBeLessThanOrEqual(3);
  });

  it("never moves faster than its slew limit", () => {
    const sections = Array.from({ length: 6 }, (_, i) => ({ ratioDb: i % 2 === 0 ? 0 : 15, seconds: 12 }));
    const gains = rideEnvelope(scanOf(sections), VOCAL_RIDE_DEFAULTS);
    const step = MAX_SLEW_DB_PER_SEC * LEVELLER_HOP_SEC;
    for (let k = 1; k < gains.length; k++)
      expect(Math.abs((gains[k] ?? 0) - (gains[k - 1] ?? 0))).toBeLessThanOrEqual(step + 1e-6);
  });

  it("holds the lift through a short pause and lets it go in a long one", () => {
    const gains = rideEnvelope(
      scanOf([
        { ratioDb: 3, seconds: 30 },
        { ratioDb: 3, seconds: 2, singing: false },
        { ratioDb: 3, seconds: 30 },
        { ratioDb: 3, seconds: 14, singing: false },
        { ratioDb: 3, seconds: 60 },
      ]),
      VOCAL_RIDE_DEFAULTS,
    );
    expect(at(gains, 31)).toBeCloseTo(6, 1);
    for (let sec = 66; sec < 76; sec++) expect(at(gains, sec)).toBeLessThanOrEqual(1);
    expect(at(gains, 106)).toBeCloseTo(6, 1);
  });

  it("keeps peaks the lift makes under what the build would leave them", () => {
    // Vocals as loud as the rest put the mix at -27.7 LUFS, and a 6 dB lift raises it by 4 dB, so the build
    // plans +7.7 dB and its -2 dBTP ceiling leaves -9.7 dBFS: room for 4.25 dB on the grid over -14 dBFS.
    const gains = rideEnvelope(scanOf([{ ratioDb: 0, seconds: 30 }], -14), VOCAL_RIDE_DEFAULTS);
    expect(Math.max(...gains)).toBeLessThanOrEqual(4.25);
    expect(at(gains, 15)).toBeCloseTo(4.25, 2);
  });

  it("adds no peak where the track already reaches what the build would leave", () => {
    const gains = rideEnvelope(scanOf([{ ratioDb: 0, seconds: 30 }], -6), VOCAL_RIDE_DEFAULTS);
    expect(Math.max(...gains)).toBe(0);
  });

  it("does nothing on silence or a track shorter than a block", () => {
    const silent = scanOf([{ ratioDb: 0, seconds: 10 }]);
    silent.mix.fill(0);
    expect(Math.max(...rideEnvelope(silent, VOCAL_RIDE_DEFAULTS))).toBe(0);
    expect(rideEnvelope(scanOf([{ ratioDb: 0, seconds: 0.2 }]), VOCAL_RIDE_DEFAULTS)).toHaveLength(0);
  });
});

const tone = (hz: number, amplitude: number, seconds: number): Float32Array =>
  Float32Array.from(
    { length: seconds * PCM_RATE },
    (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / PCM_RATE),
  );

describe("RideScanner", () => {
  it("measures a mix that is all vocal stem, and the peak of each lift", () => {
    const voice = tone(1000, 0.25, 1);
    const scanner = new RideScanner(1);
    scanner.push([voice, voice], [voice, voice]);
    const scan = scanner.finish();
    expect(scan.mix).toHaveLength(10);
    const h = 5;
    expect(scan.accompaniment[h]).toBe(0);
    expect(scan.cross[h]).toBeCloseTo(scan.vocals[h] ?? 0, 12);
    // Both channels of a 0.25 sine in the band's middle.
    expect(scan.voice[h]).toBeCloseTo(0.25 ** 2, 4);
    expect(scan.peaks).toHaveLength(5);
    for (const [s, peaks] of scan.peaks.entries())
      expect(peaks[h]).toBeCloseTo(0.25 * 10 ** ((s * PEAK_STEP_DB) / 20), 4);
  });

  it("leaves a low drum out of the voice band", () => {
    const drum = tone(50, 0.5, 1);
    const scanner = new RideScanner(1);
    scanner.push([drum, drum], [drum, drum]);
    expect(scanner.finish().voice[5]).toBeLessThan(1e-7);
  });
});

function audioFile(name: string, pcm: Float32Array): string {
  const file = join(dir, name);
  writeAudio(file, pcm, PCM_RATE, ["-c:a", "pcm_f32le"]);
  return file;
}

async function left(file: string): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  for await (const planes of pcmBlocks(file, 2, PCM_RATE)) parts.push(planes[0] ?? new Float32Array(0));
  return concatFloat32(parts);
}

/** One step of the stage's 24-bit FLAC. */
const STEP_24 = 2 ** -23;

describe("rideFile", () => {
  const seconds = 20;
  const voice = tone(440, 0.05, seconds);
  const rand = lcg(5);
  const band = Float32Array.from({ length: seconds * PCM_RATE }, () => 0.3 * rand());

  it("adds the lifted part of the vocal stem to the mix and writes the gains it used", async () => {
    const vocals = audioFile("vocals.wav", voice);
    const mix = audioFile(
      "mix.wav",
      voice.map((v, i) => v + (band[i] ?? 0)),
    );
    const output = join(dir, "ride.flac");
    const envelope = join(dir, "ride.f32");
    const gains = await rideFile({
      mix,
      vocals,
      output,
      envelope,
      ride: VOCAL_RIDE_DEFAULTS,
      signal: running,
    });
    const written = await readFile(envelope);
    expect(new Float32Array(written.buffer, written.byteOffset, written.byteLength / 4)).toEqual(gains);
    const middle = 10 * PCM_RATE;
    const lift = 10 ** (at(gains, 10) / 20) - 1;
    expect(lift).toBeGreaterThan(0.5);
    const out = await left(output);
    const before = await left(mix);
    const stem = await left(vocals);
    expect(out).toHaveLength(before.length);
    let worst = 0;
    for (let i = middle - 4800; i < middle + 4800; i++)
      worst = Math.max(worst, Math.abs((out[i] ?? 0) - (before[i] ?? 0) - lift * (stem[i] ?? 0)));
    expect(worst).toBeLessThan(1e-4);
  });

  it("gives the mix back where the voice is already clear", async () => {
    const vocals = audioFile(
      "clear-vocals.wav",
      voice.map((v) => v * 10),
    );
    const mix = audioFile(
      "clear-mix.wav",
      voice.map((v, i) => 10 * v + 0.01 * (band[i] ?? 0)),
    );
    const output = join(dir, "clear.flac");
    const gains = await rideFile({
      mix,
      vocals,
      output,
      envelope: join(dir, "clear.f32"),
      ride: VOCAL_RIDE_DEFAULTS,
      signal: running,
    });
    expect(Math.max(...gains)).toBe(0);
    const out = await left(output);
    const before = await left(mix);
    expect(
      out.reduce((worst, x, i) => Math.max(worst, Math.abs(x - (before[i] ?? 0))), 0),
    ).toBeLessThanOrEqual(STEP_24);
  });
});
