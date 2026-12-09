import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { startServer } from "../server/main";
import { makeFixture } from "./fixture";

const { values } = parseArgs({
  options: { root: { type: "string" }, port: { type: "string", default: "4176" } },
});

async function main(): Promise<void> {
  if (values.root === undefined) throw new Error("--root is required");
  const root = resolve(values.root);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const fixture = await makeFixture(root);
  const running = await startServer({
    paths: fixture.paths,
    port: Number(values.port),
    host: "127.0.0.1",
    jobs: 2,
    dist: resolve(import.meta.dirname, "../../dist"),
  });
  console.log(`fixture library server on http://127.0.0.1:${running.port}`);
  const stop = (): void => {
    void running.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
