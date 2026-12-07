import { describe, expect, it } from "vitest";
import { MAX_EVENTS, eventId, findEvents } from "./events";

const trim = { startSec: 5, endSec: 65 };
const req = { trim, wantedGainDb: 3, ceilingDbtp: -2, inputStamp: "in.mp3:1:2" };
const quiet = (): Float64Array => new Float64Array(1200).fill(-30);

const kindOfRun = (windows: number): string | undefined => {
  const peaks = quiet();
  for (let w = 400; w < 400 + windows; w++) peaks[w] = 0;
  return findEvents(peaks, req)[0]?.kind;
};

const eventCount = (emptyWindows: number): number => {
  const peaks = quiet();
  peaks[400] = 0;
  peaks[401 + emptyWindows] = 0;
  return findEvents(peaks, req).length;
};

const positionAt = (w: number): string | undefined => {
  const peaks = quiet();
  peaks[w] = 0;
  return findEvents(peaks, req)[0]?.position;
};

describe("findEvents", () => {
  it("labels position and kind, and merges hot windows closer than 300 ms", () => {
    const peaks = quiet();
    peaks[10] = -1;
    peaks[600] = -3;
    peaks[605] = -2;
    peaks[620] = -4;
    for (let w = 800; w < 850; w++) peaks[w] = -1.5;
    peaks[1190] = 0;
    peaks[300] = -5.5;
    const events = findEvents(peaks, req);
    expect(
      events.map((e) => [e.startSec, e.endSec, e.position, e.kind, e.peakDbtp, e.overCeilingDb]),
    ).toEqual([
      [5.5, 5.55, "head", "click", -1, 4],
      [35, 35.3, "middle", "burst", -2, 3],
      [36, 36.05, "middle", "click", -4, 1],
      [45, 47.5, "middle", "sustained", -1.5, 3.5],
      [64.5, 64.55, "tail", "click", 0, 5],
    ]);
  });

  it("keeps the events furthest over the ceiling, in time order", () => {
    const peaks = quiet();
    for (let i = 0; i < 25; i++) peaks[10 + 20 * i] = -4.9 + 0.1 * i;
    const events = findEvents(peaks, req);
    expect(events).toHaveLength(MAX_EVENTS);
    expect(events[0]?.startSec).toBe(10.5);
    expect(events.map((e) => e.startSec)).toEqual(events.map((e) => e.startSec).toSorted((a, b) => a - b));
  });

  it("keeps ids stable for the same input and changes them for a new one", () => {
    const peaks = quiet();
    peaks[600] = 0;
    const first = findEvents(peaks, req).map((e) => e.id);
    expect(findEvents(peaks, req).map((e) => e.id)).toEqual(first);
    expect(first).toEqual([eventId("in.mp3:1:2", 35)]);
    expect(findEvents(peaks, { ...req, inputStamp: "in.mp3:1:3" }).map((e) => e.id)).not.toEqual(first);
  });

  it("returns nothing when the wanted gain is not finite", () => {
    const hot = new Float64Array(1200).fill(Infinity);
    expect(findEvents(hot, { ...req, wantedGainDb: -Infinity })).toEqual([]);
    expect(findEvents(hot, { ...req, wantedGainDb: NaN })).toEqual([]);
    expect(findEvents(new Float64Array(1200).fill(-Infinity), req)).toEqual([]);
  });

  it("clamps the end of a partial last window to the trim", () => {
    const peaks = new Float64Array(1201).fill(-30);
    peaks[1200] = 0;
    const events = findEvents(peaks, { ...req, trim: { startSec: 5, endSec: 65.02 } });
    expect(events.map((e) => [e.startSec, e.endSec])).toEqual([[65, 65.02]]);
  });

  it("switches kind at exactly 200 ms and 2000 ms", () => {
    expect([3, 4, 40, 41].map(kindOfRun)).toEqual(["click", "burst", "burst", "sustained"]);
  });

  it("merges a 250 ms gap but not a 300 ms gap", () => {
    expect([5, 6].map(eventCount)).toEqual([1, 2]);
  });

  it("calls an event head or tail only when under 10 s from the trim edge", () => {
    expect([199, 200, 999, 1000].map(positionAt)).toEqual(["head", "middle", "middle", "tail"]);
  });
});
