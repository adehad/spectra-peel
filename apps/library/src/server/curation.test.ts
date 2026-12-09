import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import type { Paths } from "../build";
import { copyOut } from "../testing/fixture";
import { EventReader, call, startOn, type Reply } from "../testing/server";
import { loadManifest } from "../manifest";
import { removeTemp } from "../testing/temp";
import type { JournalEntry } from "./journal";
import { journalFile, manifestFile, type Running } from "./main";
import { isTrackDetail, type TrackDetail } from "./wire";

const root = mkdtempSync(join(tmpdir(), "library-curation-"));
const fixture = inject("fixture");
let count = 0;

afterAll(() => removeTemp(root));
afterEach(() => {
  vi.restoreAllMocks();
});

async function withServer(
  run: (running: Running, paths: Paths) => Promise<void>,
  journal: (paths: Paths) => Promise<JournalEntry[]> = () => Promise.resolve([]),
): Promise<void> {
  const paths = copyOut(fixture, join(root, `out-${count++}`));
  const entries = await journal(paths);
  writeFileSync(journalFile(paths), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  const running = await startOn(paths);
  try {
    await run(running, paths);
  } finally {
    await running.close();
  }
}

async function detailOf(port: number, id: string): Promise<TrackDetail> {
  const reply = await call(port, "GET", `/api/tracks/${id}`);
  if (!isTrackDetail(reply.body)) throw new Error("not a track detail");
  return reply.body;
}

const patch = (port: number, id: string, rev: number, body: unknown, clientId: string): Promise<Reply> =>
  call(port, "PATCH", `/api/tracks/${id}`, { clientId, rev, patch: body });
const undo = (port: number, clientId: string): Promise<Reply> =>
  call(port, "POST", "/api/undo", { clientId });

/** One entry over two tracks: the title of `plain`, and the label of `copyA` back to "Live". */
async function retitleAndRelabel(paths: Paths): Promise<JournalEntry[]> {
  const manifest = await loadManifest(manifestFile(paths));
  const plain = manifest.tracks.find((t) => t.id === fixture.ids.plain);
  const copyA = manifest.tracks.find((t) => t.id === fixture.ids.copyA);
  if (plain === undefined || copyA === undefined) throw new Error("fixture tracks missing");
  return [
    {
      at: "2026-12-06T10:00:00.000Z",
      clientId: "desk",
      changes: [
        {
          id: plain.id,
          field: "tags",
          key: "title",
          before: { value: "Uno", status: "confirmed" },
          after: plain.tags.title ?? null,
        },
        { id: copyA.id, field: "versionLabel", before: "Live", after: copyA.versionLabel ?? null },
      ],
    },
  ];
}

const STALE_EDITS = { inputStamp: "an older input", ducks: [], ignored: [] };

/** Undoing it puts back edits made for an input that has since changed. */
async function staleEditsEntry(paths: Paths): Promise<JournalEntry[]> {
  const manifest = await loadManifest(manifestFile(paths));
  const clicky = manifest.tracks.find((t) => t.id === fixture.ids.clicky);
  if (clicky === undefined) throw new Error("fixture track missing");
  return [
    {
      at: "2026-12-06T10:00:00.000Z",
      clientId: "desk",
      changes: [{ id: clicky.id, field: "edits", before: STALE_EDITS, after: clicky.edits ?? null }],
    },
  ];
}

describe("POST /api/undo", () => {
  it("names the undoing tab in its changed event, and undoes the client's write from any tab", async () => {
    await withServer(async ({ port }) => {
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
      const events = await EventReader.open(port);
      try {
        expect((await call(port, "POST", "/api/undo", { clientId: "desk", tabId: "tab-2" })).status).toBe(
          200,
        );
        expect(await events.next((e) => e.type === "changed")).toEqual({
          type: "changed",
          ids: [fixture.ids.plain],
          clientId: "desk",
          tabId: "tab-2",
        });
      } finally {
        events.close();
      }
    });
  });

  it("reverts only the calling client's latest edit", async () => {
    await withServer(async ({ port }) => {
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
      await patch(port, fixture.ids.clicky, 0, { tags: { genre: "Madih" } }, "phone");
      const undone = await undo(port, "desk");
      expect(undone.status).toBe(200);
      expect(undone.body).toMatchObject({ rows: [{ id: fixture.ids.plain, rev: 2 }], skipped: [] });
      expect((await detailOf(port, fixture.ids.plain)).track.tags.title).toEqual({
        value: "One",
        status: "source",
      });
      expect((await detailOf(port, fixture.ids.clicky)).track.tags.genre?.value).toBe("Madih");
      expect(await undo(port, "desk")).toEqual({ status: 404, body: { error: "nothing to undo" } });
      expect((await undo(port, "phone")).status).toBe(200);
      expect((await detailOf(port, fixture.ids.clicky)).track.tags.genre).toEqual({
        value: "Qasida",
        status: "estimated",
      });
    });
  });

  it("undoes one tag while another tag on the same track changed since", async () => {
    await withServer(async ({ port }) => {
      const genreBefore = (await detailOf(port, fixture.ids.plain)).track.tags.genre;
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
      await patch(port, fixture.ids.plain, 1, { tags: { genre: "Madih" } }, "phone");
      expect((await undo(port, "desk")).body).toMatchObject({ skipped: [] });
      const tags = (await detailOf(port, fixture.ids.plain)).track.tags;
      expect(tags.title).toEqual({ value: "One", status: "source" });
      expect(tags.genre?.value).toBe("Madih");
      expect(genreBefore?.value).not.toBe("Madih");
    });
  });

  it("reverts what it can and reports the tag that changed since", async () => {
    await withServer(async ({ port }) => {
      const genreBefore = (await detailOf(port, fixture.ids.plain)).track.tags.genre ?? null;
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno", genre: "Madih" } }, "desk");
      await patch(port, fixture.ids.plain, 1, { tags: { title: "Dos" } }, "phone");
      const undone = await undo(port, "desk");
      expect(undone.status).toBe(200);
      expect(undone.body).toMatchObject({ skipped: [{ ids: [fixture.ids.plain], field: "tags.title" }] });
      const tags = (await detailOf(port, fixture.ids.plain)).track.tags;
      expect(tags.title?.value).toBe("Dos");
      expect(tags.genre ?? null).toEqual(genreBefore);
    });
  });

  it("discards an entry whose every change moved since, so the older entry undoes next", async () => {
    await withServer(async ({ port }) => {
      await patch(port, fixture.ids.clicky, 0, { tags: { genre: "Madih" } }, "desk");
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
      await patch(port, fixture.ids.plain, 1, { tags: { title: "Dos" } }, "phone");
      expect(await undo(port, "desk")).toEqual({
        status: 409,
        body: { error: "changed", skipped: [{ ids: [fixture.ids.plain], field: "tags.title" }] },
      });
      expect((await undo(port, "desk")).status).toBe(200);
      expect((await detailOf(port, fixture.ids.clicky)).track.tags.genre).toEqual({
        value: "Qasida",
        status: "estimated",
      });
      expect((await detailOf(port, fixture.ids.plain)).track.tags.title?.value).toBe("Dos");
      expect(await undo(port, "desk")).toEqual({ status: 404, body: { error: "nothing to undo" } });
    });
  });

  it("reverts no track when a restored label is now another kept copy's", async () => {
    await withServer(async ({ port }) => {
      const before = await detailOf(port, fixture.ids.plain);
      const copyB = await detailOf(port, fixture.ids.copyB);
      expect(
        (await patch(port, fixture.ids.copyB, copyB.row.rev, { versionLabel: "Live" }, "phone")).status,
      ).toBe(200);
      expect(await undo(port, "desk")).toMatchObject({
        status: 409,
        body: { error: "label-taken", owner: fixture.ids.copyB },
      });
      const after = await detailOf(port, fixture.ids.plain);
      expect(after.track.tags).toEqual(before.track.tags);
      expect(after.row.rev).toBe(before.row.rev);
      expect((await detailOf(port, fixture.ids.copyA)).track.versionLabel).not.toBe("Live");
      expect(await undo(port, "desk")).toEqual({ status: 404, body: { error: "nothing to undo" } });
    }, retitleAndRelabel);
  });

  it("re-derives edits-stale when it puts back edits", async () => {
    await withServer(async ({ port }) => {
      expect((await detailOf(port, fixture.ids.clicky)).track.flags).not.toContain("edits-stale");
      expect((await undo(port, "desk")).status).toBe(200);
      const { track } = await detailOf(port, fixture.ids.clicky);
      expect(track.edits).toEqual(STALE_EDITS);
      expect(track.flags).toContain("edits-stale");
    }, staleEditsEntry);
  });

  it("undoes two entries when one client asks twice at once", async () => {
    await withServer(async ({ port }) => {
      await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
      await patch(port, fixture.ids.clicky, 0, { tags: { genre: "Madih" } }, "desk");
      const replies = await Promise.all([undo(port, "desk"), undo(port, "desk")]);
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      expect((await detailOf(port, fixture.ids.plain)).track.tags.title).toEqual({
        value: "One",
        status: "source",
      });
      expect((await detailOf(port, fixture.ids.clicky)).track.tags.genre).toEqual({
        value: "Qasida",
        status: "estimated",
      });
      expect(await undo(port, "desk")).toEqual({ status: 404, body: { error: "nothing to undo" } });
    });
  });
});

describe("a journal that cannot be written", () => {
  it("still saves the write, answers 200 and broadcasts the change", async () => {
    await withServer(async ({ port }, paths) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const file = journalFile(paths);
      rmSync(file);
      mkdirSync(file);
      const events = await EventReader.open(port);
      try {
        const reply = await patch(port, fixture.ids.plain, 0, { tags: { title: "Uno" } }, "desk");
        expect(reply.status).toBe(200);
        expect(await events.next((e) => e.type === "changed")).toEqual({
          type: "changed",
          ids: [fixture.ids.plain],
          clientId: "desk",
        });
      } finally {
        events.close();
      }
      expect((await detailOf(port, fixture.ids.plain)).track.tags.title?.value).toBe("Uno");
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("undo journal not written"));
    });
  });
});
