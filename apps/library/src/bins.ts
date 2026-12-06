import ffprobePath from "@derhuerst/ffprobe-static";
import ffmpegPath from "ffmpeg-static";

function required(path: string | null, name: string): string {
  if (path === null) throw new Error(`${name} has no binary for ${process.platform}-${process.arch}`);
  return path;
}

export const FFMPEG = required(ffmpegPath, "ffmpeg-static");
export const FFPROBE = required(ffprobePath, "@derhuerst/ffprobe-static");
