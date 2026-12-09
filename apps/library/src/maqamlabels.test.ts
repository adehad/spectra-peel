import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type Track } from "./manifest";
import { labelsCsv, parseLabels, pickLabelTracks } from "./maqamlabels";

const track = (id: string, title: string, analysed = true): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: { title: { value: title, status: "source" } },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
  ...(analysed
    ? {
        analysis: {
          inputStamp: `${id}:1:1`,
          trimKey: "off",
          trim: { startSec: 0, endSec: 60 },
          integratedLufs: -20,
          truePeakDbtp: -6,
          events: [],
          fingerprint: `analysis/${id}.fp.f32`,
        },
      }
    : {}),
});

describe("pickLabelTracks", () => {
  it("picks the same analysed, kept tracks whatever the manifest order", () => {
    const tracks = Array.from({ length: 12 }, (_, i) => track(`t${i}`, `Title ${i}`));
    const dropped = track("dropped", "Dropped");
    dropped.excluded = true;
    const picked = pickLabelTracks([...tracks, dropped, track("raw", "Raw", false)], 5).map((t) => t.id);
    expect(picked).toHaveLength(5);
    expect(pickLabelTracks(tracks.toReversed(), 5).map((t) => t.id)).toEqual(picked);
    expect(picked).not.toContain("dropped");
    expect(picked).not.toContain("raw");
  });
});

describe("labels CSV", () => {
  it("round-trips ids and the families filled in, quoting titles with commas, and names no estimate", () => {
    const csv = labelsCsv([track("a", 'Ya Rasul, "Allah"'), track("b", "Bi Fatima"), track("c", "Tala")]);
    expect(csv.split("\n")[0]).toBe("id,collection,title,performer,family");
    expect(csv).not.toMatch(/Hijaz|Bayati|confidence/);
    const filled = csv
      .replace(/^(a,.*),$/m, "$1,hijaz")
      .replace(/^(b,.*),$/m, "$1,Sikah")
      .replace(/^(c,.*),$/m, "$1,Maqam X");
    const { labels, problems } = parseLabels(`﻿${filled.replaceAll("\n", "\r\n")}`);
    expect([...labels]).toEqual([
      ["a", "Hijaz"],
      ["b", "Sikah"],
    ]);
    expect(problems).toEqual([
      'c: "Maqam X" is not one of Rast, Bayati, Sikah, Hijaz, Saba, Nahawand, Ajam, Kurd',
    ]);
  });
});
