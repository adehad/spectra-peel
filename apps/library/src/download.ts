import { spawn } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { probe } from "./ffmpeg";
import { setFlag, type Download, type Manifest, type Track } from "./manifest";
import { channelOf, fetchMeta, pickMeta } from "./ytdlp";

export const SWAP_TOLERANCE_SEC = 2;

export function swapDecision(rawSec: number, downloadedSec: number): "used" | "length-mismatch" {
  return Math.abs(rawSec - downloadedSec) <= SWAP_TOLERANCE_SEC ? "used" : "length-mismatch";
}

export function isFetchableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function escapePercent(text: string): string {
  return text.replaceAll("%", "%%");
}

export function outputTemplate(dir: string, id: string): string {
  return `${escapePercent(dir)}/${escapePercent(id)}.%(ext)s`;
}

function fetchAudio(ytDlp: string, url: string, dir: string, id: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ytDlp,
      [
        "--ignore-config",
        "--encoding",
        "utf-8",
        "-f",
        "bestaudio",
        "--no-playlist",
        "--no-progress",
        "--no-simulate",
        "-o",
        outputTemplate(dir, id),
        "--print",
        "after_move:filepath",
        "--",
        url,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    child.on("error", reject);
    child.on("close", (code) => {
      const path = Buffer.concat(stdoutChunks).toString("utf8").trim().split(/\r?\n/).at(-1);
      if (code === 0 && path !== undefined && path.length > 0) resolve(path);
      else reject(new Error(`yt-dlp exited with ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Tracks that need a download: no usable file yet, or a used file that has gone missing.
 * A length-mismatch download is kept, flagged and not used, and is only fetched again on `retry`.
 */
export async function tracksToDownload(
  manifest: Manifest,
  options: { retry: boolean; exists: (path: string) => Promise<boolean> },
): Promise<Track[]> {
  const todo: Track[] = [];
  for (const t of manifest.tracks) {
    if (t.sourceUrl === undefined) continue;
    const download = t.download;
    if (download?.status === "used") {
      if (!(await options.exists(download.file))) todo.push(t);
    } else if (download?.status !== "length-mismatch" || options.retry) {
      todo.push(t);
    }
  }
  return todo;
}

export async function downloadTrack(track: Track, dir: string, ytDlp: string): Promise<Download> {
  if (track.download?.status === "used") {
    try {
      await access(track.download.file);
      return track.download;
    } catch {
      // File went missing; fetch it again below.
    }
  }
  try {
    const url = track.sourceUrl;
    if (url === undefined) throw new Error(`${track.raw} has no source URL`);
    if (!isFetchableUrl(url)) throw new Error(`${track.raw} source URL is not http(s)`);
    await mkdir(dir, { recursive: true });
    const file = await fetchAudio(ytDlp, url, dir, track.id);
    const info = await probe(file);
    const status = swapDecision(track.info.durationSec, info.durationSec);
    setFlag(track, "length-mismatch", status === "length-mismatch");
    setFlag(track, "download-failed", false);
    return { file, durationSec: info.durationSec, codec: info.codec, status };
  } catch (error) {
    setFlag(track, "download-failed", true);
    return { file: "", durationSec: 0, codec: "", status: "failed", error: String(error) };
  }
}

/** Writes `<dir>/<id>.json` and sets `track.channel`; a failure is flagged `meta-failed` and not thrown. */
export async function fetchTrackMeta(
  track: Track,
  dir: string,
  ytDlp: string,
  force: boolean,
): Promise<{ status: "fetched" | "skipped" | "failed"; error?: string }> {
  const url = track.sourceUrl;
  if (url === undefined || !isFetchableUrl(url)) return { status: "skipped" };
  const file = join(dir, `${track.id}.json`);
  if (!force) {
    try {
      await access(file);
      return { status: "skipped" };
    } catch {
      // No meta file yet; fetch it below.
    }
  }
  try {
    const meta = pickMeta(await fetchMeta(ytDlp, url));
    await mkdir(dir, { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify(meta, null, 2)}
`,
      "utf8",
    );
    const channel = channelOf(meta);
    if (channel === undefined) delete track.channel;
    else track.channel = channel;
    setFlag(track, "meta-failed", false);
    return { status: "fetched" };
  } catch (error) {
    setFlag(track, "meta-failed", true);
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}
