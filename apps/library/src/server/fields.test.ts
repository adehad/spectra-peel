import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, type Track } from "../manifest";
import { setField } from "./fields";

const track = (): Track => ({
  id: "f1",
  raw: "Dhikr/f1.mp3",
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 60 },
  tags: {},
  stages: { ...DEFAULT_STAGES, cleanup: true },
  rev: 0,
  flags: [],
});

describe("setField stages", () => {
  it("restores a snapshot that lacks a stage with that stage off", () => {
    const t = track();
    const { cleanup: _on, ...older } = { ...DEFAULT_STAGES, leveller: true };
    setField(t, "stages", older);
    expect(t.stages).toEqual({ ...DEFAULT_STAGES, leveller: true });
  });

  it("rejects a stage that is not on or off", () => {
    expect(() => setField(track(), "stages", { ...DEFAULT_STAGES, leveller: "yes" })).toThrow(
      "invalid stages value",
    );
  });
});
