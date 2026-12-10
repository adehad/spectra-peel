import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODELS, MODEL_IDS, SPEAKER_MODELS, type ModelId, type ModelSpec } from "@spectra-peel/engine";
import type { Manifest } from "./manifest";
import { renameReplacing } from "./replace";
import { fetchBytes } from "./ytdlp";

const DOWNLOAD_TIMEOUT_MS = 600_000;

/** Where the web app ships its bundled models. */
export const BUNDLED_MODELS_DIR = fileURLToPath(new URL("../../web/public/models/", import.meta.url));

export interface ModelDirs {
  cache: string;
  bundled: string;
}

export const modelDirs = (outDir: string): ModelDirs => ({
  cache: join(outDir, "models"),
  bundled: BUNDLED_MODELS_DIR,
});

export type ModelSpecs = Readonly<Record<string, ModelSpec>>;

export const isModelId = (value: string): value is ModelId => MODEL_IDS.some((id) => id === value);

export const STAGE_MODELS: { denoise: readonly ModelId[]; singerSplit: readonly ModelId[] } = {
  denoise: ["htdemucs-stems", "dfn3-stream"],
  singerSplit: SPEAKER_MODELS,
};

/** Paths already hashed by this process. */
const verified = new Set<string>();

function specOf(id: string, specs: ModelSpecs): ModelSpec {
  const spec = specs[id];
  if (spec === undefined) throw new Error(`unknown model ${id}; known: ${Object.keys(specs).join(", ")}`);
  return spec;
}

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function matches(path: string, spec: ModelSpec): Promise<boolean> {
  try {
    if ((await stat(path)).size !== spec.bytes) return false;
  } catch {
    return false;
  }
  return sha256Of(await readFile(path)) === spec.sha256;
}

/** Writes to `<sha256>.<pid>.part`, so a crash never leaves a file that looks complete. */
async function install(bytes: Uint8Array, target: string, spec: ModelSpec, from: string): Promise<void> {
  if (bytes.byteLength !== spec.bytes)
    throw new Error(`${from}: expected ${spec.bytes} bytes, got ${bytes.byteLength}`);
  const actual = sha256Of(bytes);
  if (actual !== spec.sha256) throw new Error(`${from}: SHA-256 ${actual} does not match ${spec.sha256}`);
  const part = join(target, "..", `${spec.sha256}.${process.pid}.part`);
  await mkdir(join(target, ".."), { recursive: true });
  try {
    await writeFile(part, bytes);
    await renameReplacing(part, target);
  } finally {
    await rm(part, { force: true });
  }
}

const notHostedHint = (id: string): string => `${id} is not hosted. Run: library models add ${id} <file>`;

/**
 * Why `ids` cannot run here, or undefined when they can: a model that is not hosted and not in the cache
 * waits for `library models add`. Checks presence only, not the hash.
 */
export async function unavailableHint(ids: readonly ModelId[], dirs: ModelDirs): Promise<string | undefined> {
  for (const id of ids) {
    const spec = MODELS[id];
    if (spec.url === null && !(await exists(join(dirs.cache, `${spec.sha256}.onnx`))))
      return notHostedHint(id);
  }
  return undefined;
}

/** The verified model file, from the cache, the bundled copy or its URL. */
export async function ensureModel(id: string, dirs: ModelDirs, specs: ModelSpecs = MODELS): Promise<string> {
  const spec = specOf(id, specs);
  const target = join(dirs.cache, `${spec.sha256}.onnx`);
  if (verified.has(target)) return target;
  if (await exists(target)) {
    if (await matches(target, spec)) {
      verified.add(target);
      return target;
    }
    await rm(target, { force: true });
  }
  if (spec.url === null) throw new Error(notHostedHint(id));
  if (spec.bundled) {
    const source = join(dirs.bundled, basename(spec.url));
    await install(new Uint8Array(await readFile(source)), target, spec, source);
  } else {
    await install(await fetchBytes(spec.url, DOWNLOAD_TIMEOUT_MS), target, spec, spec.url);
  }
  verified.add(target);
  return target;
}

export async function addModel(
  id: string,
  file: string,
  dirs: ModelDirs,
  specs: ModelSpecs = MODELS,
): Promise<string> {
  const spec = specOf(id, specs);
  const target = join(dirs.cache, `${spec.sha256}.onnx`);
  await install(new Uint8Array(await readFile(file)), target, spec, file);
  verified.add(target);
  return target;
}

export interface ModelStatus {
  id: string;
  label: string;
  cached: boolean;
  /** Null when not cached. */
  hashOk: boolean | null;
  bytes: number;
  source: string;
}

export async function modelStatus(dirs: ModelDirs, specs: ModelSpecs = MODELS): Promise<ModelStatus[]> {
  const out: ModelStatus[] = [];
  for (const [id, spec] of Object.entries(specs)) {
    const file = join(dirs.cache, `${spec.sha256}.onnx`);
    const cached = await exists(file);
    out.push({
      id,
      label: spec.label,
      cached,
      hashOk: cached ? await matches(file, spec) : null,
      bytes: spec.bytes,
      source: spec.bundled ? "bundled" : (spec.url ?? "not hosted"),
    });
  }
  return out;
}

/** Models the enabled stages of kept tracks need. */
export function neededModels(manifest: Manifest): ModelId[] {
  const ids = new Set<ModelId>();
  for (const t of manifest.tracks) {
    if (t.excluded === true) continue;
    if (t.stages.denoise) for (const id of STAGE_MODELS.denoise) ids.add(id);
    if (t.stages.singerSplit) for (const id of STAGE_MODELS.singerSplit) ids.add(id);
  }
  return [...ids];
}
