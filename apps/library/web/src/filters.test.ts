import { describe, expect, it } from "vitest";
import type { TrackRow } from "../../src/server/wire";
import { dimmed, filtersActive, matchesFilters, optionsOf, viewIds } from "./filters";
import { NO_FILTERS } from "./store";

const row = (id: string, extra: Partial<TrackRow> = {}): TrackRow => ({
  id,
  rev: 0,
  raw: `Dhikr/${id}.mp3`,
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

const rows = new Map(
  [
    row("a", {
      tags: {
        title: { value: "Bi Fāṭima", status: "estimated" },
        collection: { value: "Breezes", status: "source" },
      },
    }),
    row("b", {
      tags: { title: { value: "Nasiri", status: "confirmed" } },
      flags: ["limited"],
      state: "stale",
    }),
    row("c", { tags: { titleArabic: { value: "بفاطمة", status: "source" } }, excluded: true }),
  ].map((r) => [r.id, r]),
);
const order = ["a", "b", "c"];

describe("matchesFilters", () => {
  it("finds text without diacritics or case, and filters by collection, state and flag", () => {
    const a = rows.get("a");
    if (a === undefined) throw new Error("no row");
    expect(matchesFilters(a, { ...NO_FILTERS, text: "fatima" })).toBe(true);
    expect(matchesFilters(a, { ...NO_FILTERS, text: "nasiri" })).toBe(false);
    expect(matchesFilters(a, { ...NO_FILTERS, collection: "Breezes" })).toBe(true);
    expect(matchesFilters(a, { ...NO_FILTERS, state: "stale" })).toBe(false);
    expect(matchesFilters(a, { ...NO_FILTERS, flag: "limited" })).toBe(false);
  });
});

describe("viewIds", () => {
  it("keeps the server's order; Review keeps only tracks that need review", () => {
    expect(viewIds(rows, order, "library", NO_FILTERS)).toEqual(["a", "b", "c"]);
    expect(viewIds(rows, order, "review", NO_FILTERS)).toEqual(["a"]);
    expect(viewIds(rows, order, "library", { ...NO_FILTERS, text: "بفاطمة" })).toEqual(["c"]);
  });
});

describe("optionsOf", () => {
  it("lists collections and flags once each, sorted", () => {
    expect(optionsOf(rows.values())).toEqual({ collections: ["Breezes"], flags: ["limited"] });
    expect(filtersActive(NO_FILTERS)).toBe(false);
    expect(filtersActive({ ...NO_FILTERS, text: " x " })).toBe(true);
  });
});

const titled = (title: string): TrackRow => row("t", { tags: { title: { value: title, status: "source" } } });

describe("text search folding", () => {
  it("ignores harakat and tatweel in the stored value and in the query", () => {
    expect(matchesFilters(titled("بِفَاطِمَة"), { ...NO_FILTERS, text: "بفاطمة" })).toBe(true);
    expect(matchesFilters(titled("بفاطـــمة"), { ...NO_FILTERS, text: "بفاطمة" })).toBe(true);
    expect(matchesFilters(titled("بفاطمة"), { ...NO_FILTERS, text: "بِفَاطِمَة" })).toBe(true);
  });

  it("ignores apostrophes and the letters written for ayn and hamza", () => {
    for (const title of ["Ka'b", "Kaʿb", "Kaʾb", "Ka’b"]) {
      expect(matchesFilters(titled(title), { ...NO_FILTERS, text: "kab" })).toBe(true);
    }
  });
});

describe("dimmed", () => {
  it("dims a frozen row that fails the filters, or that its tab no longer wants", () => {
    const a = rows.get("a");
    const b = rows.get("b");
    const c = rows.get("c");
    if (a === undefined || b === undefined || c === undefined) throw new Error("no row");
    expect(dimmed(a, "review", NO_FILTERS)).toBe(false);
    expect(dimmed(a, "review", { ...NO_FILTERS, collection: "Other" })).toBe(true);
    expect(dimmed(b, "review", NO_FILTERS)).toBe(true);
    expect(dimmed(b, "library", NO_FILTERS)).toBe(false);
    expect(dimmed(b, "library", { ...NO_FILTERS, text: "fatima" })).toBe(true);
    expect(dimmed(c, "library", NO_FILTERS)).toBe(true);
  });
});
