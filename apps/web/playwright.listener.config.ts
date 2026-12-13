import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "listener-e2e",
  timeout: 90_000,
  workers: 1,
  reporter: [["list"]],
  use: { browserName: "chromium", headless: true },
});
