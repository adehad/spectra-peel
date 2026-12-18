import { levellerCurve, rideCurve, stageAudioFile } from "../stage-api";
import type { Deps } from "./app";
import { HttpError, param, readJson, sendJson } from "./http";
import { audioType, sendFile } from "./media";
import { findTrack } from "./read";
import { parseIds } from "./validate";

export function registerStages(deps: Deps): void {
  const { router } = deps;
  router.add("GET", "/api/tracks/:id/leveller", async (ctx) => {
    const curve = await levellerCurve(findTrack(deps, param(ctx, "id")), deps.paths.out);
    if (curve === null) throw new HttpError(404, { error: "no leveller curve" });
    sendJson(ctx.res, 200, curve);
  });

  router.add("GET", "/api/tracks/:id/ride", async (ctx) => {
    const curve = await rideCurve(findTrack(deps, param(ctx, "id")), deps.paths.out);
    if (curve === null) throw new HttpError(404, { error: "no ride curve" });
    sendJson(ctx.res, 200, curve);
  });

  router.add("GET", "/audio/stage/:id", async (ctx) => {
    const part = ctx.url.searchParams.get("part") ?? "effective";
    const file = stageAudioFile(findTrack(deps, param(ctx, "id")), part, deps.paths);
    if (file === null) throw new HttpError(404, { error: "no stage audio" });
    await sendFile(ctx.req, ctx.res, file, audioType(file));
  });

  router.add("POST", "/api/stages/run", async ({ req, res }) => {
    const ids = parseIds(await readJson(req));
    for (const id of ids ?? []) findTrack(deps, id);
    deps.runner.start("stages", ids);
    sendJson(res, 202, { started: "stages" });
  });
}
