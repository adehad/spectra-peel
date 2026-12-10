import { isServerEvent, type JobKind, type ServerEvent } from "../../src/server/wire";
import { api, onConnectivity, reportConnectivity, tabId } from "./api";
import { errorText, flushDrafts, loadAll, notify, refreshTrack } from "./actions";
import { prunedText } from "./format";
import { useLibrary } from "./store";

export const RETRY_MS = 2000;

const JOB_NAMES: Readonly<Record<JobKind, string>> = {
  build: "Build",
  download: "Download",
  stages: "Stages",
};

const report = (error: unknown): void => notify(errorText(error));

/** The last `log` or `pruned` text since the job started, repeated in the job-done notice. */
let lastLine = "";

function say(text: string): void {
  lastLine = text;
  notify(text);
}

function refresh(id: string): void {
  if (useLibrary.getState().rows.has(id)) void refreshTrack(id).catch(report);
}

function withoutKey<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

function handle(event: ServerEvent): void {
  switch (event.type) {
    case "hello":
      // A job that ended while the stream was down sent its job-done to nobody.
      useLibrary.setState((s) => ({
        blocked: event.blocked,
        job: event.job,
        stageProgress: new Map(),
        jobsFinished: s.job !== null && event.job === null ? s.jobsFinished + 1 : s.jobsFinished,
      }));
      return;
    case "manifest":
      useLibrary.setState({ blocked: event.blocked });
      return;
    case "changed":
      if (event.tabId === tabId) return;
      for (const id of event.ids) refresh(id);
      return;
    case "job-start":
      lastLine = "";
      useLibrary.setState({ job: { kind: event.kind, done: 0, total: event.total, failures: 0 } });
      return;
    case "track":
      useLibrary.setState((s) => ({
        stageProgress: withoutKey(s.stageProgress, event.id),
        job: {
          kind: event.kind,
          done: event.done,
          total: event.total,
          failures: (s.job?.failures ?? 0) + (event.outcome === "failed" ? 1 : 0),
        },
      }));
      if (event.outcome !== "unchanged") refresh(event.id);
      return;
    case "log":
      say(event.message);
      return;
    case "stage-progress":
      useLibrary.setState((s) => ({
        stageProgress: new Map(s.stageProgress).set(event.id, {
          ...s.stageProgress.get(event.id),
          [event.stage]: { fraction: event.fraction, etaSeconds: event.etaSeconds },
        }),
      }));
      return;
    case "pruned": {
      const text = prunedText(event.paths.length, event.stages.length);
      if (text !== null) say(text);
      return;
    }
    case "job-done": {
      useLibrary.setState((s) => ({ job: null, jobsFinished: s.jobsFinished + 1, stageProgress: new Map() }));
      const name = JOB_NAMES[event.kind];
      const failed = event.failures > 0 ? `, ${event.failures} failed` : "";
      notify(`${name} finished${failed}${lastLine === "" ? "" : `: ${lastLine}`}`);
      lastLine = "";
      void loadAll().catch(report);
      return;
    }
  }
}

/**
 * Reloads rows and every loaded track before sending unsaved values, so a value changed elsewhere while this
 * tab was offline turns its draft into a conflict instead of being overwritten.
 */
async function resync(): Promise<void> {
  try {
    await loadAll();
    await Promise.all([...useLibrary.getState().details.keys()].map((id) => refreshTrack(id)));
  } catch (error) {
    report(error);
    return;
  }
  await flushDrafts();
}

/**
 * Streams server events into the store and tracks connectivity: while offline it asks `/api/health` every
 * `RETRY_MS` until it answers, and once back online it reloads the library and sends unsaved values.
 * Returns a function that stops it.
 */
export function connect(): () => void {
  let source: EventSource | null = null;
  let timer: number | undefined;
  let stopped = false;

  const listen = (): void => {
    const next = new EventSource("/api/build/events");
    next.addEventListener("message", (e: MessageEvent<unknown>) => {
      if (typeof e.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.data);
      } catch {
        return;
      }
      if (isServerEvent(parsed)) handle(parsed);
    });
    next.addEventListener("open", () => reportConnectivity(true));
    next.addEventListener("error", () => reportConnectivity(false));
    source = next;
  };

  const poll = (): void => {
    if (timer !== undefined || stopped) return;
    const check = async (): Promise<void> => {
      await api.health().catch(() => undefined);
      timer = undefined;
      if (!useLibrary.getState().online) poll();
    };
    timer = window.setTimeout(() => void check(), RETRY_MS);
  };

  const off = onConnectivity((online) => {
    useLibrary.setState({ online });
    if (!online) {
      poll();
      return;
    }
    // The browser stops retrying a stream the server answered with an error.
    if (source?.readyState === EventSource.CLOSED) listen();
    void resync();
  });
  listen();

  return () => {
    stopped = true;
    off();
    window.clearTimeout(timer);
    source?.close();
  };
}
