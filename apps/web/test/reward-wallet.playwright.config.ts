import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: [
    "reward-wallet.browser.ts",
    "reward-wallet-owner-parity.browser.ts",
    "reward-wallet-verification.browser.ts",
    "ui-dialog-focus.browser.ts",
  ],
  fullyParallel: true,
  retries: 0,
  workers: 4,
  timeout: 30000,
  outputDir:
    "../../../.local/owner-wallet-verification-cancel-repair-20261111/browser-results",
  reporter: [["list"]],
  use: { browserName: "chromium", headless: true },
});
