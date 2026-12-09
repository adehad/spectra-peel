import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { renameReplacing } from "../replace";
import { canonical, type FieldChange } from "./fields";
import { errorMessage } from "./http";
import { isRecord, isTagKey, isUserField, type TagKey } from "./wire";

const JOURNAL_LIMIT = 500;

/** One user-owned field, or with `key` one tag inside `tags`, before and after a write. */
export interface JournalChange extends FieldChange {
  key?: TagKey;
}

/**
 * Splits each `tags` change into one change per tag key whose value differs, so an undo compares and
 * restores only the tags the write touched, and a later edit to another tag never blocks it.
 */
export function journalChanges(changes: readonly FieldChange[]): JournalChange[] {
  return changes.flatMap((change): JournalChange[] => {
    if (change.field !== "tags") return [change];
    const before = isRecord(change.before) ? change.before : {};
    const after = isRecord(change.after) ? change.after : {};
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(isTagKey);
    return keys
      .filter((key) => canonical(before[key]) !== canonical(after[key]))
      .map((key) => ({
        id: change.id,
        field: "tags",
        key,
        before: before[key] ?? null,
        after: after[key] ?? null,
      }));
  });
}

/** User-owned fields only, never build results, so an undo cannot clobber a build. */
export interface JournalEntry {
  at: string;
  clientId: string;
  changes: JournalChange[];
}

const isChange = (value: unknown): value is JournalChange =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  isUserField(value["field"]) &&
  (value["key"] === undefined || (typeof value["key"] === "string" && isTagKey(value["key"]))) &&
  "before" in value &&
  "after" in value;

const isJournalEntry = (value: unknown): value is JournalEntry =>
  isRecord(value) &&
  typeof value["at"] === "string" &&
  typeof value["clientId"] === "string" &&
  Array.isArray(value["changes"]) &&
  value["changes"].every(isChange);

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** The saved manifest is the record, so a journal write that fails loses undo for it but fails no request. */
export function reportJournalError(error: unknown): void {
  console.error(`undo journal not written: ${errorMessage(error)}`);
}

const isEmpty = (entry: JournalEntry): boolean => entry.changes.length === 0;

function parseLine(line: string): JournalEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return isJournalEntry(parsed) && !isEmpty(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The undo journal: one JSON line per entry, appended as writes land. Memory holds the last `limit` entries;
 * the file is rewritten to them once it holds twice that many lines, so most writes only append.
 */
export class Journal {
  readonly path: string;
  private readonly limit: number;
  private entries: JournalEntry[];
  /** Lines in the file, counting ones memory has already trimmed or taken. */
  private lines: number;
  /** False after an append failed, which may have left a torn last line. */
  private whole = true;
  private queue: Promise<void> = Promise.resolve();

  private constructor(path: string, limit: number, entries: JournalEntry[], lines: number) {
    this.path = path;
    this.limit = limit;
    this.entries = entries;
    this.lines = lines;
  }

  /** A file that ends in a torn or unreadable line is rewritten first, so the next append starts a fresh line. */
  static async open(path: string, limit = JOURNAL_LIMIT): Promise<Journal> {
    await mkdir(dirname(path), { recursive: true });
    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    const read = lines.map(parseLine).filter((e): e is JournalEntry => e !== undefined);
    const journal = new Journal(path, limit, read.slice(-limit), read.length);
    if (read.length < lines.length || (text !== "" && !text.endsWith("\n"))) await journal.flush();
    return journal;
  }

  get size(): number {
    return this.entries.length;
  }

  latestFor(clientId: string): JournalEntry | undefined {
    return this.entries.findLast((e) => e.clientId === clientId);
  }

  /** Removes the client's latest entry from memory at once; `flush` drops it from the file. */
  take(clientId: string): JournalEntry | undefined {
    const entry = this.latestFor(clientId);
    if (entry !== undefined) this.entries = this.entries.filter((e) => e !== entry);
    return entry;
  }

  /** Returns a taken entry to its place among the others, by time. */
  putBack(entry: JournalEntry): void {
    const index = this.entries.findIndex((e) => e.at > entry.at);
    this.entries.splice(index < 0 ? this.entries.length : index, 0, entry);
  }

  record(entry: JournalEntry): Promise<void> {
    if (isEmpty(entry)) return Promise.resolve();
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries = this.entries.slice(-this.limit);
    if (this.lines + 1 > 2 * this.limit) return this.flush();
    this.lines += 1;
    return this.enqueue(() => (this.whole ? this.append(entry) : this.rewrite()));
  }

  /** Rewrites the file to exactly the entries in memory. */
  flush(): Promise<void> {
    this.lines = this.entries.length;
    return this.enqueue(() => this.rewrite());
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async append(entry: JournalEntry): Promise<void> {
    try {
      await appendFile(this.path, `${JSON.stringify(entry)}\n`, "utf8");
    } catch (error) {
      this.whole = false;
      throw error;
    }
  }

  /** The snapshot is taken when the write runs, so a queued rewrite always writes the latest entries. */
  private async rewrite(): Promise<void> {
    const part = `${this.path}.part`;
    await writeFile(part, this.entries.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
    await renameReplacing(part, this.path);
    this.whole = true;
  }
}
