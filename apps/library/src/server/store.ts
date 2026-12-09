import { stat } from "node:fs/promises";
import { loadManifest, saveManifest, type Manifest, type Track } from "../manifest";

export class ManifestChangedError extends Error {
  constructor() {
    super("the manifest changed outside the app; restart the server to load it");
  }
}

interface FileMark {
  size: number;
  mtimeMs: number;
}

async function markOf(path: string): Promise<FileMark | undefined> {
  try {
    const info = await stat(path);
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return undefined;
  }
}

const sameMark = (a: FileMark | undefined, b: FileMark | undefined): boolean =>
  a?.size === b?.size && a?.mtimeMs === b?.mtimeMs;

function replaceContents(target: object, source: object): void {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
  Object.assign(target, source);
}

/** Puts `manifest` back to `before` while keeping its track, path and pair objects, which callers may hold. */
function restoreInPlace(manifest: Manifest, before: Manifest): void {
  const live = new Map(manifest.tracks.map((t) => [t.id, t]));
  const tracks = before.tracks.map((saved) => {
    const track = live.get(saved.id);
    if (track === undefined) return saved;
    replaceContents(track, saved);
    return track;
  });
  manifest.tracks.splice(0, manifest.tracks.length, ...tracks);
  replaceContents(manifest.paths, before.paths);
  manifest.pairs.splice(0, manifest.pairs.length, ...before.pairs);
  const { tracks: _tracks, paths: _paths, pairs: _pairs, ...rest } = before;
  Object.assign(manifest, rest);
}

/**
 * Holds the manifest while the server runs. Before each save it checks the file still has the size and mtime
 * this store last read or wrote; if not, saving stops until the server restarts, and the in-memory manifest
 * goes back to the last version this store read or wrote, so nothing unsaved is served. Saves run one at a
 * time, so a save never mistakes the previous save's own write for an outside edit.
 */
export class ManifestStore {
  readonly path: string;
  manifest: Manifest;
  /** Exactly what the file held when this store last read or wrote it. Never handed out. */
  private saved: Manifest;
  private mark: FileMark | undefined;
  private stopped = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(blocked: boolean) => void>();

  private constructor(path: string, saved: Manifest, mark: FileMark | undefined) {
    this.path = path;
    this.saved = saved;
    this.manifest = structuredClone(saved);
    this.mark = mark;
  }

  /** Reads twice at most: a write landing during the read would leave a mark that does not match the content. */
  static async open(path: string): Promise<ManifestStore> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await markOf(path);
      const manifest = await loadManifest(path);
      if (sameMark(before, await markOf(path))) return new ManifestStore(path, manifest, before);
    }
    throw new Error(`${path} kept changing while it was read; try again`);
  }

  get blocked(): boolean {
    return this.stopped;
  }

  onBlocked(listener: (blocked: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  track(id: string): Track | undefined {
    return this.manifest.tracks.find((t) => t.id === id);
  }

  /**
   * Rejects with ManifestChangedError before `work` runs when saving has stopped or the file changed. If the
   * file changes while `work` runs, it rejects after, with the manifest back at the last saved version. If
   * `work` throws, or the save fails for any other reason, the manifest is put back in place to how it was
   * before `work` ran.
   */
  async mutate<T>(work: (manifest: Manifest) => T): Promise<T> {
    await this.serial(() => this.check());
    const before = structuredClone(this.manifest);
    let result: T;
    try {
      result = work(this.manifest);
    } catch (error) {
      restoreInPlace(this.manifest, before);
      throw error;
    }
    try {
      await this.save();
    } catch (error) {
      if (!(error instanceof ManifestChangedError)) restoreInPlace(this.manifest, before);
      throw error;
    }
    return result;
  }

  /** On ManifestChangedError the manifest goes back to the last saved version. */
  save(): Promise<void> {
    return this.serial(async () => {
      await this.check();
      const copy = structuredClone(this.manifest);
      await saveManifest(this.path, copy);
      this.saved = copy;
      this.mark = await markOf(this.path);
    });
  }

  private async check(): Promise<void> {
    if (!this.stopped && sameMark(await markOf(this.path), this.mark)) return;
    this.manifest = structuredClone(this.saved);
    if (!this.stopped) {
      this.stopped = true;
      for (const listener of this.listeners) listener(true);
    }
    throw new ManifestChangedError();
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
