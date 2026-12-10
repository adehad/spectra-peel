import { availableParallelism } from "node:os";
import type { ModelId } from "@spectra-peel/engine";
import type { InferenceSession } from "onnxruntime-node";
import { ensureModel, type ModelDirs } from "./models";

export type OrtNode = typeof import("onnxruntime-node");
export type OrtLoader = () => Promise<OrtNode | null>;

const NO_ORT_BINARY = process.platform === "darwin" && process.arch === "x64";

/**
 * Null on macOS Intel, where onnxruntime-node ships no binary and model stages are unavailable. Anywhere
 * else a failed import is a broken install, so it is thrown rather than read as "unavailable".
 */
export const loadOrt: OrtLoader = async () => {
  try {
    return await import("onnxruntime-node");
  } catch (error) {
    if (NO_ORT_BINARY) return null;
    throw new Error("onnxruntime-node failed to load", { cause: error });
  }
};

export const ortThreads = (): number => Math.max(1, Math.min(availableParallelism(), 8));
export const ortDevice = (): string => `CPU, ${ortThreads()} threads`;

export async function createNodeSession(
  ort: OrtNode,
  id: ModelId,
  dirs: ModelDirs,
): Promise<InferenceSession> {
  const file = await ensureModel(id, dirs);
  return ort.InferenceSession.create(file, {
    executionProviders: ["cpu"],
    intraOpNumThreads: ortThreads(),
    // Errors only: at the default level every session prints its graph optimiser's warnings to stderr.
    logSeverityLevel: 3,
    // With its memory pattern on, ORT's CPU arena holds about 4.9 GB for one HT-Demucs segment instead of
    // 2.6 GB, at the same speed.
    enableMemPattern: id !== "htdemucs-stems",
  });
}
