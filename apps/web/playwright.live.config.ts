import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "live-e2e",
  timeout: 30000,
  fullyParallel: true,
  retries: 0,
  workers: 4,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    headless: true,
    launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
  },
});
