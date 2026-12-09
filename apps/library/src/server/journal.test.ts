import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTemp } from "../testing/temp";
import { Journal, journalChanges, type JournalEntry } from "./journal";

const dir = mkdtempSync(join(tmpdir(), "library-journal-"));
afterAll(() => removeTemp(dir));

let count = 0;
const fresh = (): string => join(dir, `journal-${count++}.jsonl`);

const entry = (clientId: string, n: number): JournalEntry => ({
  at: new Date(Date.UTC(2026, 11, 6, 10, 0, n)).toISOString(),
  clientId,
  changes: [{ id: `t${n}`, field: "reviewedAt", before: null, after: "x" }],
});

describe("Journal", () => {
  it("keeps entries across reopening and finds each client's latest", async () => {
    const path = fresh();
    const journal = await Journal.open(path);
    await journal.record(entry("desk", 1));
    await journal.record(entry("phone", 2));
    await journal.record(entry("desk", 3));
    const reopened = await Journal.open(path);
    expect(reopened.size).toBe(3);
    const latest = reopened.take("desk");
    expect(latest?.changes[0]?.id).toBe("t3");
    if (latest === undefined) throw new Error("no entry");
    expect(reopened.latestFor("desk")?.changes[0]?.id).toBe("t1");
    reopened.putBack(latest);
    expect(reopened.latestFor("desk")).toBe(latest);
    expect(reopened.take("desk")).toBe(latest);
    await reopened.flush();
    expect((await Journal.open(path)).latestFor("desk")?.changes[0]?.id).toBe("t1");
    expect((await Journal.open(path)).latestFor("tablet")).toBeUndefined();
  });

  it("skips entries with no changes and lines it cannot read", async () => {
    const path = fresh();
    writeFileSync(path, `not json\n${JSON.stringify({ at: "x" })}\n${JSON.stringify(entry("desk", 1))}\n`);
    const journal = await Journal.open(path);
    await journal.record({ at: "2026-12-06T10:00:00.000Z", clientId: "desk", changes: [] });
    expect(journal.size).toBe(1);
  });

  it("splits a tags change into one change per tag key that differs, and keeps the key across reopening", async () => {
    const one = { value: "One", status: "source" };
    const uno = { value: "Uno", status: "confirmed" };
    const genre = { value: "Qasida", status: "estimated" };
    const poet = { value: "Imam al-Haddad", status: "confirmed" };
    const changes = journalChanges([
      { id: "t1", field: "tags", before: { title: one, genre }, after: { title: uno, genre, poet } },
      { id: "t1", field: "reviewedAt", before: null, after: "x" },
    ]);
    expect(changes).toEqual([
      { id: "t1", field: "tags", key: "title", before: one, after: uno },
      { id: "t1", field: "tags", key: "poet", before: null, after: poet },
      { id: "t1", field: "reviewedAt", before: null, after: "x" },
    ]);
    const path = fresh();
    await (await Journal.open(path)).record({ at: "2026-12-06T10:00:00.000Z", clientId: "desk", changes });
    expect((await Journal.open(path)).latestFor("desk")?.changes).toEqual(changes);
  });

  it("rewrites a torn last line on opening, so the next entry is not glued to it", async () => {
    const path = fresh();
    const good = [entry("desk", 1), entry("phone", 2)];
    writeFileSync(path, `${good.map((e) => JSON.stringify(e)).join("\n")}\n{"at":"2026-12-06T10:0`);
    const journal = await Journal.open(path);
    await journal.record(entry("desk", 3));
    const reopened = await Journal.open(path);
    expect(reopened.size).toBe(3);
    expect(reopened.latestFor("phone")).toEqual(good[1]);
    expect(reopened.latestFor("desk")).toEqual(entry("desk", 3));
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("serves the last `limit` entries and trims the file once it passes twice that", async () => {
    const limit = 5;
    const path = fresh();
    const journal = await Journal.open(path, limit);
    const lines = (): number => readFileSync(path, "utf8").trim().split("\n").length;
    for (let n = 0; n < limit + 2; n++) await journal.record(entry("desk", n));
    expect(journal.size).toBe(limit);
    expect(lines()).toBe(limit + 2);
    const reopened = await Journal.open(path, limit);
    expect(reopened.size).toBe(limit);
    expect(reopened.latestFor("desk")?.changes[0]?.id).toBe(`t${limit + 1}`);
    for (let n = limit + 2; n < 2 * limit; n++) await reopened.record(entry("desk", n));
    expect(lines()).toBe(2 * limit);
    await reopened.record(entry("desk", 2 * limit));
    expect(lines()).toBe(limit);
    const trimmed = await Journal.open(path, limit);
    expect(trimmed.size).toBe(limit);
    expect(trimmed.latestFor("desk")?.changes[0]?.id).toBe(`t${2 * limit}`);
  });

  it("creates the journal's folder when it opens", async () => {
    const path = join(dir, "nested", "journal.jsonl");
    await (await Journal.open(path)).record(entry("desk", 1));
    expect((await Journal.open(path)).size).toBe(1);
  });
});
