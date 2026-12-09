/** Runs a server build job under Bun, where its tracks build on worker threads, and checks the server answers. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server/main";
import { isTracksResponse } from "../server/wire";
import { makeFixture } from "./fixture";
import { EventReader, call } from "./server";
import { removeTemp } from "./temp";

const root = mkdtempSync(join(tmpdir(), "library-jobs-smoke-"));
try {
  const fixture = await makeFixture(root);
  const running = await startServer({ paths: fixture.paths, port: 0, host: "127.0.0.1", jobs: 2 });
  const events = await EventReader.open(running.port);
  try {
    const started = await call(running.port, "POST", "/api/build", {});
    if (started.status !== 202) throw new Error(`build answered ${started.status}`);
    const health = await call(running.port, "GET", "/api/health");
    if (health.status !== 200) throw new Error(`health answered ${health.status} during the build`);
    if (!running.app.runner.running)
      throw new Error("the build ended before the health check, so it proved nothing");
    const done = await events.next((e) => e.type === "job-done");
    if (done.type !== "job-done" || done.failures !== 0)
      throw new Error(`the build failed: ${JSON.stringify(done)}`);
    const tracks = await call(running.port, "GET", "/api/tracks");
    if (!isTracksResponse(tracks.body)) throw new Error("not a tracks response");
    const unbuilt = tracks.body.rows.filter((r) => r.state !== "built").map((r) => r.id);
    if (unbuilt.length > 0) throw new Error(`not built: ${unbuilt.join(", ")}`);
    console.log(`jobs smoke passed: ${tracks.body.rows.length} tracks built on worker threads`);
  } finally {
    events.close();
    await running.app.runner.idle();
    await running.close();
  }
} finally {
  await removeTemp(root);
}
