import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RELEASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const FETCH_TIMEOUT_MS = 120_000;
const UPDATE_SETTLE_MS = 30_000;
const POLL_MS = 250;
const VERSION_TIMEOUT_MS = 20_000;
const META_TIMEOUT_MS = 60_000;
const UPDATE_TIMEOUT_MS = 120_000;

export function ytDlpAsset(platform: NodeJS.Platform, arch: string): string {
  if (platform === "win32") return arch === "arm64" ? "yt-dlp_arm64.exe" : "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "linux") return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  throw new Error(`no yt-dlp build for ${platform}-${arch}`);
}

export function checksumFor(sums: string, asset: string): string {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match?.[2] === asset && match[1] !== undefined) return match[1].toLowerCase();
  }
  throw new Error(`SHA2-256SUMS has no entry for ${asset}`);
}

export async function fetchBytes(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Uint8Array> {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

function runs(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(binary, ["--version"], { stdio: "ignore", timeout: VERSION_TIMEOUT_MS });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The two downloads can straddle a new release; the checksum then fails and a rerun fixes it. */
export async function ensureYtDlp(binDir: string): Promise<string> {
  const asset = ytDlpAsset(process.platform, process.arch);
  const binary = join(binDir, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  if (await exists(binary)) {
    if (await runs(binary)) return binary;
    await rm(binary, { force: true });
  }
  await mkdir(binDir, { recursive: true });
  const [bytes, sums] = await Promise.all([
    fetchBytes(`${RELEASE}/${asset}`),
    fetchBytes(`${RELEASE}/SHA2-256SUMS`),
  ]);
  const expected = checksumFor(new TextDecoder().decode(sums), asset);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`yt-dlp checksum mismatch: expected ${expected}, got ${actual}`);
  const part = `${binary}.${process.pid}.part`;
  try {
    await writeFile(part, bytes);
    await rename(part, binary);
    await chmod(binary, 0o755);
  } finally {
    await rm(part, { force: true });
  }
  return binary;
}

function runUpdate(binary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["-U"], {
      stdio: ["ignore", "inherit", "inherit"],
      timeout: UPDATE_TIMEOUT_MS,
    });
    child.on("error", reject);
    child.on("close", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`yt-dlp -U exited with ${code ?? signal}`)),
    );
  });
}

/** Windows finishes a self-update after exit by swapping in `<binary>.new`. */
export async function updateYtDlp(binary: string): Promise<void> {
  await rm(`${binary}.new`, { force: true });
  await runUpdate(binary);
  const deadline = Date.now() + UPDATE_SETTLE_MS;
  while (await exists(`${binary}.new`)) {
    if (Date.now() > deadline) {
      process.stderr.write(`yt-dlp update did not finish: ${binary}.new still present
`);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  if (!(await runs(binary))) throw new Error(`yt-dlp does not run after update: ${binary}`);
}

export interface VideoMeta {
  title?: string;
  description?: string;
  channel?: string;
  uploader?: string;
  artist?: string;
  creator?: string;
  tags?: string[];
}

const META_TEXT_KEYS = ["title", "description", "channel", "uploader", "artist", "creator"] as const;

/** Keeps the fields worth saving from a yt-dlp info dict; absent, empty or mistyped ones are left out. */
export function pickMeta(info: unknown): VideoMeta {
  const meta: VideoMeta = {};
  if (typeof info !== "object" || info === null) return meta;
  for (const key of META_TEXT_KEYS) {
    const value: unknown = Reflect.get(info, key);
    if (typeof value === "string" && value.length > 0) meta[key] = value;
  }
  const tags: unknown = Reflect.get(info, "tags");
  if (Array.isArray(tags)) {
    const strings = tags.filter((t): t is string => typeof t === "string");
    if (strings.length > 0) meta.tags = strings;
  }
  return meta;
}

export function channelOf(meta: VideoMeta): string | undefined {
  return meta.channel ?? meta.uploader;
}

export function fetchMeta(ytDlp: string, url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ytDlp,
      ["-j", "--skip-download", "--no-playlist", "--ignore-config", "--encoding", "utf-8", "--", url],
      { stdio: ["ignore", "pipe", "pipe"], timeout: META_TIMEOUT_MS },
    );
    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`yt-dlp exited with ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(stdoutChunks).toString("utf8")));
      } catch (error) {
        reject(new Error("yt-dlp printed no JSON", { cause: error }));
      }
    });
  });
}
