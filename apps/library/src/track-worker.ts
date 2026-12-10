import { parentPort } from "node:worker_threads";
import { failedReply, isJobMessage, messageId, runTrackJob, type WorkerReply } from "./track-work";

const port = parentPort;
if (port === null) throw new Error("track-worker.ts runs only as a worker thread");

const send = (reply: WorkerReply): void => port.postMessage(reply);

port.on("message", (value: unknown) => {
  if (!isJobMessage(value)) {
    const id = messageId(value);
    if (id !== undefined) send({ type: "failed", id, message: "malformed job" });
    return;
  }
  const { id } = value;
  void runTrackJob(
    value,
    (line) => send({ type: "progress", id, line }),
    (progress) => send({ type: "stage-progress", id, progress }),
  ).then(
    (output) => send({ type: "done", id, output }),
    (error: unknown) => send(failedReply(id, error)),
  );
});
