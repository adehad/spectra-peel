import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { peaksFile } from "./analyse";
import { libraryDir, type Paths } from "./build";
import { allocatePath, desiredPath } from "./ledger";
import { newManifest, type Manifest, type Track } from "./manifest";
import { PEAKS_VERSION, peaksVersion } from "./peaks";
import { scan } from "./scan";
import { writeAudio } from "./testing/audio";
import { NO_TEMPLATES } from "./testing/fixture";
import { removeTemp } from "./testing/temp";
import {
  TrackJobError,
  applyTrackOutput,
  isJobMessage,
  isWorkerReply,
  runTrackJob,
  type JobMessage,
  type TrackJob,
  type TrackOutput,
} from "./track-work";

const RATE = 48_000;
const root = mkdtempSync(join(tmpdir(), "library-track-work-"));
const paths = { raw: join(root, "raw"), out: join(root, "out") };
let manifest: Manifest;

beforeAll(async () => {
  mkdirSync(join(paths.raw, "Dhikr", "W"), { recursive: true });
  const tone = Float32Array.from(
    { length: 4 * RATE },
    (_, i) => 0.1 * Math.sin((2 * Math.PI * 440 * i) / RATE),
  );
  writeAudio(join(paths.raw, "Dhikr", "W", "01 One.wav"), tone, RATE);
  manifest = newManifest();
  const { failed } = await scan(paths.raw, manifest);
  if (failed.length > 0) throw new Error("scan failed");
});
afterAll(() => removeTemp(root));

function only(): Track {
  const track = manifest.tracks[0];
  if (track === undefined) throw new Error("no track");
  return track;
}

const message = (job: TrackJob, at: Paths = paths): JobMessage => ({
  id: 0,
  job,
  paths: at,
  templates: NO_TEMPLATES,
});
const quiet = (): void => undefined;

describe("runTrackJob", () => {
  it("analyses a copy, and reports unchanged once that analysis is applied", async () => {
    const track = only();
    const first = await runTrackJob(
      message({ kind: "analyse", track: structuredClone(track), force: false, detect: true }),
      quiet,
    );
    expect(first.outcome).toBe("analysed");
    expect(track.analysis).toBeUndefined();
    applyTrackOutput(track, first);
    const again = await runTrackJob(
      message({ kind: "analyse", track: structuredClone(track), force: false, detect: true }),
      quiet,
    );
    expect(again.outcome).toBe("unchanged");
  });

  it("measures tape damage on an analysed track without redoing its analysis", async () => {
    const track = only();
    applyTrackOutput(
      track,
      await runTrackJob(
        message({ kind: "analyse", track: structuredClone(track), force: false, detect: true }),
        quiet,
      ),
    );
    const analysed = structuredClone(track.analysis);
    const peaks = join(paths.out, peaksFile(track.id));
    const written = statSync(peaks).mtimeMs;
    const stale = (key: string | undefined): Track => {
      const copy = structuredClone(track);
      if (key === undefined) delete copy.detection;
      else if (copy.detection !== undefined) copy.detection.key = key;
      return copy;
    };
    for (const copy of [stale(undefined), stale("an older detector")]) {
      const output = await runTrackJob(
        message({ kind: "analyse", track: copy, force: false, detect: true }),
        quiet,
      );
      expect(output.outcome).toBe("analysed");
      expect(output.analysis).toEqual(analysed);
      expect(output.detection?.key).toBe(track.detection?.key);
      expect(statSync(peaks).mtimeMs).toBe(written);
    }
    const skipped = await runTrackJob(
      message({ kind: "analyse", track: stale(undefined), force: false, detect: false }),
      quiet,
    );
    expect(skipped.outcome).toBe("unchanged");
    expect(skipped.detection).toBeUndefined();
  });

  it("redoes an analysis whose peaks are in an older format, to the same analysis", async () => {
    const track = only();
    applyTrackOutput(
      track,
      await runTrackJob(
        message({ kind: "analyse", track: structuredClone(track), force: false, detect: false }),
        quiet,
      ),
    );
    const peaks = join(paths.out, peaksFile(track.id));
    writeFileSync(peaks, new Uint8Array(new Float64Array([PEAKS_VERSION - 1, 0, 0]).buffer));
    const output = await runTrackJob(
      message({ kind: "analyse", track: structuredClone(track), force: false, detect: false }),
      quiet,
    );
    expect(output.outcome).toBe("analysed");
    expect(output.analysis).toEqual(track.analysis);
    expect(peaksVersion(new Uint8Array(readFileSync(peaks)).buffer)).toBe(PEAKS_VERSION);
  });

  it("builds to the path the caller claimed, even when the ledger numbered it", async () => {
    const track = only();
    manifest.paths[desiredPath(track).toLowerCase()] = "someone-else";
    const relative = allocatePath(manifest, track);
    expect(relative).toMatch(/ \(2\)\.opus$/);
    const output = await runTrackJob(
      message({ kind: "build", track: structuredClone(track), ledger: { ...manifest.paths }, force: false }),
      quiet,
    );
    expect(output.outcome).toBe("built");
    expect(output.result?.output).toBe(relative);
    expect(existsSync(join(libraryDir(paths), relative))).toBe(true);
  });

  it("fails a build that cannot write its output, carrying the analysis it reached", async () => {
    const blocked = { raw: paths.raw, out: join(root, "blocked") };
    mkdirSync(blocked.out);
    writeFileSync(libraryDir(blocked), "a file where the library folder belongs");
    const track = structuredClone(only());
    delete track.analysis;
    const run = runTrackJob(
      message({ kind: "build", track, ledger: { ...manifest.paths }, force: false }, blocked),
      quiet,
    );
    const error: unknown = await run.catch((caught: unknown) => caught);
    if (!(error instanceof TrackJobError)) throw new Error("expected a TrackJobError");
    expect(error.partial?.analysis.inputStamp).toBe(only().analysis?.inputStamp);
    expect(error.partial?.result).toBeUndefined();
  });
  it("carries a levelled build's stage results back, and clears them once the leveller is off", async () => {
    const at = { raw: paths.raw, out: join(root, "out-level") };
    const live = structuredClone(only());
    live.stages.leveller = true;
    const m = newManifest([live]);
    const build = (): Promise<TrackOutput> => {
      allocatePath(m, live);
      return runTrackJob(
        message({ kind: "build", track: structuredClone(live), ledger: { ...m.paths }, force: false }, at),
        quiet,
      );
    };
    applyTrackOutput(live, await build());
    const envelope = live.stageResults?.leveller?.envelope;
    expect(envelope).toMatch(/^stages\/.+\/leveller-[0-9a-f]{12}\.f32$/);
    expect(existsSync(join(at.out, envelope ?? "missing"))).toBe(true);
    expect(live.stageResults?.leveller?.buildKey).toBe(live.result?.key);
    live.stages.leveller = false;
    applyTrackOutput(live, await build());
    expect(live.stageResults).toBeUndefined();
  });

  it("leaves stage results alone after an analysis", async () => {
    const live = structuredClone(only());
    live.stageResults = {
      leveller: { key: "k", envelope: "stages/x/leveller-k.f32", minDb: 0, maxDb: 0, buildKey: "b" },
    };
    applyTrackOutput(
      live,
      await runTrackJob(
        message({ kind: "analyse", track: structuredClone(live), force: true, detect: true }),
        quiet,
      ),
    );
    expect(live.stageResults.leveller?.key).toBe("k");
  });
});

describe("applyTrackOutput", () => {
  it("writes pipeline fields only, and derives edits-stale from the edits as they are now", () => {
    const track = structuredClone(only());
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("not analysed");
    const output: TrackOutput = {
      outcome: "analysed",
      analysis,
      flags: ["edits-stale", "silent"],
      threadId: 1,
    };
    track.tags.title = { value: "Typed meanwhile", status: "confirmed" };
    track.edits = { inputStamp: analysis.inputStamp, ducks: [], ignored: [] };
    applyTrackOutput(track, output);
    expect(track.tags.title).toEqual({ value: "Typed meanwhile", status: "confirmed" });
    expect(track.edits.inputStamp).toBe(analysis.inputStamp);
    expect(track.flags).toEqual(["silent"]);
    expect(output.flags).toEqual(["edits-stale", "silent"]);
  });

  it("leaves flags the pipeline does not own as they are on the live track", () => {
    const track = structuredClone(only());
    const analysis = track.analysis;
    if (analysis === undefined) throw new Error("not analysed");
    track.flags = ["download-failed", "limited"];
    applyTrackOutput(track, { analysis, flags: ["silent", "meta-failed", "length-mismatch"] });
    expect(track.flags).toEqual(["download-failed", "silent"]);
  });
});

const stageProgress = (stage: string): unknown => ({
  type: "stage-progress",
  id: 1,
  progress: { id: "t", stage, fraction: 0.5, etaSeconds: null },
});

describe("the stages job", () => {
  it("runs on a copy and reports staged, with the analysis it used", async () => {
    const output = await runTrackJob(
      message({ kind: "stages", track: structuredClone(only()), force: false }),
      quiet,
    );
    expect(output.outcome).toBe("staged");
    expect(output.stageResults).toEqual({});
  });

  it("is a job message, and its progress is a reply only for an audio stage", () => {
    expect(isJobMessage(message({ kind: "stages", track: only(), force: true, until: "denoise" }))).toBe(
      true,
    );
    expect(isWorkerReply(stageProgress("denoise"))).toBe(true);
    expect(isWorkerReply(stageProgress("leveller"))).toBe(false);
  });
});
