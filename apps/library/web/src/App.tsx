import { useEffect } from "react";
import { errorText, loadAll, notify, setTab } from "./actions";
import { useLibrary, type Tab } from "./store";

const TABS: readonly { key: Tab; label: string }[] = [
  { key: "review", label: "Review" },
  { key: "library", label: "Library" },
];

const NOTICE_MS = 5000;

function Notice() {
  const notice = useLibrary((s) => s.notice);
  useEffect(() => {
    if (notice === "") return undefined;
    const timer = window.setTimeout(() => notify(""), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return (
    <output className="notice" aria-live="polite">
      {notice}
    </output>
  );
}

export function App() {
  const tab = useLibrary((s) => s.tab);
  const loaded = useLibrary((s) => s.loaded);
  const total = useLibrary((s) => s.rows.size);
  useEffect(() => {
    void loadAll().catch((error: unknown) => notify(errorText(error)));
  }, []);
  return (
    <div className="app">
      <header className="top">
        <nav className="tabs" aria-label="Views">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className="tab"
              aria-current={tab === t.key ? "page" : undefined}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>
      <main className="view">
        <p className="empty">{loaded ? `${total} tracks loaded.` : "Loading the library…"}</p>
      </main>
      <Notice />
    </div>
  );
}
