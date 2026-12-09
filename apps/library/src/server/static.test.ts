import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newManifest, saveManifest } from "../manifest";
import { removeTemp } from "../testing/temp";
import { manifestFile, startServer, type Running } from "./main";

const dir = mkdtempSync(join(tmpdir(), "library-static-"));
const paths = { raw: join(dir, "raw"), out: join(dir, "out") };
const dist = join(dir, "dist");
let running: Running;

beforeAll(async () => {
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Library curation</title>");
  writeFileSync(join(dist, "assets", "app.js"), "export {};");
  await saveManifest(manifestFile(paths), newManifest());
  running = await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 1, dist });
});

afterAll(async () => {
  await running.close();
  await removeTemp(dir);
});

const get = (path: string): Promise<Response> => fetch(`http://127.0.0.1:${running.port}${path}`);

describe("static client", () => {
  it("serves index.html at the root and assets by path", async () => {
    const index = await get("/");
    expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await index.text()).toContain("Library curation");
    expect((await get("/assets/app.js")).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  });

  it("answers HEAD with the headers only, and refuses other methods", async () => {
    const head = await fetch(`http://127.0.0.1:${running.port}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await head.text()).toBe("");
    expect((await fetch(`http://127.0.0.1:${running.port}/`, { method: "POST" })).status).toBe(404);
  });

  it("serves nothing outside dist and keeps unknown API paths as JSON 404s", async () => {
    expect((await get("/..%2fout%2fmanifest.json")).status).toBe(404);
    expect((await get("/missing.js")).status).toBe(404);
    const api = await get("/api/nope");
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: "no route for GET /api/nope" });
  });
});
