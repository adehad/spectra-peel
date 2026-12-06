import { existsSync, mkdtempSync, renameSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import { coverJpeg, decodeMono, encodeOpus, measureLoudness, probe, streamPcm } from "./ffmpeg";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-ffmpeg-"));
const mp3 = join(dir, "tone.mp3");

beforeAll(() => {
  const cover = join(dir, "cover.jpg");
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=s=320x240:d=1",
    "-frames:v",
    "1",
    cover,
  ]);
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=1000:duration=6",
    "-i",
    cover,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-af",
    "volume=-24dB",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
    "-c:v",
    "mjpeg",
    "-disposition:v",
    "attached_pic",
    "-metadata",
    "title=Tone",
    "-metadata",
    "purl=https://example.invalid/x",
    mp3,
  ]);
});

afterAll(async () => {
  await removeTemp(dir);
});

describe("ffmpeg helpers", () => {
  it("probes codec, duration, tags and cover", async () => {
    const info = await probe(mp3);
    expect(info.codec).toBe("mp3");
    expect(info.durationSec).toBeCloseTo(6, 0);
    expect(info.tags["title"]).toBe("Tone");
    expect(info.hasCover).toBe(true);
  });

  it("decodes a window to mono at the requested rate", async () => {
    const pcm = await decodeMono(mp3, 1, 2, 16_000);
    expect(pcm.length).toBeGreaterThan(31_000);
    expect(pcm.length).toBeLessThan(33_000);
  });

  it("encodes Opus with only our tags, the cover and the gain", async () => {
    const out = join(dir, "out.opus");
    const before = await measureLoudness(mp3, { startSec: 0, endSec: 6 });
    const cover = await coverJpeg(mp3);
    expect(cover).toBeDefined();
    await encodeOpus({
      input: mp3,
      output: out,
      trim: { startSec: 1, endSec: 5 },
      gainDb: 6,
      tags: [["TITLE", "Ṣalātul Badriyyah"]],
      ...(cover === undefined ? {} : { cover }),
    });
    const info = await probe(out);
    expect(info.codec).toBe("opus");
    expect(info.durationSec).toBeCloseTo(4, 0);
    expect(info.tags["title"]).toBe("Ṣalātul Badriyyah");
    expect(info.tags["purl"]).toBeUndefined();
    expect(info.hasCover).toBe(true);
    const after = await measureLoudness(out, { startSec: 0, endSec: 4 });
    expect(after.integrated - before.integrated).toBeCloseTo(6, 0);
  });

  it("holds peaks under the limit when gain would push them past it", async () => {
    const out = join(dir, "limited.opus");
    await encodeOpus({
      input: mp3,
      output: out,
      trim: { startSec: 0, endSec: 4 },
      gainDb: 45,
      limitDbfs: -2.5,
      tags: [],
    });
    const after = await measureLoudness(out, { startSec: 0, endSec: 4 });
    expect(after.truePeak).toBeLessThan(-1);
  });

  it("rejects with the consumer's error when onPlanes throws", async () => {
    await expect(
      streamPcm(mp3, { startSec: 0, endSec: 6 }, 2, 48_000, () => {
        throw new Error("consumer failed");
      }),
    ).rejects.toThrow("consumer failed");
  });

  it("releases the input once onPlanes has thrown", async () => {
    const file = join(dir, "thrown.flac");
    execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=60", "-ac", "2", file]);
    await expect(
      streamPcm(file, { startSec: 0, endSec: 60 }, 2, 48_000, () => {
        throw new Error("consumer failed");
      }),
    ).rejects.toThrow("consumer failed");
    renameSync(file, `${file}.moved`);
    unlinkSync(`${file}.moved`);
  });

  it("rejects for a missing input", async () => {
    const missing = join(dir, "missing.mp3");
    await expect(measureLoudness(missing, { startSec: 0, endSec: 1 })).rejects.toThrow("ffmpeg exited with");
    await expect(decodeMono(missing, 0, 1, 16_000)).rejects.toThrow("ffmpeg exited with");
  });

  it("keeps planes aligned across chunk boundaries", async () => {
    let frames = 0;
    await streamPcm(mp3, { startSec: 0, endSec: 6 }, 3, 48_000, (planes) => {
      expect(planes).toHaveLength(3);
      expect(planes[1]!.length).toBe(planes[0]!.length);
      expect(planes[2]!.length).toBe(planes[0]!.length);
      frames += planes[0]!.length;
    });
    expect(Math.abs(frames - 6 * 48_000)).toBeLessThan(4_000);
  });

  it("leaves no part file when encoding fails", async () => {
    const out = join(dir, "failed.opus");
    await expect(
      encodeOpus({
        input: join(dir, "missing.mp3"),
        output: out,
        trim: { startSec: 0, endSec: 1 },
        gainDb: 0,
        tags: [],
      }),
    ).rejects.toThrow("ffmpeg exited with");
    expect(existsSync(join(dir, "failed.part.opus"))).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses an output that does not end in .opus", async () => {
    await expect(
      encodeOpus({
        input: mp3,
        output: join(dir, "x.ogg"),
        trim: { startSec: 0, endSec: 1 },
        gainDb: 0,
        tags: [],
      }),
    ).rejects.toThrow(".opus");
  });
});
