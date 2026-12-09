import { describe, expect, it } from "vitest";
import type { EventKind, EventPosition, PeakEvent } from "../../src/manifest";
import { formatDb } from "./format";
import { defaultDuckDb, suggestAction, trimFor } from "./suggest";

const event = (position: EventPosition, kind: EventKind, overCeilingDb = 4.26): PeakEvent => ({
  id: "e",
  startSec: 10,
  endSec: 10.4,
  peakDbtp: 0,
  overCeilingDb,
  position,
  kind,
});

describe("suggestAction", () => {
  it("trims edge events, ducks short middle ones and leaves sustained ones to the limiter", () => {
    expect(suggestAction(event("head", "click"))).toBe("trim");
    expect(suggestAction(event("tail", "sustained"))).toBe("trim");
    expect(suggestAction(event("middle", "click"))).toBe("duck");
    expect(suggestAction(event("middle", "burst"))).toBe("duck");
    expect(suggestAction(event("middle", "sustained"))).toBe("ignore");
  });
});

describe("trimFor", () => {
  it("cuts just after a head event and just before a tail event, and never in the middle", () => {
    expect(trimFor(event("head", "click"))).toEqual({ kind: "trim-start", sec: 10.4 });
    expect(trimFor(event("tail", "click"))).toEqual({ kind: "trim-end", sec: 10 });
    expect(trimFor(event("middle", "click"))).toBeUndefined();
  });
});

describe("defaultDuckDb", () => {
  it("ducks by the overshoot, to a tenth of a decibel", () => {
    expect(defaultDuckDb(event("middle", "click"))).toBe(-4.3);
  });

  it("rounds as the panel shows the overshoot, so the two figures agree", () => {
    for (const db of [5.85, 1.25, 0.35]) {
      expect(formatDb(-defaultDuckDb(event("middle", "click", db)))).toBe(formatDb(db));
    }
  });

  it("never shows a depth of zero for an overshoot that rounds to it", () => {
    expect(defaultDuckDb(event("middle", "click", 0.04))).toBe(-0.1);
  });
});
