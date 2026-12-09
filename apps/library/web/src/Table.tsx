import { memo } from "react";
import type { Field } from "../../src/manifest";
import type { TrackRow } from "../../src/server/wire";
import { openTrack, selectOnly, toggleSelected } from "./actions";
import { EstimatedDot } from "./EstimatedDot";
import { cx, rowTitle } from "./format";
import { useLibrary } from "./store";

function TagCell({
  field,
  className,
}: {
  field: Field<string> | Field<number> | undefined;
  className?: string;
}) {
  return (
    <td dir="auto" className={className}>
      {field === undefined ? "" : String(field.value)}
      <EstimatedDot field={field} />
    </td>
  );
}

function BuildCell({ row }: { row: TrackRow }) {
  if (row.excluded) return <span className="state dropped">dropped</span>;
  if (row.state === "failed") {
    return (
      <span className="state failed" title={row.buildError}>
        failed<span className="sr-only">: {row.buildError}</span>
      </span>
    );
  }
  return <span className={`state ${row.state}`}>{row.state === "built" ? "✓ built" : "● stale"}</span>;
}

function flagText(row: TrackRow): string {
  const open = row.eventCount - row.handledEvents;
  return [...row.flags, ...(open > 0 ? [`${open} peak${open === 1 ? "" : "s"}`] : [])].join(", ");
}

function Cover({ url }: { url: string }) {
  return (
    <img
      className="cover"
      src={url}
      alt=""
      width={32}
      height={32}
      loading="lazy"
      onError={(e) => {
        e.currentTarget.style.visibility = "hidden";
      }}
    />
  );
}

interface RowProps {
  row: TrackRow;
  selected: boolean;
  open: boolean;
  dim: boolean;
}

const Row = memo(function Row({ row, selected, open, dim }: RowProps) {
  const title = rowTitle(row);
  const arabicTitle = row.tags.title === undefined && row.tags.titleArabic !== undefined;
  return (
    <tr
      className={cx("row", open && "open", dim && "dim", row.excluded && "dropped")}
      onClick={(e) => {
        // A pointer convenience: keyboard and screen readers open the row through its title button.
        if (e.target instanceof Element && e.target.closest("button, input, select, a, label") !== null)
          return;
        if (window.getSelection()?.isCollapsed === false) return;
        openTrack(row.id);
      }}
    >
      <td className="col-select">
        <input
          type="checkbox"
          aria-label={`Select ${title}`}
          checked={selected}
          onChange={() => toggleSelected(row.id)}
        />
      </td>
      <td className="col-wide col-cover">
        <Cover url={row.coverUrl} />
      </td>
      <td className="col-wide num">{row.tags.track?.value ?? ""}</td>
      <td className={cx("col-title", arabicTitle && "ar")} dir="auto">
        <button
          type="button"
          className="row-open"
          data-row={row.id}
          aria-current={open ? "true" : undefined}
          onClick={() => openTrack(row.id)}
        >
          {title}
        </button>
        <EstimatedDot field={row.tags.title ?? row.tags.titleArabic} />
      </td>
      <TagCell field={row.tags.titleArabic} className="col-wide ar" />
      <TagCell field={row.tags.performer} />
      <TagCell field={row.tags.poet} className="col-wide" />
      <TagCell field={row.tags.collection} className="col-wide" />
      <TagCell field={row.tags.genre} className="col-wide" />
      <TagCell field={row.tags.maqam} className="col-wide" />
      <td>
        <BuildCell row={row} />
      </td>
      <td className="col-wide flags">{flagText(row)}</td>
    </tr>
  );
});

/** One row per id in `ids`, in that order. `dim` greys a row that stays listed but no longer qualifies. */
export function Table({ ids, dim }: { ids: readonly string[]; dim: (row: TrackRow) => boolean }) {
  const rows = useLibrary((s) => s.rows);
  const selected = useLibrary((s) => s.selected);
  const openId = useLibrary((s) => s.openId);
  const all = ids.length > 0 && ids.every((id) => selected.has(id));
  return (
    <table className="tracks">
      <thead>
        <tr>
          <th scope="col" className="col-select">
            <input
              type="checkbox"
              aria-label="Select all rows"
              checked={all}
              onChange={() => selectOnly(all ? [] : ids)}
            />
          </th>
          <th scope="col" className="col-wide">
            <span className="sr-only">Cover</span>
          </th>
          <th scope="col" className="col-wide">
            #
          </th>
          <th scope="col">Title</th>
          <th scope="col" className="col-wide">
            Arabic
          </th>
          <th scope="col">Performer</th>
          <th scope="col" className="col-wide">
            Poet
          </th>
          <th scope="col" className="col-wide">
            Collection
          </th>
          <th scope="col" className="col-wide">
            Genre
          </th>
          <th scope="col" className="col-wide">
            Maqam
          </th>
          <th scope="col">Build</th>
          <th scope="col" className="col-wide">
            Flags
          </th>
        </tr>
      </thead>
      <tbody>
        {ids.map((id) => {
          const row = rows.get(id);
          return row === undefined ? null : (
            <Row key={id} row={row} selected={selected.has(id)} open={openId === id} dim={dim(row)} />
          );
        })}
      </tbody>
    </table>
  );
}
