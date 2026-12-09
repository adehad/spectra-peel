import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { templatesDir, type Paths } from "../build";
import { loadTemplates } from "../chime";
import { acquireLock, type ManifestLock } from "../lock";
import { TrackWorkers, threadWorker, type SpawnWorker } from "../workers";
import { createApp, type App } from "./app";
import { sendJson } from "./http";
import { Journal } from "./journal";
import { ManifestStore } from "./store";

export const DEFAULT_PORT = 5180;

export interface StartOptions {
  paths: Paths;
  port: number;
  host: string;
  jobs: number;
  /** How job slots get a worker. Node cannot load the thread entry, so tests under Node pass `inlineWorker`. */
  spawn?: SpawnWorker;
  /** The built client folder. */
  dist?: string;
}

export interface Running {
  port: number;
  lock: ManifestLock;
  app: App;
  close: () => Promise<void>;
}

export const manifestFile = (paths: Paths): string => join(paths.out, "manifest.json");
export const lockFile = (paths: Paths): string => join(paths.out, "manifest.lock");
export const journalFile = (paths: Paths): string => join(paths.out, "journal.jsonl");

const starting = (_req: IncomingMessage, res: ServerResponse): void =>
  sendJson(res, 503, { error: "starting" });

/**
 * Listens before taking the lock, because the lock records the port its health check answers on. Until the
 * lock is held and the manifest loaded, every request gets 503. While it runs, the lock is released if the
 * process exits without `close`, since exit handlers cannot await.
 */
export async function startServer(options: StartOptions): Promise<Running> {
  let handle = starting;
  const server = createServer((req, res) => handle(req, res));
  server.listen(options.port, options.host);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  const stop = async (): Promise<void> => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  };
  let lock: ManifestLock;
  try {
    lock = await acquireLock(lockFile(options.paths), "server", address.port);
  } catch (error) {
    await stop();
    throw error;
  }
  const releaseOnExit = (): void => lock.releaseSync();
  process.once("exit", releaseOnExit);
  const release = async (): Promise<void> => {
    process.off("exit", releaseOnExit);
    await lock.release();
  };
  try {
    const store = await ManifestStore.open(manifestFile(options.paths));
    const templates = await loadTemplates(templatesDir(options.paths));
    const journal = await Journal.open(journalFile(options.paths));
    const workers = new TrackWorkers(options.jobs, options.spawn ?? threadWorker);
    const app = createApp({
      paths: options.paths,
      port: address.port,
      store,
      nonce: lock.info.nonce,
      templates,
      jobs: options.jobs,
      journal,
      workers,
      ...(options.dist === undefined ? {} : { dist: options.dist }),
    });
    handle = app.handle;
    return {
      port: address.port,
      lock,
      app,
      close: async () => {
        app.runner.close();
        await workers.close();
        await app.close();
        await stop();
        await release();
      },
    };
  } catch (error) {
    await stop();
    await release();
    throw error;
  }
}
