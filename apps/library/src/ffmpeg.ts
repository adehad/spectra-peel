import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rename, rm } from "node:fs/promises";
import { basename, extname } from "node:path";
import { LoudnessMeter, type LoudnessResult } from "@spectra-peel/engine";
import { FFMPEG, FFPROBE } from "./bins";
import { writeTags } from "./tagger";

export const COVER_SIZE = 600;
export const OPUS_BITRATE = "160k";
/** Rate for every decode the pipeline meters or processes. */
export const PCM_RATE = 48_000;
const FADE_SEC = 0.03;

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

export async function streamPcm(
  path: string,
  trim: Trim,
  channels: number,
  rate: number,
  onPlanes: (planes: Float32Array[]) => void,
): Promise<void> {
  const frameBytes = 4 * channels;
  let carry = Buffer.alloc(0);
  await run(
    FFMPEG,
    [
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
    ],
    (chunk) => {
      const bytes = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const usable = bytes.length - (bytes.length % frameBytes);
      carry = Buffer.from(bytes.subarray(usable));
      const interleaved = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + usable));
      const frames = interleaved.length / channels;
      if (frames === 0) return;
      const planes = Array.from({ length: channels }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channels; c++) planes[c]![i] = interleaved[i * channels + c]!;
      }
      onPlanes(planes);
    },
  );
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

export async function measureLoudness(path: string, trim: Trim): Promise<LoudnessResult> {
  const meter = new LoudnessMeter(PCM_RATE, 2);
  await streamPcm(path, trim, 2, PCM_RATE, (planes) => meter.push(planes));
  return meter.result();
}

/** Accepts an audio file with an embedded picture or a plain image file. */
export async function coverJpeg(path: string): Promise<Uint8Array | undefined> {
  const crop = `crop='min(iw,ih)':'min(iw,ih)',scale=${COVER_SIZE}:${COVER_SIZE}`;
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

export async function encodeOpus(req: {
  input: string;
  output: string;
  trim: Trim;
  gainDb: number;
  /** Peak limit in dBFS applied after the gain. alimiter works on sample peaks, not true peaks. */
  limitDbfs?: number;
  tags: readonly (readonly [string, string])[];
  cover?: Uint8Array;
}): Promise<void> {
  if (!req.output.endsWith(".opus")) throw new Error(`Opus output must end in .opus: ${req.output}`);
  const length = req.trim.endSec - req.trim.startSec;
  const filters = [
    `volume=${req.gainDb.toFixed(2)}dB`,
    ...(req.limitDbfs === undefined
      ? []
      : [`alimiter=limit=${(10 ** (req.limitDbfs / 20)).toFixed(4)}:level=0:attack=5:release=50:asc=1`]),
    `afade=t=in:d=${FADE_SEC}`,
    `afade=t=out:st=${Math.max(0, length - FADE_SEC).toFixed(3)}:d=${FADE_SEC}`,
  ].join(",");
  const part = req.output.replace(/\.opus$/, ".part.opus");
  try {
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
        "-c:a",
        "libopus",
        "-b:a",
        OPUS_BITRATE,
        "-vbr",
        "on",
        "-f",
        "opus",
        part,
      ],
      () => undefined,
    );
    writeTags(part, req.tags, req.cover);
    await rename(part, req.output);
  } finally {
    await rm(part, { force: true }).catch(() => undefined);
  }
}
