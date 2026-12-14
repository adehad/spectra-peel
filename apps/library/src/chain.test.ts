import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import { pcmBlocks } from "./ffmpeg";
import { MODELS } from "@spectra-peel/engine";
import { DEFAULT_STAGES, type Track } from "./manifest";
import { modelDirs } from "./models";
import { loadOrt } from "./ort";
import {
  chainFailures,
  effectiveInput,
  resolvedStageKey,
  stageRunNeeded,
  unavailableStages,
  type AudioStage,
  type ChainContext,
  type StageInput,
} from "./stages";
import { halvingStage } from "./testing/stages";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-chain-"));
const input = join(dir, "in.wav");
const ort = await loadOrt();

beforeAll(() => {
  const tone = "0.4*sin(2*PI*300*t)";
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='${tone}|${tone}':s=48000:d=2`,
    input,
  ]);
});
afterAll(() => removeTemp(dir));

const track = (id: string): Track => ({
  id,
  raw: `Dhikr/${id}.wav`,
  category: "Dhikr",
  info: { codec: "pcm_s16le", sampleRate: 48_000, channels: 1, bitRate: 0, durationSec: 2 },
  tags: {},
  stages: { ...DEFAULT_STAGES, denoise: true },
  rev: 0,
  flags: [],
});

const source = (key = "in:1:1"): StageInput => ({ file: input, key, durationSec: 2 });

const chain = (stage: AudioStage, over: Partial<ChainContext> = {}): ChainContext => ({
  outDir: join(dir, "out"),
  stages: [stage],
  ort: loadOrt,
  force: false,
  log: () => undefined,
  progress: () => undefined,
  ...over,
});

/** Left channel only: both sides are stereo, so no channel remix differs between them. */
async function rmsDb(file: string): Promise<number> {
  let sum = 0;
  let n = 0;
  for await (const planes of pcmBlocks(file, 2, 48_000)) {
    for (const v of planes[0] ?? []) {
      sum += v * v;
      n++;
    }
  }
  return 10 * Math.log10(sum / n);
}

describe.skipIf(ort === null)("effectiveInput", () => {
  it("runs an enabled stage once, then reuses its output", async () => {
    const { stage, runs } = halvingStage();
    const t = track("a");
    const first = await effectiveInput(t, source(), chain(stage));
    expect(first.file).not.toBe(input);
    expect((await rmsDb(input)) - (await rmsDb(first.file))).toBeCloseTo(6.02, 1);
    const again = await effectiveInput(t, source(), chain(stage));
    expect(again).toEqual(first);
    expect(runs()).toBe(1);
    expect(first.key).toBe(resolvedStageKey(t, "in:1:1", [stage]));
  });

  it("reruns when the stage's params or its input change", async () => {
    const { stage, runs } = halvingStage();
    const t = track("b");
    await effectiveInput(t, source(), chain(stage));
    t.stageParams = { denoise: { limitDb: 6 } };
    await effectiveInput(t, source(), chain(stage));
    await effectiveInput(t, source("in:1:2"), chain(stage));
    expect(runs()).toBe(3);
  });

  it("falls back to its input on failure and does not retry the same settings", async () => {
    const { stage, runs } = halvingStage(true);
    const t = track("c");
    const step = await effectiveInput(t, source(), chain(stage));
    expect(step).toEqual({ file: input, key: "in:1:1" });
    expect(t.flags).toContain("stage-failed");
    expect(t.stageResults?.denoise?.error).toBe("halving failed");
    await effectiveInput(t, source(), chain(stage));
    expect(runs()).toBe(1);
    expect(t.flags).toContain("stage-failed");
    await effectiveInput(t, source(), chain(stage, { force: true }));
    expect(runs()).toBe(2);
  });

  it("resolves a failed stage's key to its input's, and to its own once it succeeds", async () => {
    const { stage, setFailing } = halvingStage(true);
    const t = track("i");
    await effectiveInput(t, source(), chain(stage));
    expect(resolvedStageKey(t, "in:1:1", [stage])).toBe("in:1:1");
    setFailing(false);
    const step = await effectiveInput(t, source(), chain(stage, { force: true }));
    expect(resolvedStageKey(t, "in:1:1", [stage])).toBe(step.key);
    expect(step.key).not.toBe("in:1:1");
  });

  it("skips model stages where onnxruntime-node is unavailable, and records it as a failure", async () => {
    const { stage, runs } = halvingStage(false, { models: ["dfn3-stream"] });
    const t = track("d");
    let loads = 0;
    const missing = chain(stage, {
      ort: () => {
        loads++;
        return Promise.resolve(null);
      },
    });
    const step = await effectiveInput(t, source(), missing);
    expect(step.file).toBe(input);
    expect(t.flags).toContain("stages-unavailable");
    expect(resolvedStageKey(t, "in:1:1", [stage])).toBe("in:1:1");
    await effectiveInput(t, source(), missing);
    expect(t.flags).toContain("stages-unavailable");
    expect(t.flags).not.toContain("stage-failed");
    expect(loads).toBe(1);
    expect(runs()).toBe(0);
  });

  it("skips a stage whose model is not here without recording it, and runs it once the model is added", async () => {
    const outDir = join(dir, "out-missing-model");
    const { stage, runs } = halvingStage(false, { models: ["htdemucs-stems"] });
    const t = track("m");
    const lines: string[] = [];
    const ctx = chain(stage, { outDir, log: (line) => lines.push(line) });
    const step = await effectiveInput(t, source(), ctx);
    expect(step).toEqual({ file: input, key: "in:1:1" });
    expect(t.stageResults).toBeUndefined();
    expect(t.flags).toContain("stages-unavailable");
    expect(t.flags).not.toContain("stage-failed");
    expect(lines).toEqual([
      "m: denoise is skipped: htdemucs-stems is not hosted. Run: library models add htdemucs-stems <file>",
    ]);
    expect(resolvedStageKey(t, "in:1:1", [stage], await unavailableStages([stage], outDir))).toBe("in:1:1");
    // Only the file's presence is checked before the stage runs, and this stage never loads it.
    const { cache } = modelDirs(outDir);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${MODELS["htdemucs-stems"].sha256}.onnx`), "");
    const ran = await effectiveInput(t, source(), ctx);
    expect(runs()).toBe(1);
    expect(ran.file).not.toBe(input);
    expect(t.flags).not.toContain("stages-unavailable");
    expect(resolvedStageKey(t, "in:1:1", [stage], await unavailableStages([stage], outDir))).toBe(ran.key);
  });

  it("stops a running stage when its signal aborts, records nothing and leaves no output", async () => {
    const outDir = join(dir, "out-abort");
    const controller = new AbortController();
    const reason = new Error("halted");
    const { stage, runs } = halvingStage(false, { afterBlock: () => controller.abort(reason) });
    const t = track("n");
    await expect(
      effectiveInput(t, source(), chain(stage, { outDir, signal: controller.signal })),
    ).rejects.toBe(reason);
    expect(runs()).toBe(1);
    expect(t.stageResults).toBeUndefined();
    expect(t.flags).not.toContain("stage-failed");
    const stageDir = join(outDir, "stages", "n");
    expect(existsSync(stageDir) ? readdirSync(stageDir) : []).toEqual([]);
  });

  it("runs model stages one track at a time", async () => {
    const { stage, peak } = halvingStage();
    await Promise.all(["e", "f", "g"].map((id) => effectiveInput(track(id), source(), chain(stage))));
    expect(peak()).toBe(1);
  });

  it("needs a run until an enabled stage's output or failure is recorded under its key", async () => {
    const { stage } = halvingStage();
    const t = track("j");
    const outDir = join(dir, "out");
    expect(await stageRunNeeded(t, source(), [stage], outDir)).toBe(true);
    const step = await effectiveInput(t, source(), chain(stage));
    expect(await stageRunNeeded(t, source(), [stage], outDir)).toBe(false);
    expect(await stageRunNeeded(t, source("in:1:2"), [stage], outDir)).toBe(true);
    rmSync(step.file);
    expect(await stageRunNeeded(t, source(), [stage], outDir)).toBe(true);
    t.stages.denoise = false;
    expect(await stageRunNeeded(t, source(), [stage], outDir)).toBe(false);
  });

  it("needs no run for a stage that failed under its key, and names the failure", async () => {
    const { stage } = halvingStage(true);
    const t = track("k");
    await effectiveInput(t, source(), chain(stage));
    expect(await stageRunNeeded(t, source(), [stage], join(dir, "out"))).toBe(false);
    expect(chainFailures(t, "in:1:1", [stage])).toEqual([{ stage: "denoise", error: "halving failed" }]);
    expect(chainFailures(t, "in:1:2", [stage])).toEqual([]);
  });

  it("plans no key while every audio stage is off", () => {
    const { stage } = halvingStage();
    const t = track("h");
    t.stages.denoise = false;
    expect(resolvedStageKey(t, "in:1:1", [stage])).toBeNull();
  });
});

describe("effectiveInput without onnxruntime-node", () => {
  it("runs a stage that declares no models", async () => {
    const { stage, runs } = halvingStage();
    const t = track("noort");
    const step = await effectiveInput(t, source(), chain(stage, { ort: () => Promise.resolve(null) }));
    expect(runs()).toBe(1);
    expect(step.file).not.toBe(input);
    expect(t.flags).not.toContain("stages-unavailable");
  });
});
