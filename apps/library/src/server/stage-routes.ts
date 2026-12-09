import { levellerCurve } from "../stage-api";
import type { Deps } from "./app";
import { HttpError, param, sendJson } from "./http";
import { findTrack } from "./read";

export function registerStages(deps: Deps): void {
  const { router } = deps;
  router.add("GET", "/api/tracks/:id/leveller", async (ctx) => {
    const curve = await levellerCurve(findTrack(deps, param(ctx, "id")), deps.paths.out);
    if (curve === null) throw new HttpError(404, { error: "no leveller curve" });
    sendJson(ctx.res, 200, curve);
  });
}
