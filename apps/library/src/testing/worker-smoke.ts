/** Builds synthetic tracks on real worker threads under Bun, then runs the CLI on them; vitest uses inline workers. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import { libraryDir, templatesDir } from "../build";
import { loadTemplates } from "../chime";
import { allocatePath, assignPaths } from "../ledger";
import { newManifest } from "../manifest";
import { scan } from "../scan";
import { applyTrackOutput } from "../track-work";
import { withWorkers } from "../workers";
import { writeAudio } from "./audio";
import { removeTemp } from "./temp";

const RATE = 48_000;
const root = mkdtempSync(join(tmpdir(), "library-worker-smoke-"));
const paths = { raw: join(root, "raw"), out: join(root, "out") };

const tone = (hz: number): Float32Array =>
  Float32Array.from({ length: 4 * RATE }, (_, i) => 0.1 * Math.sin((2 * Math.PI * hz * i) / RATE));

function cli(...args: string[]): void {
  const out = join(root, "cli-out");
  const result = spawnSync(
    "bun",
    ["run", "library", ...args, "--jobs", "2", "--raw", paths.raw, "--out", out],
    {
      stdio: "inherit",
    },
  );
  if (result.status !== 0) throw new Error(`bun run library ${args.join(" ")} exited with ${result.status}`);
}

try {
  mkdirSync(join(paths.raw, "Dhikr", "W"), { recursive: true });
  for (const n of [1, 2, 3, 4])
    writeAudio(join(paths.raw, "Dhikr", "W", `0${n} Tone ${n}.wav`), tone(200 + 100 * n), RATE);
  const manifest = newManifest();
  const { failed } = await scan(paths.raw, manifest);
  if (failed.length > 0) throw new Error("scan failed");
  const templates = await loadTemplates(templatesDir(paths));
  assignPaths(manifest);
  const threads = new Set<number>();
  await withWorkers(2, (workers) =>
    Promise.all(
      manifest.tracks.map(async (track) => {
        allocatePath(manifest, track);
        const output = await workers.run(
          { kind: "build", track, ledger: { ...manifest.paths }, force: false },
          { paths, templates },
        );
        applyTrackOutput(track, output);
        threads.add(output.threadId);
      }),
    ),
  );
  if (threads.has(threadId)) throw new Error("a build ran on the main thread");
  if (threads.size !== 2) throw new Error(`builds ran on ${threads.size} threads, expected 2`);
  for (const track of manifest.tracks) {
    const output = track.result?.output;
    if (output === undefined || !existsSync(join(libraryDir(paths), output)))
      throw new Error(`${track.id} has no output`);
  }
  cli("scan");
  cli("analyse");
  cli("build");
  console.log(
    `worker smoke passed: ${manifest.tracks.length} tracks built on ${threads.size} threads, CLI ok`,
  );
} finally {
  await removeTemp(root);
}
