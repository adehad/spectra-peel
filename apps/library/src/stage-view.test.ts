import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "@spectra-peel/engine";
import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type Track } from "./manifest";
import { STAGE_MODELS, modelDirs } from "./models";
import { stageStatuses } from "./server/stage-status";
import {
  DENOISE_OPTIONS,
  LEVELLER_OPTIONS,
  ORT_BROKEN_HINT,
  denoiseCheck,
  levellerCheck,
  modelStageCheck,
} from "./stage-meta";
import {
  curvePoints,
  isLevellerCurve,
  paramChoices,
  paramValue,
  stageParamPatch,
  cleanupFindings,
  eqText,
  stageState,
} from "./stage-view";
import { ORT_MISSING_HINT } from "./stages";
import { removeTemp } from "./testing/temp";

const track = (): Track => ({
  id: "v1",
  raw: "Dhikr/v1.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {},
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

const paths = { raw: "raw", out: "out" };

describe("stage statuses", () => {
  it("reports the leveller live, with its default range and speed among its choices", async () => {
    expect(await levellerCheck(paths)).toEqual({ live: true, options: LEVELLER_OPTIONS });
    expect(LEVELLER_OPTIONS.params.map((p) => p.choices.map((c) => c.value))).toEqual([
      [4, 6, 9, 12],
      ["slow", "medium", "fast"],
    ]);
  });

  it("reports each stage through its own check", async () => {
    const statuses = await stageStatuses(paths);
    expect([statuses.chimeTrim.live, statuses.loudness.live, statuses.leveller.live]).toEqual([
      true,
      true,
      true,
    ]);
    expect(statuses.denoise).toEqual(await denoiseCheck(paths));
    expect(statuses.cleanup.live).toBe(true);
    expect(statuses.singerSplit).toEqual({ live: false, hint: "coming later" });
  });
});

describe("cleanup findings", () => {
  it("names what the detector found, and nothing before it has run", () => {
    const t = track();
    expect(cleanupFindings(t)).toEqual([]);
    const measures = {
      seconds: 60,
      hiss: { floorDb: -20, midFloorDb: -22, spreadDb: 5, tiltDb: 0, levelDbfs: -40 },
      hum: { mainsHz: 60 as const, lines: [] },
      mono: { lowCoherence: 1, highCoherence: 0.2, sideSpreadDb: 3 },
      clip: { peakDbfs: 2, nearFullShare: 0.01, flatRuns: 3000, flatSeconds: 60 },
    };
    t.detection = {
      key: "k",
      measures,
      plan: { declip: true, monoFold: true, notchHz: [60], denoise: { nr: 12, nf: -40, gs: 10 } },
    };
    expect(cleanupFindings(t)).toEqual(["hard clipping (declip)", "tape hiss", "mains hum", "mono source"]);
    t.detection.plan = { declip: false, monoFold: false, notchHz: [] };
    expect(cleanupFindings(t)).toEqual([]);
  });
});

describe("eqText", () => {
  it("signs a boost and keeps a cut's own sign", () => {
    expect(
      eqText([
        { hz: 3700, q: 2, gainDb: -3.5 },
        { hz: 8000, q: 0.7, gainDb: 2 },
      ]),
    ).toBe("3700 Hz Q 2 -3.5 dB, 8000 Hz Q 0.7 +2 dB");
  });
});

describe("stage params from the client", () => {
  it("reads the default until the user sets one, then patches only that stage", () => {
    const t = track();
    expect(paramValue(t, "leveller", LEVELLER_OPTIONS, "rangeDb")).toBe("6");
    expect(stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "rangeDb", "9")).toEqual({
      leveller: { rangeDb: 9, speed: "medium" },
    });
    expect(() => stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "rangeDb", "7")).toThrow(
      "no rangeDb choice 7",
    );
  });

  it("keeps the values the user already set", () => {
    const t = { ...track(), stageParams: { leveller: { rangeDb: 4, speed: "fast" as const } } };
    expect(paramValue(t, "leveller", LEVELLER_OPTIONS, "speed")).toBe("fast");
    expect(stageParamPatch(t, "leveller", LEVELLER_OPTIONS, "speed", "slow")).toEqual({
      leveller: { rangeDb: 4, speed: "slow" },
    });
  });
  it("offers the choices alone while the stored value is one of them", () => {
    expect(paramChoices(track(), "leveller", LEVELLER_OPTIONS, "rangeDb")).toEqual(
      LEVELLER_OPTIONS.params[0]?.choices,
    );
  });

  it("adds a stored value that is not a choice, so the select shows it", () => {
    const t = { ...track(), stageParams: { leveller: { rangeDb: 10, speed: "medium" as const } } };
    const choices = paramChoices(t, "leveller", LEVELLER_OPTIONS, "rangeDb");
    expect(choices.at(-1)).toEqual({ value: 10, label: "±10 dB (set from the CLI)" });
    expect(choices.map((c) => String(c.value))).toContain(
      paramValue(t, "leveller", LEVELLER_OPTIONS, "rangeDb"),
    );
    const half = { ...t, stageParams: { leveller: { rangeDb: 7.5, speed: "medium" as const } } };
    expect(paramChoices(half, "leveller", LEVELLER_OPTIONS, "rangeDb").at(-1)?.label).toBe(
      "±7.5 dB (set from the CLI)",
    );
  });
});

const ride = (vocalRide: { targetDb: number; maxDb: number } | null): Track => ({
  ...track(),
  stageParams: { denoise: { limitDb: 6, vocalRide } },
});

describe("the voice forward choice", () => {
  it("shows off until the ride is on, then its cap", () => {
    expect(paramValue(track(), "denoise", DENOISE_OPTIONS, "vocalRide")).toBe("null");
    expect(paramValue(ride(null), "denoise", DENOISE_OPTIONS, "vocalRide")).toBe("null");
    expect(paramValue(ride({ targetDb: 9, maxDb: 3 }), "denoise", DENOISE_OPTIONS, "vocalRide")).toBe("3");
  });

  it("sets the cap and keeps the target, and turns the ride off", () => {
    expect(stageParamPatch(track(), "denoise", DENOISE_OPTIONS, "vocalRide", "6")).toEqual({
      denoise: { limitDb: 12, vocalRide: { maxDb: 6 } },
    });
    const set = ride({ targetDb: 7, maxDb: 6 });
    expect(stageParamPatch(set, "denoise", DENOISE_OPTIONS, "vocalRide", "3")).toEqual({
      denoise: { limitDb: 6, vocalRide: { targetDb: 7, maxDb: 3 } },
    });
    expect(stageParamPatch(set, "denoise", DENOISE_OPTIONS, "vocalRide", "null")).toEqual({
      denoise: { limitDb: 6, vocalRide: null },
    });
  });

  it("adds a cap set from the CLI to the choices", () => {
    const set = ride({ targetDb: 9, maxDb: 4.5 });
    expect(paramChoices(set, "denoise", DENOISE_OPTIONS, "vocalRide").at(-1)).toEqual({
      value: 4.5,
      label: "Auto, up to +4.5 dB (set from the CLI)",
    });
    expect(paramValue(set, "denoise", DENOISE_OPTIONS, "vocalRide")).toBe("4.5");
  });
});

describe("display helpers", () => {
  it("draws the curve across the visible range, 0 dB at mid height", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [0, 6, -6], minDb: -6, maxDb: 6 };
    expect(curvePoints(curve, 0.2, 0.4, 100, 50, 6)).toBe("0,25 50,0 100,50");
  });

  it("runs the curve flat to both edges, since gains hold at the ends", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [6, -6], minDb: -6, maxDb: 6 };
    expect(curvePoints(curve, 0, 0.5, 100, 50, 6)).toBe("0,0 40,0 60,50 100,50");
  });

  it("accepts only a whole curve from the wire", () => {
    const curve = { hopSec: 0.1, offsetSec: 0.2, gainsDb: [0, 1], minDb: 0, maxDb: 1 };
    expect(isLevellerCurve(curve)).toBe(true);
    expect(isLevellerCurve({ ...curve, gainsDb: [0, "1"] })).toBe(false);
    expect(isLevellerCurve({ ...curve, hopSec: undefined })).toBe(false);
    expect(isLevellerCurve(null)).toBe(false);
  });
});

describe("stageState", () => {
  it("reads off, not run, running, done and failed", () => {
    const t = track();
    expect(stageState(t, "denoise", undefined, false)).toBe("off");
    t.stages.denoise = true;
    expect(stageState(t, "denoise", undefined, false)).toBe("not run");
    expect(stageState(t, "denoise", { fraction: 0.4, etaSeconds: 90 }, false)).toBe(
      "running, 40%, about 90 s left",
    );
    expect(stageState(t, "denoise", { fraction: 0.02, etaSeconds: null }, false)).toBe("running, 2%");
    t.stageResults = {
      denoise: { key: "k", file: "stages/v1/denoise-k.flac", seconds: 75.2, device: "CPU, 8 threads" },
    };
    expect(stageState(t, "denoise", undefined, false)).toBe("done in 75.2 s on CPU, 8 threads");
    expect(stageState(t, "denoise", undefined, true)).toBe("out of date, runs again on the next build");
    t.stageResults = { denoise: { key: "k", file: "", seconds: 3, device: "CPU, 8 threads", error: "boom" } };
    expect(stageState(t, "denoise", undefined, false)).toBe("failed: boom");
  });
});

const noOrt = (): Promise<null> => Promise.resolve(null);
const brokenOrt = (): Promise<null> => Promise.reject(new Error("no binding"));

/** Runs `run` against an output folder whose model cache holds denoise's model. */
function withModelCache(run: (out: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const out = mkdtempSync(join(tmpdir(), "library-models-"));
    try {
      const { cache } = modelDirs(out);
      mkdirSync(cache, { recursive: true });
      for (const id of STAGE_MODELS.denoise) writeFileSync(join(cache, `${MODELS[id].sha256}.onnx`), "");
      await run(out);
    } finally {
      await removeTemp(out);
    }
  };
}

describe("model stage statuses", () => {
  it("offer denoise's strength choices with the speech warning", () => {
    expect(DENOISE_OPTIONS.warning).toContain("trained on speech");
    expect(DENOISE_OPTIONS.params.map((p) => p.choices.map((c) => c.value))).toEqual([
      [0, 6, 12, null],
      [null, 3, 6],
    ]);
    expect(DENOISE_OPTIONS.defaults).toEqual({ limitDb: 12, vocalRide: null });
  });

  it("are not live while a model the stage needs is missing, and say how to fetch it", async () => {
    const out = mkdtempSync(join(tmpdir(), "library-no-models-"));
    try {
      const status = await modelStageCheck("singerSplit", DENOISE_OPTIONS, noOrt)({ raw: "raw", out });
      expect(status.live).toBe(false);
      expect(status.hint).toContain("library models fetch");
    } finally {
      await removeTemp(out);
    }
  });

  it("say to add HT-Demucs from a file while denoise lacks it, since it is not hosted", async () => {
    const out = mkdtempSync(join(tmpdir(), "library-no-stems-"));
    try {
      expect(await modelStageCheck("denoise", DENOISE_OPTIONS, noOrt)({ raw: "raw", out })).toEqual({
        live: false,
        hint: "htdemucs-stems is not hosted: run library models add htdemucs-stems <file>",
      });
    } finally {
      await removeTemp(out);
    }
  });

  it(
    "are not live where onnxruntime-node does not load",
    withModelCache(async (out) => {
      expect(await modelStageCheck("denoise", DENOISE_OPTIONS, noOrt)({ raw: "raw", out })).toEqual({
        live: false,
        hint: ORT_MISSING_HINT,
      });
      expect(await modelStageCheck("denoise", DENOISE_OPTIONS, brokenOrt)({ raw: "raw", out })).toEqual({
        live: false,
        hint: ORT_BROKEN_HINT,
      });
    }),
  );

  it.skipIf(process.platform === "darwin" && process.arch === "x64")(
    "report denoise live with its options once its model is here and the runtime loads",
    withModelCache(async (out) => {
      expect(await denoiseCheck({ raw: "raw", out })).toEqual({ live: true, options: DENOISE_OPTIONS });
    }),
  );
});
