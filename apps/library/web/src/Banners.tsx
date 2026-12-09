import { useEffect, useRef } from "react";
import { MANIFEST_CHANGED, isSendable } from "./actions";
import { RETRY_MS } from "./events";
import { useLibrary } from "./store";

function ConnectionBanner() {
  const online = useLibrary((s) => s.online);
  const pending = useLibrary((s) => [...s.drafts.values()].filter(isSendable).length);
  if (online) return null;
  return (
    <div className="banner alert" role="alert">
      The server is unreachable; retrying every {RETRY_MS / 1000} s.
      {pending > 0 && ` ${pending} unsaved value${pending === 1 ? "" : "s"} will be sent when it is back.`}
    </div>
  );
}

function BlockedBanner() {
  const blocked = useLibrary((s) => s.blocked);
  if (!blocked) return null;
  return (
    <div className="banner alert" role="alert">
      {MANIFEST_CHANGED}
    </div>
  );
}

export function Banners() {
  return (
    <>
      <BlockedBanner />
      <ConnectionBanner />
    </>
  );
}

/**
 * The banners pinned to the bottom of the screen. Their height is published as `--dock-banners`, so the
 * full-screen editor can scroll its last controls clear of them.
 */
export function DockedBanners() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const root = document.documentElement;
    const observer = new ResizeObserver(() =>
      root.style.setProperty("--dock-banners", `${el.offsetHeight}px`),
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--dock-banners");
    };
  }, []);
  return (
    <div ref={ref} className="dock-banners">
      <Banners />
    </div>
  );
}
