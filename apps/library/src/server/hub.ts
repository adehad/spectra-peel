import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerEvent } from "./wire";

const HEARTBEAT_MS = 20_000;
/** A client with this much unsent is not reading its stream, so it is dropped rather than buffered for. */
const MAX_BUFFERED_BYTES = 1_000_000;

const frame = (event: ServerEvent): string => `data: ${JSON.stringify(event)}\n\n`;

export class Hub {
  private readonly clients = new Set<ServerResponse>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor() {
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) this.send(client, ": ping\n\n");
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  attach(req: IncomingMessage, res: ServerResponse, hello: ServerEvent): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.write("retry: 2000\n\n");
    res.write(frame(hello));
    this.clients.add(res);
    req.on("close", () => {
      this.clients.delete(res);
    });
  }

  broadcast(event: ServerEvent): void {
    const text = frame(event);
    for (const client of this.clients) this.send(client, text);
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.end();
    this.clients.clear();
  }

  private send(client: ServerResponse, text: string): void {
    if (client.writableLength + text.length <= MAX_BUFFERED_BYTES) {
      client.write(text);
      return;
    }
    this.clients.delete(client);
    client.destroy();
  }
}
