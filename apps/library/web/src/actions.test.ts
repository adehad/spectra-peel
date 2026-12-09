import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../src/manifest";
import type { PatchReply, TrackRow } from "../../src/server/wire";
import { commitDraft, confirmAndNext, holdEdits, patchTrack, setDraft, undo } from "./actions";
import { api } from "./api";
import { draftKey, useLibrary } from "./store";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      patch: vi.fn<typeof actual.api.patch>(),
      track: vi.fn<typeof actual.api.track>(),
      undo: vi.fn<typeof actual.api.undo>(),
    },
  };
});

const patch = vi.mocked(api.patch);
const undoCall = vi.mocked(api.undo);

function track(genre: string, rev = 1): Track {
  return {
    id: "a",
    raw: "a.mp3",
    category: "c",
    info: { codec: "mp3", sampleRate: 48_000, channels: 2, bitRate: 128_000, durationSec: 10 },
    tags: { title: { value: "A", status: "confirmed" }, genre: { value: genre, status: "estimated" } },
    stages: { chimeTrim: true, loudness: true, leveller: false, denoise: false, singerSplit: false },
    rev,
    flags: [],
  };
}

const rowOf = (t: Track): TrackRow => ({
  id: t.id,
  rev: t.rev,
  raw: t.raw,
  category: t.category,
  tags: t.tags,
  flags: t.flags,
  state: "stale",
  excluded: false,
  eventCount: 0,
  handledEvents: 0,
  coverUrl: "",
});

function load(t: Track): void {
  useLibrary.setState({ rows: new Map([[t.id, rowOf(t)]]), details: new Map([[t.id, t]]), frozen: [t.id] });
}

const focus = vi.fn<() => void>();
const getElementById = vi.fn<(id: string) => { focus: () => void }>(() => ({ focus }));

beforeEach(() => {
  vi.stubGlobal("document", { getElementById, querySelector: () => null });
  useLibrary.setState({ drafts: new Map(), notice: "" });
  patch.mockImplementation((id, request): Promise<PatchReply> => {
    const current = useLibrary.getState().details.get(id) ?? track("");
    const next = { ...current, rev: request.rev + 1 };
    return Promise.resolve({ track: next, row: rowOf(next) });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("confirmAndNext", () => {
  it("stops at a value that does not parse, focusing its field and sending nothing", async () => {
    load(track("Qasida"));
    setDraft("a", "track", "two");
    await confirmAndNext("a");
    expect(patch).not.toHaveBeenCalled();
    expect(getElementById).toHaveBeenCalledWith("tag-track");
    expect(focus).toHaveBeenCalled();
  });

  it("stops at a conflicting value and says so", async () => {
    load(track("Qasida"));
    setDraft("a", "genre", "Madih");
    load(track("Burda", 2));
    await confirmAndNext("a");
    expect(patch).not.toHaveBeenCalled();
    expect(getElementById).toHaveBeenCalledWith("tag-genre");
    expect(useLibrary.getState().notice).toMatch(/^Genre changed elsewhere/);
  });
});

describe("commitDraft", () => {
  it("sends a value typed over the saved one", async () => {
    load(track("Qasida"));
    setDraft("a", "genre", "Madih");
    await commitDraft("a", "genre");
    expect(patch).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ rev: 1, patch: { tags: { genre: "Madih" } } }),
    );
    expect(useLibrary.getState().drafts.size).toBe(0);
  });

  it("keeps a value as a conflict when the saved one changed since typing began, and sends it on re-apply", async () => {
    load(track("Qasida"));
    setDraft("a", "genre", "Madih");
    load(track("Burda", 2));
    await commitDraft("a", "genre");
    expect(patch).not.toHaveBeenCalled();
    expect(useLibrary.getState().drafts.get(draftKey("a", "genre"))?.conflict).toBe(true);

    await commitDraft("a", "genre");
    expect(patch).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ rev: 2, patch: { tags: { genre: "Madih" } } }),
    );
    expect(useLibrary.getState().drafts.size).toBe(0);
  });
});

describe("undo", () => {
  it("sends held edits and waits for them before undoing, so it undoes the latest edit", async () => {
    load(track("Qasida"));
    const order: string[] = [];
    patch.mockImplementation((id, request): Promise<PatchReply> => {
      order.push("patch");
      const next = { ...track("Qasida"), id, rev: request.rev + 1 };
      return Promise.resolve({ track: next, row: rowOf(next) });
    });
    undoCall.mockImplementation(() => {
      order.push("undo");
      return Promise.resolve({ rows: [], skipped: [] });
    });
    const release = holdEdits(() => void patchTrack("a", { edits: [{ kind: "trim-start", sec: 1 }] }));
    await undo();
    release();
    expect(order).toEqual(["patch", "undo"]);
  });
});
