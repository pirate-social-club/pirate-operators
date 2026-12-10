import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "owner-ui.browser.ts",
  fullyParallel: true,
  retries: 0,
  workers: 4,
  timeout: 30000,
  outputDir: "../../../.local/owner-ui-browser-20261111/results",
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 1000 },
  },
});
