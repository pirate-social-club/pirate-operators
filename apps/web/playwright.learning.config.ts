import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// The guard drops only this exact flag. Otherwise Miniflare's helper thread
// inherits it, and with a relative path never starts once a host has changed directory.
const guard = `--require=${fileURLToPath(new URL("../../harness/ci/miniflare-sync-wait.cjs", import.meta.url))}`;

const browser = {
  browserName: "chromium" as const,
  headless: true,
  trace: "retain-on-failure" as const,
  screenshot: "only-on-failure" as const,
  permissions: ["microphone"],
  launchOptions: {
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
    ],
  },
};

export default defineConfig({
  testDir: "karaoke-e2e",
  testMatch: [
    "learning.spec.ts",
    "outro.spec.ts",
    "learning-v4.spec.ts",
    "resume.spec.ts",
  ],
  timeout: 180000,
  retries: 0,
  // Run the V2 suite serially on 4180/19146 alongside the V4 suite on 4181/19147
  // so only 2 live-host.ts/anvil/Miniflare/Chromium stacks run concurrently and
  // V2 specs never race on shared simulator stream order or attempt counts.
  workers: 2,
  reporter: [["list"]],
  outputDir: "../../.local/learning-browser-results",
  projects: [
    {
      name: "learning",
      testMatch: "learning.spec.ts",
      fullyParallel: false,
      use: { ...browser, baseURL: "http://localhost:4180" },
    },
    {
      name: "outro",
      testMatch: "outro.spec.ts",
      fullyParallel: false,
      dependencies: ["learning"],
      use: { ...browser, baseURL: "http://localhost:4180" },
    },
    {
      name: "resume",
      testMatch: "resume.spec.ts",
      fullyParallel: false,
      dependencies: ["outro"],
      use: { ...browser, baseURL: "http://localhost:4180" },
    },
    {
      // A V4 community: signing in is the publication permission.
      name: "learning-v4",
      testMatch: "learning-v4.spec.ts",
      fullyParallel: false,
      use: { ...browser, baseURL: "http://localhost:4181" },
    },
  ],
  webServer: [
    {
      command: `KARAOKE_RESULTS_V2=1 LIVE_HOST_PORT=4180 LIVE_CHAIN_PORT=19146 node ${guard} karaoke-e2e/live-host.ts`,
      url: "http://localhost:4180/__fixture/manifest",
      reuseExistingServer: false,
      timeout: 90000,
    },
    {
      command:
        `KARAOKE_RESULTS_V4=1 LIVE_HOST_PORT=4181 LIVE_CHAIN_PORT=19147 node ${guard} karaoke-e2e/live-host.ts`,
      url: "http://localhost:4181/__fixture/manifest",
      reuseExistingServer: false,
      timeout: 90000,
    },
  ],
});
