import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJson } from "./http";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const request = (): IncomingMessage => new IncomingMessage(new Socket());

describe("readJson", () => {
  it("reads a body that arrives within the deadline", async () => {
    const req = request();
    const reading = readJson(req, 1000);
    req.push('{"a":1}');
    req.push(null);
    await expect(reading).resolves.toEqual({ a: 1 });
  });

  it("refuses a body still arriving at the deadline, and closes its connection", async () => {
    const req = request();
    const reading = readJson(req, 1000).catch((error: unknown) => error);
    req.push('{"a":');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await reading).toMatchObject({ status: 408 });
    expect(req.destroyed).toBe(true);
  });
});
