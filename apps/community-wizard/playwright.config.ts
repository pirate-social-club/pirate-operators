import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "test",
  retries: 0,
  workers: 2,
  projects: [
    {
      name: "setup",
      testMatch: "*.browser.ts",
      testIgnore: "web2*.browser.ts",
      fullyParallel: false,
    },
    {
      // Each web2*.browser.ts test creates its own ephemeral anvil chain,
      // Miniflare D1, HTTP server port and mkdtemp state directory.
      name: "web2",
      testMatch: "web2*.browser.ts",
      fullyParallel: true,
    },
  ],
});
