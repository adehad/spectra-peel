import { bumpRev, type Manifest, type Track } from "./manifest";
import { outputPath, safeFileName } from "./names";

export class LabelTakenError extends Error {}

/** The layout path from tags alone, before any version label or number. */
export function trackBasePath(track: Track): string {
  const t = track.tags;
  return outputPath({
    category: track.category,
    title: t.title?.value ?? t.titleArabic?.value ?? track.id,
    ...(t.collection === undefined ? {} : { collection: t.collection.value }),
    ...(t.track === undefined ? {} : { track: t.track.value }),
    ...(t.performer === undefined ? {} : { performer: t.performer.value }),
  });
}

const withSuffix = (path: string, suffix: string): string => path.replace(/\.opus$/, ` (${suffix}).opus`);

export function desiredPath(track: Track): string {
  const base = trackBasePath(track);
  return track.versionLabel === undefined ? base : withSuffix(base, safeFileName(track.versionLabel));
}

/**
 * Claims the track's path in the ledger: the desired path when no other track has ever held it, else the
 * lowest free ` (N)`. Paths compare lower-cased because Windows file names are case-insensitive.
 */
export function allocatePath(manifest: Manifest, track: Track): string {
  const desired = desiredPath(track);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? desired : withSuffix(desired, String(n));
    const key = candidate.toLowerCase();
    const owner = manifest.paths[key];
    if (owner === undefined || owner === track.id) {
      manifest.paths[key] = track.id;
      return candidate;
    }
  }
}

const byId = (a: Track, b: Track): number => (a.id < b.id ? -1 : Number(a.id > b.id));

/** Claims in id order before a build, so new copies get the same numbers however the job pool runs. */
export function assignPaths(manifest: Manifest): void {
  for (const t of manifest.tracks.filter((k) => k.excluded !== true).toSorted(byId))
    allocatePath(manifest, t);
}

export function labelOwner(manifest: Manifest, track: Track, label: string): string | undefined {
  const base = trackBasePath(track).toLowerCase();
  const wanted = safeFileName(label).toLowerCase();
  return manifest.tracks.find(
    (t) =>
      t.id !== track.id &&
      t.excluded !== true &&
      t.versionLabel !== undefined &&
      safeFileName(t.versionLabel).toLowerCase() === wanted &&
      trackBasePath(t).toLowerCase() === base,
  )?.id;
}

/** An empty or blank label clears it. */
export function setVersionLabel(manifest: Manifest, track: Track, label: string | undefined): void {
  const wanted = label?.trim() ?? "";
  if (wanted === "") {
    if (track.versionLabel === undefined) return;
    delete track.versionLabel;
    bumpRev(track);
    return;
  }
  const owner = labelOwner(manifest, track, wanted);
  if (owner !== undefined)
    throw new LabelTakenError(`${owner} already has the label "${wanted}" for this title`);
  if (track.versionLabel === wanted) return;
  track.versionLabel = wanted;
  bumpRev(track);
}
