import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ByteVector, File, Picture, TagTypes, XiphComment } from "node-taglib-sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG, FFPROBE } from "./bins";
import { writeTags } from "./tagger";
import { parseOggPages } from "./testing/ogg";
import { removeTemp } from "./testing/temp";

const dir = mkdtempSync(join(tmpdir(), "library-tagger-"));
afterAll(() => removeTemp(dir));
const opus = join(dir, "tone.opus");
const jpeg = join(dir, "cover.jpg");
const bigJpeg = join(dir, "big-cover.jpg");
const longOpus = join(dir, "long.opus");

interface Probed {
  streams: { codec_name: string; width?: number; tags?: Record<string, string> }[];
  format: { tags?: Record<string, string> };
}

const isProbed = (value: unknown): value is Probed =>
  typeof value === "object" && value !== null && "streams" in value;

const probe = (path: string): Probed => {
  const probed: unknown = JSON.parse(
    execFileSync(FFPROBE, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      path,
    ]).toString(),
  );
  if (!isProbed(probed)) throw new Error(`ffprobe gave no streams for ${path}`);
  return probed;
};

beforeAll(() => {
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=3", "-c:a", "libopus", opus]);
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=600x600:d=1", "-frames:v", "1", jpeg]);
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=s=1600x1600:d=1",
    "-frames:v",
    "1",
    "-q:v",
    "2",
    bigJpeg,
  ]);
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=20", "-c:a", "libopus", longOpus]);
});

describe("writeTags", () => {
  it("writes Unicode comments and a front cover that ffprobe reads back", async () => {
    const { readFile } = await import("node:fs/promises");
    writeTags(
      opus,
      [
        ["TITLE", "Ṣalātul Badriyyah"],
        ["TITLE_AR", "صلاة"],
      ],
      new Uint8Array(await readFile(jpeg)),
    );
    const probed = probe(opus);
    const tags = Object.fromEntries(
      Object.entries({ ...probed.format.tags, ...probed.streams[0]?.tags }).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    expect(tags["title"]).toBe("Ṣalātul Badriyyah");
    expect(tags["title_ar"]).toBe("صلاة");
    expect(probed.streams.map((s) => s.codec_name)).toEqual(["opus", "mjpeg"]);
    expect(probed.streams[1]?.width).toBe(600);
  });

  it("gives the cover stream no caption", async () => {
    const { readFile } = await import("node:fs/promises");
    const target = join(dir, "caption.opus");
    execFileSync(FFMPEG, ["-v", "error", "-i", longOpus, "-c:a", "copy", target]);
    writeTags(target, [["TITLE", "Caption"]], new Uint8Array(await readFile(jpeg)));
    const title = probe(target).streams[1]?.tags?.["title"];
    expect(title === undefined || title === "").toBe(true);
  });

  it("leaves the audio alone when there is no cover", () => {
    const bare = join(dir, "bare.opus");
    execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=2", "-c:a", "libopus", bare]);
    writeTags(bare, [["TITLE", "Bare"]]);
    expect(probe(bare).streams.map((s) => s.codec_name)).toEqual(["opus"]);
  });

  it("keeps Ogg page sequence numbers and checksums when a large cover grows the comment header", () => {
    const cover = new Uint8Array(readFileSync(bigJpeg));
    expect(cover.length).toBeGreaterThan(70_000);
    const target = join(dir, "big-cover.opus");
    execFileSync(FFMPEG, ["-v", "error", "-i", longOpus, "-c:a", "copy", target]);
    writeTags(target, [["TITLE", "Big cover"]], cover);

    const pages = parseOggPages(new Uint8Array(readFileSync(target)));
    const nextSequence = new Map<number, number>();
    for (const page of pages) {
      expect(page.sequence, `page at ${page.offset}`).toBe(nextSequence.get(page.serial) ?? 0);
      nextSequence.set(page.serial, page.sequence + 1);
      expect(page.crcValid, `checksum of page at ${page.offset}`).toBe(true);
    }
  });

  it("reopens a file whose comment packet size is a multiple of 255", () => {
    const target = join(dir, "multiple-255.opus");
    execFileSync(FFMPEG, ["-v", "error", "-i", longOpus, "-c:a", "copy", target]);

    const file = File.createFromPath(target);
    let title: string;
    try {
      const comment = file.getTag(TagTypes.Xiph, true);
      if (!(comment instanceof XiphComment)) throw new Error("No Xiph comment block");
      const opusTagsMagic = 8;
      const packetLength = (): number => opusTagsMagic + comment.render(true).length;
      file.tag.pictures = [Picture.fromData(ByteVector.fromByteArray(new Uint8Array(70_000).fill(0x55)))];
      file.tag.title = "x";
      title = "x".repeat(1 + 255 - (packetLength() % 255));
      file.tag.title = title;
      expect(packetLength() % 255).toBe(0);
      file.save();
    } finally {
      file.dispose();
    }

    const reopened = File.createFromPath(target);
    try {
      expect(reopened.tag.title).toBe(title);
      expect(reopened.tag.pictures).toHaveLength(1);
    } finally {
      reopened.dispose();
    }
  });
});
