import { describe, expect, it } from "vitest";
import { PCM_RATE } from "../ffmpeg";
import { TAG_KEYS } from "../manifest";
import { PEAKS_RATE, TAG_ORDER, needsReview, type TrackRow } from "./wire";

const row = (extra: Partial<TrackRow> = {}): TrackRow => ({
  id: "a",
  rev: 0,
  raw: "Dhikr/a.mp3",
  category: "Dhikr",
  tags: {},
  flags: [],
  state: "built",
  excluded: false,
  eventCount: 0,
  handledEvents: 0,
  coverUrl: "",
  ...extra,
});

describe("wire constants", () => {
  it("lists tags in the manifest's order and peaks at the pipeline's rate", () => {
    expect(TAG_ORDER).toEqual(TAG_KEYS);
    expect(PEAKS_RATE).toBe(PCM_RATE);
  });
});

describe("needsReview", () => {
  it("queues estimated tags, stale edits and unreviewed events, but never a dropped track", () => {
    expect(needsReview(row())).toBe(false);
    expect(needsReview(row({ tags: { genre: { value: "Qasida", status: "estimated" } } }))).toBe(true);
    expect(needsReview(row({ tags: { genre: { value: "Qasida", status: "confirmed" } } }))).toBe(false);
    expect(needsReview(row({ flags: ["edits-stale"] }))).toBe(true);
    expect(needsReview(row({ eventCount: 2 }))).toBe(true);
    expect(needsReview(row({ eventCount: 2, reviewedAt: "2026-12-06T10:00:00.000Z" }))).toBe(false);
    expect(needsReview(row({ eventCount: 2, excluded: true }))).toBe(false);
  });
});
