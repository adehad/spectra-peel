import { createHash } from "node:crypto";
import { close, createReadStream, fstat, open } from "node:fs";
import { access, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { outputPeaksFile, peaksCurrent, peaksFile, saveOutputPeaks } from "../analyse";
import { coverFile, inputPath, libraryDir, sourcesDir, within, type Paths } from "../build";
import { PCM_RATE, coverJpeg, streamPcm } from "../ffmpeg";
import type { BuildResult, Track } from "../manifest";
import { PeaksBuilder } from "../peaks";
import { renameReplacing } from "../replace";
import { applyTrackOutput, type TrackOutput } from "../track-work";
import type { Deps } from "./app";
import { HttpError, errorMessage, param } from "./http";
import { findTrack } from "./read";
import { ManifestChangedError } from "./store";

const AUDIO_TYPES: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
};

export const audioType = (path: string): string =>
  AUDIO_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

export interface ByteRange {
  start: number;
  end: number;
}

/** Single ranges only. A header it cannot read gives undefined, so the caller sends the whole file. */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | "unsatisfiable" | undefined {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return undefined;
  const [, from = "", to = ""] = match;
  if (from === "" && to === "") return undefined;
  if (from === "") {
    const suffix = Number(to);
    return suffix === 0 || size === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(from);
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  return start >= size || end < start ? "unsatisfiable" : { start, end };
}

const notFound = (error: string): HttpError => new HttpError(404, { error });

/** `path`, if it lies inside `dir`; a manifest entry that climbs out of its folder is never served. */
function inside(dir: string, path: string): string {
  if (!within(dir, path)) throw notFound("file not found");
  return path;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A downloaded input must lie in the sources folder, any other in the raw folder. */
function inputFile(track: Track, paths: Paths): string {
  const root = track.download?.status === "used" ? sourcesDir(paths) : paths.raw;
  return inside(root, inputPath(track, paths));
}

function built(track: Track): BuildResult {
  if (track.result === undefined) throw notFound("not built");
  return track.result;
}

const outputFile = (result: BuildResult, paths: Paths): string =>
  inside(libraryDir(paths), join(libraryDir(paths), result.output));

/** Writes beside `path` and renames, so a reader never sees half a file. */
async function writeWhole(path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, bytes);
    await renameReplacing(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Removes the other files in `dir` that start with `prefix`, keeping `keep`. */
async function removeOthers(dir: string, prefix: string, keep: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (name.startsWith(prefix) && name !== keep) await rm(join(dir, name), { force: true });
  }
}

/** Shares one run of `work` between callers asking for the same key at once. */
class Once {
  private readonly pending = new Map<string, Promise<void>>();

  run(key: string, work: () => Promise<void>): Promise<void> {
    let found = this.pending.get(key);
    if (found === undefined) {
      found = work().finally(() => this.pending.delete(key));
      this.pending.set(key, found);
    }
    return found;
  }
}

const openFile = promisify(open);
const fstatFile = promisify(fstat);
const closeFile = promisify(close);

/**
 * Sends a regular file, honouring a single byte range and `If-Range`. The size and validators come from the
 * same open handle the bytes are read from, so a file replaced meanwhile cannot mix two versions.
 */
export async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  type: string,
): Promise<void> {
  let fd: number;
  try {
    fd = await openFile(path, "r");
  } catch {
    throw notFound("file not found");
  }
  let streaming = false;
  try {
    const info = await fstatFile(fd);
    if (!info.isFile()) throw notFound("file not found");
    const size = info.size;
    const etag = `"${size}-${info.mtimeMs}"`;
    const lastModified = new Date(info.mtimeMs).toUTCString();
    const ifRange = req.headers["if-range"];
    const current = ifRange === undefined || ifRange === etag || ifRange === lastModified;
    const range = current ? parseRange(req.headers.range, size) : undefined;
    const validators = { etag, "last-modified": lastModified, "accept-ranges": "bytes" };
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...validators, "content-range": `bytes */${size}` });
      res.end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.writeHead(range === undefined ? 200 : 206, {
      ...validators,
      "content-type": type,
      "content-length": Math.max(0, end - start + 1),
      "cache-control": "no-cache",
      ...(range === undefined ? {} : { "content-range": `bytes ${start}-${end}/${size}` }),
    });
    if (size === 0 || req.method === "HEAD") {
      res.end();
      return;
    }
    streaming = true;
    try {
      await pipeline(createReadStream(path, { fd, start, end, autoClose: true }), res);
    } catch (error) {
      if (!res.destroyed) throw error;
    }
  } finally {
    if (!streaming) await closeFile(fd);
  }
}

/** True when applying `output` would leave the track as it is, so nothing needs saving. */
function unchangedBy(track: Track, output: TrackOutput): boolean {
  const after = structuredClone(track);
  applyTrackOutput(after, output);
  return isDeepStrictEqual(after, track);
}

/**
 * Waveform peaks. Input peaks are analysed on demand on the worker pool, so a changed input or an older
 * peaks format gets fresh peaks. A build writes its output peaks; for an output built without current ones
 * they are decoded once per build key. Neither runs while a job does, since the job may be analysing or
 * rewriting the same track's files: then a cached file is served, or the answer is busy.
 */
class Peaks {
  private readonly deps: Deps;
  private readonly once = new Once();

  constructor(deps: Deps) {
    this.deps = deps;
  }

  private get dir(): string {
    return join(this.deps.paths.out, "analysis");
  }

  async input(track: Track): Promise<string> {
    const file = inside(this.dir, join(this.deps.paths.out, peaksFile(track.id)));
    if (this.deps.runner.running && track.analysis !== undefined && (await peaksCurrent(file))) return file;
    await this.deps.runner.whileIdle(() => this.once.run(file, () => this.analyse(track.id)));
    return file;
  }

  private async analyse(id: string): Promise<void> {
    const { paths, templates, workers, store } = this.deps;
    const track = store.track(id);
    if (track === undefined) throw notFound(`no track ${id}`);
    let output: TrackOutput;
    try {
      output = await workers.run(
        { kind: "analyse", track: structuredClone(track), force: false, detect: false },
        { paths, templates },
      );
    } catch (error) {
      throw new HttpError(404, { error: "no-audio", message: errorMessage(error) });
    }
    const live = store.track(id);
    if (live === undefined || unchangedBy(live, output)) return;
    try {
      await store.mutate((manifest) => {
        const target = manifest.tracks.find((t) => t.id === id);
        if (target !== undefined) applyTrackOutput(target, output);
      });
    } catch (error) {
      if (!(error instanceof ManifestChangedError)) throw error;
    }
  }

  async output(track: Track): Promise<string> {
    const result = built(track);
    const source = outputFile(result, this.deps.paths);
    const file = inside(this.dir, join(this.deps.paths.out, outputPeaksFile(track.id, result.key)));
    if (await peaksCurrent(file)) return file;
    if (!(await exists(source))) throw notFound("no output file");
    await this.deps.runner.whileIdle(() =>
      this.once.run(file, async () => {
        const builder = new PeaksBuilder(PCM_RATE);
        await streamPcm(source, { startSec: 0, endSec: Infinity }, 2, PCM_RATE, (planes) =>
          builder.push(planes),
        );
        await saveOutputPeaks(this.deps.paths.out, track.id, result.key, builder.finish());
      }),
    );
    return file;
  }
}

const COVER_SIZES: ReadonlySet<number> = new Set([64, 600]);
const COVER_JOBS = 4;

/** Thumbnails are cached under `thumbs/` by source stamp; a source with no picture is remembered too. */
class Covers {
  private readonly paths: Paths;
  private readonly missing = new Set<string>();
  private readonly once = new Once();
  private readonly waiting: (() => void)[] = [];
  private active = 0;

  constructor(paths: Paths) {
    this.paths = paths;
  }

  private get dir(): string {
    return join(this.paths.out, "thumbs");
  }

  /** `coverFile` gives an absolute path, so ffmpeg never reads a cover tag as a protocol such as `concat:`. */
  async file(track: Track, size: number): Promise<string> {
    const source = await coverFile(track, this.paths);
    if (source === undefined) throw notFound("no cover");
    let stamp: string;
    try {
      const info = await stat(source);
      if (!info.isFile()) throw new Error("not a file");
      stamp = `${source}:${info.size}:${info.mtimeMs}:${size}`;
    } catch {
      throw notFound("no cover");
    }
    const hash = createHash("sha256").update(stamp).digest("hex").slice(0, 12);
    const prefix = `${track.id}-${size}-`;
    const name = `${prefix}${hash}.jpg`;
    const file = inside(this.dir, join(this.dir, name));
    if (await exists(file)) return file;
    if (this.missing.has(stamp)) throw notFound("no cover");
    await this.once.run(file, async () => {
      const jpeg = await this.limited(() => coverJpeg(source, size));
      if (jpeg === undefined) {
        this.missing.add(stamp);
        return;
      }
      await writeWhole(file, jpeg);
      await removeOthers(this.dir, prefix, name);
    });
    if (this.missing.has(stamp)) throw notFound("no cover");
    return file;
  }

  /** A table of covers would otherwise start one ffmpeg per row at once. */
  private async limited<T>(work: () => Promise<T>): Promise<T> {
    if (this.active < COVER_JOBS) this.active += 1;
    else await new Promise<void>((wake) => this.waiting.push(wake));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) this.active -= 1;
      else next();
    }
  }
}

export function registerMedia(deps: Deps): void {
  const { router } = deps;
  const peaks = new Peaks(deps);
  const covers = new Covers(deps.paths);

  router.add("GET", "/audio/input/:id", async (ctx) => {
    const path = inputFile(findTrack(deps, param(ctx, "id")), deps.paths);
    await sendFile(ctx.req, ctx.res, path, audioType(path));
  });

  router.add("GET", "/audio/out/:id", async (ctx) => {
    const path = outputFile(built(findTrack(deps, param(ctx, "id"))), deps.paths);
    await sendFile(ctx.req, ctx.res, path, "audio/ogg");
  });

  router.add("GET", "/api/peaks/:id", async (ctx) => {
    const which = ctx.url.searchParams.get("which") ?? "input";
    if (which !== "input" && which !== "out")
      throw new HttpError(400, { error: "which must be input or out" });
    const track = findTrack(deps, param(ctx, "id"));
    const file = which === "input" ? await peaks.input(track) : await peaks.output(track);
    await sendFile(ctx.req, ctx.res, file, "application/octet-stream");
  });

  router.add("GET", "/cover/:id", async (ctx) => {
    const size = Number(ctx.url.searchParams.get("size") ?? "600");
    if (!COVER_SIZES.has(size)) throw new HttpError(400, { error: "size must be 64 or 600" });
    const file = await covers.file(findTrack(deps, param(ctx, "id")), size);
    await sendFile(ctx.req, ctx.res, file, "image/jpeg");
  });
}
