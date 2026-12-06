import { mkdtempSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_STAGES,
  buildKey,
  loadManifest,
  mergeField,
  mergeTags,
  saveManifest,
  setFlag,
  trackId,
  type Track,
} from "./manifest";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-manifest-"));
afterAll(() => removeTemp(dir));

const track = (): Track => ({
  id: trackId("Dhikr/a.mp3"),
  raw: "Dhikr/a.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: "A", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  flags: [],
});

describe("mergeField", () => {
  it("never replaces a confirmed value", () => {
    expect(mergeField({ value: "x", status: "confirmed" }, { value: "y", status: "estimated" }).value).toBe(
      "x",
    );
  });

  it("lets an estimate replace a source value", () => {
    expect(
      mergeField({ value: "Zakaha Channel", status: "source" }, { value: "Yamen Wali", status: "estimated" })
        .value,
    ).toBe("Yamen Wali");
  });

  it("only fills a missing field from source", () => {
    expect(mergeField({ value: "x", status: "estimated" }, { value: "y", status: "source" }).value).toBe("x");
    expect(mergeField(undefined, { value: "y", status: "source" }).value).toBe("y");
  });

  it("lets a confirmation replace anything", () => {
    expect(mergeField({ value: "x", status: "confirmed" }, { value: "y", status: "confirmed" }).value).toBe(
      "y",
    );
  });
});

describe("mergeTags", () => {
  it("merges field by field", () => {
    const merged = mergeTags(
      { title: { value: "A", status: "confirmed" } },
      {
        title: { value: "B", status: "estimated" },
        maqam: { value: "Bayati", status: "estimated", confidence: 0.4 },
      },
    );
    expect(merged.title?.value).toBe("A");
    expect(merged.maqam).toEqual({ value: "Bayati", status: "estimated", confidence: 0.4 });
  });
});

describe("buildKey", () => {
  it("changes when a stage or tag changes and not otherwise", () => {
    const a = track();
    const b = track();
    expect(buildKey(a, "in.mp3", [], [])).toBe(buildKey(b, "in.mp3", [], []));
    b.stages.chimeTrim = false;
    expect(buildKey(a, "in.mp3", [], [])).not.toBe(buildKey(b, "in.mp3", [], []));
    const c = track();
    c.tags.title = { value: "B", status: "confirmed" };
    expect(buildKey(a, "in.mp3", [], [])).not.toBe(buildKey(c, "in.mp3", [], []));
    expect(buildKey(a, "in.mp3", [], ["cover:1:1"])).not.toBe(buildKey(a, "in.mp3", [], ["cover:1:2"]));
    const d = track();
    d.sourceUrl = "https://example.com/other";
    expect(buildKey(a, "in.mp3", [], [])).not.toBe(buildKey(d, "in.mp3", [], []));
  });

  it("changes when the channel changes", () => {
    const a = track();
    const b = track();
    b.channel = "Some Channel";
    expect(buildKey(a, "in.mp3", [], [])).not.toBe(buildKey(b, "in.mp3", [], []));
    const c = track();
    c.channel = "Other Channel";
    expect(buildKey(b, "in.mp3", [], [])).not.toBe(buildKey(c, "in.mp3", [], []));
  });
});

describe("manifest file", () => {
  it("round-trips through disk", async () => {
    const path = join(dir, "round-trip.json");
    expect(await loadManifest(path)).toEqual({ version: 1, tracks: [] });
    const t = track();
    setFlag(t, "loudness-capped", true);
    await saveManifest(path, { version: 1, tracks: [t] });
    expect((await loadManifest(path)).tracks[0]?.flags).toEqual(["loudness-capped"]);
  });

  it("keeps a readable manifest when saves to one path run concurrently", async () => {
    const path = join(dir, "concurrent.json");
    const saves = Array.from({ length: 5 }, (_, i) =>
      saveManifest(path, { version: 1, tracks: [{ ...track(), id: `t${i}` }] }),
    );
    await Promise.all(saves);
    const loaded = await loadManifest(path);
    expect(loaded.tracks).toHaveLength(1);
    expect(loaded.tracks[0]?.id).toMatch(/^t[0-4]$/);
    expect((await readdir(dir)).filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("names the file when it is not valid JSON", async () => {
    const path = join(dir, "broken.json");
    await writeFile(path, "{", "utf8");
    await expect(loadManifest(path)).rejects.toThrow(path);
  });
});
