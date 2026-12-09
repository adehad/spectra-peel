import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { HttpError, type Context } from "./http";
import { sendFile } from "./media";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the built client from `dist` to GET and HEAD; a path ending in `/` means its index.html. Nothing
 * outside `dist`.
 */
export function staticFiles(dist: string): (ctx: Context) => Promise<void> {
  const root = resolve(dist);
  return async ({ req, res, url }) => {
    const method = req.method ?? "GET";
    if ((method !== "GET" && method !== "HEAD") || url.pathname.startsWith("/api/")) {
      throw new HttpError(404, { error: `no route for ${method} ${url.pathname}` });
    }
    let wanted: string;
    try {
      wanted = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, { error: "malformed path" });
    }
    const path = resolve(root, `.${wanted.endsWith("/") ? `${wanted}index.html` : wanted}`);
    if (!path.startsWith(root + sep) || !(await isFile(path))) {
      throw new HttpError(404, { error: `no file ${url.pathname}` });
    }
    await sendFile(req, res, path, TYPES[extname(path).toLowerCase()] ?? "application/octet-stream");
  };
}
