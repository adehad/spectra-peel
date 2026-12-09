import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Hub } from "./hub";

const hubs: Hub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});

/** A response with no socket keeps everything written to it buffered, like a client that stopped reading. */
function stalled(hub: Hub): ServerResponse {
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  const res = new ServerResponse(req);
  hub.attach(req, res, { type: "hello", blocked: false, job: null });
  return res;
}

/** Each event is a 43-byte frame. */
function broadcast(hub: Hub, count: number): void {
  for (let n = 0; n < count; n++) hub.broadcast({ type: "manifest", blocked: false });
}

describe("Hub", () => {
  it("drops a client that leaves a megabyte of events unread, and keeps the others", () => {
    const hub = new Hub();
    hubs.push(hub);
    const slow = stalled(hub);
    broadcast(hub, 20_000);
    expect(slow.destroyed).toBe(false);
    const fresh = stalled(hub);
    broadcast(hub, 5_000);
    expect(slow.destroyed).toBe(true);
    expect(fresh.destroyed).toBe(false);
    const left = fresh.writableLength;
    broadcast(hub, 1);
    expect(fresh.writableLength).toBeGreaterThan(left);
  });
});
