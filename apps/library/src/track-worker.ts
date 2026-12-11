import { parentPort } from "node:worker_threads";
import {
  failedReply,
  isAbortMessage,
  isJobMessage,
  messageId,
  runTrackJob,
  type WorkerReply,
} from "./track-work";

const port = parentPort;
if (port === null) throw new Error("track-worker.ts runs only as a worker thread");

const send = (reply: WorkerReply): void => port.postMessage(reply);
const running = new Map<number, AbortController>();

port.on("message", (value: unknown) => {
  if (isAbortMessage(value)) {
    running.get(value.id)?.abort();
    return;
  }
  if (!isJobMessage(value)) {
    const id = messageId(value);
    if (id !== undefined) send({ type: "failed", id, message: "malformed job" });
    return;
  }
  const { id } = value;
  const controller = new AbortController();
  running.set(id, controller);
  void runTrackJob(
    value,
    (line) => send({ type: "progress", id, line }),
    (progress) => send({ type: "stage-progress", id, progress }),
    controller.signal,
  )
    .then(
      (output) => send({ type: "done", id, output }),
      (error: unknown) => send(failedReply(id, error)),
    )
    .finally(() => running.delete(id));
});
