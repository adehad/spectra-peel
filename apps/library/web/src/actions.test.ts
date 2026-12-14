import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../src/manifest";
import { LEVELLER_OPTIONS } from "../../src/stage-meta";
import type { PatchReply, TrackRow } from "../../src/server/wire";
import {
  bulkEdit,
  commitDraft,
  confirmAndNext,
  errorText,
  holdEdits,
  patchTrack,
  setDraft,
  setStageParam,
  undo,
} from "./actions";
import { ApiError, OfflineError, api } from "./api";
import { draftKey, useLibrary } from "./store";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      patch: vi.fn<typeof actual.api.patch>(),
      bulk: vi.fn<typeof actual.api.bulk>(),
      track: vi.fn<typeof actual.api.track>(),
      undo: vi.fn<typeof actual.api.undo>(),
    },
  };
});

const patch = vi.mocked(api.patch);
const trackCall = vi.mocked(api.track);
const bulkCall = vi.mocked(api.bulk);
const undoCall = vi.mocked(api.undo);

function track(genre: string, rev = 1): Track {
  return {
    id: "a",
    raw: "a.mp3",
    category: "c",
    info: { codec: "mp3", sampleRate: 48_000, channels: 2, bitRate: 128_000, durationSec: 10 },
    tags: { title: { value: "A", status: "confirmed" }, genre: { value: genre, status: "estimated" } },
    stages: {
      chimeTrim: true,
      loudness: true,
      leveller: false,
      cleanup: false,
      denoise: false,
      singerSplit: false,
    },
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

describe("patchTrack", () => {
  it("says an edit was not saved when the server is unreachable", async () => {
    load(track("Qasida"));
    patch.mockRejectedValueOnce(new OfflineError("down"));
    expect(await patchTrack("a", { edits: [{ kind: "trim-start", sec: 1 }] })).toEqual({
      ok: false,
      kind: "offline",
      message: "Not saved: the server is unreachable",
    });
  });

  it("says an edit was not saved when the track changed elsewhere, and shows the saved values", async () => {
    load(track("Qasida"));
    const saved = track("Burda", 2);
    patch.mockRejectedValueOnce(new ApiError(409, { error: "stale" }));
    trackCall.mockResolvedValueOnce({ track: saved, row: rowOf(saved) });
    const outcome = await patchTrack("a", { edits: [{ kind: "trim-start", sec: 1 }] });
    expect(outcome.ok ? "" : outcome.message).toMatch(/^Not saved: this track changed elsewhere/);
    expect(useLibrary.getState().details.get("a")).toEqual(saved);
  });
});

describe("setStageParam", () => {
  it("keeps both of two changes queued on one track", async () => {
    load(track("Qasida"));
    patch.mockImplementation((id, request): Promise<PatchReply> => {
      const current = useLibrary.getState().details.get(id) ?? track("");
      const next: Track = { ...current, rev: request.rev + 1 };
      if (request.patch.stageParams !== undefined) next.stageParams = request.patch.stageParams;
      return Promise.resolve({ track: next, row: rowOf(next) });
    });
    const range = setStageParam("a", "leveller", LEVELLER_OPTIONS, "rangeDb", "9");
    const speed = setStageParam("a", "leveller", LEVELLER_OPTIONS, "speed", "fast");
    expect(await Promise.all([range, speed])).toEqual([{ ok: true }, { ok: true }]);
    expect(patch.mock.calls.at(-1)?.[1].patch.stageParams).toEqual({
      leveller: { rangeDb: 9, speed: "fast" },
    });
    expect(useLibrary.getState().details.get("a")?.stageParams).toEqual({
      leveller: { rangeDb: 9, speed: "fast" },
    });
  });
});

describe("bulkEdit", () => {
  it("refreshes an open track it changed, whose own changed event this tab skips", async () => {
    load(track("Qasida"));
    const saved = { ...track("Madih", 2), tags: { genre: { value: "Madih", status: "confirmed" as const } } };
    bulkCall.mockResolvedValueOnce({
      fields: { genre: { changes: 1, skippedConfirmed: 0 } },
      rows: [rowOf(saved)],
    });
    trackCall.mockResolvedValueOnce({ track: saved, row: rowOf(saved) });
    await bulkEdit(["a"], "genre", "Madih", false, false);
    expect(useLibrary.getState().details.get("a")?.tags.genre?.value).toBe("Madih");
  });

  it("leaves details alone on a dry run", async () => {
    load(track("Qasida"));
    bulkCall.mockResolvedValueOnce({ fields: { genre: { changes: 1, skippedConfirmed: 0 } }, rows: [] });
    await bulkEdit(["a"], "genre", "Madih", false, true);
    expect(trackCall).not.toHaveBeenCalled();
  });
});

describe("errorText", () => {
  it("explains a busy reply", () => {
    expect(errorText(new ApiError(409, { error: "busy" }))).toBe(
      "A build is running; try again when it finishes",
    );
  });
});
