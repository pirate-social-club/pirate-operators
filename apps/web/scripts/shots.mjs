// Pictures of the built stories: node shots.mjs <storybook dir> <out dir>
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { preview } from "vite";
import { installAuditChannel } from "./storybook/audit-channel.mjs";
const [root, out] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const server = await preview({ root, configFile: false, build: { outDir: root }, preview: { port: 6201 } });
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const phone = [390, 844], desk = [1280, 800];
const shots = ["community-screens-home-feed--visitor", "community-screens-home-feed--visitor-arabic",
  "community-screens-home-feed--with-songs", "components-feedback-pagestates--failed-to-load",
  "live-screens-live-title--every-kind", "live-screens-live-title--song-video-and-live", "live-screens-live-title--live-only",
  "live-screens-live-title--arabic", "community-flows-song-composer--upload-failed",
  "community-flows-song-composer--upload-failed-arabic", "community-flows-song-composer--upload-failed-no-room",
  "community-flows-song-composer--upload-failed-then-edited",
].flatMap((story) => [[story, phone, "phone"], [story, desk, "computer"]]);
let failed = 0;
async function shoot([story, [width, height], name]) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript(installAuditChannel);
  await page.goto(`http://localhost:6201/iframe.html?id=${story}&viewMode=story&globals=theme:dark`);
  {
    const result = await page.waitForFunction((storyId) => {
      const event = window.__PIRATE_STORY_AUDIT__.events.find((e) => e.storyId === storyId);
      if (!event) return false;
      const axe = event.payload?.reporters?.find((r) => r.type === "a11y");
      return { ok: event.name === "storyFinished" && event.payload?.status === "success" && axe?.status === "passed",
        name: event.name, status: event.payload?.status, message: event.payload?.message,
        axe: axe?.result?.violations?.map((v) => v.id + " " + v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")) };
    }, story, { timeout: 25000 }).then((h) => h.jsonValue(), (e) => ({ ok: false, message: String(e) }));
    console.log(result.ok ? "ok" : "FAILED", story, name, result.ok ? "" : JSON.stringify(result), errors.join(" "));
    if (!result.ok || errors.length) failed++;
  }
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${out}/${story}-${name}.png` });
  if (!story.includes("--visitor")) return page.close();
  await page.getByRole("button", { name: "Post options" }).first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${story}-menu-${name}.png` });
  await page.close();
}
await Promise.all([0, 1, 2, 3].map(async () => { for (let job; (job = shots.shift());) await shoot(job); }));
await browser.close(); await server.close();
process.exit(failed ? 1 : 0);
