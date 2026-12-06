import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import {
  LOUDNESS_TARGET,
  MAX_LIMIT_DB,
  buildTrack,
  coversDir,
  foldersOverlap,
  libraryDir,
  loudnessPlan,
  pool,
  pruneStale,
  trackOutputPath,
  vorbisTags,
  type Paths,
} from "./build";
import { measureLoudness, probe } from "./ffmpeg";
import { DEFAULT_STAGES, type Manifest, type Track } from "./manifest";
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

describe("trackOutputPath", () => {
  it("puts the suffix before the extension in a collection", () => {
    expect(trackOutputPath({ ...base(), outputSuffix: 2 })).toMatch(/\/07 - Bi F.+ \(2\)\.opus$/);
  });

  it("puts the suffix before the extension in Singles", () => {
    const t = base();
    delete t.tags.collection;
    delete t.tags.track;
    t.tags.performer = { value: "Al-Maqasid", status: "source" };
    expect(trackOutputPath({ ...t, outputSuffix: 2 })).toMatch(/\/Singles\/.+ - Al-Maqasid \(2\)\.opus$/);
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

beforeAll(() => {
  mkdirSync(join(paths.raw, "Dhikr", "B"), { recursive: true });
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500:duration=8",
    "-af",
    "volume=-26dB",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
    join(paths.raw, "Dhikr", "B", "01 One.mp3"),
  ]);
});

const noTemplates = { names: [], pcm: [], templates: [], skipped: [] };

async function freshTrack(raw: string): Promise<Track> {
  const track = initialTrack(raw, await probe(join(paths.raw, raw)));
  track.tags.track = { value: 1, status: "source" };
  return track;
}

afterAll(async () => {
  await removeTemp(root);
});

describe("buildTrack", { timeout: 150_000 }, () => {
  it("encodes to the layout path at the loudness target, then skips an unchanged rebuild", async () => {
    const rawFile = join(paths.raw, "Dhikr", "B", "01 One.mp3");
    const track = initialTrack("Dhikr/B/01 One.mp3", await probe(rawFile));
    track.tags.track = { value: 1, status: "source" };
    const templates = { names: [], pcm: [], templates: [], skipped: [] };
    expect(await buildTrack(track, paths, templates)).toBe("built");
    expect(track.result?.output).toBe("Dhikr/B/01 - One.opus");
    const out = join(paths.out, "library", "Dhikr", "B", "01 - One.opus");
    const measured = await measureLoudness(out, { startSec: 0, endSec: 8 });
    expect(measured.integrated).toBeGreaterThan(LOUDNESS_TARGET - 1);
    expect(measured.integrated).toBeLessThan(LOUDNESS_TARGET + 1);
    expect(await buildTrack(track, paths, templates)).toBe("unchanged");
  });

  it("limits a single loud click so a quiet track still reaches the target under the true-peak ceiling", async () => {
    mkdirSync(join(paths.raw, "Dhikr", "P"), { recursive: true });
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='0.05*sin(2*PI*500*t)+if(between(t,4,4.0005),0.3,0)':s=48000:d=8",
      join(paths.raw, "Dhikr", "P", "01 Peaky.wav"),
    ]);
    const track = await freshTrack("Dhikr/P/01 Peaky.wav");
    expect(await buildTrack(track, paths, noTemplates)).toBe("built");
    expect(track.flags).toContain("limited");
    expect(track.flags).not.toContain("loudness-capped");
    const out = join(paths.out, "library", track.result?.output ?? "");
    const measured = await measureLoudness(out, { startSec: 0, endSec: 8 });
    expect(measured.integrated).toBeGreaterThan(LOUDNESS_TARGET - 1);
    expect(measured.integrated).toBeLessThan(LOUDNESS_TARGET + 1);
    expect(measured.truePeak).toBeLessThanOrEqual(-1);
  });

  it("flags silent input and writes no gain tags or non-finite loudness", async () => {
    mkdirSync(join(paths.raw, "Dhikr", "S"), { recursive: true });
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=stereo",
      "-t",
      "5",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "96k",
      join(paths.raw, "Dhikr", "S", "01 Silent.mp3"),
    ]);
    const track = await freshTrack("Dhikr/S/01 Silent.mp3");
    expect(await buildTrack(track, paths, noTemplates)).toBe("built");
    expect(track.flags).toContain("silent");
    expect(track.flags).not.toContain("loudness-capped");
    expect(track.result?.inputLufs).toBeNull();
    const written = (await probe(join(paths.out, "library", track.result?.output ?? ""))).tags;
    expect(written["r128_track_gain"]).toBeUndefined();
    expect(written["replaygain_track_gain"]).toBeUndefined();
    expect(track.result?.gainDb).toBe(0);
  });

  it("rebuilds when the collection cover file changes", async () => {
    mkdirSync(join(paths.raw, "Dhikr", "C"), { recursive: true });
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=400:duration=3",
      "-c:a",
      "libmp3lame",
      join(paths.raw, "Dhikr", "C", "01 Cov.mp3"),
    ]);
    const track = await freshTrack("Dhikr/C/01 Cov.mp3");
    track.tags.collection = { value: "Covered", status: "confirmed" };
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
    expect(await buildTrack(track, paths, noTemplates)).toBe("built");
    expect(await buildTrack(track, paths, noTemplates)).toBe("unchanged");
    makeCover("testsrc2");
    const later = new Date(Date.now() + 60_000);
    utimesSync(cover, later, later);
    expect(await buildTrack(track, paths, noTemplates)).toBe("built");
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
    expect(await buildTrack(track, paths, noTemplates)).toBe("built");
    await pruneStale({ version: 1, tracks: [track] }, paths);
    expect(existsSync(outside)).toBe(true);
  });
});

const isolated = (name: string): Paths => ({
  raw: paths.raw,
  out: join(root, name),
});
const fileFor = (p: Paths, track: Track): string => join(libraryDir(p), track.result?.output ?? "");

describe("pruneStale", () => {
  it("keeps the output after a case-only title change", async () => {
    const p = isolated("out-case");
    const track = await freshTrack("Dhikr/B/01 One.mp3");
    track.tags.title = { value: "Foo", status: "confirmed" };
    await buildTrack(track, p, noTemplates);
    track.tags.title = { value: "foo", status: "confirmed" };
    expect(await buildTrack(track, p, noTemplates)).toBe("built");
    await pruneStale({ version: 1, tracks: [track] }, p);
    expect(existsSync(fileFor(p, track))).toBe(true);
  });

  it("keeps both outputs when two tracks swap paths", async () => {
    const p = isolated("out-swap");
    mkdirSync(join(paths.raw, "Dhikr", "W"), { recursive: true });
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300:duration=3",
      "-c:a",
      "libmp3lame",
      join(paths.raw, "Dhikr", "W", "01 Two.mp3"),
    ]);
    const a = await freshTrack("Dhikr/B/01 One.mp3");
    const b = await freshTrack("Dhikr/W/01 Two.mp3");
    for (const t of [a, b]) delete t.tags.collection;
    a.tags.title = { value: "Alpha", status: "confirmed" };
    b.tags.title = { value: "Beta", status: "confirmed" };
    await Promise.all([buildTrack(a, p, noTemplates), buildTrack(b, p, noTemplates)]);
    a.tags.title = { value: "Beta", status: "confirmed" };
    b.tags.title = { value: "Alpha", status: "confirmed" };
    await Promise.all([buildTrack(a, p, noTemplates), buildTrack(b, p, noTemplates)]);
    expect(await pruneStale({ version: 1, tracks: [a, b] }, p)).toEqual([]);
    expect(existsSync(fileFor(p, a))).toBe(true);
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
    const manifest: Manifest = { version: 1, tracks: [] };
    expect(await pruneStale(manifest, p)).toEqual(["Dhikr/Gone/Orphan.opus"]);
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
    await buildTrack(track, p, noTemplates);
    expect(await pruneStale({ version: 1, tracks: [track] }, p)).toEqual([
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
