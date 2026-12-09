import { describe, expect, it } from "vitest";
import { keyAction, type KeyPress, type KeyTarget } from "./keys";

const press = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({
  key,
  code: "",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 0,
  ...more,
});

const BODY: KeyTarget = { inDialog: false, typing: false, tagInput: false, openRow: false, control: false };
const TAG_INPUT: KeyTarget = { ...BODY, typing: true, tagInput: true, control: true };
const SEARCH: KeyTarget = { ...BODY, typing: true, control: true };

describe("keyAction", () => {
  it("leaves keys alone while an IME composes", () => {
    expect(keyAction(press("Enter", { isComposing: true }), TAG_INPUT, "a")).toBeNull();
    expect(keyAction(press("Process", { keyCode: 229 }), TAG_INPUT, "a")).toBeNull();
    expect(keyAction(press("z", { ctrlKey: true, keyCode: 229 }), BODY, "a")).toBeNull();
  });

  it("undoes on Ctrl+Z by letter, or by the physical key on a layout without Latin letters", () => {
    expect(keyAction(press("z", { ctrlKey: true, code: "KeyZ" }), BODY, null)).toBe("undo");
    expect(keyAction(press("ئ", { ctrlKey: true, code: "KeyZ" }), BODY, "a")).toBe("undo");
    expect(keyAction(press("w", { ctrlKey: true, code: "KeyZ" }), BODY, "a")).toBeNull();
    expect(keyAction(press("z", { ctrlKey: true }), SEARCH, "a")).toBeNull();
  });

  it("ignores held-down Enter and Ctrl+Z", () => {
    expect(keyAction(press("z", { ctrlKey: true, repeat: true }), BODY, "a")).toBeNull();
    expect(keyAction(press("Enter", { repeat: true }), TAG_INPUT, "a")).toBeNull();
  });

  it("confirms on Enter in a tag field, on the open row or outside controls, but not on another control", () => {
    expect(keyAction(press("Enter"), TAG_INPUT, "a")).toBe("confirm");
    expect(keyAction(press("Enter"), { ...BODY, openRow: true, control: true }, "a")).toBe("confirm");
    expect(keyAction(press("Enter"), BODY, "a")).toBe("confirm");
    expect(keyAction(press("Enter"), { ...BODY, control: true }, "a")).toBeNull();
    expect(keyAction(press("Enter"), BODY, null)).toBeNull();
  });

  it("returns to the table on Escape, except while typing outside the tag fields", () => {
    expect(keyAction(press("Escape"), TAG_INPUT, "a")).toBe("focus-row");
    expect(keyAction(press("Escape"), { ...BODY, control: true }, "a")).toBe("focus-row");
    expect(keyAction(press("Escape"), SEARCH, "a")).toBeNull();
    expect(keyAction(press("Escape"), { ...TAG_INPUT, inDialog: true }, "a")).toBeNull();
  });
});
