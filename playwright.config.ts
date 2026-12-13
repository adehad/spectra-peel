import { defineConfig } from "@playwright/test";
import { brandedChannel } from "./e2e/branded-browser";

// Without these flags Chromium hands WebGPU to SwiftShader, a CPU rasteriser, and the numbers mean nothing.
const REAL_GPU = [
  "--enable-unsafe-webgpu",
  "--ignore-gpu-blocklist",
  "--enable-gpu",
  "--force-high-performance-gpu",
];

const PORT = Number(process.env["SPECTRA_PORT"] ?? 4173);

export default defineConfig({
  testDir: "e2e",
  testIgnore: ["library/**"],
  timeout: 60_000,
  workers: 1,
  use: {
    baseURL: `http://localhost:${PORT}`,
    browserName: "chromium",
    // A branded build, because the tests time what users actually run.
    ...brandedChannel(),
    launchOptions: { args: [...REAL_GPU, "--mute-audio"] },
  },
  webServer: {
    command: `bun run --cwd apps/web build && bun run --cwd apps/web preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
