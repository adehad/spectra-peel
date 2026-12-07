import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import {
  LOUDNESS_TARGET,
  analyseTrack,
  MAX_LIMIT_DB,
  buildTrack,
  coversDir,
  foldersOverlap,
  libraryDir,
  loudnessPlan,
  templatesDir,
  pool,
  pruneStale,
  vorbisTags,
  type BuildContext,
  type Paths,
} from "./build";
import { measureLoudness, probe } from "./ffmpeg";
import { DEFAULT_STAGES, newManifest, type Manifest, type Track } from "./manifest";
import { initialTrack } from "./scan";
import { removeTemp } from "./testing/temp";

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

const touch = (path: string, seconds: number): void => utimesSync(path, seconds, seconds);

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
  it("analyses the input first and reuses the analysis while nothing changes", async () => {
    const p = isolated("out-analysis");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    const m = newManifest([track]);
    await buildTrack(track, ctx(m, p));
    const first = track.analysis;
    expect(first?.inputStamp).toContain("01 One.mp3");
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
