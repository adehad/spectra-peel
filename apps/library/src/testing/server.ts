import type { Paths } from "../build";
import { startServer, type Running } from "../server/main";
import { isServerEvent, type ServerEvent } from "../server/wire";
import { inlineWorker } from "../workers";

export const startOn = (paths: Paths): Promise<Running> =>
  startServer({ paths, port: 0, host: "127.0.0.1", jobs: 2, spawn: inlineWorker });

export interface Reply {
  status: number;
  body: unknown;
}

export async function call(port: number, method: string, path: string, body?: unknown): Promise<Reply> {
  const res = await fetch(
    `http://127.0.0.1:${port}${path}`,
    body === undefined
      ? { method }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed };
}

/** How long `next` waits for a matching event, shorter than a test's timeout so its cleanup still runs. */
const EVENT_DEADLINE_MS = 30_000;

/** Reads the server's event stream; `next` returns the first queued or future event that matches. */
export class EventReader {
  private readonly controller = new AbortController();
  private readonly queue: ServerEvent[] = [];
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined = undefined;
  /** A read that outlived a deadline, so its chunk is not lost to the next call. */
  private reading: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined = undefined;

  static async open(port: number): Promise<EventReader> {
    const events = new EventReader();
    const res = await fetch(`http://127.0.0.1:${port}/api/build/events`, {
      signal: events.controller.signal,
    });
    if (res.body === null) throw new Error("no event stream");
    events.reader = res.body.getReader();
    return events;
  }

  async next(
    match: (event: ServerEvent) => boolean = () => true,
    deadlineMs = EVENT_DEADLINE_MS,
  ): Promise<ServerEvent> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no matching event within ${deadlineMs} ms`)), deadlineMs);
    });
    try {
      for (;;) {
        const index = this.queue.findIndex(match);
        const found = index >= 0 ? this.queue.splice(index, 1)[0] : undefined;
        if (found !== undefined) return found;
        if (this.reader === undefined) throw new Error("event stream is not open");
        this.reading ??= this.reader.read();
        const { done, value } = await Promise.race([this.reading, expired]);
        this.reading = undefined;
        if (done) throw new Error("event stream ended");
        this.take(value);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private take(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    for (let end = this.buffer.indexOf("\n\n"); end >= 0; end = this.buffer.indexOf("\n\n")) {
      const frame = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const parsed: unknown = JSON.parse(line.slice("data: ".length));
        if (isServerEvent(parsed)) this.queue.push(parsed);
      }
    }
  }

  close(): void {
    this.controller.abort();
  }
}
