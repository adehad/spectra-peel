import { useEffect, useMemo } from "react";
import { needsReview } from "../../src/server/wire";
import { errorText, loadAll, notify, setTab } from "./actions";
import { BuildBanner } from "./BuildBanner";
import { connect } from "./events";
import { Notice } from "./Notice";
import { useLibrary, type Tab } from "./store";
import { TracksView } from "./TracksView";

function TabButton({ tab, label, count }: { tab: Tab; label: string; count: number | null }) {
  const current = useLibrary((s) => s.tab);
  return (
    <button
      type="button"
      className="tab"
      aria-current={current === tab ? "page" : undefined}
      onClick={() => setTab(tab)}
    >
      {label}
      {count !== null && (
        <>
          {" "}
          <span className="count">{count}</span>
        </>
      )}
    </button>
  );
}

export function App() {
  const loaded = useLibrary((s) => s.loaded);
  const rows = useLibrary((s) => s.rows);
  const reviewCount = useMemo(() => [...rows.values()].filter(needsReview).length, [rows]);
  useEffect(() => {
    void loadAll().catch((error: unknown) => notify(errorText(error)));
    return connect();
  }, []);
  return (
    <div className="app">
      <header className="top">
        <nav className="tabs" aria-label="Views">
          <TabButton tab="review" label="Review" count={loaded ? reviewCount : null} />
          <TabButton tab="library" label="Library" count={loaded ? rows.size : null} />
        </nav>
        <BuildBanner />
      </header>
      <main className="view">{loaded ? <TracksView /> : <p className="empty">Loading the library…</p>}</main>
      <Notice />
    </div>
  );
}
