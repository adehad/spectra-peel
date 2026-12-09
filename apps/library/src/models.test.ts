import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS, type ModelSpec } from "@spectra-peel/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUNDLED_MODELS_DIR, addModel, ensureModel, modelStatus, type ModelDirs } from "./models";
import { removeTemp } from "./testing/temp";

const root = mkdtempSync(join(tmpdir(), "library-models-"));
const bytes = new TextEncoder().encode("tiny model bytes");
const sha256 = createHash("sha256").update(bytes).digest("hex");
let served: Uint8Array = bytes;
let hits = 0;
let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.setHeader("connection", "close");
    res.end(served);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  port = address.port;
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
  await removeTemp(root);
});

let count = 0;
const fresh = (): ModelDirs => {
  const dir = join(root, `case-${count++}`);
  mkdirSync(join(dir, "bundled"), { recursive: true });
  return { cache: join(dir, "cache"), bundled: join(dir, "bundled") };
};

const spec = (over: Partial<ModelSpec> = {}): ModelSpec => ({
  label: "Tiny",
  purpose: "test",
  sha256,
  bytes: bytes.byteLength,
  url: `http://127.0.0.1:${port}/tiny.onnx`,
  bundled: false,
  license: "MIT",
  ...over,
});

describe("ensureModel", () => {
  it("downloads, verifies and caches by hash, then reuses the file", async () => {
    const dirs = fresh();
    served = bytes;
    const before = hits;
    const file = await ensureModel("tiny", dirs, { tiny: spec() });
    expect(file).toBe(join(dirs.cache, `${sha256}.onnx`));
    expect(readFileSync(file)).toEqual(Buffer.from(bytes));
    await ensureModel("tiny", dirs, { tiny: spec() });
    expect(hits - before).toBe(1);
  });

  it("rejects a download with the wrong hash and leaves nothing behind", async () => {
    const dirs = fresh();
    served = new TextEncoder().encode("tiny model bytez");
    await expect(ensureModel("tiny", dirs, { tiny: spec() })).rejects.toThrow("does not match");
    expect(existsSync(dirs.cache) ? readdirSync(dirs.cache) : []).toEqual([]);
    served = bytes;
  });

  it("replaces a cached file whose hash no longer matches", async () => {
    const dirs = fresh();
    mkdirSync(dirs.cache, { recursive: true });
    writeFileSync(join(dirs.cache, `${sha256}.onnx`), "garbage of the same length");
    served = bytes;
    const file = await ensureModel("tiny", dirs, { tiny: spec() });
    expect(readFileSync(file)).toEqual(Buffer.from(bytes));
  });

  it("never loads a partial download", async () => {
    const dirs = fresh();
    mkdirSync(dirs.cache, { recursive: true });
    writeFileSync(join(dirs.cache, `${sha256}.123.part`), bytes);
    await expect(ensureModel("tiny", dirs, { tiny: spec({ url: null }) })).rejects.toThrow(
      "tiny is not hosted. Run: library models add tiny <file>",
    );
  });

  it("copies a bundled model without the network", async () => {
    const dirs = fresh();
    writeFileSync(join(dirs.bundled, "tiny.onnx"), bytes);
    const before = hits;
    await ensureModel("tiny", dirs, { tiny: spec({ url: "/models/tiny.onnx", bundled: true }) });
    expect(hits).toBe(before);
  });

  it("copies the real bundled DeepFilterNet3", async () => {
    const dirs = { cache: fresh().cache, bundled: BUNDLED_MODELS_DIR };
    const file = await ensureModel("dfn3-stream", dirs);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(MODELS["dfn3-stream"].sha256);
  });
});

describe("addModel", () => {
  it("copies a matching file in and refuses any other", async () => {
    const dirs = fresh();
    const wrong = join(root, "wrong.onnx");
    writeFileSync(wrong, "not the model");
    await expect(addModel("tiny", wrong, dirs, { tiny: spec({ url: null }) })).rejects.toThrow(
      `expected ${bytes.byteLength} bytes`,
    );
    expect(existsSync(join(dirs.cache, `${sha256}.onnx`))).toBe(false);
    const right = join(root, "right.onnx");
    writeFileSync(right, bytes);
    expect(await addModel("tiny", right, dirs, { tiny: spec({ url: null }) })).toBe(
      join(dirs.cache, `${sha256}.onnx`),
    );
  });
});

describe("modelStatus", () => {
  it("reports cache state, hash and source", async () => {
    const dirs = fresh();
    const specs = { tiny: spec(), hidden: spec({ url: null, sha256: "0".repeat(64) }) };
    await ensureModel("tiny", dirs, specs);
    expect(await modelStatus(dirs, specs)).toEqual([
      {
        id: "tiny",
        label: "Tiny",
        cached: true,
        hashOk: true,
        bytes: bytes.byteLength,
        source: specs.tiny.url,
      },
      {
        id: "hidden",
        label: "Tiny",
        cached: false,
        hashOk: null,
        bytes: bytes.byteLength,
        source: "not hosted",
      },
    ]);
  });
});
