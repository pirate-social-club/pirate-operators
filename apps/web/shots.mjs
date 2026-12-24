// Usage: node shots.mjs <root> <out> <port> <story-id>... : phone and desktop pictures, four at a time.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
const [root, out, port, ...ids] = process.argv.slice(2);
const app = root + "/apps/web", origin = "http://127.0.0.1:" + port;
mkdirSync(out, { recursive: true });
const { chromium } = createRequire(app + "/package.json")("@playwright/test");
if (await fetch(origin).then(() => true, () => false)) throw new Error("port in use");
const log = openSync(out + "/storybook.log", "w");
const server = spawn(app + "/node_modules/.bin/storybook", ["dev", "-p", port, "--host", "127.0.0.1", "--ci", "--no-open", "--exact-port", "--disable-telemetry"], { cwd: app, detached: true, stdio: ["ignore", log, log] });
const gone = new Promise((r) => server.on("exit", r));
let browser;
try {
  let index;
  for (let i = 0; i < 120 && !index; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    index = await fetch(origin + "/index.json").then((r) => (r.ok ? r.json() : null), () => null);
  }
  browser = await chromium.launch();
  const jobs = ids.flatMap((id) => [["phone", 390, 844], ["desktop", 1280, 900]].map((v) => [id, ...v]));
  const shoot = async ([id, view, width, height]) => {
    const [story, extra = ""] = id.split("?");
    if (!index.entries[story]) return console.log("MISSING", story);
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.goto(`${origin}/iframe.html?viewMode=story&id=${story}&globals=theme:dark${extra ? ";locale:ar" : ""}`, { timeout: 90000 });
      await page.waitForSelector("#storybook-root > *", { timeout: 90000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(4000);
      const failed = await page.evaluate(() => document.body.classList.contains("sb-show-errordisplay"));
      await page.screenshot({ path: `${out}/${story}${extra && ".ar"}.${view}.png` });
      console.log(failed ? "STORY FAILED" : "shot", id, view);
    } catch (e) { console.log("FAILED", id, view, String(e).split("\n")[0]); } finally { await page.close(); }
  };
  await shoot(jobs.shift()); // warms the dev server
  await Promise.all([0, 1, 2, 3].map(async () => { while (jobs.length) await shoot(jobs.shift()); }));
} finally {
  await browser?.close();
  if (server.exitCode === null) process.kill(-server.pid, "SIGTERM");
  await gone;
}
