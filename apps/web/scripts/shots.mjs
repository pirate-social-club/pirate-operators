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
const phones = ["start", "waiting", "failed", "not-opened", "timed-out", "palm-used"].map((x) => `wallet-parts-human-check--${x}-phone`);
const phonesAr = ["waiting", "failed", "not-opened", "timed-out", "palm-used"].map((x) => `wallet-parts-human-check--${x}-phone-arabic`);
const desks = ["code", "loading", "expired", "no-code", "failed", "palm-used"].map((x) => `wallet-parts-human-check--${x}-computer`);
const desksAr = ["code", "expired"].map((x) => `wallet-parts-human-check--${x}-computer-arabic`);
const both = ["community-flows-management--pay-winners","wallet-screens-portfolio--claimable-winnings","wallet-screens-portfolio--claim-several","wallet-screens-portfolio--claim-ending","wallet-screens-portfolio--claim-ending-arabic","wallet-screens-portfolio--claiming","wallet-screens-portfolio--confirm-claim","wallet-screens-portfolio--activity-every-state","wallet-screens-portfolio--activity-arabic","wallet-screens-portfolio--cannot-claim-detail","wallet-screens-portfolio--not-confirmed-detail","wallet-screens-portfolio--megapot-shares",
  "wallet-screens-portfolio--ready", "wallet-screens-portfolio--refresh-failed", "wallet-screens-portfolio--refresh-failed-arabic",
  "wallet-screens-portfolio--refresh-failure-recovery", "wallet-screens-portfolio--verify-to-claim", "wallet-screens-portfolio--claim-subject-conflict",
  "wallet-screens-portfolio--claim-opening-recovery", "wallet-screens-portfolio--prove-human-over-wallet", "karaoke-flows-practice--stop-singing"];
const shots = [
  ...[...phones, ...phonesAr].map((story) => [story, phone, "phone"]),
  ...[...desks, ...desksAr].map((story) => [story, desk, "computer"]),
  ...both.flatMap((story) => [[story, phone, "phone"], [story, desk, "computer"]]),
];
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
  await page.close();
}
await Promise.all([0, 1, 2, 3].map(async () => { for (let job; (job = shots.shift());) await shoot(job); }));
await browser.close(); await server.close();
process.exit(failed ? 1 : 0);
