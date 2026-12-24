// Pictures of the built stories: node shots.mjs <storybook dir> <out dir>
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { preview } from "vite";
import { installAuditChannel } from "./storybook/audit-channel.mjs";
const [root, out] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const server = await preview({ root, configFile: false, build: { outDir: root }, preview: { port: 6201 } });
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const id = "live-flows-broadcast--", phone = [390, 844], desk = [1280, 800], low = [1280, 480];
const shots = [["mobile-preview", phone], ["desktop-preview", desk], ["mobile-live", phone], ["desktop-live", desk],
  ["mobile-microphone-off", phone], ["desktop-microphone-off", desk], ["desktop-low-window", low], ["switch-failed", phone],
  ["microphone-failed", desk], ["reconnecting", phone], ["reconnecting-desktop", desk], ["end-confirm", phone],
  ["end-confirm-desktop", desk], ["live-stopped", phone], ["live-stopped-desktop", desk],
  ["mobile-live", phone, "ar"], ["desktop-live", desk, "ar"], ["mobile-ended", phone], ["desktop-ended", desk]];
let failed = 0;
async function shoot([story, [width, height], lang]) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript(installAuditChannel);
  await page.goto(`http://localhost:6201/iframe.html?id=${id}${story}&viewMode=story&globals=theme:dark${lang ? "&lang=" + lang : ""}`);
  // The Arabic words do not match the English ones a story looks for, so go live by hand.
  if (lang) {
    await page.locator("[data-live-title] input").fill("ليلة الموسيقى").catch(() => {});
    await page.locator("[data-live-title] button[type=submit]").click().catch(() => {});
    await page.getByRole("button", { name: "بدء البث" }).click().catch(() => {});
  }
  if (!lang) {
    const result = await page.waitForFunction((storyId) => {
      const event = window.__PIRATE_STORY_AUDIT__.events.find((e) => e.storyId === storyId);
      if (!event) return false;
      const axe = event.payload?.reporters?.find((r) => r.type === "a11y");
      return { ok: event.name === "storyFinished" && event.payload?.status === "success" && axe?.status === "passed",
        name: event.name, status: event.payload?.status, message: event.payload?.message,
        axe: axe?.result?.violations?.map((v) => v.id + " " + v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")) };
    }, id + story, { timeout: 25000 }).then((h) => h.jsonValue(), (e) => ({ ok: false, message: String(e) }));
    console.log(result.ok ? "ok" : "FAILED", story, result.ok ? "" : JSON.stringify(result), errors.join(" "));
    if (!result.ok || errors.length) failed++;
  }
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${out}/${story}${lang ? "-" + lang : ""}.png` });
  await page.close();
}
await Promise.all([0, 1, 2, 3].map(async () => { for (let job; (job = shots.shift());) await shoot(job); }));
await browser.close(); await server.close();
process.exit(failed ? 1 : 0);
