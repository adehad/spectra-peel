import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserializePeaks } from "@spectra-peel/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import { analyseInput, fingerprintFile, peaksFile, type AnalyseRequest } from "./analyse";
import { BANDS } from "./chime";
import { readFingerprint } from "./fingerprint";
import { writeAudio } from "./testing/audio";
import { removeTemp } from "./testing/temp";

const RATE = 48_000;
const SECONDS = 30;
const dir = mkdtempSync(join(tmpdir(), "library-analyse-"));
const input = join(dir, "events.wav");

/**
 * A quiet 500 Hz tone with clicks near the head, middle and tail, a merged double click, a burst and a
 * sustained passage. The burst and the passage are clicks every 25 ms, so every 50 ms window in them is loud
 * while the integrated loudness of this short file stays near the tone's.
 */
function synth(): Float32Array {
  const pcm = Float32Array.from(
    { length: SECONDS * RATE },
    (_, i) => 0.1 * Math.sin((2 * Math.PI * 500 * i) / RATE),
  );
  const click = (sec: number): void => {
    pcm[Math.round(sec * RATE)] = 0.9;
  };
  const loud = (from: number, to: number): void => {
    for (let sec = from + 0.01; sec < to; sec += 0.025) click(sec);
  };
  click(3.02);
  loud(13.5, 16.02);
  click(16.52);
  loud(17, 17.52);
  click(18.02);
  click(18.12);
  click(28.52);
  return pcm;
}

beforeAll(() => {
  writeAudio(input, synth(), RATE);
});

afterAll(async () => {
  await removeTemp(dir);
});

const request = (inputStamp: string): AnalyseRequest => ({
  id: "t1",
  input,
  inputStamp,
  durationSec: SECONDS,
  trim: { startSec: 0, endSec: SECONDS },
  trimKey: "none",
  outDir: dir,
  targetLufs: -16,
  ceilingDbtp: -2,
});

describe("analyseInput", () => {
  it("finds every loud event with its position and kind, and keeps ids across reruns", async () => {
    const first = await analyseInput(request("events.wav:1:1"));
    expect(first.events.map((e) => [e.position, e.kind])).toEqual([
      ["head", "click"],
      ["middle", "sustained"],
      ["middle", "click"],
      ["middle", "burst"],
      ["middle", "click"],
      ["tail", "click"],
    ]);
    const expected = [
      [3, 3.05],
      [13.5, 16.05],
      [16.5, 16.55],
      [17, 17.55],
      [18, 18.15],
      [28.5, 28.55],
    ];
    for (const [i, [start, end]] of expected.entries()) {
      expect(first.events[i]?.startSec).toBeCloseTo(start ?? 0, 2);
      expect(first.events[i]?.endSec).toBeCloseTo(end ?? 0, 2);
    }
    expect(first.integratedLufs).not.toBeNull();
    const second = await analyseInput(request("events.wav:1:1"));
    expect(second.events.map((e) => e.id)).toEqual(first.events.map((e) => e.id));
  });

  it("writes a half-second fingerprint of the region and waveform peaks of the whole input", async () => {
    const analysis = await analyseInput(request("events.wav:1:1"));
    const fp = await readFingerprint(join(dir, analysis.fingerprint));
    expect(fp.length / BANDS).toBe(SECONDS * 2);
    const peaks = deserializePeaks(new Uint8Array(await readFile(join(dir, peaksFile("t1")))).buffer);
    expect(peaks.totalSamples).toBe(SECONDS * RATE);
  });
});

describe("analyseInput regions and failures", () => {
  it("covers only a trim that starts mid-chunk, with event times on the input timeline", async () => {
    const analysis = await analyseInput({
      ...request("events.wav:2:2"),
      id: "t2",
      trim: { startSec: 3.25, endSec: 28.25 },
    });
    expect(analysis.events.map((e) => [e.position, e.kind])).toEqual([
      ["middle", "sustained"],
      ["middle", "click"],
      ["middle", "burst"],
      ["middle", "click"],
    ]);
    for (const [i, start] of [13.5, 16.5, 17, 18].entries()) {
      expect(analysis.events[i]?.startSec).toBeCloseTo(start, 2);
    }
    const fp = await readFingerprint(join(dir, analysis.fingerprint));
    expect(fp.length / BANDS).toBe(25 * 2);
  });

  it("reports silence as no loudness and no events, and still writes the files", async () => {
    const silent = join(dir, "silent.wav");
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo",
      "-t",
      "10",
      silent,
    ]);
    const analysis = await analyseInput({
      ...request("silent.wav:1:1"),
      id: "t3",
      input: silent,
      durationSec: 10,
      trim: { startSec: 0, endSec: 10 },
    });
    expect(analysis.integratedLufs).toBeNull();
    expect(analysis.events).toEqual([]);
    expect(existsSync(join(dir, fingerprintFile("t3")))).toBe(true);
    expect(existsSync(join(dir, peaksFile("t3")))).toBe(true);
  });

  it("rejects an input without audio", async () => {
    const video = join(dir, "video.mp4");
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=2", video]);
    await expect(
      analyseInput({
        ...request("video.mp4:1:1"),
        id: "t4",
        input: video,
        durationSec: 2,
        trim: { startSec: 0, endSec: 2 },
      }),
    ).rejects.toThrow("does not contain any stream");
  });

  it("leaves no temporary files when a write fails", async () => {
    mkdirSync(join(dir, fingerprintFile("t5")), { recursive: true });
    await expect(analyseInput({ ...request("events.wav:1:1"), id: "t5" })).rejects.toThrow(
      /EPERM|EISDIR|EEXIST|ENOTEMPTY|EACCES/,
    );
    expect(readdirSync(join(dir, "analysis")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
