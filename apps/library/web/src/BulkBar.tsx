import { useEffect, useMemo, useState } from "react";
import { TAG_LABELS, TAG_ORDER, isTagKey, type FieldCount } from "../../src/server/wire";
import { bulkEdit, errorText, loadAll, notify } from "./actions";
import { ApiError } from "./api";
import { useLibrary, type BulkDraft } from "./store";

const PREVIEW_DELAY_MS = 250;
const STALE_TEXT = "Some rows changed elsewhere; check the new preview before applying";

const NO_CHANGES: FieldCount = { changes: 0, skippedConfirmed: 0 };

const isStale = (error: unknown): boolean => error instanceof ApiError && error.code === "stale";

const setBulk = (change: Partial<BulkDraft>): void =>
  useLibrary.setState((s) => ({ bulk: { ...s.bulk, ...change } }));

/**
 * Every change is previewed with a dry run first, again whenever a selected row changes; confirmed values are
 * skipped unless included. An empty value previews and applies nothing until Clear is ticked. An error belongs
 * to the selection it happened on. The stale warning stays through later previews until the user edits a field
 * or applies.
 */
export function BulkBar() {
  const selected = useLibrary((s) => s.selected);
  const rows = useLibrary((s) => s.rows);
  const ids = useMemo(() => [...selected], [selected]);
  const revs = useMemo(() => ids.map((id) => rows.get(id)?.rev ?? 0).join(","), [ids, rows]);
  const { key, text, clear, includeConfirmed, round, result } = useLibrary((s) => s.bulk);
  const [failure, setFailure] = useState<{ ids: readonly string[]; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const value = clear ? "" : text;
  const waiting = !clear && text.trim() === "";
  const request = JSON.stringify([ids, revs, key, value, includeConfirmed, round]);
  const preview = waiting ? NO_CHANGES : result?.request === request ? result.count : null;
  const error = failure?.ids === ids ? failure.message : "";
  const setError = (message: string): void => setFailure({ ids, message });

  useEffect(() => {
    if (ids.length === 0 || waiting) return undefined;
    let live = true;
    const run = async (): Promise<void> => {
      try {
        const count = await bulkEdit(ids, key, value, includeConfirmed, true);
        if (!live) return;
        setBulk({ result: { request, count } });
        setFailure((f) => (f?.message === STALE_TEXT ? f : null));
      } catch (e) {
        if (!live) return;
        setFailure({ ids, message: isStale(e) ? STALE_TEXT : errorText(e) });
        if (isStale(e))
          await loadAll().catch((reload: unknown) => setFailure({ ids, message: errorText(reload) }));
      }
    };
    const timer = window.setTimeout(() => void run(), PREVIEW_DELAY_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [request, waiting, ids, key, value, includeConfirmed]);

  if (ids.length === 0) return null;

  const apply = async (): Promise<void> => {
    if (waiting) return;
    setBusy(true);
    setFailure(null);
    try {
      const count = await bulkEdit(ids, key, value, includeConfirmed, false);
      notify(`${TAG_LABELS[key]} changed on ${count.changes} track${count.changes === 1 ? "" : "s"}`);
    } catch (e) {
      setError(isStale(e) ? STALE_TEXT : errorText(e));
      if (isStale(e)) await loadAll().catch((reload: unknown) => setError(errorText(reload)));
    } finally {
      setBusy(false);
      setBulk({ clear: false, round: useLibrary.getState().bulk.round + 1 });
    }
  };

  return (
    <section className="bulk" aria-label="Bulk edit">
      <strong>Bulk edit, {ids.length} selected:</strong>
      <label>
        Field
        <select
          value={key}
          onChange={(e) => {
            if (!isTagKey(e.target.value)) return;
            setBulk({ key: e.target.value, clear: false });
            setFailure(null);
          }}
        >
          {TAG_ORDER.map((k) => (
            <option key={k} value={k}>
              {TAG_LABELS[k]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Value
        <input
          dir="auto"
          value={text}
          disabled={clear}
          onChange={(e) => {
            setBulk({ text: e.target.value });
            setFailure(null);
          }}
        />
      </label>
      <label className="inline">
        <input
          type="checkbox"
          checked={includeConfirmed}
          onChange={(e) => {
            setBulk({ includeConfirmed: e.target.checked });
            setFailure(null);
          }}
        />
        Include confirmed
      </label>
      <label className="inline">
        <input
          type="checkbox"
          checked={clear}
          onChange={(e) => {
            setBulk({ clear: e.target.checked });
            setFailure(null);
          }}
        />
        Clear this field
      </label>
      <output className="bulk-preview">
        {preview === null
          ? error === ""
            ? "Previewing…"
            : "–"
          : `changes ${preview.changes}, skips ${preview.skippedConfirmed} confirmed`}
      </output>
      <button
        type="button"
        className="primary"
        disabled={busy || preview === null || preview.changes === 0}
        onClick={() => void apply()}
      >
        Apply
      </button>
      {error !== "" && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
