import { deserializePeaks, type PeaksPyramid } from "@spectra-peel/engine";
import {
  errorCode,
  isBulkResult,
  isPatchReply,
  isRecord,
  isTrackDetail,
  isTracksResponse,
  isUndoResponse,
  type BulkRequest,
  type BulkResult,
  type PatchReply,
  type PatchRequest,
  type TrackDetail,
  type TracksResponse,
  type UndoResponse,
} from "../../src/server/wire";

const CLIENT_KEY = "library.clientId";
let memoryId: string | undefined;

/** Not crypto.randomUUID: that needs a secure context, and the LAN address is plain HTTP. */
const newId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Identifies this browser for per-client undo, and survives reloads. */
export function clientId(): string {
  try {
    const stored = localStorage.getItem(CLIENT_KEY);
    if (stored !== null) return stored;
    const id = newId();
    localStorage.setItem(CLIENT_KEY, id);
    return id;
  } catch {
    memoryId ??= newId();
    return memoryId;
  }
}

/** Names this page load, so it can skip the `changed` events of its own writes but not those of other tabs. */
export const tabId: string = newId();

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    const detail = isRecord(body) && typeof body["message"] === "string" ? body["message"] : errorCode(body);
    super(detail ?? `request failed with ${status}`);
    this.status = status;
    this.body = body;
  }

  get code(): string | undefined {
    return errorCode(this.body);
  }
}

export class OfflineError extends Error {}

type Listener = (online: boolean) => void;
const listeners = new Set<Listener>();
let online = true;

export function onConnectivity(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportConnectivity(next: boolean): void {
  if (next === online) return;
  online = next;
  for (const listener of listeners) listener(next);
}

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(
      path,
      body === undefined
        ? { method }
        : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
  } catch (error) {
    reportConnectivity(false);
    throw new OfflineError("the server is unreachable", { cause: error });
  }
  reportConnectivity(true);
  const text = await res.text();
  let data: unknown = null;
  if (text !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

function checked<T>(guard: (value: unknown) => value is T, value: unknown, what: string): T {
  if (!guard(value)) throw new Error(`unexpected ${what} response`);
  return value;
}

const seg = (id: string): string => encodeURIComponent(id);

export const api = {
  health: async (): Promise<void> => {
    await call("GET", "/api/health");
  },
  tracks: async (): Promise<TracksResponse> =>
    checked(isTracksResponse, await call("GET", "/api/tracks"), "tracks"),
  track: async (id: string): Promise<TrackDetail> =>
    checked(isTrackDetail, await call("GET", `/api/tracks/${seg(id)}`), "track"),
  patch: async (id: string, request: PatchRequest): Promise<PatchReply> =>
    checked(isPatchReply, await call("PATCH", `/api/tracks/${seg(id)}`, { ...request, tabId }), "patch"),
  bulk: async (request: BulkRequest): Promise<BulkResult> =>
    checked(isBulkResult, await call("POST", "/api/bulk", { ...request, tabId }), "bulk"),
  undo: async (): Promise<UndoResponse> =>
    checked(isUndoResponse, await call("POST", "/api/undo", { clientId: clientId(), tabId }), "undo"),
  build: async (ids: readonly string[]): Promise<void> => {
    await call("POST", "/api/build", { ids });
  },
  download: async (id: string): Promise<void> => {
    await call("POST", "/api/download", { id });
  },
};

export type PeaksResult = { kind: "ok"; peaks: PeaksPyramid } | { kind: "missing" } | { kind: "busy" };

export async function fetchPeaks(id: string, which: "input" | "out"): Promise<PeaksResult> {
  let res: Response;
  try {
    res = await fetch(`/api/peaks/${seg(id)}?which=${which}`);
  } catch (error) {
    reportConnectivity(false);
    throw new OfflineError("the server is unreachable", { cause: error });
  }
  reportConnectivity(true);
  if (res.status === 409) return { kind: "busy" };
  if (res.status === 404) return { kind: "missing" };
  if (!res.ok) throw new ApiError(res.status, await res.text());
  return { kind: "ok", peaks: deserializePeaks(await res.arrayBuffer()) };
}

export const inputUrl = (id: string): string => `/audio/input/${seg(id)}`;
/** `version` names the stage output, so a rerun is not served from the browser's cache. */
export const stageUrl = (id: string, version: string): string =>
  `/audio/stage/${seg(id)}?part=effective&v=${encodeURIComponent(version)}`;
export const outputUrl = (id: string, key: string): string =>
  `/audio/out/${seg(id)}?v=${encodeURIComponent(key)}`;
