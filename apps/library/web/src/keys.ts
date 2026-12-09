import { useEffect } from "react";
import { confirmAndNext, focusRow, undo } from "./actions";
import { useLibrary } from "./store";

const TEXT_INPUTS: ReadonlySet<string> = new Set([
  "text",
  "search",
  "number",
  "email",
  "url",
  "tel",
  "password",
]);
const CONTROLS = "button, a[href], input, select, textarea, summary";

function isTyping(el: Element | null): boolean {
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.has(el.type);
  return (
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/** What the global key handler needs to know about the element a key went to. */
export interface KeyTarget {
  inDialog: boolean;
  typing: boolean;
  tagInput: boolean;
  /** The open row's own table button. */
  openRow: boolean;
  control: boolean;
}

export type KeyPress = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "keyCode"
>;

export type KeyAction = "undo" | "focus-row" | "confirm" | null;

/** `code` is the physical key, so Ctrl+Z still undoes on a layout whose Z key types another letter. */
const isUndoKey = (e: KeyPress): boolean =>
  e.key.toLowerCase() === "z" || (!/^[a-z]$/i.test(e.key) && e.code === "KeyZ");

/** Keys pressed while an IME composes (keyCode 229) belong to the composition. */
export function keyAction(e: KeyPress, at: KeyTarget, openId: string | null): KeyAction {
  if (e.isComposing || e.keyCode === 229 || at.inDialog) return null;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && isUndoKey(e)) {
    return at.typing || e.repeat ? null : "undo";
  }
  if (e.ctrlKey || e.metaKey || e.altKey || openId === null) return null;
  if (e.key === "Escape") return at.typing && !at.tagInput ? null : "focus-row";
  if (e.key === "Enter" && !e.repeat && (at.openRow || at.tagInput || !at.control)) return "confirm";
  return null;
}

function describe(el: Element | null, openId: string | null): KeyTarget {
  const near = (selector: string): Element | null => el?.closest(selector) ?? null;
  return {
    inDialog: near("dialog") !== null,
    typing: isTyping(el),
    tagInput: near("[data-tag-input]") !== null,
    openRow: openId !== null && near("[data-row]")?.getAttribute("data-row") === openId,
    control: near(CONTROLS) !== null,
  };
}

export function useKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target instanceof Element ? e.target : null;
      const { openId } = useLibrary.getState();
      const action = keyAction(e, describe(target, openId), openId);
      if (action === null) return;
      e.preventDefault();
      if (action === "undo") void undo();
      else if (openId === null) return;
      else if (action === "focus-row") focusRow(openId);
      else void confirmAndNext(openId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
