import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type BuildResult, type Track } from "./manifest";
import { AUDIO_STAGES } from "./audiostages";
import { levellerCurve, rideCurve, stageAudioFile } from "./stage-api";
import { outdatedStages, resolvedStageKey } from "./stages";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-stage-api-"));
afterAll(() => removeTemp(dir));

const track = (id: string): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {},
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
});

const built = (key: string): BuildResult => ({
  output: "Dhikr/a.opus",
  key,
  trim: { startSec: 0, endSec: 60 },
  inputLufs: -20,
  gainDb: 0,
  capped: false,
});

function withEnvelope(id: string, buildKey: string, envelope = `stages/${id}/leveller-k.f32`): Track {
  const t = track(id);
  t.stageResults = { leveller: { key: "k", envelope, minDb: -2.5, maxDb: 1.25, buildKey } };
  return t;
}

mkdirSync(join(dir, "stages/a"), { recursive: true });
writeFileSync(
  join(dir, "stages/a/leveller-k.f32"),
  new Uint8Array(Float32Array.from([0, 1.25, -2.5]).buffer),
);

describe("levellerCurve", () => {
  it("reads the stored envelope of the current output, or nothing without one", async () => {
    expect(await levellerCurve(track("a"), dir)).toBeNull();
    const t = withEnvelope("a", "b1");
    t.result = built("b1");
    expect(await levellerCurve(t, dir)).toEqual({
      hopSec: 0.1,
      offsetSec: 0.2,
      gainsDb: [0, 1.25, -2.5],
      minDb: -2.5,
      maxDb: 1.25,
    });
  });

  it("serves no curve for an envelope another build shaped", async () => {
    const t = withEnvelope("a", "b1");
    expect(await levellerCurve(t, dir)).toBeNull();
    t.result = built("b2");
    expect(await levellerCurve(t, dir)).toBeNull();
  });

  it("serves no curve from outside the stages folder, or from a file that is gone", async () => {
    writeFileSync(join(dir, "outside.f32"), new Uint8Array(4));
    for (const envelope of ["outside.f32", "stages/../outside.f32", "stages/a/leveller-gone.f32"]) {
      const t = withEnvelope("a", "b1", envelope);
      t.result = built("b1");
      expect(await levellerCurve(t, dir)).toBeNull();
    }
  });
});

/** A track with denoise's result recorded under the key its current settings give. */
function denoised(id: string, file: string, error?: string): Track {
  const t = track(id);
  t.analysis = {
    inputStamp: `in:${id}`,
    trimKey: "t",
    trim: { startSec: 0, endSec: 60 },
    integratedLufs: null,
    truePeakDbtp: null,
    events: [],
    fingerprint: "",
  };
  t.stages.denoise = true;
  const key = resolvedStageKey(t, `in:${id}`, AUDIO_STAGES) ?? "";
  t.stageResults = {
    denoise: { key, file, seconds: 1, device: "CPU", ...(error === undefined ? {} : { error }) },
  };
  return t;
}

describe("stageAudioFile", () => {
  const paths = { raw: join(dir, "raw"), out: dir };

  it("serves the effective input: the denoised file while denoise is on, else the input", () => {
    const t = denoised("s", "stages/s/denoise-k.flac");
    expect(stageAudioFile(t, "effective", paths)).toBe(join(dir, "stages/s/denoise-k.flac"));
    expect(stageAudioFile(t, "nonsense", paths)).toBeNull();
    t.stages.denoise = false;
    expect(stageAudioFile(t, "effective", paths)).toBe(join(paths.raw, t.raw));
    const plain = track("u");
    expect(stageAudioFile(plain, "effective", paths)).toBe(join(paths.raw, plain.raw));
  });

  it("serves the input when denoise failed, and nothing from outside the stages folder", () => {
    const failed = denoised("s", "", "boom");
    expect(stageAudioFile(failed, "effective", paths)).toBe(join(paths.raw, failed.raw));
    expect(stageAudioFile(denoised("s", "stages/../outside.flac"), "effective", paths)).toBeNull();
  });

  it("serves the input, and reports the stage out of date, once its settings change", () => {
    const t = denoised("s", "stages/s/denoise-k.flac");
    expect(outdatedStages(t, AUDIO_STAGES)).toEqual([]);
    t.stageParams = { denoise: { limitDb: 6 } };
    expect(outdatedStages(t, AUDIO_STAGES)).toEqual(["denoise"]);
    expect(stageAudioFile(t, "effective", paths)).toBe(join(paths.raw, t.raw));
  });
});

mkdirSync(join(dir, "stages/r"), { recursive: true });
writeFileSync(join(dir, "stages/r/ride-k.f32"), new Uint8Array(Float32Array.from([0, 2.5, 4]).buffer));

function ridden(envelope = "stages/r/ride-k.f32"): Track {
  const t = denoised("r", "stages/r/ride-k.flac");
  const result = t.stageResults?.denoise;
  if (result !== undefined) result.rideEnvelope = envelope;
  return t;
}

describe("rideCurve", () => {
  it("reads the current ride's gains on the input timeline", async () => {
    expect(await rideCurve(ridden(), dir)).toEqual({
      hopSec: 0.1,
      offsetSec: 0.2,
      gainsDb: [0, 2.5, 4],
      minDb: 0,
      maxDb: 4,
    });
  });

  it("serves no curve without a ride, with denoise off, or once its settings change", async () => {
    expect(await rideCurve(denoised("r", "stages/r/ride-k.flac"), dir)).toBeNull();
    const off = ridden();
    off.stages.denoise = false;
    expect(await rideCurve(off, dir)).toBeNull();
    const changed = ridden();
    changed.stageParams = { denoise: { limitDb: 6 } };
    expect(await rideCurve(changed, dir)).toBeNull();
  });

  it("serves no curve from outside the stages folder, or from a file that is gone", async () => {
    expect(await rideCurve(ridden("stages/../outside.f32"), dir)).toBeNull();
    expect(await rideCurve(ridden("stages/r/ride-gone.f32"), dir)).toBeNull();
  });
});
