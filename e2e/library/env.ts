import { join } from "node:path";

/** Names the temp folder where the global setup built the fixture library; Playwright workers inherit it. */
export const E2E_ROOT_VAR = "LIBRARY_E2E_ROOT";

/** The fixture library description that every spec file copies from. */
export function fixtureFile(): string {
  const root = process.env[E2E_ROOT_VAR];
  if (root === undefined) throw new Error(`${E2E_ROOT_VAR} is unset; the library e2e global setup sets it`);
  return join(root, "fixture.json");
}
