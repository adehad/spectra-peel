import { existsSync } from "node:fs";

const CHANNEL = process.platform === "win32" ? "msedge" : "chrome";
const CHANNEL_PATHS: Record<typeof CHANNEL, string[]> = {
  chrome: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"],
  msedge: [
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ],
};

/** The installed branded build (Edge on Windows, Chrome elsewhere), or nothing to use Playwright's own. */
export const brandedChannel = (): { channel?: typeof CHANNEL } =>
  CHANNEL_PATHS[CHANNEL].some((p) => existsSync(p)) ? { channel: CHANNEL } : {};
