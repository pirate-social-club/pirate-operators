import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "live-e2e",
  timeout: 30000,
  retries: 0,
  workers: 4,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    headless: true,
    launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
  },
  projects: [
    {
      name: "live",
      testIgnore: "live-demo.spec.ts",
      fullyParallel: true,
    },
    {
      // Real-time MediaRecorder and HLS broadcast tests run serially after the
      // parallel suite so 4-vCPU runners do not starve encoding.
      name: "live-demo",
      testMatch: "live-demo.spec.ts",
      fullyParallel: false,
      dependencies: ["live"],
    },
  ],
});
