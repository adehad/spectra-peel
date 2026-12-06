import { describe, expect, it } from "vitest";
import { channelOf, checksumFor, pickMeta, ytDlpAsset } from "./ytdlp";

describe("ytDlpAsset", () => {
  it("picks the standalone binary for each platform", () => {
    expect(ytDlpAsset("win32", "x64")).toBe("yt-dlp.exe");
    expect(ytDlpAsset("darwin", "arm64")).toBe("yt-dlp_macos");
    expect(ytDlpAsset("linux", "x64")).toBe("yt-dlp_linux");
    expect(ytDlpAsset("linux", "arm64")).toBe("yt-dlp_linux_aarch64");
  });

  it("refuses platforms with no standalone build", () => {
    expect(() => ytDlpAsset("aix", "ppc64")).toThrow(/no yt-dlp build/);
  });
});

describe("checksumFor", () => {
  const sums = ["a".repeat(64) + "  yt-dlp", "B".repeat(64) + "  yt-dlp.exe", ""].join("\n");

  it("finds the asset's hash and lower-cases it", () => {
    expect(checksumFor(sums, "yt-dlp.exe")).toBe("b".repeat(64));
  });

  it("does not match a name that is only a prefix", () => {
    expect(checksumFor(sums, "yt-dlp")).toBe("a".repeat(64));
    expect(() => checksumFor(sums, "yt-dlp_linux")).toThrow(/yt-dlp_linux/);
  });

  it("accepts the binary-mode marker before the name", () => {
    expect(checksumFor("c".repeat(64) + " *yt-dlp.exe", "yt-dlp.exe")).toBe("c".repeat(64));
  });
});

describe("pickMeta", () => {
  it("keeps the saved fields and drops the rest of the info dict", () => {
    expect(
      pickMeta({
        id: "x",
        formats: [{}],
        title: "Tala al-Badru",
        description: "Notes",
        channel: "Some Channel",
        uploader: "some_user",
        artist: "A",
        creator: "C",
        tags: ["nasheed", "dhikr"],
      }),
    ).toEqual({
      title: "Tala al-Badru",
      description: "Notes",
      channel: "Some Channel",
      uploader: "some_user",
      artist: "A",
      creator: "C",
      tags: ["nasheed", "dhikr"],
    });
  });

  it("leaves out null, empty and mistyped fields", () => {
    expect(
      pickMeta({ title: "T", description: null, channel: "", uploader: 5, tags: [1, "a", null] }),
    ).toEqual({ title: "T", tags: ["a"] });
    expect(pickMeta({ tags: [] })).toEqual({});
  });

  it("returns an empty selection for something that is not an object", () => {
    expect(pickMeta(null)).toEqual({});
    expect(pickMeta("x")).toEqual({});
  });
});

describe("channelOf", () => {
  it("prefers the channel and falls back to the uploader", () => {
    expect(channelOf({ channel: "C", uploader: "U" })).toBe("C");
    expect(channelOf({ uploader: "U" })).toBe("U");
    expect(channelOf({})).toBeUndefined();
  });
});
