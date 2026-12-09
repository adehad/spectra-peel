import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "engine",
          root: "packages/engine",
          environment: "node",
          include: ["src/**/*.test.ts"],
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "ort-models",
          root: "packages/ort-models",
          environment: "node",
          include: ["src/**/*.test.ts"],
          testTimeout: 120_000,
        },
      },
      {
        test: {
          name: "web",
          root: "apps/web",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "library",
          root: "apps/library",
          environment: "node",
          include: ["src/**/*.test.ts"],
          globalSetup: ["src/testing/global-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: "library-web",
          root: "apps/library/web",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
    ],
  },
});
