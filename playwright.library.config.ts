import { defineConfig } from "@playwright/test";
import { brandedChannel } from "./e2e/branded-browser";

export default defineConfig({
  testDir: "e2e/library",
  globalSetup: "./e2e/library/global-setup.ts",
  timeout: 60_000,
  workers: 1,
  use: {
    browserName: "chromium",
    ...brandedChannel(),
    viewport: { width: 1400, height: 900 },
    launchOptions: { args: ["--mute-audio"] },
  },
});
