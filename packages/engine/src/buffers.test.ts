import { describe, expect, it } from "vitest";
import { SampleQueue } from "./buffers";

describe("SampleQueue", () => {
  it("takes across pushed parts in order and zero-fills past the end", () => {
    const q = new SampleQueue();
    q.push(Float32Array.from([1, 2, 3]));
    q.push(new Float32Array(0));
    q.push(Float32Array.from([4, 5]));
    expect(q.length).toBe(5);
    expect(Array.from(q.take(2))).toEqual([1, 2]);
    expect(Array.from(q.take(2))).toEqual([3, 4]);
    expect(Array.from(q.take(3))).toEqual([5, 0, 0]);
    expect(q.length).toBe(0);
  });
});
