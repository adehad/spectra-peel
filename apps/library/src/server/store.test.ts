import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_STAGES, loadManifest, newManifest, saveManifest, type Track } from "../manifest";
import { removeTemp } from "../testing/temp";
import { ManifestChangedError, ManifestStore } from "./store";

vi.mock("../manifest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../manifest")>();
  return { ...actual, saveManifest: vi.fn<typeof actual.saveManifest>(actual.saveManifest) };
});

const dir = mkdtempSync(join(tmpdir(), "library-store-"));
afterAll(() => removeTemp(dir));

const track = (id: string): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: id, status: "source" } },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

let count = 0;
async function fresh(): Promise<ManifestStore> {
  const path = join(dir, `manifest-${count++}.json`);
  await saveManifest(path, newManifest([track("a")]));
  return ManifestStore.open(path);
}

async function editOutside(path: string, title: string): Promise<void> {
  const m = await loadManifest(path);
  const first = m.tracks[0];
  if (first === undefined) throw new Error("no track");
  first.tags.title = { value: title, status: "confirmed" };
  await saveManifest(path, m);
}

const flagsOnDisk = async (path: string): Promise<string[] | undefined> =>
  (await loadManifest(path)).tracks[0]?.flags;

describe("ManifestStore", () => {
  it("saves each edit while nobody else writes the file", async () => {
    const store = await fresh();
    await store.mutate((m) => m.tracks[0]?.flags.push("x"));
    await store.mutate((m) => m.tracks[0]?.flags.push("y"));
    expect(await flagsOnDisk(store.path)).toEqual(["x", "y"]);
    expect(store.blocked).toBe(false);
  });

  it("stops saving for good after an outside edit, and leaves the outside version on disk", async () => {
    const store = await fresh();
    const seen: boolean[] = [];
    store.onBlocked((blocked) => seen.push(blocked));
    await editOutside(store.path, "outside");
    await expect(store.mutate((m) => m.tracks[0]?.flags.push("mine"))).rejects.toThrow(ManifestChangedError);
    expect(store.blocked).toBe(true);
    await expect(store.save()).rejects.toThrow(ManifestChangedError);
    await expect(store.mutate((m) => m.tracks[0]?.flags.push("again"))).rejects.toThrow(ManifestChangedError);
    expect((await loadManifest(store.path)).tracks[0]?.tags.title?.value).toBe("outside");
    expect(await flagsOnDisk(store.path)).toEqual([]);
    expect(seen).toEqual([true]);
  });

  it("drops a change that could not be saved, so the store never serves it", async () => {
    const store = await fresh();
    await expect(
      store.mutate((m) => {
        m.tracks[0]?.flags.push("mine");
        writeFileSync(store.path, JSON.stringify(newManifest([track("a")])));
      }),
    ).rejects.toThrow(ManifestChangedError);
    expect(store.track("a")?.flags).toEqual([]);
  });

  it("drops changes made straight on the manifest when their save is refused", async () => {
    const store = await fresh();
    await store.mutate((m) => m.tracks[0]?.flags.push("saved"));
    store.track("a")?.flags.push("unsaved");
    await editOutside(store.path, "outside");
    await expect(store.save()).rejects.toThrow(ManifestChangedError);
    expect(store.track("a")?.flags).toEqual(["saved"]);
    store.track("a")?.flags.push("later");
    await expect(store.save()).rejects.toThrow(ManifestChangedError);
    expect(store.track("a")?.flags).toEqual(["saved"]);
  });

  it("puts the manifest back, keeping the objects callers hold, when the work throws", async () => {
    const store = await fresh();
    const held = store.track("a");
    const before = structuredClone(store.manifest);
    await expect(
      store.mutate((m) => {
        const a = m.tracks[0];
        if (a === undefined) throw new Error("no track");
        a.flags.push("half");
        a.rev = 9;
        m.tracks.push(track("b"));
        m.paths["x.m4a"] = "a";
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(store.manifest).toEqual(before);
    expect(store.track("a")).toBe(held);
    expect(await flagsOnDisk(store.path)).toEqual([]);
  });

  it("puts the manifest back in place when the save fails, and saves the next change alone", async () => {
    const store = await fresh();
    const held = store.track("a");
    const before = structuredClone(store.manifest);
    vi.mocked(saveManifest).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    await expect(
      store.mutate((m) => {
        m.tracks[0]?.flags.push("unsaved");
        if (m.tracks[0] !== undefined) m.tracks[0].rev = 1;
      }),
    ).rejects.toThrow("busy");
    expect(store.manifest).toEqual(before);
    expect(store.track("a")).toBe(held);
    expect(store.blocked).toBe(false);
    await store.mutate((m) => m.tracks[0]?.flags.push("next"));
    expect(await flagsOnDisk(store.path)).toEqual(["next"]);
  });
});
