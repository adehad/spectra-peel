import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG } from "./bins";
import {
  coverJpeg,
  decodeMono,
  encodeOpus,
  encodeOpusFromPcm,
  measureLoudness,
  PcmSink,
  pcmBlocks,
  probe,
  streamPcm,
} from "./ffmpeg";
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

  it("encodes Opus with the gain and none of the source's tags or pictures", async () => {
    const out = join(dir, "out.opus");
    const before = await measureLoudness(mp3, { startSec: 0, endSec: 6 });
    await encodeOpus({ input: mp3, output: out, trim: { startSec: 1, endSec: 5 }, gainDb: 6 });
    const info = await probe(out);
    expect(info.codec).toBe("opus");
    expect(info.durationSec).toBeCloseTo(4, 0);
    expect(info.tags["title"]).toBeUndefined();
    expect(info.tags["purl"]).toBeUndefined();
    expect(info.hasCover).toBe(false);
    const after = await measureLoudness(out, { startSec: 0, endSec: 4 });
    expect(after.integrated - before.integrated).toBeCloseTo(6, 0);
  });

  it("extracts the embedded picture as a JPEG", async () => {
    const cover = await coverJpeg(mp3);
    expect(cover?.[0]).toBe(0xff);
    expect(cover?.[1]).toBe(0xd8);
  });

  it("encodes the decoded samples after the stage changes them", async () => {
    const plain = join(dir, "plain.opus");
    const halved = join(dir, "halved.opus");
    const trim = { startSec: 0, endSec: 4 };
    await encodeOpus({ input: mp3, output: plain, trim, gainDb: 0 });
    let frames = 0;
    await encodeOpusFromPcm({
      input: mp3,
      output: halved,
      trim,
      channels: 1,
      stage: (planes, first) => {
        expect(first).toBe(frames);
        frames += planes[0]?.length ?? 0;
        for (const p of planes) for (let i = 0; i < p.length; i++) p[i] = (p[i] ?? 0) / 2;
      },
    });
    expect(Math.abs(frames - 4 * 48_000)).toBeLessThan(2_000);
    const a = await measureLoudness(plain, trim);
    const b = await measureLoudness(halved, trim);
    expect(a.integrated - b.integrated).toBeCloseTo(6.02, 0);
  });

  it("rejects with the stage's error", async () => {
    await expect(
      encodeOpusFromPcm({
        input: mp3,
        output: join(dir, "thrown.opus"),
        trim: { startSec: 0, endSec: 4 },
        channels: 1,
        stage: () => {
          throw new Error("stage failed");
        },
      }),
    ).rejects.toThrow("stage failed");
  });

  it("rejects a piped encode of a missing input", async () => {
    await expect(
      encodeOpusFromPcm({
        input: join(dir, "missing.mp3"),
        output: join(dir, "missing-piped.opus"),
        trim: { startSec: 0, endSec: 1 },
        channels: 1,
        stage: () => undefined,
      }),
    ).rejects.toThrow("ffmpeg exited with");
  });

  it("rejects with the encoder's error, not a broken pipe, when the encoder fails", async () => {
    await expect(
      encodeOpusFromPcm({
        input: mp3,
        output: join(dir, "no-such-folder", "encoder-failed.opus"),
        trim: { startSec: 0, endSec: 6 },
        channels: 2,
        stage: () => undefined,
      }),
    ).rejects.toThrow(/^ffmpeg exited with \d+: \S/);
  });

  it("releases the input and the output once a piped encode has failed", async () => {
    const input = join(dir, "held.mp3");
    const output = join(dir, "held.opus");
    copyFileSync(mp3, input);
    await expect(
      encodeOpusFromPcm({
        input,
        output,
        trim: { startSec: 0, endSec: 6 },
        channels: 2,
        stage: () => {
          throw new Error("stage failed");
        },
      }),
    ).rejects.toThrow("stage failed");
    rmSync(output, { force: true });
    rmSync(input);
    expect(existsSync(input)).toBe(false);
  });

  it("holds peaks under the limit when gain would push them past it", async () => {
    const out = join(dir, "limited.opus");
    await encodeOpus({
      input: mp3,
      output: out,
      trim: { startSec: 0, endSec: 4 },
      gainDb: 45,
      limitDbfs: -2.5,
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

  it("rejects for a missing input without writing the output", async () => {
    const out = join(dir, "failed.opus");
    await expect(
      encodeOpus({
        input: join(dir, "missing.mp3"),
        output: out,
        trim: { startSec: 0, endSec: 1 },
        gainDb: 0,
      }),
    ).rejects.toThrow("ffmpeg exited with");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses an output that does not end in .opus", async () => {
    await expect(
      encodeOpus({
        input: mp3,
        output: join(dir, "x.ogg"),
        trim: { startSec: 0, endSec: 1 },
        gainDb: 0,
      }),
    ).rejects.toThrow(".opus");
  });
});

async function readStereo(file: string): Promise<Float32Array[]> {
  const left: number[] = [];
  const right: number[] = [];
  for await (const planes of pcmBlocks(file, 2, 48_000)) {
    left.push(...(planes[0] ?? []));
    right.push(...(planes[1] ?? []));
  }
  return [Float32Array.from(left), Float32Array.from(right)];
}

describe("PcmSink and pcmBlocks", () => {
  const sine = Float32Array.from(
    { length: 48_000 },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48_000),
  );

  it("writes 24-bit FLAC within one 24-bit step", async () => {
    const file = join(dir, "sink.flac");
    const sink = new PcmSink(file, 2);
    await sink.write([sine, sine]);
    await sink.finish();
    const [left] = await readStereo(file);
    expect(left?.length).toBe(sine.length);
    let worst = 0;
    for (let i = 0; i < sine.length; i++)
      worst = Math.max(worst, Math.abs((left?.[i] ?? 0) - (sine[i] ?? 0)));
    expect(worst).toBeLessThanOrEqual(2 ** -23);
  });

  it("rejects when the encoder cannot write", async () => {
    const sink = new PcmSink(join(dir, "missing-folder", "x.flac"), 2);
    await expect(sink.finish()).rejects.toThrow("ffmpeg exited with");
  });

  it("writes through a part file and leaves only the output", async () => {
    const folder = join(dir, "sink-part");
    mkdirSync(folder);
    const sink = new PcmSink(join(folder, "x.flac"), 2);
    await sink.write([sine, sine]);
    await sink.finish();
    expect(readdirSync(folder)).toEqual(["x.flac"]);
  });

  it("releases the input once the consumer stops after the first block", async () => {
    const file = join(dir, "abandoned.flac");
    execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=60", "-ac", "2", file]);
    for await (const planes of pcmBlocks(file, 2, 48_000)) {
      expect(planes[0]?.length).toBeGreaterThan(0);
      break;
    }
    renameSync(file, `${file}.moved`);
    unlinkSync(`${file}.moved`);
  });

  it("refuses an output with no extension, which leaves ffmpeg no format", () => {
    expect(() => new PcmSink(join(dir, "no-extension"), 2)).toThrow("needs an extension");
  });
});
