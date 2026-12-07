import { describe, expect, it } from "vitest";
import {
  LabelTakenError,
  allocatePath,
  assignPaths,
  desiredPath,
  setVersionLabel,
  trackBasePath,
} from "./ledger";
import { DEFAULT_STAGES, newManifest, type Track } from "./manifest";

const track = (id: string, title: string, collection?: string): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {
    title: { value: title, status: "source" },
    performer: { value: "Al-Maqasid", status: "source" },
    ...(collection === undefined ? {} : { collection: { value: collection, status: "source" as const } }),
  },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

const at = (tracks: Track[], i: number): Track => {
  const t = tracks[i];
  if (t === undefined) throw new Error(`no track ${i}`);
  return t;
};

describe("desiredPath", () => {
  it("keeps the layout path without a label", () => {
    const t = track("a", "Bi Fāṭima", "Breezes");
    t.tags.track = { value: 7, status: "source" };
    expect(trackBasePath(t)).toBe("Dhikr/Breezes/07 - Bi Fatima.opus");
    expect(desiredPath(t)).toBe(trackBasePath(t));
  });

  it("puts the version label before the extension", () => {
    const t = track("a", "Nasiri");
    t.versionLabel = "Live, Leicester 2019";
    expect(desiredPath(t)).toBe("Dhikr/Singles/Nasiri - Al-Maqasid (Live, Leicester 2019).opus");
  });
});

describe("allocatePath", () => {
  it("numbers copies in id order and keeps their names when the first is dropped", () => {
    const m = newManifest([track("c", "N"), track("a", "N"), track("b", "N")]);
    assignPaths(m);
    expect(m.tracks.map((t) => allocatePath(m, t))).toEqual([
      "Dhikr/Singles/N - Al-Maqasid (3).opus",
      "Dhikr/Singles/N - Al-Maqasid.opus",
      "Dhikr/Singles/N - Al-Maqasid (2).opus",
    ]);
    at(m.tracks, 1).excluded = true;
    assignPaths(m);
    expect(allocatePath(m, at(m.tracks, 0))).toBe("Dhikr/Singles/N - Al-Maqasid (3).opus");
    expect(allocatePath(m, at(m.tracks, 2))).toBe("Dhikr/Singles/N - Al-Maqasid (2).opus");
  });

  it("never gives a retitled track's old path to another track", () => {
    const m = newManifest([track("a", "X"), track("b", "Y")]);
    assignPaths(m);
    at(m.tracks, 0).tags.title = { value: "Z", status: "confirmed" };
    at(m.tracks, 1).tags.title = { value: "X", status: "confirmed" };
    expect(allocatePath(m, at(m.tracks, 0))).toBe("Dhikr/Singles/Z - Al-Maqasid.opus");
    expect(allocatePath(m, at(m.tracks, 1))).toBe("Dhikr/Singles/X - Al-Maqasid (2).opus");
    expect(m.paths).toEqual({
      "dhikr/singles/x - al-maqasid.opus": "a",
      "dhikr/singles/y - al-maqasid.opus": "b",
      "dhikr/singles/z - al-maqasid.opus": "a",
      "dhikr/singles/x - al-maqasid (2).opus": "b",
    });
  });

  it("gives the plain ASCII name when the ledger holds the accented name of an older build", () => {
    const m = newManifest([track("a", "Bi Fāṭima", "Breezes")]);
    m.paths["dhikr/breezes/bi fāṭima.opus"] = "a";
    expect(allocatePath(m, at(m.tracks, 0))).toBe("Dhikr/Breezes/Bi Fatima.opus");
    expect(m.paths).toEqual({
      "dhikr/breezes/bi fāṭima.opus": "a",
      "dhikr/breezes/bi fatima.opus": "a",
    });
  });

  it("gives a retitled track its original path back when it is retitled again", () => {
    const m = newManifest([track("a", "X")]);
    const t = at(m.tracks, 0);
    expect(allocatePath(m, t)).toBe("Dhikr/Singles/X - Al-Maqasid.opus");
    t.tags.title = { value: "Z", status: "confirmed" };
    expect(allocatePath(m, t)).toBe("Dhikr/Singles/Z - Al-Maqasid.opus");
    t.tags.title = { value: "X", status: "confirmed" };
    expect(allocatePath(m, t)).toBe("Dhikr/Singles/X - Al-Maqasid.opus");
  });

  it("treats paths that differ only in case as one", () => {
    const m = newManifest([track("a", "Foo"), track("b", "foo")]);
    assignPaths(m);
    expect(allocatePath(m, at(m.tracks, 1))).toBe("Dhikr/Singles/foo - Al-Maqasid (2).opus");
  });

  it("skips a number that another track holds as its real title", () => {
    const m = newManifest([track("a", "X (2)", "C"), track("b", "X", "C"), track("c", "X", "C")]);
    assignPaths(m);
    expect(m.tracks.map((t) => allocatePath(m, t))).toEqual([
      "Dhikr/C/X (2).opus",
      "Dhikr/C/X.opus",
      "Dhikr/C/X (3).opus",
    ]);
  });
});

describe("setVersionLabel", () => {
  it("rejects a label another copy of the same title already uses", () => {
    const m = newManifest([track("a", "N"), track("b", "N"), track("c", "Other")]);
    setVersionLabel(m, at(m.tracks, 0), "Live");
    expect(() => setVersionLabel(m, at(m.tracks, 1), "live")).toThrow(LabelTakenError);
    setVersionLabel(m, at(m.tracks, 2), "Live");
    expect(m.tracks.map((t) => [t.versionLabel, t.rev])).toEqual([
      ["Live", 1],
      [undefined, 0],
      ["Live", 1],
    ]);
  });

  it("clears the label for an empty value", () => {
    const m = newManifest([track("a", "N")]);
    const t = at(m.tracks, 0);
    setVersionLabel(m, t, "Live");
    setVersionLabel(m, t, "  ");
    expect(t.versionLabel).toBeUndefined();
    expect(t.rev).toBe(2);
  });
});
