import { useCallback, useMemo } from "react";
import type { BuildState, TrackRow } from "../../src/server/wire";
import { refreshView, setFilters } from "./actions";
import { BulkBar } from "./BulkBar";
import { dimmed, filtersActive, optionsOf } from "./filters";
import { NO_FILTERS, useLibrary, type Filters } from "./store";
import { Table } from "./Table";

const STATES: readonly BuildState[] = ["built", "stale", "failed"];
const asState = (value: string): BuildState | "" => STATES.find((s) => s === value) ?? "";

function FilterBar({
  filters,
  options,
}: {
  filters: Filters;
  options: { collections: string[]; flags: string[] };
}) {
  const set = (patch: Partial<Filters>): void => setFilters({ ...filters, ...patch });
  return (
    <search className="filters">
      <label>
        Search
        <input type="search" value={filters.text} onChange={(e) => set({ text: e.target.value })} />
      </label>
      <label>
        Collection
        <select value={filters.collection} onChange={(e) => set({ collection: e.target.value })}>
          <option value="">All</option>
          {options.collections.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label>
        Build
        <select value={filters.state} onChange={(e) => set({ state: asState(e.target.value) })}>
          <option value="">Any</option>
          {STATES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        Flag
        <select value={filters.flag} onChange={(e) => set({ flag: e.target.value })}>
          <option value="">Any</option>
          {options.flags.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>
      {filtersActive(filters) && (
        <button type="button" onClick={() => setFilters(NO_FILTERS)}>
          Clear filters
        </button>
      )}
    </search>
  );
}

export function TracksView() {
  const tab = useLibrary((s) => s.tab);
  const frozen = useLibrary((s) => s.frozen);
  const rows = useLibrary((s) => s.rows);
  const filters = useLibrary((s) => s.filters);
  const options = useMemo(() => optionsOf(rows.values()), [rows]);
  const dim = useCallback((row: TrackRow) => dimmed(row, tab, filters), [tab, filters]);
  const name = tab === "review" ? "Review queue" : "Library";
  return (
    <section className="tracks-view" aria-label={name}>
      <FilterBar filters={filters} options={options} />
      <BulkBar />
      <p className="queue-note">
        <span aria-live="polite">
          {tab === "review"
            ? `Queue frozen: ${frozen.length} rows. Confirmed rows stay until you refresh.`
            : `${frozen.length} tracks`}
        </span>
        <button type="button" onClick={refreshView}>
          Refresh
        </button>
      </p>
      <div className="table-wrap">
        <Table ids={frozen} dim={dim} />
      </div>
    </section>
  );
}
