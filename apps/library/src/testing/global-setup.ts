import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { makeFixture, type Fixture } from "./fixture";
import { removeTemp } from "./temp";

declare module "vitest" {
  export interface ProvidedContext {
    fixture: Fixture;
  }
}

/**
 * Encodes and analyses the fixture library once per run, so test files running in parallel do not each run
 * ffmpeg. Test files read the input folder and write only to a copy of the output folder from `copyOut`.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const root = await mkdtemp(join(tmpdir(), "library-fixture-"));
  try {
    project.provide("fixture", await makeFixture(root));
  } catch (error) {
    await removeTemp(root);
    throw error;
  }
  return () => removeTemp(root);
}
