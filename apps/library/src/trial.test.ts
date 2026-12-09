import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG, FFPROBE } from "./bins";
import { probe } from "./ffmpeg";
import { DEFAULT_STAGES, type Track } from "./manifest";
import { removeTemp } from "./testing/temp";
import { exportTrial, parseAt, widestSpread } from "./trial";

const root = mkdtempSync(join(tmpdir(), "library-trial-"));
afterAll(() => removeTemp(root));

const paths = { raw: join(root, "raw"), out: join(root, "out") };

function level(t: number): number {
  if (t < 150 || t >= 240) return -20;
  return Math.floor((t - 150) / 5) % 2 === 0 ? -30 : -15;
}

const track = (id: string): Track => ({
  id,
  raw: "Dhikr/T.wav",
  category: "Dhikr",
  info: { codec: "pcm_s16le", sampleRate: 48_000, channels: 1, bitRate: 0, durationSec: 200 },
  tags: { title: { value: "T", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

describe("widestSpread", () => {
  it("starts the excerpt where short-term loudness swings most", () => {
    const hopSec = 0.1;
    const blockSec = 3;
    const count = Math.round((300 - blockSec) / hopSec) + 1;
    const energies = Float64Array.from({ length: count }, (_, k) => 10 ** ((level(k * hopSec) + 0.691) / 10));
    const start = widestSpread({ hopSec, blockSec, energies, peaksDb: new Float64Array(count) }, 300);
    expect(start).toBeGreaterThanOrEqual(148);
    expect(start).toBeLessThanOrEqual(152);
  });

  it("starts at zero when the track is shorter than an excerpt", () => {
    expect(
      widestSpread(
        { hopSec: 0.1, blockSec: 3, energies: new Float64Array(10), peaksDb: new Float64Array(10) },
        60,
      ),
    ).toBe(0);
  });
});

describe("parseAt", () => {
  it("reads id=seconds pairs", () => {
    expect(parseAt("a=12, b=30.5")).toEqual(
      new Map([
        ["a", 12],
        ["b", 30.5],
      ]),
    );
    expect(parseAt(undefined)).toEqual(new Map());
    expect(() => parseAt("a")).toThrow("--at takes id=seconds pairs");
  });
});

// Each test scans inputs of up to 300 s, several times, and cuts excerpts of TRIAL_EXCERPT_SEC, which sets
// how long the inputs must be: up to 20 s per test on an idle machine.
describe("exportTrial", { timeout: 150_000 }, () => {
  beforeAll(() => {
    mkdirSync(join(paths.raw, "Dhikr"), { recursive: true });
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='if(between(t,60,150),if(lt(mod(t,10),5),0.02,0.2),0.05)*sin(2*PI*300*t)':s=48000:d=200",
      join(paths.raw, "Dhikr/T.wav"),
    ]);
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='if(lt(t,60),if(lt(mod(t,10),5),0.005,0.4),if(between(t,200,260),if(lt(mod(t,10),5),0.02,0.2),0.05))*sin(2*PI*300*t)':s=48000:d=300",
      join(paths.raw, "Dhikr/Head.wav"),
    ]);
  });

  it("cuts a 90 s excerpt at the widest spread, or where --at says", async () => {
    const [entry] = await exportTrial([track("t1")], paths, new Map());
    expect(entry?.startSec).toBeGreaterThanOrEqual(55);
    expect(entry?.startSec).toBeLessThanOrEqual(65);
    expect((await probe(entry?.file ?? "")).durationSec).toBeCloseTo(90, 0);
    const [again] = await exportTrial([track("t1")], paths, new Map([["t1", 10]]));
    expect(again?.startSec).toBe(10);
    expect(existsSync(join(paths.out, "trials/split/t1.flac"))).toBe(true);
  });

  it("searches only inside the effective trim, skipping a louder swing in the trimmed-off head", async () => {
    const headed: Track = {
      ...track("t6"),
      raw: "Dhikr/Head.wav",
      info: { codec: "pcm_s16le", sampleRate: 48_000, channels: 1, bitRate: 0, durationSec: 300 },
      analysis: {
        inputStamp: "",
        trimKey: "",
        trim: { startSec: 90, endSec: 300 },
        integratedLufs: null,
        truePeakDbtp: null,
        events: [],
        fingerprint: "",
      },
    };
    const [entry] = await exportTrial([headed], paths, new Map());
    expect(entry?.startSec).toBeGreaterThanOrEqual(165);
    expect(entry?.startSec).toBeLessThanOrEqual(210);
    expect((await probe(entry?.file ?? "")).durationSec).toBeCloseTo(90, 0);

    const [edited] = await exportTrial(
      [{ ...headed, edits: { inputStamp: "", trimEndSec: 150, ducks: [], ignored: [] } }],
      paths,
      new Map(),
    );
    expect(edited?.startSec).toBe(90);
    expect((await probe(edited?.file ?? "")).durationSec).toBeCloseTo(60, 0);

    const [stale] = await exportTrial(
      [{ ...headed, edits: { inputStamp: "before", trimEndSec: 150, ducks: [], ignored: [] } }],
      paths,
      new Map(),
    );
    expect(stale?.startSec).toBe(entry?.startSec);

    const [raw] = await exportTrial([headed], paths, new Map([["t6", 10]]));
    expect(raw?.startSec).toBe(10);
  });

  it("writes 24-bit stereo FLAC at 48 kHz, which a browser decoder accepts", async () => {
    const [entry] = await exportTrial([track("t2")], paths, new Map([["t2", 0]]));
    const stream = execFileSync(FFPROBE, [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=codec_name,sample_rate,channels,bits_per_raw_sample",
      "-of",
      "default=noprint_wrappers=1",
      entry?.file ?? "",
    ]).toString();
    expect(stream).toContain("codec_name=flac");
    expect(stream).toContain("sample_rate=48000");
    expect(stream).toContain("channels=2");
    expect(stream).toContain("bits_per_raw_sample=24");
  });

  it("refuses an id that would write outside the trial folder", async () => {
    await expect(exportTrial([track("../t3")], paths, new Map())).rejects.toThrow("outside");
    expect(existsSync(join(paths.out, "trials/t3.flac"))).toBe(false);
  });

  it("refuses --at for a track not being exported or past the track's end", async () => {
    await expect(exportTrial([track("t4")], paths, new Map([["t5", 10]]))).rejects.toThrow("t5");
    await expect(exportTrial([track("t4")], paths, new Map([["t4", 200]]))).rejects.toThrow("200");
  });
});
