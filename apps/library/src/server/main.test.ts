import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { request } from "node:http";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LockHeldError, acquireLock, serverAlive } from "../lock";
import { DEFAULT_STAGES, newManifest, saveManifest } from "../manifest";
import { EventReader, call, startOn } from "../testing/server";
import { removeTemp } from "../testing/temp";
import { lockFile, manifestFile } from "./main";
import { ManifestChangedError } from "./store";

const dir = mkdtempSync(join(tmpdir(), "library-main-"));
const paths = { raw: join(dir, "raw"), out: join(dir, "out") };

beforeAll(async () => {
  await saveManifest(manifestFile(paths), newManifest());
});
afterAll(() => removeTemp(dir));

/** Sends exactly the headers given, which `fetch` would not: it sets Host itself. */
function statusFor(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/health", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

const otherAddress = Object.values(networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((a) => a.family === "IPv4" && !a.internal)?.address;

describe("startServer", () => {
  it("answers the health check with its lock's nonce, so CLI writes refuse while it runs", async () => {
    const running = await startOn(paths);
    try {
      expect(await serverAlive(running.port, running.lock.info.nonce)).toBe(true);
      await expect(acquireLock(lockFile(paths), "cli")).rejects.toThrow(LockHeldError);
    } finally {
      await running.close();
    }
    expect(existsSync(lockFile(paths))).toBe(false);
  });

  it("does not start while a live CLI holds the lock", async () => {
    const cli = await acquireLock(lockFile(paths), "cli");
    try {
      await expect(startOn(paths)).rejects.toThrow(LockHeldError);
    } finally {
      await cli.release();
    }
  });

  it("frees the lock when the process exits without closing the server", () => {
    const child = spawnSync(
      "bun",
      [join(import.meta.dirname, "../testing/exit-while-serving.ts"), paths.raw, paths.out],
      { encoding: "utf8" },
    );
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe("locked");
    expect(existsSync(lockFile(paths))).toBe(false);
  });

  it("stops listening for process exit once closed", async () => {
    const before = process.listenerCount("exit");
    const running = await startOn(paths);
    expect(process.listenerCount("exit")).toBe(before + 1);
    await running.close();
    expect(process.listenerCount("exit")).toBe(before);
  });

  it("tells event-stream clients when saving stops, and greets later clients as blocked", async () => {
    const running = await startOn(paths);
    const events = await EventReader.open(running.port);
    try {
      expect(await events.next()).toMatchObject({ type: "hello", blocked: false });
      await saveManifest(
        manifestFile(paths),
        newManifest([
          {
            id: "outside",
            raw: "Dhikr/outside.mp3",
            category: "Dhikr",
            info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 1 },
            tags: {},
            stages: { ...DEFAULT_STAGES },
            rev: 0,
            flags: [],
          },
        ]),
      );
      await expect(running.app.store.save()).rejects.toThrow(ManifestChangedError);
      expect(await events.next()).toEqual({ type: "manifest", blocked: true });
      const later = await EventReader.open(running.port);
      try {
        expect(await later.next()).toMatchObject({ type: "hello", blocked: true });
      } finally {
        later.close();
      }
    } finally {
      events.close();
      await running.close();
    }
  });

  it("answers 404 as JSON for an unknown route", async () => {
    const running = await startOn(paths);
    try {
      expect(await call(running.port, "GET", "/api/nope")).toEqual({
        status: 404,
        body: { error: "no route for GET /api/nope" },
      });
    } finally {
      await running.close();
    }
  });

  it("answers only a Host that names this machine on its own port, so a rebinding name is refused", async () => {
    const running = await startOn(paths);
    const { port } = running;
    try {
      expect(await statusFor(port, { host: `127.0.0.1:${port}` })).toBe(200);
      expect(await statusFor(port, { host: `localhost:${port}` })).toBe(200);
      expect(await statusFor(port, { host: `[::1]:${port}` })).toBe(200);
      expect(await statusFor(port, { host: `evil.example:${port}` })).toBe(403);
      expect(await statusFor(port, { host: `127.0.0.1:${port + 1}` })).toBe(403);
      expect(await statusFor(port, { host: "127.0.0.1" })).toBe(403);
    } finally {
      await running.close();
    }
  });

  it("answers a Host naming this machine's hostname, bare or with .local or .lan, in any case", async () => {
    const running = await startOn(paths);
    const { port } = running;
    const name = hostname();
    try {
      for (const host of [name, name.toUpperCase(), `${name}.local`, `${name.toLowerCase()}.LAN`]) {
        expect(await statusFor(port, { host: `${host}:${port}` })).toBe(200);
      }
      expect(await statusFor(port, { host: `${name}.example:${port}` })).toBe(403);
      expect(await statusFor(port, { host: `${name}.local:${port + 1}` })).toBe(403);
    } finally {
      await running.close();
    }
  });

  it.runIf(otherAddress !== undefined)(
    "answers a Host naming one of this machine's LAN addresses",
    async () => {
      const running = await startOn(paths);
      try {
        expect(await statusFor(running.port, { host: `${otherAddress}:${running.port}` })).toBe(200);
      } finally {
        await running.close();
      }
    },
  );

  it("refuses a request whose Origin is another site", async () => {
    const running = await startOn(paths);
    const host = `127.0.0.1:${running.port}`;
    try {
      expect(await statusFor(running.port, { host, origin: `http://${host}` })).toBe(200);
      expect(await statusFor(running.port, { host, origin: "http://evil.example" })).toBe(403);
      expect(await statusFor(running.port, { host, origin: `http://localhost:${running.port}` })).toBe(403);
      expect(await statusFor(running.port, { host, origin: "null" })).toBe(403);
    } finally {
      await running.close();
    }
  });

  it("reads a request target as a path, never as a host", async () => {
    const running = await startOn(paths);
    try {
      expect(await call(running.port, "GET", "//evil/x")).toEqual({
        status: 404,
        body: { error: "no route for GET //evil/x" },
      });
      expect(await call(running.port, "GET", "//?")).toEqual({
        status: 404,
        body: { error: "no route for GET //" },
      });
    } finally {
      await running.close();
    }
  });
});
