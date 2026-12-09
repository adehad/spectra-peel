import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Manifest, Track } from "./manifest";

export const stagesRoot = (outDir: string): string => join(outDir, "stages");

/** Relative to the output root. */
export const stageFile = (id: string, stage: string, key: string, ext: string): string =>
  `stages/${id}/${stage}-${key.slice(0, 12)}${ext}`;

/** Chains a stage's output to its input: `prevKey` is the previous stage's key, or the input's stamp. */
export function stageKey(
  stage: string,
  version: number,
  prevKey: string,
  params: unknown,
  models: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([stage, version, prevKey, params, models]))
    .digest("hex");
}

/** File names under `stages/<id>/` that the track's results still use. */
export function stageNames(track: Track): string[] {
  const leveller = track.stageResults?.leveller;
  return leveller === undefined ? [] : [basename(leveller.envelope)];
}

/**
 * Removes stage files and folders no kept track's results use. Returns them relative to the output root.
 * Run only while no build is writing stage files.
 */
export async function pruneStages(manifest: Manifest, outDir: string): Promise<string[]> {
  const root = stagesRoot(outDir);
  let dirs: Dirent[];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const kept = new Map(
    manifest.tracks.filter((t) => t.excluded !== true).map((t) => [t.id, new Set(stageNames(t))]),
  );
  const removed: string[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const names = kept.get(dir.name);
    if (names === undefined) {
      await rm(join(root, dir.name), { recursive: true, force: true });
      removed.push(`stages/${dir.name}`);
      continue;
    }
    for (const entry of await readdir(join(root, dir.name))) {
      if (names.has(entry)) continue;
      await rm(join(root, dir.name, entry), { recursive: true, force: true });
      removed.push(`stages/${dir.name}/${entry}`);
    }
  }
  return removed;
}
