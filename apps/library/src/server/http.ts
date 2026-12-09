import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname, networkInterfaces } from "node:os";

export class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body["error"] === "string" ? body["error"] : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

const MAX_BODY_BYTES = 1_000_000;
const BODY_DEADLINE_MS = 30_000;

/**
 * An empty body reads as `{}`, so POST routes without parameters need no body. A body still arriving after
 * `deadlineMs` is refused and its connection closed, so a slow sender cannot hold a socket.
 */
export function readJson(req: IncomingMessage, deadlineMs = BODY_DEADLINE_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (error: HttpError): void => {
      clearTimeout(timer);
      reject(error);
      req.destroy();
    };
    const timer = setTimeout(
      () => fail(new HttpError(408, { error: "request body took too long" })),
      deadlineMs,
    );
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, { error: "request body is too large" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.on("end", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, { error: "request body is not JSON" }));
      }
    });
  });
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** This machine's names and interface addresses, lowercased as they appear in a Host header. */
function ownNames(): Set<string> {
  const addresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const name = hostname().toLowerCase();
  return new Set([
    name,
    `${name}.local`,
    `${name}.lan`,
    ...addresses.map((a) => (a.family === "IPv6" ? `[${a.address}]` : a.address).toLowerCase()),
  ]);
}

/** Only a bare `host[:port]`; anything a Host header should not carry reads as undefined. */
function parseHost(host: string): URL | undefined {
  try {
    const url = new URL(`http://${host}`);
    return url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses requests a page on another site could make through the user's browser. The Host must name this
 * machine, by a loopback name, its hostname (bare, `.local` or `.lan`) or one of its addresses, with the port
 * the server listens on, so a DNS rebinding name is refused. An Origin, when sent, must be this same host.
 */
export function checkHost(req: IncomingMessage, port: number): void {
  const host = req.headers.host ?? "";
  const url = parseHost(host);
  const hostOk =
    url !== undefined &&
    Number(url.port === "" ? "80" : url.port) === port &&
    (LOOPBACK.has(url.hostname) || ownNames().has(url.hostname));
  if (!hostOk) throw new HttpError(403, { error: "unexpected Host header" });
  const origin = req.headers.origin;
  if (origin !== undefined && parseOrigin(origin) !== url.host) {
    throw new HttpError(403, { error: "cross-origin request" });
  }
}

/** A cross-site page can send JSON only after a preflight, and no route answers a preflight. */
export function checkJson(req: IncomingMessage): void {
  if (req.method !== "POST" && req.method !== "PATCH") return;
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, { error: "send the body as application/json" });
}

function parseOrigin(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" ? url.host : undefined;
  } catch {
    return undefined;
  }
}

export interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Readonly<Record<string, string>>;
}

export type Handler = (ctx: Context) => Promise<void> | void;

interface Route {
  method: string;
  parts: readonly string[];
  handler: Handler;
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, { error: "malformed path" });
  }
}

/**
 * Patterns are slash-separated; a part starting with `:` captures one non-empty path segment. A HEAD request
 * runs the GET route; Node sends its headers without the body.
 */
export class Router {
  private readonly routes: Route[] = [];
  fallback: Handler | undefined = undefined;

  add(method: string, pattern: string, handler: Handler): void {
    this.routes.push({ method, parts: pattern.split("/"), handler });
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | undefined {
    return this.find(method, pathname) ?? (method === "HEAD" ? this.find("GET", pathname) : undefined);
  }

  private find(
    method: string,
    pathname: string,
  ): { handler: Handler; params: Record<string, string> } | undefined {
    const parts = pathname.split("/");
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = route.parts.every((part, i) => {
        const actual = parts[i] ?? "";
        if (!part.startsWith(":")) return part === actual;
        params[part.slice(1)] = decodePart(actual);
        return actual !== "";
      });
      if (ok) return { handler: route.handler, params };
    }
    return undefined;
  }
}

export function param(ctx: Context, name: string): string {
  const value = ctx.params[name];
  if (value === undefined) throw new HttpError(400, { error: `missing ${name}` });
  return value;
}
