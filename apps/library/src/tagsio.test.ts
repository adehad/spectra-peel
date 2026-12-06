import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { trackOutputPath } from "./build";
import { DEFAULT_STAGES, type Manifest, type Track } from "./manifest";
import { assignOutputSuffixes, exportRows, findCollisions, foldTitles, importRows } from "./tagsio";
import { removeTemp } from "./testing/temp";

const track = (id: string, title: string, status: "source" | "confirmed" = "source"): Track => ({
  id,
  raw: `Dhikr/${title}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: title, status }, performer: { value: "Al-Maqasid", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  flags: [],
});

const metaDir = mkdtempSync(join(tmpdir(), "library-tagsio-"));
afterAll(() => removeTemp(metaDir));

describe("exportRows", () => {
  it("writes one JSON line per track with plain tag values", () => {
    const line = exportRows({ version: 1, tracks: [track("a", "Nasiri")] }).trim();
    expect(JSON.parse(line)).toEqual({
      id: "a",
      raw: "Dhikr/Nasiri.mp3",
      tags: { title: "Nasiri", performer: "Al-Maqasid" },
    });
  });

  it("leaves cover out", () => {
    const t = track("a", "Nasiri");
    t.tags.cover = { value: "C:/art.jpg", status: "source" };
    expect(JSON.parse(exportRows({ version: 1, tracks: [t] }).trim())).toMatchObject({
      tags: { title: "Nasiri" },
    });
    expect(exportRows({ version: 1, tracks: [t] })).not.toContain("cover");
  });

  it("includes the source URL and description when present", () => {
    const t = { ...track("a", "Nasiri"), sourceUrl: "https://example.test/x", description: "notes" };
    expect(JSON.parse(exportRows({ version: 1, tracks: [t] }).trim())).toMatchObject({
      sourceUrl: "https://example.test/x",
      description: "notes",
    });
  });
});

describe("exportRows with fetched metadata", () => {
  const long = "x".repeat(2000);

  it("adds the channel and the full fetched title and description", () => {
    writeFileSync(
      join(metaDir, "a.json"),
      JSON.stringify({ title: "Fetched title", description: long, channel: "Some Channel" }),
    );
    const t = { ...track("a", "Nasiri"), channel: "Some Channel" };
    expect(JSON.parse(exportRows({ version: 1, tracks: [t] }, metaDir).trim())).toMatchObject({
      channel: "Some Channel",
      metaTitle: "Fetched title",
      metaDescription: long,
    });
  });

  it("leaves the meta fields out without a meta file or a meta dir", () => {
    const m: Manifest = { version: 1, tracks: [track("nometa", "Nasiri")] };
    for (const line of [exportRows(m, metaDir), exportRows(m)]) {
      expect(line).not.toContain("metaTitle");
      expect(line).not.toContain("metaDescription");
      expect(line).not.toContain("channel");
    }
  });
});

describe("foldTitles", () => {
  it("folds titles that are not confirmed, keeps their status and counts the changes", () => {
    const confirmed = track("a", "Ṭala' al-Badru", "confirmed");
    const source = track("b", "Ṭalaʿa al-Badru");
    const estimated: Track = {
      ...track("c", "Yā Rasūl"),
      tags: { title: { value: "Yā Rasūl", status: "estimated", confidence: 0.5 } },
    };
    const plain = track("d", "Already plain");
    const m: Manifest = { version: 1, tracks: [confirmed, source, estimated, plain] };
    expect(foldTitles(m)).toBe(2);
    expect(confirmed.tags.title).toEqual({ value: "Ṭala' al-Badru", status: "confirmed" });
    expect(source.tags.title).toEqual({ value: "Tala'a al-Badru", status: "source" });
    expect(estimated.tags.title).toEqual({ value: "Ya Rasul", status: "estimated", confidence: 0.5 });
    expect(plain.tags.title?.value).toBe("Already plain");
  });
});

describe("importRows", () => {
  it("folds imported titles to plain Latin and leaves other fields alone", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "x")] };
    const row = {
      id: "a",
      tags: { title: { value: "Ṭalaʿa al-Badru ʿAlaynā" }, poet: { value: "Al-Būṣīrī" } },
    };
    importRows(m, JSON.stringify(row));
    expect(m.tracks[0]?.tags.title?.value).toBe("Tala'a al-Badru 'Alayna");
    expect(m.tracks[0]?.tags.poet?.value).toBe("Al-Būṣīrī");
  });

  it("merges estimates without touching confirmed fields and reports unknown ids", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri", "confirmed")] };
    const jsonl = [
      JSON.stringify({
        id: "a",
        tags: { title: { value: "An-Nāṣirī" }, maqam: { value: "Hijaz", confidence: 0.3 } },
      }),
      JSON.stringify({ id: "zzz", tags: {} }),
    ].join("\n");
    expect(importRows(m, jsonl)).toEqual({ updated: 1, unknown: ["zzz"], rejected: [] });
    expect(m.tracks[0]?.tags.title?.value).toBe("Nasiri");
    expect(m.tracks[0]?.tags.maqam).toEqual({ value: "Hijaz", status: "estimated", confidence: 0.3 });
  });

  it("rejects bad fields without dropping the rest of the row", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri")] };
    const row = {
      id: "a",
      tags: {
        year: { value: "1999" },
        track: { value: 0 },
        genre: { value: "   " },
        poet: { value: "Al-Busiri" },
        mood: { value: "calm" },
      },
    };
    const result = importRows(m, JSON.stringify(row));
    expect(result.updated).toBe(1);
    expect(result.rejected.map((r) => r.key).toSorted()).toEqual(["genre", "mood", "track", "year"]);
    expect(m.tracks[0]?.tags.poet?.value).toBe("Al-Busiri");
    expect(m.tracks[0]?.tags.year).toBeUndefined();
  });

  it("rejects a year outside the plausible range", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri")] };
    const result = importRows(m, JSON.stringify({ id: "a", tags: { year: { value: 3000 } } }));
    expect(result).toMatchObject({ updated: 0, rejected: [{ key: "year" }] });
  });

  it("ignores cover and reports it", () => {
    const m: Manifest = { version: 1, tracks: [] };
    const t = track("a", "Nasiri");
    t.tags.cover = { value: "C:/art.jpg", status: "confirmed" };
    m.tracks = [t];
    const result = importRows(m, JSON.stringify({ id: "a", tags: { cover: { value: "C:/secret" } } }));
    expect(result.updated).toBe(0);
    expect(result.rejected).toEqual([{ id: "a", key: "cover", reason: "ignored: cover is a file path" }]);
    expect(m.tracks[0]?.tags.cover?.value).toBe("C:/art.jpg");
  });

  it("does not count a row that changes nothing", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri", "confirmed")] };
    const row = JSON.stringify({ id: "a", tags: { title: { value: "Other" } } });
    expect(importRows(m, row).updated).toBe(0);
  });

  it("names the line of a row that is not valid JSON", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri")] };
    expect(() => importRows(m, `{"id":"a","tags":{}}\nnot json`)).toThrow(/line 2/);
  });

  it("rejects a row without an id", () => {
    const m: Manifest = { version: 1, tracks: [] };
    expect(() => importRows(m, `{"tags":{}}`)).toThrow(/line 1/);
  });
});

describe("findCollisions", () => {
  it("groups tracks that would build to the same path", () => {
    const m: Manifest = {
      version: 1,
      tracks: [track("a", "Nasiri"), track("b", "Nasiri"), track("c", "Other")],
    };
    expect(findCollisions(m)).toEqual([["a", "b"]]);
  });
});

const paths = (m: Manifest) => m.tracks.map(trackOutputPath);

describe("assignOutputSuffixes", () => {
  it("numbers the second of two identical tracks and flags it", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "Nasiri"), track("b", "Nasiri")] };
    expect(assignOutputSuffixes(m)).toBe(1);
    expect(paths(m)).toEqual([
      "Dhikr/Singles/Nasiri - Al-Maqasid.opus",
      "Dhikr/Singles/Nasiri - Al-Maqasid (2).opus",
    ]);
    expect(m.tracks[0]?.flags).toEqual([]);
    expect(m.tracks[1]?.flags).toEqual(["duplicate"]);
    expect(assignOutputSuffixes(m)).toBe(0);
  });

  it("numbers three tracks 2 and 3 in id order", () => {
    const m: Manifest = { version: 1, tracks: [track("c", "N"), track("a", "N"), track("b", "N")] };
    assignOutputSuffixes(m);
    expect(m.tracks.map((t) => t.outputSuffix)).toEqual([3, undefined, 2]);
  });

  it("clears the suffix and flag once the tags diverge", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "N"), track("b", "N")] };
    assignOutputSuffixes(m);
    m.tracks[1]!.tags.title = { value: "Other", status: "confirmed" };
    expect(assignOutputSuffixes(m)).toBe(1);
    expect(m.tracks[1]?.outputSuffix).toBeUndefined();
    expect(m.tracks[1]?.flags).toEqual([]);
  });

  it("keeps names unique when a real title already looks like a suffix", () => {
    const m: Manifest = { version: 1, tracks: [track("a", "X (2)"), track("b", "X"), track("c", "X")] };
    assignOutputSuffixes(m);
    expect(new Set(paths(m).map((p) => p.toLowerCase())).size).toBe(3);
    expect(findCollisions(m)).toEqual([]);
  });
});
