import { useEffect } from "react";
import { notify } from "./actions";
import { useLibrary } from "./store";

const NOTICE_MS = 5000;

export function Notice() {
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
