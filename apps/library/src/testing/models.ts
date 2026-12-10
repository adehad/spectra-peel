import { existsSync } from "node:fs";
import { addModel, type ModelDirs } from "../models";

/** HT-Demucs is not hosted, so tests that run it read the file this variable names, and skip without it. */
export const STEMS_MODEL_VAR = "SPECTRA_STEMS_MODEL";

/** The htdemucs-stems.onnx file the environment points at, or undefined when it names none that exists. */
export function stemsModelFile(): string | undefined {
  const file = process.env[STEMS_MODEL_VAR];
  return file !== undefined && existsSync(file) ? file : undefined;
}

/** Copies the HT-Demucs file into `dirs`' cache, checking its hash; throws when the environment names none. */
export async function addStemsModel(dirs: ModelDirs): Promise<void> {
  const file = stemsModelFile();
  if (file === undefined) throw new Error(`set ${STEMS_MODEL_VAR} to htdemucs-stems.onnx`);
  await addModel("htdemucs-stems", file, dirs);
}
