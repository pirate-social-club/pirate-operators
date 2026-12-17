// Opt-in Linux lab journey. A single new upload goes through the real live
// player and all three activities on a disposable chain. Providers are fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MOUNTED_SONG_TITLE } from "../fixtures/linux-web2-mounted-three-activity.ts";
import { registerMountedJourney } from "../fixtures/linux-web2-mounted-three-activity-journey.ts";

const web = new URL("../../apps/web/", import.meta.url);
const requireWeb = createRequire(new URL("package.json", web));

registerMountedJourney({
  controller: "staging",
  async installWebAssets(directory) {
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("node_modules/vite/bin/vite.js", web)),
      "build", "--config", "vite.live.config.ts", "--outDir", directory,
    ], { cwd: web, maxBuffer: 4 * 1024 * 1024 });
  },
  async onPublished({ community, postId, audioUrl }) {
    const { chromium } = requireWeb("@playwright/test");
    const { origin, httpsPort, tlsCertPem } = community;
    assert.equal(audioUrl, origin + "/api/public/posts/" + postId + "/audio");
    // Pin only this fixture's certificate. Serve the client and media through
    // the same loopback TLS listener as the mounted HTTP assertions.
    const key = new X509Certificate(tlsCertPem).publicKey.export({ type: "spki", format: "der" });
    const pin = createHash("sha256").update(key).digest("base64");
    const browser = await chromium.launch({
      headless: true,
      args: [
        "--no-proxy-server",
        "--ignore-certificate-errors-spki-list=" + pin,
        "--host-resolver-rules=MAP " + new URL(origin).hostname + " 127.0.0.1:" + httpsPort + ", MAP * ~NOTFOUND",
      ],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const response = await page.goto(origin, { waitUntil: "domcontentloaded" });
      assert.equal(response?.status(), 200);
      const button = (action: string) => page.getByRole("button", { name: action + " " + MOUNTED_SONG_TITLE, exact: true });
      // Home opens the video feed. The fresh community has a song and no videos.
      await page.locator('[data-video-feed="ready"]').getByRole("button", { name: "Browse songs", exact: true }).click();
      await page.waitForURL(origin + "/#/community");
      await button("Play").click();
      const audio = page.getByLabel("Audio for " + MOUNTED_SONG_TITLE, { exact: true });
      await page.waitForFunction((expected: string) => {
        const element = Array.from(document.querySelectorAll("audio")).find((a) => a.currentSrc === expected);
        if (element?.error) throw new Error("media_error_" + element.error.code);
        return element && !element.paused && element.readyState >= 2 && element.currentTime > 0.5;
      }, audioUrl);
      await button("Pause").click();
      const result = await audio.evaluate((element: HTMLAudioElement) => ({
        source: element.currentSrc, duration: element.duration, position: element.currentTime, paused: element.paused,
      }));
      assert.equal(result.source, audioUrl);
      assert(result.duration > 29 && result.duration < 31 && result.position > 0.5 && result.paused);
      console.log(JSON.stringify({ event: "mounted-browser-playback", postId, ...result }));
    } finally {
      await browser.close();
    }
  },
});
