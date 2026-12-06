import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Probe } from "./ffmpeg";
import { trackId, type Manifest } from "./manifest";
import { initialTrack, numberCollections, scan } from "./scan";
import { removeTemp } from "./testing/temp";

const probed = (tags: Record<string, string>): Probe => ({
  codec: "mp3",
  sampleRate: 48_000,
  channels: 2,
  bitRate: 92_000,
  durationSec: 504.9,
  tags,
  hasCover: true,
});

describe("initialTrack", () => {
  it("reads collection, title, performer, year and source from a collection file", () => {
    const t = initialTrack(
      "Dhikr/Breezes of Elect/51 Yā ʿĀlimas Sirri Minnā [1327792315].mp3",
      probed({
        artist: "Breezes Of The Elect",
        date: "2022",
        purl: "https://soundcloud.com/breezesoftheelect/47-ya-alimas-sirri-minna",
        track: "57",
      }),
    );
    expect(t.category).toBe("Dhikr");
    expect(t.prefix).toBe("51");
    expect(t.tags.collection?.value).toBe("Breezes of Elect");
    expect(t.tags.title?.value).toBe("Ya 'Alimas Sirri Minna");
    expect(t.tags.performer?.value).toBe("Breezes Of The Elect");
    expect(t.tags.year?.value).toBe(2022);
    expect(t.tags.track).toBeUndefined();
    expect(t.sourceUrl).toBe("https://soundcloud.com/breezesoftheelect/47-ya-alimas-sirri-minna");
  });

  it("puts an Arabic-only name in the Arabic title and leaves loose files without a collection", () => {
    const t = initialTrack("Dhikr/روحي كنت أرسلها [AVgUXbuH72M].mp3", probed({}));
    expect(t.tags.titleArabic?.value).toBe("روحي كنت أرسلها");
    expect(t.tags.title).toBeUndefined();
    expect(t.tags.collection).toBeUndefined();
  });

  it("keeps an Arabic-only letter variant in the Arabic title", () => {
    const t = initialTrack("Dhikr/Breezes of Elect/17a روحي كنت أرسلها [AVgUXbuH72M].mp3", probed({}));
    expect(t.tags.titleArabic?.value).toBe("روحي كنت أرسلها (Version 2)");
    expect(t.tags.title).toBeUndefined();
  });

  it("marks letter variants in the title", () => {
    expect(
      initialTrack("Dhikr/Breezes of Elect/17a Ilzam Bāb Rabbik [1229352166].mp3", probed({})).tags.title
        ?.value,
    ).toBe("Ilzam Bab Rabbik (Version 2)");
  });
});

describe("numberCollections", () => {
  it("leaves estimated and confirmed numbers alone", () => {
    const m: Manifest = {
      version: 1,
      tracks: [initialTrack("Dhikr/B/10 Ten.mp3", probed({})), initialTrack("Dhikr/B/2 Two.mp3", probed({}))],
    };
    m.tracks[0]!.tags.track = { value: 5, status: "estimated" };
    numberCollections(m);
    expect(m.tracks.map((t) => t.tags.track)).toEqual([
      { value: 5, status: "estimated" },
      { value: 1, status: "source" },
    ]);
  });

  it("numbers each collection in book order and leaves confirmed numbers alone", () => {
    const m: Manifest = {
      version: 1,
      tracks: [
        initialTrack("Dhikr/B/10 Ten.mp3", probed({})),
        initialTrack("Dhikr/B/2 Two.mp3", probed({})),
        initialTrack("Dhikr/C/1 One.mp3", probed({})),
      ],
    };
    m.tracks[2]!.tags.track = { value: 9, status: "confirmed" };
    numberCollections(m);
    expect(m.tracks.map((t) => t.tags.track?.value)).toEqual([2, 1, 9]);
  });
});

const probeAllButTwoTwo = (path: string): Promise<Probe> =>
  path.endsWith("2 Two.mp3") ? Promise.reject(new Error("corrupt audio")) : Promise.resolve(probed({}));

describe("scan", () => {
  const roots: string[] = [];
  afterAll(() => Promise.all(roots.map((r) => removeTemp(r))));

  const makeRoot = async (files: string[]): Promise<string> => {
    const root = mkdtempSync(join(tmpdir(), "scan-test-"));
    roots.push(root);
    for (const file of files) {
      const path = join(root, file);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "");
    }
    return root;
  };

  it("adds only files not yet in the manifest and skips non-audio files", async () => {
    const root = await makeRoot(["Dhikr/B/2 Two.mp3", "Dhikr/B/1 One.mp3", "Dhikr/B/cover.jpg"]);
    const manifest: Manifest = { version: 1, tracks: [] };
    manifest.tracks.push(initialTrack("Dhikr/B/1 One.mp3", probed({})));
    const probeFile = () => Promise.resolve(probed({}));

    const result = await scan(root, manifest, probeFile);

    expect(result).toEqual({ added: 1, failed: [] });
    expect(manifest.tracks.map((t) => t.id).toSorted()).toEqual(
      [trackId("Dhikr/B/1 One.mp3"), trackId("Dhikr/B/2 Two.mp3")].toSorted(),
    );
    expect(manifest.tracks.find((t) => t.raw === "Dhikr/B/2 Two.mp3")?.tags.track?.value).toBe(2);
  });

  it("skips a file that fails to probe, records it, and still adds and numbers the rest", async () => {
    const root = await makeRoot(["Dhikr/C/1 One.mp3", "Dhikr/C/2 Two.mp3", "Dhikr/C/3 Three.mp3"]);
    const manifest: Manifest = { version: 1, tracks: [] };
    const result = await scan(root, manifest, probeAllButTwoTwo);

    expect(result).toEqual({
      added: 2,
      failed: [{ raw: "Dhikr/C/2 Two.mp3", message: "corrupt audio" }],
    });
    expect(manifest.tracks.map((t) => t.raw)).toEqual(["Dhikr/C/1 One.mp3", "Dhikr/C/3 Three.mp3"]);
    expect(manifest.tracks.map((t) => t.tags.track?.value)).toEqual([1, 2]);
  });
});
