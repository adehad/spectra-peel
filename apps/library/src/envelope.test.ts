import { describe, expect, it } from "vitest";
import { DuckEnvelope, appliedEdits, effectiveTrim, inputDuration, splitDucks } from "./envelope";
import type { Duck, Edits } from "./manifest";

const duck = (startSec: number, endSec: number, gainDb: number, eventId = "e"): Duck => ({
  eventId,
  startSec,
  endSec,
  gainDb,
});

describe("DuckEnvelope", () => {
  it("ramps linearly over 20 ms into and out of a duck", () => {
    const env = new DuckEnvelope([duck(1, 2, -20)], 0, 1000);
    expect(env.gainAt(0.97)).toBe(1);
    expect(env.gainAt(0.98)).toBeCloseTo(1, 9);
    expect(env.gainAt(0.99)).toBeCloseTo(0.55, 9);
    expect(env.gainAt(1)).toBeCloseTo(0.1, 9);
    expect(env.gainAt(1.5)).toBeCloseTo(0.1, 9);
    expect(env.gainAt(2.01)).toBeCloseTo(0.55, 9);
    expect(env.gainAt(2.02)).toBeCloseTo(1, 9);
  });

  it("takes the lower gain where ducks overlap", () => {
    const env = new DuckEnvelope([duck(1, 2, -20), duck(1.5, 3, -6)], 0, 1000);
    expect(env.gainAt(1.75)).toBeCloseTo(0.1, 9);
    expect(env.gainAt(2.01)).toBeCloseTo(10 ** (-6 / 20), 9);
    expect(env.gainAt(2.5)).toBeCloseTo(10 ** (-6 / 20), 9);
  });

  it("applies the envelope and an extra gain per sample from the trim start, across blocks", () => {
    const env = new DuckEnvelope([duck(1, 2, -20)], 0.5, 1000);
    const planes = [new Float32Array(3000).fill(1), new Float32Array(3000).fill(1)];
    env.apply(
      planes.map((p) => p.subarray(0, 1000)),
      0,
      2,
    );
    env.apply(
      planes.map((p) => p.subarray(1000)),
      1000,
      2,
    );
    expect(planes[0]?.[0]).toBe(2);
    expect(planes[0]?.[500]).toBeCloseTo(0.2, 6);
    expect(planes[1]?.[500]).toBeCloseTo(0.2, 6);
    expect(planes[0]?.[1500]).toBeCloseTo(0.2, 6);
    expect(planes[0]?.[1600]).toBe(2);
  });
});

describe("DuckEnvelope boundaries", () => {
  it("treats a zero-length duck as a 40 ms dip to full depth", () => {
    const env = new DuckEnvelope([duck(1, 1, -20)], 0, 1000);
    expect(env.gainAt(0.98)).toBeCloseTo(1, 9);
    expect(env.gainAt(1)).toBeCloseTo(0.1, 9);
    expect(env.gainAt(1.02)).toBeCloseTo(1, 9);
  });

  it("ignores an inverted duck", () => {
    const env = new DuckEnvelope([duck(2, 1, -20)], 0, 1000);
    expect(env.gainAt(1.5)).toBe(1);
    expect(env.gainAt(2)).toBe(1);
  });

  it("evaluates identically whatever the block size", () => {
    const whole = [new Float32Array(2000).fill(1)];
    new DuckEnvelope([duck(0.5, 1, -12)], 0, 1000).apply(whole, 0);
    const chunked = [new Float32Array(2000).fill(1)];
    const env = new DuckEnvelope([duck(0.5, 1, -12)], 0, 1000);
    for (const [from, to] of [
      [0, 481],
      [481, 482],
      [482, 1013],
      [1013, 2000],
    ] as const) {
      env.apply(
        chunked.map((p) => p.subarray(from, to)),
        from,
      );
    }
    expect(Array.from(chunked[0] ?? [])).toEqual(Array.from(whole[0] ?? []));
  });

  it("applies the ramp on a duck that starts before the trim", () => {
    const env = new DuckEnvelope([duck(1, 2, -20)], 1.5, 1000);
    expect(env.gainAt(1.5)).toBeCloseTo(0.1, 9);
    const plane = [new Float32Array(600).fill(1)];
    env.apply(plane, 0);
    expect(plane[0]?.[0]).toBeCloseTo(0.1, 6);
    expect(plane[0]?.[510]).toBeCloseTo(0.55, 6);
    expect(plane[0]?.[520]).toBe(1);
  });
});

describe("splitDucks", () => {
  it("skips ducks wholly outside the trim", () => {
    const ducks = [
      duck(1, 4, -6, "before"),
      duck(4, 6, -6, "start"),
      duck(59, 61, -6, "end"),
      duck(60, 62, -6, "after"),
    ];
    const { kept, skipped } = splitDucks(ducks, { startSec: 5, endSec: 60 });
    expect(kept.map((d) => d.eventId)).toEqual(["start", "end"]);
    expect(skipped.map((d) => d.eventId)).toEqual(["before", "after"]);
  });

  it("keeps a duck that straddles either trim edge", () => {
    const ducks = [duck(4, 5.001, -6, "in-start"), duck(59.999, 61, -6, "in-end")];
    const { kept, skipped } = splitDucks(ducks, { startSec: 5, endSec: 60 });
    expect(kept).toHaveLength(2);
    expect(skipped).toEqual([]);
  });

  it("skips an inverted duck and keeps a zero-length one inside the trim", () => {
    const { kept, skipped } = splitDucks([duck(10, 9, -6, "inv"), duck(10, 10, -6, "zero")], {
      startSec: 5,
      endSec: 60,
    });
    expect(kept.map((d) => d.eventId)).toEqual(["zero"]);
    expect(skipped.map((d) => d.eventId)).toEqual(["inv"]);
  });
});

describe("effectiveTrim", () => {
  it("takes the user's cut per side and the chime trim otherwise", () => {
    const chime = { startSec: 2, endSec: 100 };
    const edits: Edits = { inputStamp: "s", trimStartSec: 5, ducks: [], ignored: [] };
    expect(effectiveTrim(chime, edits)).toEqual({ startSec: 5, endSec: 100 });
    expect(effectiveTrim(chime, undefined)).toEqual(chime);
  });
});

describe("appliedEdits", () => {
  it("applies edits only to the input they were made against", () => {
    const edits: Edits = { inputStamp: "in:1:1", ducks: [], ignored: [] };
    expect(appliedEdits(undefined, "in:1:1")).toEqual({ stale: false });
    expect(appliedEdits(edits, "in:1:1")).toEqual({ edits, stale: false });
    expect(appliedEdits(edits, "in:2:2")).toEqual({ stale: true });
  });
});

describe("inputDuration", () => {
  it("reads the downloaded source's length only while the download is used", () => {
    const info = { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 };
    const download = { file: "x", durationSec: 61, codec: "opus" };
    expect(inputDuration({ info })).toBe(60);
    expect(inputDuration({ info, download: { ...download, status: "used" } })).toBe(61);
    expect(inputDuration({ info, download: { ...download, status: "length-mismatch" } })).toBe(60);
    expect(inputDuration({ info, download: { ...download, status: "failed" } })).toBe(60);
  });
});
