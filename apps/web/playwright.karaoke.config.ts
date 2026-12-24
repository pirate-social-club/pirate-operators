import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// The guard drops only this exact flag. Otherwise Miniflare's helper thread
// inherits it, and with a relative path never starts once a host has changed directory.
const guard = `--require=${fileURLToPath(new URL("../../harness/ci/miniflare-sync-wait.cjs", import.meta.url))}`;

export default defineConfig({
  testDir: "karaoke-e2e",
  testMatch: "*.spec.ts",
  timeout: 60000,
  retries: 0,
  // playback (4178), capture (4179/19145) and live (4180/19146) use independent
  // hosts, chains and state; keep tests within each file serial (fullyParallel: false).
  workers: 3,
  reporter: [["list"]],
  outputDir: "../../.local/karaoke-browser-results",
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "playback",
      testMatch: "karaoke.spec.ts",
      use: {
        baseURL: "http://127.0.0.1:4178",
        launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
      },
    },
    {
      name: "capture",
      testMatch: "capture.spec.ts",
      use: {
        baseURL: "http://127.0.0.1:4179",
        permissions: ["microphone"],
        launchOptions: {
          args: [
            "--autoplay-policy=no-user-gesture-required",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
          ],
        },
      },
    },
    {
      name: "live",
      testMatch: "live.spec.ts",
      use: {
        baseURL: "http://localhost:4180",
        permissions: ["microphone"],
        launchOptions: {
          args: [
            "--autoplay-policy=no-user-gesture-required",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
          ],
        },
      },
    },
  ],
  webServer: [
    {
      command: "node karaoke-e2e/host.ts",
      url: "http://127.0.0.1:4178",
      reuseExistingServer: false,
      timeout: 20000,
    },
    {
      command: `node ${guard} karaoke-e2e/capture-host.ts`,
      url: "http://127.0.0.1:4179/__fixture/instrumental.wav",
      reuseExistingServer: false,
      timeout: 60000,
    },
    {
      // Serves dist/live, so `vite build --config vite.live.config.ts` runs first.
      command: `KARAOKE_RESULTS_V2=1 node ${guard} karaoke-e2e/live-host.ts`,
      url: "http://localhost:4180/__fixture/manifest",
      reuseExistingServer: false,
      timeout: 90000,
    },
  ],
});
