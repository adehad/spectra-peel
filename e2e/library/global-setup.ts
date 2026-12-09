import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeFixture } from "../../apps/library/src/testing/fixture";
import { E2E_ROOT_VAR, fixtureFile } from "./env";

/**
 * Builds the client and the fixture library once per run, in a fresh temp folder that the returned teardown
 * removes; each spec file serves its own copy of the library.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const built = spawnSync("bun", ["run", "--cwd", "apps/library", "build:web"], {
    stdio: "inherit",
    cwd: resolve(import.meta.dirname, "../.."),
  });
  if (built.status !== 0) {
    const reason = built.error === undefined ? `exited with ${built.status}` : built.error.message;
    throw new Error(`building the client failed: ${reason}`);
  }
  const root = await mkdtemp(join(tmpdir(), "spectra-library-e2e-"));
  const teardown = (): Promise<void> => rm(root, { recursive: true, force: true, maxRetries: 5 });
  try {
    process.env[E2E_ROOT_VAR] = root;
    const fixture = await makeFixture(join(root, "fixture"));
    writeFileSync(fixtureFile(), JSON.stringify(fixture));
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
