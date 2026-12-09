import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { foldersOverlap } from "../build";
import { DEFAULT_PORT, startServer } from "./main";

const { values } = parseArgs({
  options: {
    raw: { type: "string", default: ".library" },
    out: { type: "string", default: ".library-out" },
    port: { type: "string", default: String(DEFAULT_PORT) },
    host: { type: "string", default: "0.0.0.0" },
    jobs: { type: "string", default: "4" },
  },
});

function whole(label: string, text: string, min: number, max: number): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`--${label} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function lanUrls(port: number): string[] {
  const urls = [`http://localhost:${port}`];
  for (const list of Object.values(networkInterfaces())) {
    for (const address of list ?? []) {
      if (address.family === "IPv4" && !address.internal) urls.push(`http://${address.address}:${port}`);
    }
  }
  return urls;
}

/**
 * `process.exit` runs the exit hook `startServer` sets once it holds the lock, which frees the lock
 * synchronously. A graceful close could wait on a running job or a slow client.
 */
const exitWith = (code: number) => (): void => {
  process.exit(code);
};

async function main(): Promise<void> {
  process.once("SIGINT", exitWith(130));
  process.once("SIGTERM", exitWith(143));
  const paths = { raw: resolve(values.raw), out: resolve(values.out) };
  if (foldersOverlap(paths.raw, paths.out)) {
    throw new Error(
      `--raw (${paths.raw}) and --out (${paths.out}) must not be the same or inside each other`,
    );
  }
  const dist = resolve(import.meta.dirname, "../../dist");
  if (!existsSync(join(dist, "index.html"))) {
    console.warn("the client is not built; run `bun run --cwd apps/library build:web` first");
  }
  const running = await startServer({
    paths,
    port: whole("port", values.port, 0, 65_535),
    host: values.host,
    jobs: whole("jobs", values.jobs, 1, 64),
    dist,
  });
  for (const url of lanUrls(running.port)) console.log(`curation app on ${url}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
