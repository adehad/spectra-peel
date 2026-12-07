import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  LockHeldError,
  ManifestLock,
  acquireLock,
  lookupProcess,
  serverAlive,
  withLock,
  type LockInfo,
  type ProcessLookup,
} from "./lock";
import { removeTemp } from "./testing/temp";

const GONE: typeof lookupProcess = () => Promise.resolve({ kind: "gone" });
const runningSince =
  (startedAt: number): typeof lookupProcess =>
  () =>
    Promise.resolve({ kind: "running", startedAt });
/** A holder that started before any lock these tests write. */
const LIVE = runningSince(0);
/** This process runs; every other pid has exited. */
const ONLY_SELF: typeof lookupProcess = (pid) => (pid === process.pid ? LIVE(pid) : GONE(pid));

const dir = mkdtempSync(join(tmpdir(), "library-lock-"));
afterAll(() => removeTemp(dir));

let count = 0;
const fresh = (): string => join(dir, `lock-${count++}.json`);

async function healthServer(nonce: string): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    res.setHeader("connection", "close");
    if (req.url === "/api/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ nonce }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  return { port: address.port, server };
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}

async function closedPort(): Promise<number> {
  const { port, server } = await healthServer("gone");
  await stop(server);
  return port;
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await once(child, "exit");
  if (pid === undefined) throw new Error("child had no pid");
  return pid;
}

function writeLock(path: string, info: Partial<LockInfo> = {}): void {
  writeFileSync(
    path,
    JSON.stringify({
      kind: "cli",
      pid: process.pid,
      nonce: "old",
      startedAt: new Date().toISOString(),
      ...info,
    }),
  );
}

describe("serverAlive", () => {
  it("is true only when the server answers with the same nonce", async () => {
    const { port, server } = await healthServer("n1");
    try {
      expect(await serverAlive(port, "n1")).toBe(true);
      expect(await serverAlive(port, "n2")).toBe(false);
    } finally {
      await stop(server);
    }
  });

  it("is false when nothing listens", async () => {
    expect(await serverAlive(await closedPort(), "n1")).toBe(false);
  });
});

/**
 * PowerShell that cannot start within the lookup's time limit on a busy machine reads as "unknown", which is
 * the lookup saying it could not tell, so ask again. Three lookups fit in the project's test timeout.
 */
async function lookupAnswered(pid: number): Promise<ProcessLookup> {
  let found = await lookupProcess(pid);
  for (let attempt = 1; found.kind === "unknown" && attempt < 3; attempt++) found = await lookupProcess(pid);
  return found;
}

describe("lookupProcess", () => {
  it("reads this process's start time and reports an exited process as gone", async () => {
    const found = await lookupAnswered(process.pid);
    const startedAt = found.kind === "running" ? found.startedAt : Infinity;
    expect(startedAt).toBeLessThanOrEqual(Date.now());
    expect(await lookupProcess(await exitedPid())).toEqual({ kind: "gone" });
  });
});

describe("acquireLock", () => {
  it("lets one writer at a time hold the lock", async () => {
    const path = fresh();
    const first = await acquireLock(path, "cli");
    await expect(acquireLock(path, "cli", undefined, LIVE)).rejects.toThrow(LockHeldError);
    await first.release();
    const second = await acquireLock(path, "cli");
    expect(existsSync(path)).toBe(true);
    await second.release();
    expect(existsSync(path)).toBe(false);
  });

  it("replaces a CLI lock whose process has exited", async () => {
    const path = fresh();
    writeLock(path, { pid: 4242 });
    const lock = await acquireLock(path, "cli", undefined, GONE);
    expect(lock.info.nonce).not.toBe("old");
    await lock.release();
  });

  it("replaces a CLI lock written before its pid's process started", async () => {
    const path = fresh();
    writeLock(path, { startedAt: new Date(0).toISOString() });
    const lock = await acquireLock(path, "cli", undefined, runningSince(Date.now()));
    expect(lock.info.nonce).not.toBe("old");
    await lock.release();
  });

  it("refuses while a server answers its health check with the lock's nonce", async () => {
    const path = fresh();
    const { port, server } = await healthServer("live");
    try {
      writeLock(path, { kind: "server", port, nonce: "live" });
      await expect(acquireLock(path, "cli", undefined, GONE)).rejects.toThrow("curation server");
    } finally {
      await stop(server);
    }
  });

  it("refuses a server lock whose health check fails while its process still runs", async () => {
    const path = fresh();
    writeLock(path, { kind: "server", port: await closedPort(), nonce: "busy" });
    await expect(acquireLock(path, "cli", undefined, LIVE)).rejects.toThrow("curation server");
  });

  it("replaces a server lock whose port answers another nonce or nothing and whose process has exited", async () => {
    const answering = fresh();
    const { port, server } = await healthServer("new");
    try {
      writeLock(answering, { kind: "server", port, nonce: "old" });
      await (await acquireLock(answering, "cli", undefined, GONE)).release();
    } finally {
      await stop(server);
    }
    const silent = fresh();
    writeLock(silent, { kind: "server", port: await closedPort(), nonce: "old" });
    await (await acquireLock(silent, "cli", undefined, GONE)).release();
    expect(existsSync(answering)).toBe(false);
    expect(existsSync(silent)).toBe(false);
  });

  it("lets exactly one of two racers replace a stale lock", async () => {
    const path = fresh();
    writeLock(path, { pid: 4242 });
    const results = await Promise.allSettled([
      acquireLock(path, "cli", undefined, ONLY_SELF),
      acquireLock(path, "cli", undefined, ONLY_SELF),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBeInstanceOf(LockHeldError);
    for (const r of won) await r.value.release();
    expect(existsSync(path)).toBe(false);
  });

  it("refuses an unreadable lock that was written recently", async () => {
    const path = fresh();
    writeFileSync(path, "");
    await expect(acquireLock(path, "cli")).rejects.toThrow(LockHeldError);
    expect(existsSync(path)).toBe(true);
  });

  it("replaces an unreadable lock older than a minute", async () => {
    const path = fresh();
    writeFileSync(path, "{not json");
    const old = new Date(Date.now() - 120_000);
    utimesSync(path, old, old);
    const lock = await acquireLock(path, "cli");
    expect(lock.info.pid).toBe(process.pid);
    await lock.release();
  });

  it("treats a holder that cannot be looked up as running", async () => {
    const path = fresh();
    writeLock(path);
    await expect(
      acquireLock(path, "cli", undefined, () => Promise.resolve({ kind: "unknown" })),
    ).rejects.toThrow(LockHeldError);
    expect(existsSync(path)).toBe(true);
  });

  it("does not remove a lock that now belongs to someone else", async () => {
    const path = fresh();
    const lock = await acquireLock(path, "cli");
    writeFileSync(path, JSON.stringify({ ...lock.info, nonce: "other" }));
    await lock.release();
    expect(existsSync(path)).toBe(true);
  });
});

describe("withLock", () => {
  it("releases the lock and removes its process handlers", async () => {
    const before = process.listenerCount("SIGINT");
    const lock = await acquireLock(fresh(), "cli");
    await withLock(lock, () => {
      expect(process.listenerCount("SIGINT")).toBe(before + 1);
      return Promise.resolve();
    });
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(existsSync(lock.path)).toBe(false);
  });

  it("keeps the work's error when the release also fails", async () => {
    class FailingRelease extends ManifestLock {
      override release(): Promise<void> {
        return Promise.reject(new Error("release failed"));
      }
    }
    const real = await acquireLock(fresh(), "cli");
    const lock = new FailingRelease(real.path, real.info);
    await expect(withLock(lock, () => Promise.reject(new Error("work failed")))).rejects.toThrow(
      "work failed",
    );
    await expect(withLock(lock, () => Promise.resolve())).rejects.toThrow("release failed");
    await real.release();
  });

  it("removes only its own lock synchronously", async () => {
    const lock = await acquireLock(fresh(), "cli");
    lock.releaseSync();
    expect(existsSync(lock.path)).toBe(false);
    writeFileSync(lock.path, JSON.stringify({ ...lock.info, nonce: "other" }));
    lock.releaseSync();
    expect(existsSync(lock.path)).toBe(true);
  });
});
