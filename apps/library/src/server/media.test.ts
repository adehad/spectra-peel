import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { File } from "node-taglib-sharp";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { outputPeaksFile, peaksFile } from "../analyse";
import { FFMPEG } from "../bins";
import { coversDir, libraryDir, type Paths } from "../build";
import { PEAKS_VERSION, deserializePeaks, peaksVersion } from "../peaks";
import { copyOut } from "../testing/fixture";
import { EventReader, startOn } from "../testing/server";
import { removeTemp } from "../testing/temp";
import type { Running } from "./main";
import { parseRange } from "./media";
import { PEAKS_RATE } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-media-"));
const fixture = inject("fixture");
let paths: Paths;
let running: Running;

beforeAll(async () => {
  paths = copyOut(fixture, join(root, "out"));
  mkdirSync(coversDir(paths), { recursive: true });
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=s=800x600:d=1",
    "-frames:v",
    "1",
    join(coversDir(paths), "Breezes.jpg"),
  ]);
  running = await startOn(paths);
});

afterAll(async () => {
  await running.app.runner.idle();
  await running.close();
  await removeTemp(root);
});

const get = (path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Response> =>
  fetch(`http://127.0.0.1:${running.port}${path}`, { headers, method });

function pictures(id: string): number {
  const output = running.app.store.track(id)?.result?.output;
  if (output === undefined) throw new Error(`${id} is not built`);
  const file = File.createFromPath(join(libraryDir(paths), output));
  try {
    return file.tag.pictures.length;
  } finally {
    file.dispose();
  }
}

function makeImage(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=s=320x240:d=1",
    "-frames:v",
    "1",
    path,
  ]);
}

async function build(ids: string[]): Promise<void> {
  const events = await EventReader.open(running.port);
  try {
    await fetch(`http://127.0.0.1:${running.port}/api/build`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    await events.next((e) => e.type === "job-done");
  } finally {
    events.close();
  }
}

describe("parseRange", () => {
  it("reads single byte ranges and rejects what it cannot satisfy", () => {
    expect(parseRange(undefined, 100)).toBeUndefined();
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-10", 0)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,5-6", 100)).toBeUndefined();
  });
});

describe("GET /audio/input/:id", () => {
  it("serves the input whole or by byte range", async () => {
    const whole = await get(`/audio/input/${fixture.ids.plain}`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("content-type")).toBe("audio/mpeg");
    const size = (await whole.arrayBuffer()).byteLength;
    const part = await get(`/audio/input/${fixture.ids.plain}`, { range: "bytes=100-199" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 100-199/${size}`);
    expect((await part.arrayBuffer()).byteLength).toBe(100);
    const beyond = await get(`/audio/input/${fixture.ids.plain}`, { range: `bytes=${size}-` });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe(`bytes */${size}`);
  });

  it("sends the whole file when If-Range no longer matches", async () => {
    const path = `/audio/input/${fixture.ids.plain}`;
    const etag = (await get(path)).headers.get("etag") ?? "";
    expect(etag).toMatch(/^"\d+-[\d.]+"$/);
    const same = await get(path, { range: "bytes=0-9", "if-range": etag });
    expect(same.status).toBe(206);
    expect((await same.arrayBuffer()).byteLength).toBe(10);
    const changed = await get(path, { range: "bytes=0-9", "if-range": '"1-1"' });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("content-range")).toBeNull();
    expect((await changed.arrayBuffer()).byteLength).toBeGreaterThan(10);
  });

  it("answers HEAD with the GET headers and no body", async () => {
    const path = `/audio/input/${fixture.ids.plain}`;
    const size = (await (await get(path)).arrayBuffer()).byteLength;
    const head = await get(path, {}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(size));
    expect(head.headers.get("last-modified")).not.toBeNull();
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves only tracks in the manifest", async () => {
    expect((await get("/audio/input/nope")).status).toBe(404);
    expect((await get("/audio/input/..%2Fmanifest.json")).status).toBe(404);
  });
});

describe("GET /api/peaks/:id", () => {
  it("serves the whole input's peaks at the pipeline rate", async () => {
    const res = await get(`/api/peaks/${fixture.ids.plain}?which=input`);
    expect(res.status).toBe(200);
    const peaks = deserializePeaks(await res.arrayBuffer());
    expect(Math.abs(peaks.totalSamples / PEAKS_RATE - 6)).toBeLessThan(0.2);
  });

  it("has no output peaks before a build and the output's after it, with output audio to match", async () => {
    expect((await get(`/api/peaks/${fixture.ids.arabic}?which=out`)).status).toBe(404);
    expect((await get(`/audio/out/${fixture.ids.arabic}`)).status).toBe(404);
    await build([fixture.ids.arabic]);
    const res = await get(`/api/peaks/${fixture.ids.arabic}?which=out`);
    expect(res.status).toBe(200);
    expect(deserializePeaks(await res.arrayBuffer()).totalSamples).toBeGreaterThan(5 * PEAKS_RATE);
    const audio = await get(`/audio/out/${fixture.ids.arabic}`, { range: "bytes=0-3" });
    expect(audio.status).toBe(206);
    expect(new TextDecoder().decode(await audio.arrayBuffer())).toBe("OggS");
  });

  it("serves the output peaks the build wrote, and decodes them when a build left none or an older format", async () => {
    const id = fixture.ids.arabic;
    await build([id]);
    const key = running.app.store.track(id)?.result?.key;
    if (key === undefined) throw new Error("the track was not built");
    const file = join(paths.out, outputPeaksFile(id, key));
    const written = statSync(file).mtimeMs;
    const res = await get(`/api/peaks/${id}?which=out`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(readFileSync(file)));
    expect(statSync(file).mtimeMs).toBe(written);

    rmSync(file);
    const decoded = await get(`/api/peaks/${id}?which=out`);
    expect(decoded.status).toBe(200);
    expect(deserializePeaks(await decoded.arrayBuffer()).totalSamples).toBeGreaterThan(5 * PEAKS_RATE);
    expect(existsSync(file)).toBe(true);

    writeFileSync(file, new Uint8Array(new Float64Array([PEAKS_VERSION - 1, 0, 0]).buffer));
    expect((await get(`/api/peaks/${id}?which=out`)).status).toBe(200);
    expect(peaksVersion(new Uint8Array(readFileSync(file)).buffer)).toBe(PEAKS_VERSION);
  });

  it("leaves the manifest file alone when the analysis has not changed", async () => {
    const manifest = join(paths.out, "manifest.json");
    const before = statSync(manifest).mtimeMs;
    expect((await get(`/api/peaks/${fixture.ids.clicky}?which=input`)).status).toBe(200);
    expect((await get(`/api/peaks/${fixture.ids.clicky}?which=input`)).status).toBe(200);
    expect(statSync(manifest).mtimeMs).toBe(before);
  });

  it("refuses an unknown kind of peaks", async () => {
    expect((await get(`/api/peaks/${fixture.ids.plain}?which=both`)).status).toBe(400);
  });

  it("answers busy while a job runs and no peaks exist, and a job waits for an analysis in progress", async () => {
    const { copyB } = fixture.ids;
    rmSync(join(paths.out, peaksFile(copyB)));
    const opened: (() => void)[] = [];
    const gate = new Promise<void>((resolve) => opened.push(resolve));
    const holding = running.app.runner.whileIdle(async () => {
      await gate;
      return running.app.runner.status?.total;
    });
    const events = await EventReader.open(running.port);
    try {
      await fetch(`http://127.0.0.1:${running.port}/api/build`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [copyB] }),
      });
      const busy = await get(`/api/peaks/${copyB}?which=input`);
      expect(busy.status).toBe(409);
      expect(await busy.json()).toMatchObject({ error: "busy" });
      for (const open of opened) open();
      expect(await holding).toBe(0);
      await events.next((e) => e.type === "job-done");
    } finally {
      events.close();
    }
    expect((await get(`/api/peaks/${copyB}?which=input`)).status).toBe(200);
  });
});

describe("GET /cover/:id", () => {
  it("serves a square JPEG at either size, and 404 for a track with no picture", async () => {
    const small = await get(`/cover/${fixture.ids.plain}?size=64`);
    const large = await get(`/cover/${fixture.ids.plain}?size=600`);
    expect(small.headers.get("content-type")).toBe("image/jpeg");
    const smallBytes = new Uint8Array(await small.arrayBuffer());
    expect([smallBytes[0], smallBytes[1]]).toEqual([0xff, 0xd8]);
    expect((await large.arrayBuffer()).byteLength).toBeGreaterThan(smallBytes.byteLength);
    expect((await get(`/cover/${fixture.ids.copyA}?size=64`)).status).toBe(404);
    expect((await get(`/cover/${fixture.ids.plain}?size=100`)).status).toBe(400);
  });

  it("refuses a cover tag outside the input and output folders, and the build embeds no art", async () => {
    const { clicky, arabic } = fixture.ids;
    const outside = join(root, "elsewhere", "cover.jpg");
    makeImage(outside);
    await running.app.store.mutate((manifest) => {
      const track = manifest.tracks.find((t) => t.id === clicky);
      if (track !== undefined) track.tags.cover = { value: outside, status: "confirmed" };
    });
    expect((await get(`/cover/${clicky}?size=64`)).status).toBe(404);
    expect((await get(`/cover/${arabic}?size=64`)).status).toBe(200);
    await build([clicky, arabic]);
    expect(pictures(clicky)).toBe(0);
    expect(pictures(arabic)).toBe(1);
  });
});

describe("files outside their folders", () => {
  it("are never served, even when the manifest names them", async () => {
    const { arabic, copyA, plain } = fixture.ids;
    const elsewhere = join(root, "elsewhere", "input.jpg");
    makeImage(elsewhere);
    await running.app.store.mutate((manifest) => {
      for (const track of manifest.tracks) {
        if (track.id === plain) {
          track.download = { file: elsewhere, durationSec: 6, codec: "mp3", status: "used" };
        }
        if (track.id === copyA) track.raw = relative(paths.raw, join(paths.out, "manifest.json"));
        if (track.id === arabic && track.result !== undefined) track.result.output = "../manifest.json";
      }
    });
    expect((await get(`/audio/input/${copyA}`)).status).toBe(404);
    expect((await get(`/audio/input/${plain}`)).status).toBe(404);
    expect((await get(`/audio/out/${arabic}`)).status).toBe(404);
  });
});
