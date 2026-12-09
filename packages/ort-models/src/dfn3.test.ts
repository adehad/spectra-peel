import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Dfn3Stream, MODELS, concatFloat32 } from "@spectra-peel/engine";
import { describe, expect, it } from "vitest";
import { OrtDfn3 } from "./dfn3";

const MODEL = fileURLToPath(
  new URL("../../../apps/web/public/models/deepfilter-stream.onnx", import.meta.url),
);
const ort = await import("onnxruntime-node").catch(() => null);

function noise(seconds: number, seed: number): Float32Array {
  let s = seed;
  return Float32Array.from({ length: seconds * 48_000 }, () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return 0.2 * (s / 2 ** 31 - 0.5);
  });
}

const rmsDb = (x: Float32Array): number => 10 * Math.log10(x.reduce((a, v) => a + v * v, 0) / x.length);

describe.skipIf(ort === null || !existsSync(MODEL))("OrtDfn3 under onnxruntime-node", () => {
  it("is the pinned bundled model", () => {
    expect(createHash("sha256").update(readFileSync(MODEL)).digest("hex")).toBe(MODELS["dfn3-stream"].sha256);
  });

  it("removes at least 10 dB of white noise and keeps the length", async () => {
    if (ort === null) throw new Error("onnxruntime-node did not load");
    const session = await ort.InferenceSession.create(MODEL, { executionProviders: ["cpu"] });
    try {
      const input = noise(5, 1);
      const stream = new Dfn3Stream(new OrtDfn3(ort, session));
      const output = concatFloat32([await stream.push(input), await stream.finish()]);
      expect(output.length).toBe(input.length);
      expect(rmsDb(input.subarray(48_000)) - rmsDb(output.subarray(48_000))).toBeGreaterThanOrEqual(10);
    } finally {
      await session.release();
    }
  });
});
