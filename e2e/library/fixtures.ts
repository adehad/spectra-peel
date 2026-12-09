import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as base } from "@playwright/test";
import type { Paths } from "../../apps/library/src/build";
import { startServer, type Running } from "../../apps/library/src/server/main";
import { isRecord } from "../../apps/library/src/server/wire";
import { FIXTURE_RAW, copyOut, type Fixture } from "../../apps/library/src/testing/fixture";
import { inlineWorker } from "../../apps/library/src/workers";
import { fixtureFile } from "./env";

export { expect } from "@playwright/test";

/** The running copy of the fixture library that one spec file works on. */
export interface FixtureLibrary {
  url: string;
  ids: Fixture["ids"];
  paths: Paths;
}

let current: { library: FixtureLibrary; running: Running; root: string } | undefined;

function isFixture(value: unknown): value is Fixture {
  if (!isRecord(value)) return false;
  const paths = value["paths"];
  const ids = value["ids"];
  return (
    isRecord(paths) &&
    typeof paths["raw"] === "string" &&
    typeof paths["out"] === "string" &&
    isRecord(ids) &&
    Object.keys(FIXTURE_RAW).every((key) => typeof ids[key] === "string")
  );
}

function readFixture(): Fixture {
  const file = fixtureFile();
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isFixture(parsed)) throw new Error(`${file} is not a fixture; the library e2e global setup writes it`);
  return parsed;
}

/** Retries a removal that Windows refuses with EBUSY while a just-closed file handle lets go. */
const removeTree = (path: string): Promise<void> => rm(path, { recursive: true, force: true, maxRetries: 5 });

/** The spec file's running library: its URL, track ids and folders. */
export function library(): FixtureLibrary {
  if (current === undefined) throw new Error("this spec file did not call useFixtureLibrary()");
  return current.library;
}

/** Playwright's `test`, with `baseURL` pointing at the spec file's own server. */
export const test = base.extend({
  // Playwright resolves `baseURL` for `beforeAll` hooks too, before the hook in `useFixtureLibrary` has
  // started the server, so it cannot insist on one here.
  baseURL: async ({ baseURL: configured }, use) => {
    await use(current?.library.url ?? configured);
  },
});

/**
 * Gives the calling spec file its own server, on a free port, over its own copy of the fixture library, so
 * no spec sees another's edits and the files pass in any order. Call it once at the top of each spec file.
 */
export function useFixtureLibrary(): void {
  test.beforeAll(async () => {
    const fixture = readFixture();
    const root = await mkdtemp(join(tmpdir(), "library-e2e-"));
    try {
      const paths = copyOut(fixture, join(root, "out"));
      const running = await startServer({
        paths,
        port: 0,
        host: "127.0.0.1",
        jobs: 2,
        spawn: inlineWorker,
        dist: resolve(import.meta.dirname, "../../apps/library/dist"),
      });
      current = {
        library: { url: `http://127.0.0.1:${running.port}`, ids: fixture.ids, paths },
        running,
        root,
      };
    } catch (error) {
      await removeTree(root);
      throw error;
    }
  });
  test.afterAll(async () => {
    const done = current;
    current = undefined;
    if (done === undefined) return;
    try {
      await done.running.app.runner.idle();
      await done.running.close();
    } finally {
      await removeTree(done.root);
    }
  });
}
