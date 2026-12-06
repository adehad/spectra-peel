import { describe, expect, it } from "vitest";
import { isFetchableUrl, outputTemplate, swapDecision, tracksToDownload } from "./download";
import type { Download, Manifest, Track } from "./manifest";
import { initialTrack } from "./scan";

describe("swapDecision", () => {
  it("uses the download when lengths agree within two seconds", () => {
    expect(swapDecision(337.9, 337.7)).toBe("used");
    expect(swapDecision(100, 102)).toBe("used");
  });

  it("flags a different edit", () => {
    expect(swapDecision(100, 102.5)).toBe("length-mismatch");
  });
});

describe("isFetchableUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isFetchableUrl("https://example.com/watch?v=x")).toBe(true);
    expect(isFetchableUrl("http://example.com/a")).toBe(true);
  });

  it("rejects option-like and non-web values", () => {
    expect(isFetchableUrl("--exec=x")).toBe(false);
    expect(isFetchableUrl("-o")).toBe(false);
    expect(isFetchableUrl("file:///etc/passwd")).toBe(false);
    expect(isFetchableUrl("")).toBe(false);
  });
});

describe("outputTemplate", () => {
  it("escapes percent signs in the literal parts only", () => {
    expect(outputTemplate("C:/a%b", "x%y")).toBe("C:/a%%b/x%%y.%(ext)s");
  });
});

const track = (name: string, download?: Download, sourceUrl: string | null = "https://x/y"): Track => {
  const t = initialTrack(`Dhikr/${name}.mp3`, {
    codec: "mp3",
    sampleRate: 44_100,
    channels: 2,
    bitRate: 96_000,
    durationSec: 10,
    tags: {},
    hasCover: false,
  });
  if (sourceUrl === null) delete t.sourceUrl;
  else t.sourceUrl = sourceUrl;
  if (download !== undefined) t.download = download;
  return t;
};

const dl = (status: Download["status"], file = `${status}.opus`): Download => ({
  file,
  durationSec: 10,
  codec: "opus",
  status,
});

const exists = (path: string): Promise<boolean> => Promise.resolve(path === "here.opus");

describe("tracksToDownload", () => {
  const manifest: Manifest = {
    version: 1,
    tracks: [
      track("new"),
      track("no-url", undefined, null),
      track("failed", dl("failed")),
      track("used-here", dl("used", "here.opus")),
      track("used-gone", dl("used", "gone.opus")),
      track("mismatch", dl("length-mismatch")),
    ],
  };
  const names = async (retry: boolean): Promise<string[]> =>
    (await tracksToDownload(manifest, { retry, exists })).map((t) => t.raw.replace(/^Dhikr\/|\.mp3$/g, ""));

  it("selects new, failed and missing-file tracks and keeps a length mismatch", async () => {
    expect(await names(false)).toEqual(["new", "failed", "used-gone"]);
  });

  it("fetches a length mismatch again on retry", async () => {
    expect(await names(true)).toEqual(["new", "failed", "used-gone", "mismatch"]);
  });
});
