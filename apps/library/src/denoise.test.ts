import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEMUCS,
  MODELS,
  SeparationStream,
  concatFloat32,
  type ModelId,
  type SeparationModel,
} from "@spectra-peel/engine";
import { OrtDemucs } from "@spectra-peel/ort-models";
import { afterAll, describe, expect, it } from "vitest";
import { buildTrack } from "./build";
import {
  DENOISE_VERSION,
  DENOISE_WARNING,
  denoiseFile,
  denoiseStage,
  makeDenoiseStage,
  type SplitRunner,
} from "./denoise";
import { PCM_RATE, pcmBlocks, probe } from "./ffmpeg";
import { newManifest, type Track } from "./manifest";
import { modelDirs } from "./models";
import { createNodeSession, loadOrt } from "./ort";
import { initialTrack } from "./scan";
import { applyStageSettings, resolvedStageKey, stageKey, type StageProgress } from "./stages";
import { lcg, writeAudio } from "./testing/audio";
import { NO_TEMPLATES } from "./testing/fixture";
import { STEMS_MODEL_VAR, addStemsModel, stemsModelFile } from "./testing/models";
import { removeTemp } from "./testing/temp";
import { applyTrackOutput, runTrackJob } from "./track-work";
import type { VocalFilter } from "./vocal-remix";

const dir = mkdtempSync(join(tmpdir(), "library-denoise-"));
afterAll(() => removeTemp(dir));
const ort = await loadOrt();
const LIVE_TIMEOUT = 300_000;
/** For runs nobody stops. */
const running = new AbortController().signal;

function toneAndNoise(seconds: number): Float32Array {
  const rand = lcg(11);
  return Float32Array.from(
    { length: seconds * PCM_RATE },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 330 * i) / PCM_RATE) + 0.1 * rand(),
  );
}

function audioFile(name: string, pcm: Float32Array): string {
  const file = join(dir, name);
  writeAudio(file, pcm, PCM_RATE);
  return file;
}

async function left(file: string): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  for await (const planes of pcmBlocks(file, 2, PCM_RATE)) parts.push(planes[0] ?? new Float32Array(0));
  return concatFloat32(parts);
}

const powerDb = (x: Float32Array): number => 10 * Math.log10(x.reduce((a, v) => a + v * v, 0) / x.length);

/** One step of the stage's 24-bit FLAC. */
const STEP_24 = 2 ** -23;

/** The largest difference between two signals of the same length. */
function worstDifference(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  return a.reduce((worst, x, i) => Math.max(worst, Math.abs(x - (b[i] ?? 0))), 0);
}

/** Splits the mix into fixed shares of itself, vocals last as in HT-Demucs. */
const SHARES = [0.25, 0.25, 0, 0.5];
const shareSeparator: SeparationModel = {
  run: (mix) => {
    const out = new Float32Array(SHARES.length * mix.length);
    for (const [s, share] of SHARES.entries())
      out.set(
        mix.map((x) => x * share),
        s * mix.length,
      );
    return Promise.resolve(out);
  },
};

const silencing = (): VocalFilter => ({
  push: (samples) => Promise.resolve(new Float32Array(samples.length)),
  finish: () => Promise.resolve(new Float32Array(0)),
});

const passing = (): VocalFilter => ({
  push: (samples) => Promise.resolve(samples.slice()),
  finish: () => Promise.resolve(new Float32Array(0)),
});

function rawTrack(paths: { raw: string }, name: string, seconds: number): string {
  mkdirSync(join(paths.raw, "Dhikr"), { recursive: true });
  const file = join(paths.raw, "Dhikr", name);
  writeAudio(
    file,
    Float32Array.from({ length: seconds * PCM_RATE }, (_, i) => 0.05 * Math.sin(i / 7)),
    PCM_RATE,
  );
  return `Dhikr/${name}`;
}

it("says only the vocals' noise is removed, the rest is left as it was, and the filter was trained on speech", () => {
  expect(DENOISE_WARNING).toMatch(/vocals only/);
  expect(DENOISE_WARNING).toMatch(/everything else is left exactly as it was/);
  expect(DENOISE_WARNING).toMatch(/trained on speech/);
});

const keyTrack = (): Track => {
  const t = initialTrack("Dhikr/K.wav", {
    codec: "pcm_s16le",
    sampleRate: PCM_RATE,
    channels: 1,
    bitRate: 768_000,
    durationSec: 4,
    tags: {},
    hasCover: false,
  });
  t.stages.denoise = true;
  return t;
};
const sha = (id: ModelId): string => MODELS[id].sha256;

describe("the denoise stage's key", () => {
  it("names both models by hash, the stage version and the limit", () => {
    const t = keyTrack();
    expect(resolvedStageKey(t, "stamp", [denoiseStage])).toBe(
      stageKey("denoise", DENOISE_VERSION, "stamp", { limitDb: 12 }, [
        sha("htdemucs-stems"),
        sha("dfn3-stream"),
      ]),
    );
    applyStageSettings(t, ["denoise=on", "limitDb=6"]);
    expect(resolvedStageKey(t, "stamp", [denoiseStage])).toBe(
      stageKey("denoise", DENOISE_VERSION, "stamp", { limitDb: 6 }, [
        sha("htdemucs-stems"),
        sha("dfn3-stream"),
      ]),
    );
  });

  it("changes with the vocal ride only while it is on", () => {
    const t = keyTrack();
    const off = resolvedStageKey(t, "stamp", [denoiseStage]);
    applyStageSettings(t, ["denoise=on", "vocalRide=on"]);
    const on = resolvedStageKey(t, "stamp", [denoiseStage]);
    expect(on).not.toBe(off);
    applyStageSettings(t, ["denoise=on", "rideMaxDb=3"]);
    expect(resolvedStageKey(t, "stamp", [denoiseStage])).not.toBe(on);
    applyStageSettings(t, ["denoise=on", "vocalRide=off"]);
    expect(resolvedStageKey(t, "stamp", [denoiseStage])).toBe(off);
  });

  it("differs from the key of a DeepFilterNet3-only result, so those run again", () => {
    expect(DENOISE_VERSION).toBeGreaterThan(1);
    expect(resolvedStageKey(keyTrack(), "stamp", [denoiseStage])).not.toBe(
      stageKey("denoise", 1, "stamp", { limitDb: 12 }, [sha("dfn3-stream")]),
    );
  });
});

describe("denoiseFile", () => {
  it("gives back the input to within the 24-bit output step when the filter removes nothing", async () => {
    const input = audioFile("untouched.wav", toneAndNoise(9));
    const output = join(dir, "untouched.flac");
    await denoiseFile({
      input,
      output,
      limitDb: null,
      separator: shareSeparator,
      vocalFilter: passing,
      totalFrames: 9 * PCM_RATE,
      progress: () => undefined,
      signal: running,
    });
    expect(worstDifference(await left(output), await left(input))).toBeLessThanOrEqual(STEP_24);
  });

  it("subtracts what the filter removed from the vocals at the limit, as long as the input", async () => {
    // A tone, since the split runs at 44.1 kHz and drops what lies above about 21 kHz.
    const tone = Float32Array.from(
      { length: 9 * PCM_RATE },
      (_, i) => 0.3 * Math.sin((2 * Math.PI * 330 * i) / PCM_RATE),
    );
    const input = audioFile("shares.wav", tone);
    const output = join(dir, "shares.flac");
    await denoiseFile({
      input,
      output,
      limitDb: 12,
      separator: shareSeparator,
      vocalFilter: silencing,
      totalFrames: 9 * PCM_RATE,
      progress: () => undefined,
      signal: running,
    });
    const dry = await left(input);
    const out = await left(output);
    expect(out.length).toBe(dry.length);
    // The vocals are half the input and all of them are removed, held back to the limit.
    const gain = 1 - 0.5 * (1 - 10 ** (-12 / 20));
    let worst = 0;
    for (let i = PCM_RATE / 10; i < dry.length - PCM_RATE / 10; i++)
      worst = Math.max(worst, Math.abs((out[i] ?? 0) - gain * (dry[i] ?? 0)));
    expect(worst).toBeLessThan(1e-3);
  });

  it("reports one rising fraction after every 10 s of output, across the split and the filter", async () => {
    const input = audioFile("long.wav", toneAndNoise(25));
    const fractions: number[] = [];
    await denoiseFile({
      input,
      output: join(dir, "long.flac"),
      limitDb: 12,
      separator: shareSeparator,
      vocalFilter: passing,
      totalFrames: 25 * PCM_RATE,
      progress: (f) => fractions.push(f),
      signal: running,
    });
    expect(fractions).toHaveLength(2);
    expect(fractions[0]).toBeGreaterThanOrEqual(0.4);
    expect(fractions[1]).toBeGreaterThan(fractions[0] ?? 1);
    expect(fractions[1]).toBeLessThanOrEqual(1);
  });
});

describe("the denoise stage with the vocal ride", () => {
  const outDir = join(dir, "ride-out");
  const input = { file: audioFile("ride-in.wav", toneAndNoise(6)), key: "stamp", durationSec: 6 };
  const splits: string[] = [];
  const split: SplitRunner = async (ctx, files) => {
    splits.push(files.vocals === undefined ? "mix" : "mix and vocals");
    await denoiseFile({
      input: ctx.input.file,
      output: files.output,
      ...(files.vocals === undefined ? {} : { vocalsOutput: files.vocals }),
      limitDb: 12,
      separator: shareSeparator,
      vocalFilter: silencing,
      totalFrames: 6 * PCM_RATE,
      progress: ctx.progress,
      signal: ctx.signal,
    });
  };
  const stage = makeDenoiseStage(split);
  const t = keyTrack();
  t.id = "ride";
  const run = async (): Promise<string> => {
    const key = resolvedStageKey(t, input.key, [stage]) ?? "";
    const step = await stage.run({
      track: t,
      outDir,
      input,
      key,
      ort: null,
      progress: () => undefined,
      log: () => undefined,
      signal: running,
    });
    expect(step).toEqual({ file: join(outDir, t.stageResults?.denoise?.file ?? "missing"), key });
    return key;
  };

  it("splits once with the vocal stem kept, then reruns only the ride as it changes or turns off", async () => {
    const off = await run();
    expect(splits).toEqual(["mix"]);
    expect(t.stageResults?.denoise?.split).toBeUndefined();
    const plain = t.stageResults?.denoise?.file;

    applyStageSettings(t, ["denoise=on", "vocalRide=on"]);
    const on = await run();
    expect(splits).toEqual(["mix", "mix and vocals"]);
    const ridden = t.stageResults?.denoise;
    expect(ridden?.key).toBe(on);
    expect([ridden?.split?.key, ridden?.split?.file]).toEqual([off, plain]);
    expect(ridden?.split?.vocals).toMatch(/vocals-/);
    for (const file of [ridden?.file, ridden?.split?.vocals, ridden?.rideEnvelope])
      expect(existsSync(join(outDir, file ?? "missing"))).toBe(true);
    // The silencing filter leaves the vocal stem a quarter of the mix, well under the target.
    expect(powerDb(await left(join(outDir, ridden?.file ?? "")))).toBeGreaterThan(
      powerDb(await left(join(outDir, plain ?? ""))) + 1,
    );

    applyStageSettings(t, ["denoise=on", "rideMaxDb=3"]);
    await run();
    expect(splits).toHaveLength(2);
    expect(t.stageResults?.denoise?.file).not.toBe(ridden?.file);

    applyStageSettings(t, ["denoise=on", "vocalRide=off"]);
    expect(await run()).toBe(off);
    expect(splits).toHaveLength(2);
    expect(t.stageResults?.denoise?.file).toBe(plain);
  });

  it("keeps the split when the ride fails", () => {
    const kept = t.stageResults?.denoise?.split;
    expect(kept).toBeDefined();
    stage.failed(t, "k", "ride failed", 1);
    expect(t.stageResults?.denoise).toMatchObject({ key: "k", error: "ride failed", split: kept });
  });
});

describe("denoiseFile when stopped", () => {
  it("rejects with the signal's reason before the next block and leaves no file behind", async () => {
    const input = audioFile("stopped.wav", toneAndNoise(20));
    const outDir = join(dir, "stopped");
    mkdirSync(outDir);
    const controller = new AbortController();
    const reason = new Error("halted");
    let runs = 0;
    const stopping: SeparationModel = {
      run: async (mix) => {
        runs += 1;
        controller.abort(reason);
        return shareSeparator.run(mix);
      },
    };
    await expect(
      denoiseFile({
        input,
        output: join(outDir, "stopped.flac"),
        limitDb: 12,
        separator: stopping,
        vocalFilter: passing,
        totalFrames: 20 * PCM_RATE,
        progress: () => undefined,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(runs).toBe(1);
    expect(readdirSync(outDir)).toEqual([]);
  });
});

const formant = (f: number, centre: number, width: number): number => 1 / (1 + ((f - centre) / width) ** 2);

/** A sung "ah": a 220 Hz voice with vibrato through three formants, in 2 s phrases. */
function sungVowel(seconds: number, rate: number): Float32Array {
  const n = seconds * rate;
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const f0 = 220 * (1 + 0.02 * Math.sin((2 * Math.PI * 5.5 * i) / rate));
    phase += f0 / rate;
    let v = 0;
    for (let h = 1; h * f0 < 8000; h++) {
      const f = h * f0;
      const shape = formant(f, 700, 110) + 0.6 * formant(f, 1220, 120) + 0.3 * formant(f, 2600, 160);
      v += (shape / h ** 1.2) * Math.sin(2 * Math.PI * h * phase);
    }
    const t = i % (2 * rate);
    x[i] = v * Math.min(1, t / (0.05 * rate), (2 * rate - t) / (0.1 * rate));
  }
  const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  return x.map((v) => (0.4 * v) / peak);
}

/** A kick on every half second and a noise hat on every quarter. */
function drumLoop(seconds: number, rate: number): Float32Array {
  const rand = lcg(3);
  return Float32Array.from({ length: seconds * rate }, (_, i) => {
    const kick = (i % (rate / 2)) / rate;
    const hat = (i % (rate / 4)) / rate;
    const sweep = 50 + 100 * Math.exp(-kick * 40);
    return (
      0.6 * Math.exp(-kick * 30) * Math.sin(2 * Math.PI * sweep * kick) + 0.3 * Math.exp(-hat * 80) * rand()
    );
  });
}

describe.skipIf(ort === null || stemsModelFile() === undefined)(
  `denoise with the real models (needs ${STEMS_MODEL_VAR})`,
  () => {
    it(
      "puts a sung vowel in the vocal stem and a drum loop in the drum stem, and the stems sum back to the input",
      async () => {
        if (ort === null) throw new Error("onnxruntime-node did not load");
        const dirs = modelDirs(join(dir, "stems"));
        await addStemsModel(dirs);
        const session = await createNodeSession(ort, "htdemucs-stems", dirs);
        const shares = async (mono: Float32Array): Promise<{ share: number[]; errorDb: number }> => {
          const split = new SeparationStream(new OrtDemucs(ort, session));
          const blocks = [await split.push(mono, mono), await split.finish()];
          const stems = DEMUCS.sources.map((_, s) =>
            concatFloat32(blocks.map((b) => b[s]?.[0] ?? new Float32Array(0))),
          );
          const energy = stems.map((stem) => stem.reduce((a, v) => a + v * v, 0));
          const total = energy.reduce((a, e) => a + e, 0);
          const error = mono.map((x, i) => stems.reduce((a, stem) => a + (stem[i] ?? 0), 0) - x);
          return { share: energy.map((e) => e / total), errorDb: powerDb(error) - powerDb(mono) };
        };
        try {
          const rate = DEMUCS.sampleRate;
          const vowel = await shares(sungVowel(6, rate));
          expect(vowel.share[DEMUCS.sources.indexOf("vocals")]).toBeGreaterThan(0.9);
          expect(vowel.errorDb).toBeLessThan(-40);
          const drums = await shares(drumLoop(6, rate));
          expect(drums.share[DEMUCS.sources.indexOf("drums")]).toBeGreaterThan(0.9);
          expect(drums.share[DEMUCS.sources.indexOf("vocals")]).toBeLessThan(0.05);
        } finally {
          await session.release();
        }
      },
      LIVE_TIMEOUT,
    );

    it(
      "runs as the build's first stage and records its result",
      async () => {
        const paths = { raw: join(dir, "raw"), out: join(dir, "out") };
        await addStemsModel(modelDirs(paths.out));
        const raw = rawTrack(paths, "N.wav", 4);
        const track = initialTrack(raw, await probe(join(paths.raw, raw)));
        track.stages.denoise = true;
        await buildTrack(track, {
          manifest: newManifest([track]),
          paths,
          templates: NO_TEMPLATES,
          stages: [denoiseStage],
        });
        const result = track.stageResults?.denoise;
        expect(result?.error).toBeUndefined();
        expect(result?.device).toMatch(/^CPU, \d+ threads$/);
        expect(existsSync(join(paths.out, result?.file ?? "missing"))).toBe(true);
        expect(track.flags).not.toContain("stage-failed");
      },
      LIVE_TIMEOUT,
    );

    it(
      "runs as a stages job on a copy, reports progress and carries its result back",
      async () => {
        const paths = { raw: join(dir, "raw-job"), out: join(dir, "out-job") };
        await addStemsModel(modelDirs(paths.out));
        const raw = rawTrack(paths, "J.wav", 11);
        const live = initialTrack(raw, await probe(join(paths.raw, raw)));
        live.stages.denoise = true;
        const seen: StageProgress[] = [];
        const output = await runTrackJob(
          {
            id: 0,
            job: { kind: "stages", track: structuredClone(live), force: false },
            paths,
            templates: NO_TEMPLATES,
          },
          () => undefined,
          (e) => seen.push(e),
        );
        applyTrackOutput(live, output);
        expect(output.outcome).toBe("staged");
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen.map((e) => e.stage))).toEqual(new Set(["denoise"]));
        expect(existsSync(join(paths.out, live.stageResults?.denoise?.file ?? "missing"))).toBe(true);
        expect(live.flags).not.toContain("stage-failed");
      },
      LIVE_TIMEOUT,
    );
  },
);
