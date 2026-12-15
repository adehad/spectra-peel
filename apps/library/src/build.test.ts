import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MODELS } from "@spectra-peel/engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FFMPEG } from "./bins";
import {
  analyseTrack,
  MAX_LIMIT_DB,
  buildKeyFor,
  buildTrack,
  coverFile,
  coversDir,
  encodeWithPeakCheck,
  foldersOverlap,
  levellerKeyPart,
  libraryDir,
  loudnessPlan,
  templatesDir,
  pool,
  precomputeStages,
  pruneStale,
  shapingStage,
  stageFailures,
  stagesPending,
  stamp,
  vorbisTags,
  within,
  type BuildContext,
  type EncodeSettings,
  type Paths,
} from "./build";
import { DuckEnvelope } from "./envelope";
import { decodeMono, encodeOpus, measureLoudness, probe } from "./ffmpeg";
import { LEVELLER_VERSION, LevellerGain } from "./leveller";
import { DEFAULT_STAGES, LEVELLER_DEFAULTS, newManifest, type Manifest, type Track } from "./manifest";
import { modelDirs } from "./models";
import { initialTrack } from "./scan";
import { LOUDNESS_TARGET } from "./targets";
import { pruneStages } from "./stages";
import { halvingStage } from "./testing/stages";
import { removeTemp } from "./testing/temp";

const overridePeak = vi.hoisted(() => ({ dbtp: undefined as number | undefined }));

vi.mock("./ffmpeg", async (importOriginal) => {
  const real = await importOriginal<typeof import("./ffmpeg")>();
  return {
    ...real,
    measureLoudness: async (...args: Parameters<typeof real.measureLoudness>) => {
      const measured = await real.measureLoudness(...args);
      return overridePeak.dbtp !== undefined && args[0].endsWith(".part.opus")
        ? { ...measured, truePeak: overridePeak.dbtp }
        : measured;
    },
  };
});

const base = (): Track => ({
  id: "abc",
  raw: "Dhikr/B/01 One.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 8 },
  tags: {
    title: { value: "Bi Fāṭima", status: "confirmed" },
    titleArabic: { value: "بفاطمة", status: "estimated" },
    collection: { value: "Breezes of the Elect", status: "confirmed" },
    track: { value: 7, status: "source" },
  },
  sourceUrl: "https://soundcloud.com/x",
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

describe("vorbisTags", () => {
  it("maps fields and writes both gain conventions for the output loudness", () => {
    const tags = new Map(vorbisTags(base(), -16));
    expect(tags.get("TITLE")).toBe("Bi Fāṭima");
    expect(tags.get("TITLE_AR")).toBe("بفاطمة");
    expect(tags.get("ALBUM")).toBe("Breezes of the Elect");
    expect(tags.get("TRACKNUMBER")).toBe("7");
    expect(tags.get("SOURCE_URL")).toBe("https://soundcloud.com/x");
    expect(tags.get("R128_TRACK_GAIN")).toBe(String(-7 * 256));
    expect(tags.get("REPLAYGAIN_TRACK_GAIN")).toBe("-2.00 dB");
  });

  it("writes CHANNEL only when the track has one", () => {
    expect(new Map(vorbisTags(base(), -16)).has("CHANNEL")).toBe(false);
    expect(new Map(vorbisTags({ ...base(), channel: "Some Channel" }, -16)).get("CHANNEL")).toBe(
      "Some Channel",
    );
  });
});

describe("loudnessPlan", () => {
  it("uses plain gain when the peak leaves room for it", () => {
    expect(loudnessPlan({ integrated: -20, truePeak: -8 })).toEqual({ gainDb: 4, capped: false });
  });

  it("limits the gain the peak blocks, up to MAX_LIMIT_DB", () => {
    const plan = loudnessPlan({ integrated: -30, truePeak: -13 });
    expect(plan.gainDb).toBeCloseTo(14);
    expect(plan.limitDb).toBeCloseTo(3);
    expect(plan.limitDbfs).toBeCloseTo(-2.5);
    expect(plan.capped).toBe(false);
  });

  it("stops short of the target when the peak needs more than MAX_LIMIT_DB", () => {
    const plan = loudnessPlan({ integrated: -30, truePeak: -6 });
    expect(plan.limitDb).toBeCloseTo(MAX_LIMIT_DB);
    expect(plan.gainDb).toBeCloseTo(4 + MAX_LIMIT_DB);
    expect(plan.capped).toBe(true);
  });

  it("does nothing for silence", () => {
    expect(loudnessPlan({ integrated: -Infinity, truePeak: -Infinity })).toEqual({
      gainDb: 0,
      capped: false,
    });
  });
});

describe("encodeWithPeakCheck", () => {
  it("lowers the limit by the overshoot plus 0.2 dB until the peak fits", async () => {
    const tried: EncodeSettings[] = [];
    const done = await encodeWithPeakCheck({ gainDb: 8, limitDbfs: -2.5 }, (s) => {
      tried.push(s);
      return Promise.resolve({ integrated: -16, truePeak: (s.limitDbfs ?? 0) + 1.7 });
    });
    expect(tried.map((s) => s.limitDbfs)).toEqual([-2.5, expect.closeTo(-2.9, 9)]);
    expect(tried[1]?.gainDb).toBe(8);
    expect(done).toMatchObject({ tries: 2, over: false });
  });

  it("lowers the gain by the overshoot plus 0.1 dB when there is no limiter", async () => {
    const tried: EncodeSettings[] = [];
    const done = await encodeWithPeakCheck({ gainDb: 8 }, (s) => {
      tried.push(s);
      return Promise.resolve({ integrated: -16, truePeak: s.gainDb - 8.8 });
    });
    expect(tried.map((s) => s.gainDb)).toEqual([8, expect.closeTo(7.7, 9)]);
    expect(done).toMatchObject({ tries: 2, over: false });
  });

  it("stops after three tries and reports the overshoot", async () => {
    let calls = 0;
    const done = await encodeWithPeakCheck({ gainDb: 8 }, () => {
      calls++;
      return Promise.resolve({ integrated: -16, truePeak: 0 });
    });
    expect(calls).toBe(3);
    expect(done).toMatchObject({ tries: 3, over: true });
  });

  it("stops retrying and does not flag a non-finite peak", async () => {
    let calls = 0;
    const done = await encodeWithPeakCheck({ gainDb: 8 }, () => {
      calls++;
      return Promise.resolve({ integrated: -16, truePeak: NaN });
    });
    expect(calls).toBe(1);
    expect(done).toMatchObject({ tries: 1, over: false });
  });

  it("accepts silence on the first try", async () => {
    const done = await encodeWithPeakCheck({ gainDb: 0 }, () =>
      Promise.resolve({ integrated: -Infinity, truePeak: -Infinity }),
    );
    expect(done).toMatchObject({ tries: 1, over: false });
  });
});

describe("pool", () => {
  it("runs every item with at most the requested concurrency", async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await pool([1, 2, 3, 4, 5], 2, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      seen.push(n);
      active -= 1;
    });
    expect(seen.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});

const root = mkdtempSync(join(tmpdir(), "library-build-"));
const paths = { raw: join(root, "raw"), out: join(root, "out") };

function tone(relative: string, source: string, extra: readonly string[] = []): void {
  const file = join(paths.raw, relative);
  mkdirSync(join(file, ".."), { recursive: true });
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...extra, file]);
}

/** Quiet and loud sections of 20 s each, long enough for the leveller to settle in every one. */
const LEVEL_SECTIONS = "Dhikr/L/01 Level.wav";

beforeAll(() => {
  tone("Dhikr/B/01 One.mp3", "sine=frequency=500:duration=8", [
    "-af",
    "volume=-26dB",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
  ]);
  tone("Dhikr/W/01 Two.mp3", "sine=frequency=300:duration=3", ["-c:a", "libmp3lame"]);
  const duckTone = "0.05*sin(2*PI*300*t)+if(between(t,3,3.1),0.5*sin(2*PI*1000*t),0)";
  tone("Dhikr/D/01 Duck.wav", `aevalsrc='${duckTone}|${duckTone}':s=48000:d=6`);
  tone("Dhikr/D/02 Mono.wav", `aevalsrc='${duckTone}':s=48000:d=6`);
  tone(LEVEL_SECTIONS, "aevalsrc='if(lt(mod(t,40),20),0.03,0.06)*sin(2*PI*440*t)':s=48000:d=60");
});

afterAll(async () => {
  await removeTemp(root);
});

const noTemplates = { names: [], pcm: [], templates: [], skipped: [] };
const ctx = (manifest: Manifest, p: Paths = paths): BuildContext => ({
  manifest,
  paths: p,
  templates: noTemplates,
});

async function freshTrack(raw: string): Promise<Track> {
  const track = initialTrack(raw, await probe(join(paths.raw, raw)));
  track.tags.track = { value: 1, status: "source" };
  return track;
}

const isolated = (name: string): Paths => ({ raw: paths.raw, out: join(root, name) });
const fileFor = (p: Paths, track: Track): string => join(libraryDir(p), track.result?.output ?? "");

async function rmsDb(file: string, from: number, to: number): Promise<number> {
  const pcm = await decodeMono(file, from, to - from, 48_000);
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return 10 * Math.log10(sum / pcm.length);
}

async function duckTrack(raw = "Dhikr/D/01 Duck.wav"): Promise<Track> {
  const track = await freshTrack(raw);
  track.stages.loudness = false;
  return track;
}

const touch = (path: string, seconds: number): void => utimesSync(path, seconds, seconds);

describe("stamp", () => {
  it("is equal for two paths with the same size and modification time", async () => {
    const dir = join(root, "stamps");
    const a = join(dir, "a.wav");
    const b = join(dir, "moved", "b.wav");
    mkdirSync(dirname(b), { recursive: true });
    writeFileSync(a, "same bytes");
    writeFileSync(b, "same bytes");
    touch(a, 1_000_000);
    touch(b, 1_000_000);
    expect(await stamp(b)).toBe(await stamp(a));
    touch(b, 1_000_001);
    expect(await stamp(b)).not.toBe(await stamp(a));
    expect(await stamp(join(dir, "absent.wav"))).toBe("missing");
  });
});

describe("analyseTrack", () => {
  it("reanalyses only when the input, the template set or the chime stage changed", async () => {
    tone("Dhikr/A/01 Trigger.mp3", "sine=frequency=500:duration=4", ["-c:a", "libmp3lame"]);
    const p = isolated("out-triggers");
    const track = await freshTrack("Dhikr/A/01 Trigger.mp3");
    const templates = { ...noTemplates, names: ["chime"] };
    mkdirSync(templatesDir(p), { recursive: true });
    writeFileSync(join(templatesDir(p), "chime.f32"), new Float32Array(4));
    const first = await analyseTrack(track, p, templates);
    expect(await analyseTrack(track, p, templates)).toBe(first);

    touch(join(paths.raw, track.raw), 1_000_000);
    const afterInput = await analyseTrack(track, p, templates);
    expect(afterInput).not.toBe(first);
    expect(afterInput.inputStamp).not.toBe(first.inputStamp);

    touch(join(templatesDir(p), "chime.f32"), 1_000_000);
    const afterTemplates = await analyseTrack(track, p, templates);
    expect(afterTemplates).not.toBe(afterInput);

    track.stages.chimeTrim = false;
    const afterStage = await analyseTrack(track, p, templates);
    expect(afterStage).not.toBe(afterTemplates);
    expect(afterStage.trimKey).toBe("off");
    expect(await analyseTrack(track, p, templates, true)).not.toBe(afterStage);
  });

  it("rejects an input without audio and keeps the stored analysis", async () => {
    const file = join(paths.raw, "Dhikr/A/Video.mp4");
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=2", file]);
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const p = isolated("out-noaudio");
    const first = await analyseTrack(track, p, noTemplates);
    track.raw = "Dhikr/A/Video.mp4";
    await expect(analyseTrack(track, p, noTemplates)).rejects.toThrow("does not contain any stream");
    expect(track.analysis).toBe(first);
  });

  it("keeps the stored analysis and leaves no temporary files when writing fails", async () => {
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const p = isolated("out-failing");
    const first = await analyseTrack(track, p, noTemplates);
    const fingerprint = join(p.out, first.fingerprint);
    rmSync(fingerprint);
    mkdirSync(fingerprint);
    await expect(analyseTrack(track, p, noTemplates, true)).rejects.toThrow(
      /EPERM|EISDIR|EEXIST|ENOTEMPTY|EACCES/,
    );
    expect(track.analysis).toBe(first);
    expect(readdirSync(join(p.out, "analysis")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("buildTrack", { timeout: 150_000 }, () => {
  it("predicts the key a build records, and a tag edit changes it", async () => {
    const p = isolated("out-key");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    await buildTrack(track, ctx(newManifest([track]), p));
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    const keyCtx = { paths: p, templates: noTemplates };
    expect(await buildKeyFor(track, keyCtx, analysis)).toBe(track.result?.key);
    track.tags.genre = { value: "Qasida", status: "confirmed" };
    expect(await buildKeyFor(track, keyCtx, analysis)).not.toBe(track.result?.key);
  });

  it("rebuilds when only the chime trim changes", async () => {
    const p = isolated("out-chime-trim");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    const trim = { startSec: analysis.trim.startSec + 0.5, endSec: analysis.trim.endSec };
    track.analysis = { ...analysis, trim };
    expect(await buildKeyFor(track, { paths: p, templates: noTemplates }, track.analysis)).not.toBe(
      track.result?.key,
    );
    expect(await buildTrack(track, ctx(m, p))).toBe("built");
    expect(track.result?.trim).toEqual(trim);
  });

  it("keeps a build while the chime trim and the edits apply nothing new", async () => {
    const p = isolated("out-chime-same");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    track.analysis = { ...analysis, trim: { ...analysis.trim } };
    expect(await buildTrack(track, ctx(m, p))).toBe("unchanged");
    track.edits = { inputStamp: analysis.inputStamp, ducks: [], ignored: [] };
    expect(await buildTrack(track, ctx(m, p))).toBe("unchanged");
  });

  it("analyses the input first and reuses the analysis while nothing changes", async () => {
    const p = isolated("out-analysis");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const first = track.analysis;
    expect(first?.inputStamp).toBe(await stamp(join(paths.raw, track.raw)));
    expect(track.result?.trim).toEqual(first?.trim);
    expect(existsSync(join(p.out, first?.fingerprint ?? "missing"))).toBe(true);
    await buildTrack(track, ctx(m, p), true);
    expect(track.analysis).toBe(first);
  });

  it("encodes to the layout path at the loudness target, then skips an unchanged rebuild", async () => {
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    expect(await buildTrack(track, ctx(m))).toBe("built");
    expect(track.result?.output).toBe("Dhikr/B/01 - One.opus");
    const out = join(paths.out, "library", "Dhikr", "B", "01 - One.opus");
    const measured = await measureLoudness(out, { startSec: 0, endSec: 8 });
    expect(measured.integrated).toBeGreaterThan(LOUDNESS_TARGET - 1);
    expect(measured.integrated).toBeLessThan(LOUDNESS_TARGET + 1);
    expect(await buildTrack(track, ctx(m))).toBe("unchanged");
  });

  it("limits a single loud click so a quiet track still reaches the target under the true-peak ceiling", async () => {
    tone("Dhikr/P/01 Peaky.wav", "aevalsrc='0.05*sin(2*PI*500*t)+if(between(t,4,4.0005),0.3,0)':s=48000:d=8");
    const track = await freshTrack("Dhikr/P/01 Peaky.wav");
    expect(await buildTrack(track, ctx(newManifest([track])))).toBe("built");
    expect(track.flags).toContain("limited");
    expect(track.flags).not.toContain("loudness-capped");
    const measured = await measureLoudness(fileFor(paths, track), { startSec: 0, endSec: 8 });
    expect(measured.integrated).toBeGreaterThan(LOUDNESS_TARGET - 1);
    expect(measured.integrated).toBeLessThan(LOUDNESS_TARGET + 1);
    expect(measured.truePeak).toBeLessThanOrEqual(-1);
  });

  it("writes gain tags and the result from the final output measurement", async () => {
    const p = isolated("out-final");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    await buildTrack(track, ctx(newManifest([track]), p));
    const out = fileFor(p, track);
    const measured = await measureLoudness(out, { startSec: 0, endSec: 9 });
    const tags = (await probe(out)).tags;
    expect(tags["r128_track_gain"]).toBe(String(Math.round((-23 - measured.integrated) * 256)));
    expect(track.result?.outputLufs).toBeCloseTo(measured.integrated, 6);
    expect(track.result?.truePeakDbtp ?? 0).toBeLessThanOrEqual(-1);
    expect(track.result?.gainDb).toBeCloseTo(measured.integrated - (track.result?.inputLufs ?? 0), 6);
    expect(track.flags).not.toContain("peak-over");
  });

  it("re-encodes a forced overshoot until the real output peak fits within three tries", async () => {
    tone("Dhikr/P/02 Hot.wav", "aevalsrc='0.05*sin(2*PI*500*t)+if(between(t,4,4.0005),0.3,0)':s=48000:d=8");
    const input = join(paths.raw, "Dhikr/P/02 Hot.wav");
    const out = join(root, "forced.opus");
    const seen: number[] = [];
    const done = await encodeWithPeakCheck({ gainDb: 14 }, async (settings) => {
      await encodeOpus({ input, output: out, trim: { startSec: 0, endSec: 8 }, ...settings });
      const measured = await measureLoudness(out, { startSec: 0, endSec: 9 });
      seen.push(measured.truePeak);
      return measured;
    });
    expect(seen[0] ?? -Infinity).toBeGreaterThan(-1);
    expect(done.tries).toBeGreaterThan(1);
    expect(done.tries).toBeLessThanOrEqual(3);
    expect(done.over).toBe(false);
    expect(done.measured.truePeak).toBeLessThanOrEqual(-1);
  });

  it.each([
    ["plain", false],
    ["ducked", true],
  ])("keeps the output and flags peak-over when a %s build cannot converge", async (name, duck) => {
    const p = isolated(`out-over-${name}`);
    const track = await freshTrack("Dhikr/D/01 Duck.wav");
    if (duck) {
      const analysis = await analyseTrack(track, p, noTemplates);
      track.edits = {
        inputStamp: analysis.inputStamp,
        ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
        ignored: [],
      };
    }
    overridePeak.dbtp = 3;
    try {
      await buildTrack(track, ctx(newManifest([track]), p));
    } finally {
      overridePeak.dbtp = undefined;
    }
    expect(track.flags).toContain("peak-over");
    expect(track.result?.truePeakDbtp).toBe(3);
    expect(existsSync(fileFor(p, track))).toBe(true);
    expect(readdirSync(dirname(fileFor(p, track))).filter((f) => f.endsWith(".part.opus"))).toEqual([]);
  });

  it("clears peak-over on a later build that fits", async () => {
    const p = isolated("out-over-clears");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    overridePeak.dbtp = 3;
    try {
      await buildTrack(track, ctx(m, p));
    } finally {
      overridePeak.dbtp = undefined;
    }
    expect(track.flags).toContain("peak-over");
    await buildTrack(track, ctx(m, p), true);
    expect(track.flags).not.toContain("peak-over");
  });

  it("flags silent input and writes no gain tags or non-finite loudness", async () => {
    tone("Dhikr/S/01 Silent.mp3", "anullsrc=r=44100:cl=stereo", [
      "-t",
      "5",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "96k",
    ]);
    const track = await freshTrack("Dhikr/S/01 Silent.mp3");
    expect(await buildTrack(track, ctx(newManifest([track])))).toBe("built");
    expect(track.flags).toContain("silent");
    expect(track.flags).not.toContain("loudness-capped");
    expect(track.result?.inputLufs).toBeNull();
    const written = (await probe(fileFor(paths, track))).tags;
    expect(written["r128_track_gain"]).toBeUndefined();
    expect(written["replaygain_track_gain"]).toBeUndefined();
    expect(track.result?.gainDb).toBe(0);
  });

  it("rebuilds when the collection cover file changes", async () => {
    tone("Dhikr/C/01 Cov.mp3", "sine=frequency=400:duration=3", ["-c:a", "libmp3lame"]);
    const track = await freshTrack("Dhikr/C/01 Cov.mp3");
    track.tags.collection = { value: "Covered", status: "confirmed" };
    const m = newManifest([track]);
    mkdirSync(coversDir(paths), { recursive: true });
    const cover = join(coversDir(paths), "Covered.jpg");
    const makeCover = (source: string): void => {
      execFileSync(FFMPEG, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `${source}=s=64x64:d=1`,
        "-frames:v",
        "1",
        cover,
      ]);
    };
    makeCover("testsrc");
    expect(await buildTrack(track, ctx(m))).toBe("built");
    expect((await probe(fileFor(paths, track))).hasCover).toBe(true);
    expect(await buildTrack(track, ctx(m))).toBe("unchanged");
    makeCover("testsrc2");
    const later = new Date(Date.now() + 60_000);
    utimesSync(cover, later, later);
    expect(await buildTrack(track, ctx(m))).toBe("built");
  });

  it("never prunes a file that resolves outside the library folder", async () => {
    const outside = join(root, "evil.opus");
    writeFileSync(outside, "keep");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    track.tags.title = { value: "Escape", status: "confirmed" };
    track.result = {
      output: "../../evil.opus",
      key: "old",
      trim: { startSec: 0, endSec: 8 },
      inputLufs: -20,
      gainDb: 0,
      capped: false,
    };
    const m = newManifest([track]);
    expect(await buildTrack(track, ctx(m))).toBe("built");
    await pruneStale(m, paths);
    expect(existsSync(outside)).toBe(true);
  });
});

describe("edits in the build", () => {
  it("ducks an event by 10 dB in its window and leaves the rest alone", async () => {
    const plainOut = isolated("out-plain");
    const duckedOut = isolated("out-ducked");
    const plain = await duckTrack();
    const ducked = await duckTrack();
    const analysis = await analyseTrack(ducked, duckedOut, noTemplates);
    ducked.edits = {
      inputStamp: analysis.inputStamp,
      ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
      ignored: [],
    };
    await buildTrack(plain, ctx(newManifest([plain]), plainOut));
    await buildTrack(ducked, ctx(newManifest([ducked]), duckedOut));
    const a = fileFor(plainOut, plain);
    const b = fileFor(duckedOut, ducked);
    expect((await rmsDb(a, 3, 3.1)) - (await rmsDb(b, 3, 3.1))).toBeCloseTo(10, 0);
    expect(Math.abs((await rmsDb(a, 1, 2)) - (await rmsDb(b, 1, 2)))).toBeLessThan(0.5);
  });

  it("refuses edits made against another input and flags the track", async () => {
    const track = await duckTrack();
    track.edits = {
      inputStamp: "elsewhere.wav:1:1",
      trimStartSec: 1,
      ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
      ignored: [],
    };
    await buildTrack(track, ctx(newManifest([track]), isolated("out-stale")));
    expect(track.flags).toContain("edits-stale");
    expect(track.result?.trim.startSec).toBe(0);
  });

  it("flags edits stale as soon as a changed input is analysed, without building", async () => {
    tone("Dhikr/D/02 Stale.wav", "sine=frequency=500:duration=4");
    const p = isolated("out-stale-analyse");
    const track = await freshTrack("Dhikr/D/02 Stale.wav");
    const analysis = await analyseTrack(track, p, noTemplates);
    track.edits = { inputStamp: analysis.inputStamp, trimStartSec: 1, ducks: [], ignored: [] };
    touch(join(paths.raw, track.raw), 1_000_000);
    await analyseTrack(track, p, noTemplates);
    expect(track.flags).toContain("edits-stale");
    expect(track.result).toBeUndefined();
  });

  it("applies the user's trim and logs a duck outside it", async () => {
    const p = isolated("out-skip");
    const track = await duckTrack();
    const analysis = await analyseTrack(track, p, noTemplates);
    track.edits = {
      inputStamp: analysis.inputStamp,
      trimEndSec: 4,
      ducks: [{ eventId: "late", startSec: 5, endSec: 5.5, gainDb: -6 }],
      ignored: [],
    };
    const lines: string[] = [];
    await buildTrack(track, { ...ctx(newManifest([track]), p), log: (line) => lines.push(line) });
    expect(track.result?.trim).toEqual({ startSec: 0, endSec: 4 });
    expect(track.flags).not.toContain("edits-stale");
    expect(lines).toEqual([`${track.id}: duck late lies outside the trim and was skipped`]);
  });

  it("keys on the analysis it is given, not the one stored on the track", async () => {
    const p = isolated("out-key-analysis");
    const track = await duckTrack();
    await buildTrack(track, ctx(newManifest([track]), p));
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    const keyCtx = { paths: p, templates: noTemplates };
    track.analysis = { ...analysis, inputStamp: "elsewhere.wav:1:1" };
    expect(await buildKeyFor(track, keyCtx, analysis)).toBe(track.result?.key);
    expect(await buildKeyFor(track, keyCtx, track.analysis)).not.toBe(track.result?.key);
  });

  it("keeps the key when an event is ignored or a duck lies outside the trim", async () => {
    const p = isolated("out-ignore");
    const track = await duckTrack();
    const analysis = await analyseTrack(track, p, noTemplates);
    const m = newManifest([track]);
    track.edits = { inputStamp: analysis.inputStamp, trimEndSec: 4, ducks: [], ignored: [] };
    expect(await buildTrack(track, ctx(m, p))).toBe("built");
    track.edits.ignored.push("e1");
    track.edits.ducks.push({ eventId: "late", startSec: 5, endSec: 5.5, gainDb: -6 });
    expect(await buildTrack(track, ctx(m, p))).toBe("unchanged");
  });

  it("keeps a mono source mono when it ducks", async () => {
    const p = isolated("out-mono");
    const track = await duckTrack("Dhikr/D/02 Mono.wav");
    const analysis = await analyseTrack(track, p, noTemplates);
    track.edits = {
      inputStamp: analysis.inputStamp,
      ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
      ignored: [],
    };
    await buildTrack(track, ctx(newManifest([track]), p));
    expect((await probe(fileFor(p, track))).channels).toBe(1);
  });

  it.each([
    ["plain", false],
    ["ducked", true],
  ])("leaves no part file when a %s build fails to write its output", async (name, duck) => {
    const p = isolated(`out-fail-${name}`);
    const track = await duckTrack();
    const m = newManifest([track]);
    const analysis = await analyseTrack(track, p, noTemplates);
    if (duck) {
      track.edits = {
        inputStamp: analysis.inputStamp,
        ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
        ignored: [],
      };
    }
    await buildTrack(track, ctx(m, p));
    const output = fileFor(p, track);
    rmSync(output);
    mkdirSync(join(output, "occupied"), { recursive: true });
    await expect(buildTrack(track, ctx(m, p), true)).rejects.toThrow(/EPERM|EISDIR|EEXIST|ENOTEMPTY|EACCES/);
    expect(readdirSync(dirname(output)).filter((f) => f.endsWith(".part.opus"))).toEqual([]);
  });
});

describe("shapingStage", () => {
  it("is undefined when nothing shapes the audio", () => {
    expect(shapingStage(undefined, undefined, 6)).toBeUndefined();
  });

  it("multiplies the leveller, the duck and the gain", () => {
    const leveller = new LevellerGain(Float32Array.from([6, 6]), 1000);
    const ducks = new DuckEnvelope([{ eventId: "e", startSec: 0, endSec: 1, gainDb: -10 }], 0, 1000);
    const planes = [new Float32Array(4).fill(1)];
    shapingStage(leveller, ducks, 2)?.(planes, 0);
    expect(planes[0]?.[0]).toBeCloseTo(10 ** ((6 - 10 + 2) / 20), 5);
    const plain = [new Float32Array(4).fill(1)];
    shapingStage(leveller, undefined, 2)?.(plain, 0);
    expect(plain[0]?.[0]).toBeCloseTo(10 ** (8 / 20), 5);
  });
});

const levelTrackOf = async (raw = "Dhikr/D/01 Duck.wav"): Promise<Track> => {
  const track = await freshTrack(raw);
  track.stages.leveller = true;
  return track;
};

describe("leveller in the build", () => {
  // Two analyses and two levelled builds of the 60 s input, about 25 s on an idle machine.
  it("evens alternating sections, multiplies with a duck and passes the peak check", async () => {
    const plainOut = isolated("out-level");
    const duckOut = isolated("out-level-duck");
    const plain = await levelTrackOf(LEVEL_SECTIONS);
    const ducked = await levelTrackOf(LEVEL_SECTIONS);
    const analysis = await analyseTrack(ducked, duckOut, noTemplates);
    ducked.edits = {
      inputStamp: analysis.inputStamp,
      ducks: [{ eventId: "manual", startSec: 50, endSec: 51, gainDb: -10 }],
      ignored: [],
    };
    await buildTrack(plain, ctx(newManifest([plain]), plainOut));
    await buildTrack(ducked, ctx(newManifest([ducked]), duckOut));
    const a = fileFor(plainOut, plain);
    const b = fileFor(duckOut, ducked);
    expect(Math.abs((await rmsDb(a, 5, 15)) - (await rmsDb(a, 25, 35)))).toBeLessThan(1);
    const inDuck = (await rmsDb(a, 50.2, 50.8)) - (await rmsDb(b, 50.2, 50.8));
    const outside = (await rmsDb(a, 45, 47)) - (await rmsDb(b, 45, 47));
    expect(inDuck - outside).toBeCloseTo(10, 0);
    expect(plain.flags).not.toContain("peak-over");
    expect(ducked.flags).not.toContain("peak-over");
    expect(plain.stageResults?.leveller?.maxDb).toBeGreaterThan(2);
    expect(plain.stageResults?.leveller?.minDb).toBeLessThan(-1);
  }, 150_000);

  it("reuses the envelope, and drops its result when the leveller is turned off", async () => {
    const p = isolated("out-level-cache");
    const track = await levelTrackOf();
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const first = track.stageResults?.leveller;
    expect(existsSync(join(p.out, first?.envelope ?? "missing"))).toBe(true);
    expect(first?.buildKey).toBe(track.result?.key);
    await buildTrack(track, ctx(m, p), true);
    expect(track.stageResults?.leveller).toEqual(first);
    track.stages.leveller = false;
    expect(await buildTrack(track, ctx(m, p))).toBe("built");
    expect(track.stageResults).toBeUndefined();
  });

  it("keys on the leveller's version and parameters only while it is on", async () => {
    const track = await levelTrackOf();
    const analysis = await analyseTrack(track, isolated("out-level-part"), noTemplates);
    const keyCtx = { paths, templates: noTemplates, unavailable: new Set<never>() };
    expect(levellerKeyPart(track, analysis, keyCtx)).toEqual({
      version: LEVELLER_VERSION,
      ...LEVELLER_DEFAULTS,
    });
    track.stages.leveller = false;
    expect(levellerKeyPart(track, analysis, keyCtx)).toBeUndefined();
  });

  it("keeps the envelope the output was built with when a later build fails", async () => {
    const p = isolated("out-level-fail");
    const track = await levelTrackOf();
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const built = track.stageResults?.leveller;
    const output = fileFor(p, track);
    rmSync(output);
    mkdirSync(join(output, "occupied"), { recursive: true });
    track.stageParams = { leveller: { ...LEVELLER_DEFAULTS, rangeDb: 3 } };
    await expect(buildTrack(track, ctx(m, p))).rejects.toThrow(/EPERM|EISDIR|EEXIST|ENOTEMPTY|EACCES/);
    expect(track.stageResults?.leveller).toBe(built);
    expect(readdirSync(join(p.out, "stages", track.id))).toHaveLength(2);
    await pruneStages(m, p.out);
    expect(readdirSync(join(p.out, "stages", track.id))).toEqual([`leveller-${built?.key.slice(0, 12)}.f32`]);
  });

  it("predicts a levelled build's key, so build state reads it as built", async () => {
    const p = isolated("out-level-key");
    const track = await levelTrackOf();
    await buildTrack(track, ctx(newManifest([track]), p));
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    const keyCtx = { paths: p, templates: noTemplates };
    expect(await buildKeyFor(track, keyCtx, analysis)).toBe(track.result?.key);
    track.stageParams = { leveller: { ...LEVELLER_DEFAULTS, rangeDb: 9 } };
    expect(await buildKeyFor(track, keyCtx, analysis)).not.toBe(track.result?.key);
  });

  it("keeps a mono source mono when it levels", async () => {
    const p = isolated("out-level-mono");
    const track = await levelTrackOf("Dhikr/D/02 Mono.wav");
    await buildTrack(track, ctx(newManifest([track]), p));
    expect(track.stageResults?.leveller).toBeDefined();
    expect((await probe(fileFor(p, track))).channels).toBe(1);
  });
});

describe("audio stages in the build", () => {
  it("builds from the effective input and rebuilds when a stage turns on", async () => {
    const plainOut = isolated("out-stage-plain");
    const stagedOut = isolated("out-stage-on");
    const plain = await duckTrack();
    const staged = await duckTrack();
    staged.stages.denoise = true;
    const { stage } = halvingStage();
    await buildTrack(plain, { ...ctx(newManifest([plain]), plainOut), stages: [stage] });
    const m = newManifest([staged]);
    await buildTrack(staged, { ...ctx(m, stagedOut), stages: [stage] });
    expect(
      (await rmsDb(fileFor(plainOut, plain), 1, 2.5)) - (await rmsDb(fileFor(stagedOut, staged), 1, 2.5)),
    ).toBeCloseTo(6, 0);
    expect(plain.result?.key).not.toBe(staged.result?.key);
    expect(await buildTrack(staged, { ...ctx(m, stagedOut), stages: [stage] })).toBe("unchanged");
  });

  it("keeps a mono source mono when it builds from a stereo stage output", async () => {
    const p = isolated("out-stage-mono");
    const track = await duckTrack("Dhikr/D/02 Mono.wav");
    track.stages.denoise = true;
    await buildTrack(track, { ...ctx(newManifest([track]), p), stages: [halvingStage().stage] });
    expect(track.stageResults?.denoise?.file).toMatch(/\.flac$/);
    expect((await probe(fileFor(p, track))).channels).toBe(1);
  });

  it("finishes the build without model stages where the runtime is missing", async () => {
    const p = isolated("out-stage-unavailable");
    const track = await duckTrack();
    track.stages.denoise = true;
    const { stage } = halvingStage(false, { models: ["dfn3-stream"] });
    const outcome = await buildTrack(track, {
      ...ctx(newManifest([track]), p),
      stages: [stage],
      ort: () => Promise.resolve(null),
    });
    expect(outcome).toBe("built");
    expect(track.flags).toContain("stages-unavailable");
    expect(
      await buildTrack(track, {
        ...ctx(newManifest([track]), p),
        stages: [stage],
        ort: () => Promise.resolve(null),
      }),
    ).toBe("unchanged");
  });

  it("builds without a stage whose model is missing, records no failure, and runs it once the model is added", async () => {
    const p = isolated("out-stage-no-model");
    const track = await duckTrack();
    track.stages.denoise = true;
    const lines: string[] = [];
    const { stage, runs } = halvingStage(false, { models: ["htdemucs-stems"] });
    const staged = {
      ...ctx(newManifest([track]), p),
      stages: [stage],
      log: (line: string) => lines.push(line),
    };
    expect(await buildTrack(track, staged)).toBe("built");
    expect(track.stageResults).toBeUndefined();
    expect(track.flags).toContain("stages-unavailable");
    expect(stageFailures(track, staged)).toEqual([]);
    expect(lines).toContain(
      `${track.id}: denoise is skipped: htdemucs-stems is not hosted. Run: library models add htdemucs-stems <file>`,
    );
    const raw = await rmsDb(fileFor(p, track), 1, 2.5);
    expect(await buildTrack(track, staged)).toBe("unchanged");
    expect(await buildKeyFor(track, staged, await analyseTrack(track, p, noTemplates))).toBe(
      track.result?.key,
    );

    // Only the file's presence is checked before the stage runs, and this stage never loads it.
    const { cache } = modelDirs(p.out);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${MODELS["htdemucs-stems"].sha256}.onnx`), "");
    expect(await buildKeyFor(track, staged, await analyseTrack(track, p, noTemplates))).not.toBe(
      track.result?.key,
    );
    expect(await buildTrack(track, staged)).toBe("built");
    expect(runs()).toBe(1);
    expect(track.flags).not.toContain("stages-unavailable");
    expect(track.stageResults?.denoise?.file).toMatch(/\.flac$/);
    expect(raw - (await rmsDb(fileFor(p, track), 1, 2.5))).toBeCloseTo(6, 0);
  });

  it("builds from a failed stage's output once `stages run --force` reruns it", async () => {
    const p = isolated("out-stage-recover");
    const track = await duckTrack();
    track.stages.denoise = true;
    const { stage, setFailing } = halvingStage(true);
    const staged = { ...ctx(newManifest([track]), p), stages: [stage] };
    expect(await buildTrack(track, staged)).toBe("built");
    expect(track.flags).toContain("stage-failed");
    expect(await buildTrack(track, staged)).toBe("unchanged");
    const raw = await rmsDb(fileFor(p, track), 1, 2.5);
    setFailing(false);
    await precomputeStages(track, staged, true);
    expect(track.stageResults?.denoise?.error).toBeUndefined();
    expect(await buildTrack(track, staged)).toBe("built");
    expect(track.flags).not.toContain("stage-failed");
    expect(raw - (await rmsDb(fileFor(p, track), 1, 2.5))).toBeCloseTo(6, 0);
    expect(await buildTrack(track, staged)).toBe("unchanged");
  });

  it("names a stage that failed under the current settings, and none once it is off", async () => {
    const p = isolated("out-stage-failures");
    const track = await duckTrack();
    track.stages.denoise = true;
    const { stage } = halvingStage(true);
    const staged = { ...ctx(newManifest([track]), p), stages: [stage] };
    await buildTrack(track, staged);
    expect(stageFailures(track, staged)).toEqual(["denoise failed: halving failed"]);
    track.stageParams = { denoise: { limitDb: 6 } };
    expect(stageFailures(track, staged)).toEqual([]);
    track.stages.denoise = false;
    expect(stageFailures(track, staged)).toEqual([]);
  });

  it("has stages pending only while an enabled stage has no cached output", async () => {
    const p = isolated("out-stage-pending");
    const track = await duckTrack();
    const { stage, runs } = halvingStage();
    const staged = { ...ctx(newManifest([track]), p), stages: [stage] };
    expect(await stagesPending(track, staged)).toBe(false);
    track.stages.denoise = true;
    expect(await stagesPending(track, staged)).toBe(true);
    await precomputeStages(track, staged, false);
    expect(await stagesPending(track, staged)).toBe(false);
    track.stageParams = { denoise: { limitDb: 6 } };
    expect(await stagesPending(track, staged)).toBe(true);
    expect(runs()).toBe(1);
  });

  it("predicts a staged build's key, so build state reads it as built", async () => {
    const p = isolated("out-stage-key");
    const track = await duckTrack();
    track.stages.denoise = true;
    const { stage } = halvingStage();
    const staged = { ...ctx(newManifest([track]), p), stages: [stage] };
    await buildTrack(track, staged);
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("build left no analysis");
    expect(await buildKeyFor(track, staged, analysis)).toBe(track.result?.key);
  });
});

describe("pruneStale", () => {
  it("keeps the output after a case-only title change", async () => {
    const p = isolated("out-case");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    track.tags.title = { value: "Foo", status: "confirmed" };
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    track.tags.title = { value: "foo", status: "confirmed" };
    expect(await buildTrack(track, ctx(m, p))).toBe("built");
    await pruneStale(m, p);
    expect(existsSync(fileFor(p, track))).toBe(true);
  });

  it("never lets another track take a retitled track's old path", async () => {
    const p = isolated("out-retitle");
    const a = await freshTrack("Dhikr/B/01 One.mp3");
    const b = await freshTrack("Dhikr/W/01 Two.mp3");
    for (const t of [a, b]) delete t.tags.collection;
    a.tags.title = { value: "Alpha", status: "confirmed" };
    b.tags.title = { value: "Beta", status: "confirmed" };
    const m = newManifest([a, b]);
    await buildTrack(a, ctx(m, p));
    await buildTrack(b, ctx(m, p));
    a.tags.title = { value: "Beta", status: "confirmed" };
    b.tags.title = { value: "Alpha", status: "confirmed" };
    await buildTrack(a, ctx(m, p));
    await buildTrack(b, ctx(m, p));
    expect(a.result?.output).toBe("Dhikr/Singles/Beta (2).opus");
    expect(b.result?.output).toBe("Dhikr/Singles/Alpha (2).opus");
    expect((await pruneStale(m, p)).toSorted()).toEqual([
      "Dhikr/Singles/Alpha.opus",
      "Dhikr/Singles/Beta.opus",
    ]);
  });

  it("removes a dropped track's output and keeps the others", async () => {
    const p = isolated("out-drop");
    const a = await freshTrack("Dhikr/B/01 One.mp3");
    const b = await freshTrack("Dhikr/W/01 Two.mp3");
    for (const t of [a, b]) delete t.tags.collection;
    a.tags.title = { value: "Alpha", status: "confirmed" };
    b.tags.title = { value: "Beta", status: "confirmed" };
    const m = newManifest([a, b]);
    await buildTrack(a, ctx(m, p));
    await buildTrack(b, ctx(m, p));
    a.excluded = true;
    expect(await pruneStale(m, p)).toEqual(["Dhikr/Singles/Alpha.opus"]);
    expect(existsSync(fileFor(p, b))).toBe(true);
  });

  it("removes an orphan .opus and leaves other files alone", async () => {
    const p = isolated("out-orphan");
    const dir = join(libraryDir(p), "Dhikr", "Gone");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Orphan.opus"), "x");
    writeFileSync(join(dir, "notes.txt"), "keep");
    mkdirSync(join(dir, "Folder.opus"));
    writeFileSync(join(dir, "Folder.opus", "Inner.txt"), "keep");
    expect(await pruneStale(newManifest(), p)).toEqual(["Dhikr/Gone/Orphan.opus"]);
    expect(existsSync(join(dir, "Orphan.opus"))).toBe(false);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    expect(existsSync(join(dir, "Folder.opus", "Inner.txt"))).toBe(true);
  });
});

describe("pruneStale folders", () => {
  it("removes folders emptied by pruning and keeps the rest", async () => {
    const p = isolated("out-folders");
    const lib = libraryDir(p);
    mkdirSync(join(lib, "Old Collection", "Sub"), { recursive: true });
    writeFileSync(join(lib, "Old Collection", "Sub", "x.opus"), "x");
    mkdirSync(join(lib, "Notes"), { recursive: true });
    writeFileSync(join(lib, "Notes", "a.opus"), "x");
    writeFileSync(join(lib, "Notes", "readme.txt"), "keep");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    expect(await pruneStale(m, p)).toEqual([
      "Old Collection/Sub/x.opus",
      "Notes/a.opus",
      "Old Collection/Sub/",
      "Old Collection/",
    ]);
    expect(existsSync(join(lib, "Old Collection"))).toBe(false);
    expect(existsSync(fileFor(p, track))).toBe(true);
    expect(existsSync(join(lib, "Notes", "readme.txt"))).toBe(true);
    expect(existsSync(lib)).toBe(true);
  });
});

describe("foldersOverlap", () => {
  const a = join(root, "Raw");

  it("is true for the same folder, either nesting and different case", () => {
    expect(foldersOverlap(a, a)).toBe(true);
    expect(foldersOverlap(a, join(a, "out"))).toBe(true);
    expect(foldersOverlap(join(a, "out"), a)).toBe(true);
    expect(foldersOverlap(a, join(root, "RAW", "Out"))).toBe(true);
  });

  it("is false for siblings that share a name prefix", () => {
    expect(foldersOverlap(a, join(root, "Raw-out"))).toBe(false);
  });
});

describe("within", () => {
  const dir = join(root, "Raw");

  it("is true only strictly inside the folder", () => {
    expect(within(dir, join(dir, "a", "b.mp3"))).toBe(true);
    expect(within(dir, dir)).toBe(false);
    expect(within(dir, join(dir, "..", "x.mp3"))).toBe(false);
    expect(within(dir, join(root, "Raw-out", "x.mp3"))).toBe(false);
  });
});

const coverPaths: Paths = { raw: join(root, "cover-raw"), out: join(root, "cover-out") };

const withCover = (cover?: string): Track => ({
  ...base(),
  tags: {
    collection: { value: "Shared", status: "confirmed" },
    ...(cover === undefined ? {} : { cover: { value: cover, status: "confirmed" } }),
  },
});

describe("coverFile", () => {
  it("takes the tag, then the collection's cover, then the input, all inside the two folders", async () => {
    const tagged = join(coverPaths.out, "mine.jpg");
    const shared = join(coversDir(coverPaths), "Shared.jpg");
    mkdirSync(coversDir(coverPaths), { recursive: true });
    writeFileSync(tagged, "x");
    expect(await coverFile(withCover(tagged), coverPaths)).toBe(tagged);
    expect(await coverFile(withCover(join(coverPaths.out, "gone.jpg")), coverPaths)).toBe(
      join(coverPaths.raw, base().raw),
    );
    writeFileSync(shared, "x");
    expect(await coverFile(withCover(), coverPaths)).toBe(shared);
  });

  it("gives undefined for a tag outside both folders, existing or not, without falling back", async () => {
    const outside = join(root, "elsewhere.jpg");
    writeFileSync(outside, "x");
    expect(await coverFile(withCover(outside), coverPaths)).toBeUndefined();
    expect(await coverFile(withCover(String.raw`\\server\share\cover.jpg`), coverPaths)).toBeUndefined();
  });
});
