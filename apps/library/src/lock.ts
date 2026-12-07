import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { renameReplacing } from "./replace";

export interface LockInfo {
  kind: "cli" | "server";
  pid: number;
  port?: number;
  nonce: string;
  startedAt: string;
}

export class LockHeldError extends Error {}

const HEALTH_TIMEOUT_MS = 2000;
/** PowerShell can take several seconds to start on a busy machine. */
const CAPTURE_TIMEOUT_MS = 15_000;
/** An unreadable lock file is treated as held until it is this old. */
const UNREADABLE_STALE_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isLockInfo(value: unknown): value is LockInfo {
  return (
    isRecord(value) &&
    (value["kind"] === "cli" || value["kind"] === "server") &&
    typeof value["pid"] === "number" &&
    typeof value["nonce"] === "string" &&
    typeof value["startedAt"] === "string" &&
    (value["port"] === undefined || typeof value["port"] === "number")
  );
}

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

export async function serverAlive(port: number, nonce: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return isRecord(body) && body["nonce"] === nonce;
  } catch {
    return false;
  }
}

interface Captured {
  code: number | null;
  stdout: string;
}

/** Runs a command; undefined when it cannot start or does not finish within CAPTURE_TIMEOUT_MS. */
function capture(
  cmd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<Captured | undefined> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: CAPTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...(env === undefined ? {} : { env }),
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => resolve(undefined));
    child.on("close", (code, signal) =>
      resolve(signal === null ? { code, stdout: Buffer.concat(chunks).toString("utf8") } : undefined),
    );
  });
}

export type ProcessLookup = { kind: "running"; startedAt: number } | { kind: "gone" } | { kind: "unknown" };

const WINDOWS_GONE = 3;

/** Signal 0 only checks the pid: ESRCH means no such process, EPERM one this user may not signal. */
function probe(pid: number): "gone" | "present" | "unknown" {
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    if (hasCode(error, "ESRCH")) return "gone";
    return hasCode(error, "EPERM") ? "present" : "unknown";
  }
}

async function startedWindows(pid: number): Promise<ProcessLookup> {
  const script = [
    "try {",
    `  $p = Get-Process -Id ${pid} -ErrorAction Stop`,
    "  [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds()",
    "} catch [Microsoft.PowerShell.Commands.ProcessCommandException] {",
    `  exit ${WINDOWS_GONE}`,
    "} catch {",
    "  exit 4",
    "}",
  ].join("\n");
  const result = await capture("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  if (result === undefined) return { kind: "unknown" };
  if (result.code === WINDOWS_GONE) return { kind: "gone" };
  const text = result.stdout.trim();
  const startedAt = Number(text);
  return result.code === 0 && text !== "" && Number.isFinite(startedAt)
    ? { kind: "running", startedAt }
    : { kind: "unknown" };
}

async function startedPosix(pid: number): Promise<ProcessLookup> {
  const result = await capture("ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, LC_ALL: "C" });
  const startedAt = result === undefined ? Number.NaN : Date.parse(result.stdout.trim());
  return result?.code === 0 && Number.isFinite(startedAt)
    ? { kind: "running", startedAt }
    : { kind: "unknown" };
}

/**
 * Whether `pid` runs, and when it started (ms since the epoch). Anything that cannot be told is "unknown".
 * The start time takes a child process (PowerShell starts slowly), so it is read only for a pid that exists.
 */
export async function lookupProcess(pid: number): Promise<ProcessLookup> {
  const probed = probe(pid);
  if (probed !== "present") return { kind: probed };
  return process.platform === "win32" ? startedWindows(pid) : startedPosix(pid);
}

/** True unless the lock's pid is gone or runs a process that started after the lock was written (a reused pid). */
async function holderRuns(info: LockInfo, lookup: typeof lookupProcess): Promise<boolean> {
  const found = await lookup(info.pid);
  if (found.kind === "gone") return false;
  return found.kind === "unknown" || Date.parse(info.startedAt) >= found.startedAt;
}

/**
 * A server lock is live when its port answers with its nonce, or when its process still runs: a server busy
 * on a long synchronous step can miss the health check's timeout without being dead. A CLI lock is live by
 * its process alone. A process that cannot be looked up counts as running.
 */
export async function lockIsLive(
  info: LockInfo,
  lookup: typeof lookupProcess = lookupProcess,
): Promise<boolean> {
  if (info.kind === "server" && info.port !== undefined && (await serverAlive(info.port, info.nonce)))
    return true;
  return holderRuns(info, lookup);
}

type ReadLock = { kind: "valid"; info: LockInfo } | { kind: "unreadable" } | { kind: "missing" };

async function readLock(path: string): Promise<ReadLock> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return hasCode(error, "ENOENT") ? { kind: "missing" } : { kind: "unreadable" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isLockInfo(parsed) ? { kind: "valid", info: parsed } : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

const nonceOf = (read: ReadLock): string | undefined => (read.kind === "valid" ? read.info.nonce : undefined);

export class ManifestLock {
  readonly path: string;
  readonly info: LockInfo;

  constructor(path: string, info: LockInfo) {
    this.path = path;
    this.info = info;
  }

  async release(): Promise<void> {
    if (nonceOf(await readLock(this.path)) === this.info.nonce) await rm(this.path, { force: true });
  }

  /** For signal and exit handlers, which cannot await. */
  releaseSync(): void {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (isLockInfo(parsed) && parsed.nonce === this.info.nonce) unlinkSync(this.path);
    } catch {
      return;
    }
  }
}

/** Releases `lock` if the process is interrupted or exits while `work` runs, and when `work` ends. */
export async function withLock<T>(lock: ManifestLock, work: () => Promise<T>): Promise<T> {
  const onExit = (): void => lock.releaseSync();
  const onInterrupt = (): void => {
    lock.releaseSync();
    process.exit(130);
  };
  const onTerminate = (): void => {
    lock.releaseSync();
    process.exit(143);
  };
  process.once("exit", onExit);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  const dispose = (): void => {
    process.off("exit", onExit);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  };
  let result: T;
  try {
    result = await work();
  } catch (error) {
    dispose();
    await lock.release().catch(() => undefined);
    throw error;
  }
  dispose();
  await lock.release();
  return result;
}

async function unreadableIsStale(path: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > UNREADABLE_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes the lock at `path` only while it is still the one judged stale. The lock is moved aside before it
 * is checked, so a lock another writer took after the judgement is put back rather than deleted. On Windows
 * two renames of one file can both succeed, leaving it under the other's name; then that remover owns it.
 */
async function removeStale(path: string, staleNonce: string | undefined): Promise<void> {
  const aside = `${path}.${randomUUID()}.stale`;
  try {
    await renameReplacing(path, aside);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  const moved = await readLock(aside);
  if (moved.kind === "missing") return;
  const stale =
    nonceOf(moved) === staleNonce && (moved.kind !== "unreadable" || (await unreadableIsStale(aside)));
  if (!stale) {
    try {
      await link(aside, path);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }
  await rm(aside, { force: true });
}

function describeHolder(info: LockInfo): string {
  return info.kind === "server"
    ? `the curation server on port ${info.port ?? "unknown"} holds the manifest; make the change there or stop it`
    : `another library command (pid ${info.pid}) holds the manifest`;
}

export async function acquireLock(
  path: string,
  kind: LockInfo["kind"],
  port?: number,
  lookup: typeof lookupProcess = lookupProcess,
): Promise<ManifestLock> {
  const info: LockInfo = {
    kind,
    pid: process.pid,
    ...(port === undefined ? {} : { port }),
    nonce: randomUUID(),
    startedAt: new Date().toISOString(),
  };
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${info.nonce}.tmp`;
  await writeFile(temp, JSON.stringify(info));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await link(temp, path);
        return new ManifestLock(path, info);
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      const held = await readLock(path);
      if (held.kind === "valid") {
        if (await lockIsLive(held.info, lookup)) throw new LockHeldError(describeHolder(held.info));
      } else if (held.kind === "unreadable" && !(await unreadableIsStale(path))) {
        throw new LockHeldError(`${path} is unreadable and was written recently; try again`);
      }
      await removeStale(path, nonceOf(held));
    }
    throw new LockHeldError(`${path} changed while it was being replaced; try again`);
  } finally {
    await rm(temp, { force: true });
  }
}
