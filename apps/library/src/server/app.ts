import type { IncomingMessage, ServerResponse } from "node:http";
import type { LoadedTemplates, Paths } from "../build";
import { registerCuration } from "./curation";
import { HttpError, Router, checkHost, checkJson, errorMessage, sendJson } from "./http";
import { Hub } from "./hub";
import type { Journal } from "./journal";
import { ClientLanes } from "./lanes";
import { registerRead } from "./read";
import { registerWrites } from "./writes";
import { ManifestChangedError, type ManifestStore } from "./store";

export interface AppOptions {
  paths: Paths;
  /** The port the server listens on, which every request's Host must name. */
  port: number;
  store: ManifestStore;
  nonce: string;
  templates: LoadedTemplates;
  jobs: number;
  journal: Journal;
}

/** Shared by every route module. `templates` is replaced when a job reloads them. */
export interface Deps extends AppOptions {
  hub: Hub;
  router: Router;
  lanes: ClientLanes;
}

export interface App {
  handle: (req: IncomingMessage, res: ServerResponse) => void;
  hub: Hub;
  store: ManifestStore;
  close: () => Promise<void>;
}

function registerCore(deps: Deps): void {
  const { router, store, hub } = deps;
  router.add("GET", "/api/health", ({ res }) => sendJson(res, 200, { nonce: deps.nonce }));
  router.add("GET", "/api/build/events", ({ req, res }) => {
    hub.attach(req, res, { type: "hello", blocked: store.blocked });
  });
}

async function dispatch(
  router: Router,
  port: number,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    checkHost(req, port);
    // Only the path is parsed: as a relative reference, a target like `//evil/x` would name a host.
    let url: URL;
    try {
      url = new URL(`http://localhost${req.url ?? "/"}`);
    } catch {
      throw new HttpError(400, { error: "malformed request target" });
    }
    const method = req.method ?? "GET";
    const found = router.match(method, url.pathname);
    if (found !== undefined) {
      checkJson(req);
      await found.handler({ req, res, url, params: found.params });
    } else if (router.fallback !== undefined) {
      await router.fallback({ req, res, url, params: {} });
    } else {
      throw new HttpError(404, { error: `no route for ${method} ${url.pathname}` });
    }
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof HttpError) sendJson(res, error.status, error.body);
    else if (error instanceof ManifestChangedError) sendJson(res, 423, { error: "manifest-changed" });
    else {
      console.error(`${req.method ?? "GET"} ${req.url ?? "/"} failed: ${errorMessage(error)}`);
      sendJson(res, 500, { error: "internal" });
    }
  }
}

export function createApp(options: AppOptions): App {
  const router = new Router();
  const hub = new Hub();
  const deps: Deps = { ...options, hub, router, lanes: new ClientLanes() };
  const unsubscribe = options.store.onBlocked((blocked) => hub.broadcast({ type: "manifest", blocked }));
  registerCore(deps);
  registerRead(deps);
  registerWrites(deps);
  registerCuration(deps);
  return {
    hub,
    store: options.store,
    handle: (req, res) => {
      void dispatch(router, options.port, req, res);
    },
    close: () => {
      unsubscribe();
      hub.close();
      return Promise.resolve();
    },
  };
}
