import { useEffect, useMemo, useRef } from "react";
import { needsReview } from "../../src/server/wire";
import { errorText, focusOpened, loadAll, notify, setTab } from "./actions";
import { BuildBanner } from "./BuildBanner";
import { Banners, DockedBanners } from "./Banners";
import { Drawer } from "./Drawer";
import { connect } from "./events";
import { useKeys } from "./keys";
import { Notice } from "./Notice";
import { useLibrary, type Tab } from "./store";
import { TracksView } from "./TracksView";
import { useNarrow } from "./useNarrow";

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
  const openId = useLibrary((s) => s.openId);
  const narrow = useNarrow();
  const wasNarrow = useRef(narrow);
  useEffect(() => {
    void loadAll().catch((error: unknown) => notify(errorText(error)));
    return connect();
  }, []);
  useEffect(() => {
    if (wasNarrow.current === narrow) return;
    wasNarrow.current = narrow;
    // Crossing the breakpoint with a track open unmounts the table or the Back bar, which may hold focus.
    const { openId: id } = useLibrary.getState();
    if (id !== null) focusOpened(id);
  }, [narrow]);
  useKeys();
  return (
    <div className="app">
      <header className="top">
        <nav className="tabs" aria-label="Views">
          <TabButton tab="review" label="Review" count={loaded ? reviewCount : null} />
          <TabButton tab="library" label="Library" count={loaded ? rows.size : null} />
        </nav>
        <BuildBanner />
      </header>
      {!narrow && <Banners />}
      <main className="view">
        {!loaded && <p className="empty">Loading the library…</p>}
        {loaded && !(narrow && openId !== null) && <TracksView />}
        {loaded && openId !== null && <Drawer id={openId} fullScreen={narrow} />}
      </main>
      {/* Fixed, so it stays over the full-screen editor, and stacked, so the notice never covers the banner. */}
      <div className="dock">
        <Notice />
        {narrow && <DockedBanners />}
      </div>
    </div>
  );
}
