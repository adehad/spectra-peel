import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LoudnessMeter, type LoudnessResult } from "@spectra-peel/engine";
import { FFMPEG, FFPROBE } from "./bins";
import { renameReplacing } from "./replace";

export const COVER_SIZE = 600;
export const OPUS_BITRATE = "160k";
/** Rate for every decode the pipeline meters or processes. */
export const PCM_RATE = 48_000;
const FADE_SEC = 0.03;
const OPUS_ARGS = ["-c:a", "libopus", "-b:a", OPUS_BITRATE, "-vbr", "on", "-f", "opus"];

/** Changes a block of decoded samples in place; `firstFrame` counts from the trim start. */
export type PcmStage = (planes: Float32Array[], firstFrame: number) => void;

export interface AudioInfo {
  codec: string;
  sampleRate: number;
  channels: number;
  bitRate: number;
  durationSec: number;
}

export interface Probe extends AudioInfo {
  tags: Record<string, string>;
  hasCover: boolean;
}

export interface Trim {
  startSec: number;
  endSec: number;
}

class ExitError extends Error {}

const EXIT_WAIT_MS = 10_000;

/**
 * Kills `child` unless it has already exited, and resolves once it has, or after `EXIT_WAIT_MS`.
 * Windows keeps a process's files open until it has exited, so a caller that renames or deletes the
 * input next must wait for the exit, not only for the kill.
 */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit").catch(() => undefined);
  child.stdout?.destroy();
  child.kill();
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, EXIT_WAIT_MS);
  });
  await Promise.race([exit, limit]);
  clearTimeout(timer);
}

/** Rejects with whatever `onStdout` throws, once the killed child has exited. */
function run(cmd: string, args: readonly string[], onStdout: (chunk: Buffer) => void): Promise<void> {
  const full = cmd === FFMPEG ? ["-nostdin", ...args] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, full, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let failed = false;
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      try {
        onStdout(chunk);
      } catch (error) {
        failed = true;
        void stop(child).then(() => reject(error));
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (failed) return;
      if (code === 0) resolve();
      else reject(new ExitError(`${basename(cmd, extname(cmd))} exited with ${code}: ${stderr.trim()}`));
    });
  });
}

async function output(cmd: string, args: readonly string[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await run(cmd, args, (chunk) => chunks.push(chunk));
  return Buffer.concat(chunks);
}

interface FfprobeJson {
  streams?: {
    codec_type?: string;
    codec_name?: string;
    sample_rate?: string;
    channels?: number;
    bit_rate?: string;
    tags?: Record<string, string>;
    disposition?: { attached_pic?: number };
  }[];
  format?: { duration?: string; bit_rate?: string; tags?: Record<string, string> };
}

function isFfprobeJson(value: unknown): value is FfprobeJson {
  return typeof value === "object" && value !== null && "streams" in value && Array.isArray(value.streams);
}

export async function probe(path: string): Promise<Probe> {
  const raw = await output(FFPROBE, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    path,
  ]);
  const parsed: unknown = JSON.parse(raw.toString());
  if (!isFfprobeJson(parsed)) throw new Error(`ffprobe returned unexpected output for ${path}`);
  const json = parsed;
  const streams = json.streams ?? [];
  const audio = streams.find((s) => s.codec_type === "audio");
  if (audio === undefined) throw new Error(`${path} has no audio stream`);
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...audio.tags, ...json.format?.tags }))
    tags[key.toLowerCase()] = value;
  return {
    codec: audio.codec_name ?? "unknown",
    sampleRate: Number(audio.sample_rate ?? 0),
    channels: audio.channels ?? 0,
    bitRate: Number(audio.bit_rate ?? json.format?.bit_rate ?? 0),
    durationSec: Number(json.format?.duration ?? 0),
    tags,
    hasCover: streams.some((s) => s.codec_type === "video" && s.disposition?.attached_pic === 1),
  };
}

function pcmArgs(path: string, trim: Trim, channels: number, rate: number): string[] {
  return [
    "-v",
    "error",
    "-ss",
    String(trim.startSec),
    ...(Number.isFinite(trim.endSec) ? ["-to", String(trim.endSec)] : []),
    "-i",
    path,
    "-vn",
    "-f",
    "f32le",
    "-ac",
    String(channels),
    "-ar",
    String(rate),
    "-",
  ];
}

function deinterleave(interleaved: Float32Array, channels: number): Float32Array[] {
  const frames = interleaved.length / channels;
  const planes = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) planes[c]![i] = interleaved[i * channels + c]!;
  }
  return planes;
}

function interleave(planes: readonly Float32Array[], channels: number): Float32Array {
  const frames = planes[0]?.length ?? 0;
  const out = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) out[i * channels + c] = planes[c]?.[i] ?? 0;
  }
  return out;
}

/** Splits a byte stream into whole frames, keeping a partial frame for the next chunk. */
function frameSplitter(channels: number): (chunk: Buffer) => Float32Array[] {
  const frameBytes = 4 * channels;
  let carry = Buffer.alloc(0);
  return (chunk) => {
    const bytes = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    const usable = bytes.length - (bytes.length % frameBytes);
    carry = Buffer.from(bytes.subarray(usable));
    return deinterleave(
      new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + usable)),
      channels,
    );
  };
}

export async function streamPcm(
  path: string,
  trim: Trim,
  channels: number,
  rate: number,
  onPlanes: (planes: Float32Array[]) => void,
): Promise<void> {
  const split = frameSplitter(channels);
  await run(FFMPEG, pcmArgs(path, trim, channels, rate), (chunk) => {
    const planes = split(chunk);
    if ((planes[0]?.length ?? 0) > 0) onPlanes(planes);
  });
}

export async function decodeMono(
  path: string,
  startSec: number,
  durationSec: number,
  rate: number,
): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  await streamPcm(path, { startSec, endSec: startSec + durationSec }, 1, rate, ([mono]) => {
    if (mono !== undefined) parts.push(mono);
  });
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function measureLoudness(path: string, trim: Trim, stage?: PcmStage): Promise<LoudnessResult> {
  const meter = new LoudnessMeter(PCM_RATE, 2);
  let frame = 0;
  await streamPcm(path, trim, 2, PCM_RATE, (planes) => {
    stage?.(planes, frame);
    frame += planes[0]?.length ?? 0;
    meter.push(planes);
  });
  return meter.result();
}

/** Accepts an audio file with an embedded picture or a plain image file. */
export async function coverJpeg(path: string, size = COVER_SIZE): Promise<Uint8Array | undefined> {
  const crop = `crop='min(iw,ih)':'min(iw,ih)',scale=${size}:${size}`;
  try {
    const jpeg = await output(FFMPEG, [
      "-v",
      "error",
      "-i",
      path,
      "-map",
      "0:v:0",
      "-frames:v",
      "1",
      "-vf",
      crop,
      "-f",
      "mjpeg",
      "-",
    ]);
    return jpeg.length > 0 ? new Uint8Array(jpeg) : undefined;
  } catch (error) {
    if (error instanceof ExitError) return undefined;
    throw error;
  }
}

function opusFilters(req: {
  gainDb?: number | undefined;
  limitDbfs?: number | undefined;
  lengthSec: number;
}): string {
  return [
    ...(req.gainDb === undefined ? [] : [`volume=${req.gainDb.toFixed(2)}dB`]),
    ...(req.limitDbfs === undefined
      ? []
      : [`alimiter=limit=${(10 ** (req.limitDbfs / 20)).toFixed(4)}:level=0:attack=5:release=50:asc=1`]),
    `afade=t=in:d=${FADE_SEC}`,
    `afade=t=out:st=${Math.max(0, req.lengthSec - FADE_SEC).toFixed(3)}:d=${FADE_SEC}`,
  ].join(",");
}

function requireOpus(path: string): void {
  if (!path.endsWith(".opus")) throw new Error(`Opus output must end in .opus: ${path}`);
}

/** Writes `output` directly with no tags or pictures. */
export async function encodeOpus(req: {
  input: string;
  output: string;
  trim: Trim;
  gainDb: number;
  /** Peak limit in dBFS applied after the gain. alimiter works on sample peaks, not true peaks. */
  limitDbfs?: number;
  /** Mixes to this many channels; the input's own count when absent. */
  channels?: number;
}): Promise<void> {
  requireOpus(req.output);
  const filters = opusFilters({
    gainDb: req.gainDb,
    limitDbfs: req.limitDbfs,
    lengthSec: req.trim.endSec - req.trim.startSec,
  });
  await run(
    FFMPEG,
    [
      "-v",
      "error",
      "-y",
      "-ss",
      String(req.trim.startSec),
      "-to",
      String(req.trim.endSec),
      "-i",
      req.input,
      "-map",
      "0:a:0",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-af",
      filters,
      ...(req.channels === undefined ? [] : ["-ac", String(req.channels)]),
      ...OPUS_ARGS,
      req.output,
    ],
    () => undefined,
  );
}

/** 48 kHz stereo 24-bit FLAC of the trimmed input, without the source's tags or pictures. */
export async function cutFlac(input: string, outFile: string, trim: Trim): Promise<void> {
  await run(
    FFMPEG,
    [
      "-v",
      "error",
      "-y",
      "-ss",
      String(trim.startSec),
      "-to",
      String(trim.endSec),
      "-i",
      input,
      "-map",
      "0:a:0",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-ac",
      "2",
      "-ar",
      String(PCM_RATE),
      "-c:a",
      "flac",
      "-sample_fmt",
      "s32",
      outFile,
    ],
    () => undefined,
  );
}

function exited(child: ChildProcess): Promise<void> {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new ExitError(`ffmpeg exited with ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Decodes the trimmed input, lets `stage` change each block, and pipes the float samples into an encoder
 * that applies the limiter, fades and Opus. Backpressure from the encoder pauses the decoder.
 */
export async function encodeOpusFromPcm(req: {
  input: string;
  output: string;
  trim: Trim;
  channels: number;
  stage: PcmStage;
  limitDbfs?: number;
}): Promise<void> {
  requireOpus(req.output);
  const { channels } = req;
  const decoder = spawn(FFMPEG, ["-nostdin", ...pcmArgs(req.input, req.trim, channels, PCM_RATE)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const filters = opusFilters({ limitDbfs: req.limitDbfs, lengthSec: req.trim.endSec - req.trim.startSec });
  const encoder = spawn(
    FFMPEG,
    [
      "-v",
      "error",
      "-y",
      "-f",
      "f32le",
      "-ar",
      String(PCM_RATE),
      "-ac",
      String(channels),
      "-i",
      "pipe:0",
      "-af",
      filters,
      ...OPUS_ARGS,
      req.output,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  const decoderExit = exited(decoder);
  const encoderExit = exited(encoder);
  void decoderExit.catch(() => undefined);
  void encoderExit.catch(() => undefined);
  const split = frameSplitter(channels);
  let frame = 0;
  let stageError: Error | undefined;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const planes = split(chunk);
        const frames = planes[0]?.length ?? 0;
        if (frames === 0) {
          callback();
          return;
        }
        req.stage(planes, frame);
        frame += frames;
        callback(null, Buffer.from(interleave(planes, channels).buffer));
      } catch (error) {
        stageError = error instanceof Error ? error : new Error(String(error));
        callback(stageError);
      }
    },
  });
  try {
    await pipeline(decoder.stdout, transform, encoder.stdin);
    await Promise.all([decoderExit, encoderExit]);
  } catch (error) {
    decoder.kill();
    const failure =
      stageError ?? (error instanceof ExitError ? error : await encoderFailure(encoderExit, error));
    encoder.kill();
    // Windows keeps the input and the output locked until each process has exited.
    await Promise.allSettled([decoderExit, encoderExit]);
    throw failure;
  }
}

/**
 * A pipe error into the encoder (EPIPE, premature close) means the encoder exited first. Its stdin is
 * already closed, so its exit is imminent, and its exit error carries the stderr that says why.
 */
async function encoderFailure(encoderExit: Promise<void>, pipeError: unknown): Promise<unknown> {
  try {
    await encoderExit;
    return pipeError;
  } catch (exitError) {
    return exitError instanceof ExitError ? exitError : pipeError;
  }
}

/** A stream's chunks, pausing it while the consumer works. */
async function* readChunks(stream: Readable): AsyncGenerator<Buffer> {
  const queue: Buffer[] = [];
  const state: { ended: boolean; failure: Error | undefined; wake: (() => void) | undefined } = {
    ended: false,
    failure: undefined,
    wake: undefined,
  };
  const notify = (): void => {
    const wake = state.wake;
    state.wake = undefined;
    wake?.();
  };
  stream.on("data", (chunk: Buffer) => {
    queue.push(chunk);
    stream.pause();
    notify();
  });
  stream.on("end", () => {
    state.ended = true;
    notify();
  });
  stream.on("error", (error: Error) => {
    state.failure = error;
    notify();
  });
  for (;;) {
    const chunk = queue.shift();
    if (chunk !== undefined) {
      if (queue.length === 0) stream.resume();
      yield chunk;
      continue;
    }
    if (state.failure !== undefined) throw state.failure;
    if (state.ended) return;
    await new Promise<void>((resolve) => {
      state.wake = resolve;
    });
  }
}

/** The whole file as float blocks; the decoder waits while the consumer is busy. */
export async function* pcmBlocks(
  path: string,
  channels: number,
  rate: number,
): AsyncGenerator<Float32Array[]> {
  const child = spawn(
    FFMPEG,
    [
      "-nostdin",
      "-v",
      "error",
      "-i",
      path,
      "-vn",
      "-f",
      "f32le",
      "-ac",
      String(channels),
      "-ar",
      String(rate),
      "-",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const done = exited(child);
  void done.catch(() => undefined);
  const split = frameSplitter(channels);
  try {
    for await (const chunk of readChunks(child.stdout)) {
      const planes = split(chunk);
      if ((planes[0]?.length ?? 0) > 0) yield planes;
    }
    await done;
  } finally {
    await stop(child);
  }
}

/** `x.flac` becomes `x.<pid>.part.flac`, so ffmpeg still picks the format from the extension. */
function partOf(file: string): string {
  const ext = extname(file);
  if (ext === "") throw new Error(`${file} needs an extension for ffmpeg to pick its format`);
  return `${file.slice(0, -ext.length)}.${process.pid}.part${ext}`;
}

/**
 * Encodes the 48 kHz float blocks written to it into `file`; `write` waits while the encoder catches up.
 * The file appears under its name only once `finish` succeeds, so a reader never sees half of it.
 */
export class PcmSink {
  private readonly child: ChildProcessByStdio<Writable, null, Readable>;
  private readonly done: Promise<void>;
  private readonly channels: number;
  private readonly file: string;
  private readonly part: string;

  constructor(file: string, channels: number) {
    this.channels = channels;
    this.file = file;
    this.part = partOf(file);
    this.child = spawn(
      FFMPEG,
      [
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-f",
        "f32le",
        "-ar",
        String(PCM_RATE),
        "-ac",
        String(channels),
        "-i",
        "pipe:0",
        "-c:a",
        "flac",
        // ffmpeg's FLAC encoder stores s32 input as 24 bits per sample.
        "-sample_fmt",
        "s32",
        this.part,
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    this.child.stdin.on("error", () => undefined);
    this.done = exited(this.child);
    void this.done.catch(() => undefined);
  }

  async write(planes: readonly Float32Array[]): Promise<void> {
    if ((planes[0]?.length ?? 0) === 0) return;
    const bytes = interleave(planes, this.channels);
    if (!this.child.stdin.write(new Uint8Array(bytes.buffer))) {
      await Promise.race([once(this.child.stdin, "drain"), this.done]);
    }
  }

  async finish(): Promise<void> {
    this.child.stdin.end();
    try {
      await this.done;
      await renameReplacing(this.part, this.file);
    } finally {
      await rm(this.part, { force: true });
    }
  }

  /** Stops the encoder and resolves once its part file is gone. */
  async abort(): Promise<void> {
    this.child.kill();
    await this.done.catch(() => undefined);
    await rm(this.part, { force: true }).catch(() => undefined);
  }
}

/**
 * Runs `input` through the ffmpeg filter graph `filters` to 48 kHz stereo 24-bit FLAC. The file appears under
 * its name only once ffmpeg succeeds. An aborted `signal` stops ffmpeg and rejects, leaving no file.
 */
export async function filterToFlac(req: {
  input: string;
  output: string;
  filters: string;
  signal: AbortSignal;
}): Promise<void> {
  req.signal.throwIfAborted();
  const part = partOf(req.output);
  const child = spawn(
    FFMPEG,
    [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-i",
      req.input,
      "-map",
      "0:a:0",
      "-map_metadata",
      "-1",
      "-af",
      filters48k(req.filters),
      "-ac",
      "2",
      "-ar",
      String(PCM_RATE),
      "-c:a",
      "flac",
      "-sample_fmt",
      "s32",
      part,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const done = exited(child);
  const abort = (): void => void stop(child);
  req.signal.addEventListener("abort", abort, { once: true });
  try {
    await done;
    req.signal.throwIfAborted();
    await renameReplacing(part, req.output);
  } catch (error) {
    await stop(child);
    throw req.signal.aborted ? req.signal.reason : error;
  } finally {
    req.signal.removeEventListener("abort", abort);
    await rm(part, { force: true });
  }
}

/** Filters that see 48 kHz stereo whatever the input, so their sample counts and channel maps hold. */
const filters48k = (filters: string): string =>
  `aresample=${PCM_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,${filters}`;
