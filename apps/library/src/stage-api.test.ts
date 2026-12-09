import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type BuildResult, type Track } from "./manifest";
import { levellerCurve } from "./stage-api";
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
