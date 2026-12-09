import { TAG_ORDER, needsReview, type TrackRow } from "../../src/server/wire";
import type { Filters, Tab } from "./store";

/** Drops marks (Latin accents, Arabic harakat), tatweel, and apostrophe-like letters such as ayn and hamza. */
const fold = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[\p{M}ـ'ʾʿ‘’]/gu, "")
    .toLowerCase();

export const filtersActive = (f: Filters): boolean =>
  f.text.trim() !== "" || f.collection !== "" || f.state !== "" || f.flag !== "";

export function matchesFilters(row: TrackRow, f: Filters): boolean {
  if (f.collection !== "" && row.tags.collection?.value !== f.collection) return false;
  if (f.state !== "" && row.state !== f.state) return false;
  if (f.flag !== "" && !row.flags.includes(f.flag)) return false;
  const wanted = fold(f.text.trim());
  if (wanted === "") return true;
  const values = TAG_ORDER.map((key) => {
    const value = row.tags[key]?.value;
    return value === undefined ? "" : String(value);
  });
  return fold([row.raw, ...values].join(" ")).includes(wanted);
}

/** The ids of `order` that pass the filters, and on the Review tab only those that need review. */
export function viewIds(
  rows: ReadonlyMap<string, TrackRow>,
  order: readonly string[],
  tab: Tab,
  f: Filters,
): string[] {
  return order.filter((id) => {
    const row = rows.get(id);
    return row !== undefined && matchesFilters(row, f) && (tab !== "review" || needsReview(row));
  });
}

/** Whether a frozen row has left the view: it fails the filters, or the tab no longer wants it. */
export const dimmed = (row: TrackRow, tab: Tab, f: Filters): boolean =>
  !matchesFilters(row, f) || (tab === "review" ? !needsReview(row) : row.excluded);

export function optionsOf(rows: Iterable<TrackRow>): { collections: string[]; flags: string[] } {
  const collections = new Set<string>();
  const flags = new Set<string>();
  for (const row of rows) {
    const collection = row.tags.collection?.value;
    if (collection !== undefined) collections.add(collection);
    for (const flag of row.flags) flags.add(flag);
  }
  return { collections: [...collections].toSorted(), flags: [...flags].toSorted() };
}
