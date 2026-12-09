/**
 * Runs DeepFilterNet3 through onnxruntime-node and `OrtDfn3` under Bun, the runtime the CLI uses, on 1 s of
 * noise. Skipped only when the bundled model file is absent.
 */
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Dfn3Stream, MODELS, concatFloat32 } from "@spectra-peel/engine";
import { OrtDfn3 } from "@spectra-peel/ort-models";
import { BUNDLED_MODELS_DIR } from "../models";
import { createNodeSession, loadOrt } from "../ort";
import { lcg } from "./audio";
import { removeTemp } from "./temp";

const url = MODELS["dfn3-stream"].url;
const bundled = url === null ? undefined : join(BUNDLED_MODELS_DIR, basename(url));
if (bundled === undefined || !existsSync(bundled)) {
  console.log(`skipped: no DeepFilterNet3 model at ${bundled ?? BUNDLED_MODELS_DIR}`);
} else {
  const ort = await loadOrt();
  if (ort === null) throw new Error("onnxruntime-node ships no binary for this platform");
  const cache = await mkdtemp(join(tmpdir(), "library-ort-smoke-"));
  try {
    const session = await createNodeSession(ort, "dfn3-stream", { cache, bundled: BUNDLED_MODELS_DIR });
    try {
      const rand = lcg(1);
      const input = Float32Array.from({ length: 48_000 }, () => 0.4 * rand());
      const stream = new Dfn3Stream(new OrtDfn3(ort, session));
      const output = concatFloat32([await stream.push(input), await stream.finish()]);
      if (output.length !== input.length)
        throw new Error(`DFN3 returned ${output.length} samples for ${input.length}`);
      if (!output.every((v) => Number.isFinite(v)))
        throw new Error("DFN3 returned a sample that is not a finite number");
      console.log(`ort smoke passed: ${input.length} samples in, ${output.length} out`);
    } finally {
      await session.release();
    }
  } finally {
    await removeTemp(cache);
  }
}
