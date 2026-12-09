import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUNDLED_MODELS_DIR } from "./models";
import { createNodeSession, loadOrt, ortDevice } from "./ort";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-ort-"));
afterAll(() => removeTemp(dir));
const ort = await loadOrt();

describe("loadOrt", () => {
  it.skipIf(process.platform === "darwin" && process.arch === "x64")(
    "loads onnxruntime-node wherever it ships a binary",
    () => {
      expect(ort).not.toBeNull();
    },
  );
});

describe.skipIf(ort === null)("createNodeSession", () => {
  it("opens the cached DeepFilterNet3 on the CPU", async () => {
    if (ort === null) throw new Error("onnxruntime-node did not load");
    const session = await createNodeSession(ort, "dfn3-stream", { cache: dir, bundled: BUNDLED_MODELS_DIR });
    try {
      expect(session.inputNames).toContain("feat_erb");
      expect(ortDevice()).toMatch(/^CPU, \d+ threads$/);
    } finally {
      await session.release();
    }
  });
});
