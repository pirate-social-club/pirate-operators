// Probe only. Pictures of the stories whose id matches, and whether each reached its screen.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";
import { installAuditChannel } from "../../apps/web/scripts/storybook/audit-channel.mjs";
const [build, out, pattern, views = "phone,computer,sideways", app = "web"] = process.argv.slice(2);
const { chromium } = createRequire(new URL("../../apps/web/package.json", import.meta.url))("@playwright/test");
mkdirSync(out, { recursive: true });
const { entries } = JSON.parse(readFileSync(build + "/index.json", "utf8"));
const sizes = { phone: [390, 844], computer: [1280, 900], sideways: [844, 390] };
const jobs = Object.values(entries).filter((e) => e.type === "story" && new RegExp(pattern).test(e.id))
  .flatMap((e) => views.split(",").map((v) => [e.id, v, ...sizes[v]]));
if (!jobs.length) throw new Error("no stories");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const server = createServer((q, r) => {
  const path = normalize(decodeURIComponent(new URL(q.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  try { const b = readFileSync(join(build, path === "/" ? "index.html" : path)); r.setHeader("content-type", types[extname(path)] ?? "application/octet-stream"); r.end(b); }
  catch { r.statusCode = 404; r.end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch();
const failed = [], a11y = [];
async function lane() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const [id, view, width, height] = job;
    const page = await browser.newPage({ viewport: { width, height } });
    await page.addInitScript(installAuditChannel);
    try {
      await page.goto(base + "/iframe.html?viewMode=story&id=" + id + "&globals=theme:dark");
      await page.waitForFunction(() => globalThis.__PIRATE_STORY_AUDIT__?.events.some((e) => e.name === "storyFinished" || /Threw|Errored|unhandled/.test(e.name)), null, { timeout: 45000 });
      await page.waitForTimeout(600);
      const events = await page.evaluate(() => globalThis.__PIRATE_STORY_AUDIT__.events);
      const bad = events.filter((e) => /Threw|Errored|unhandled/.test(e.name));
      if (bad.length) failed.push(id + " " + view + ": " + JSON.stringify(bad[0].payload).slice(0, 500));
      for (const r of events.filter((e) => e.name === "storyFinished").flatMap((e) => e.payload?.reporters ?? []).filter((r) => r.type === "a11y"))
        for (const v of r.result?.violations ?? []) a11y.push(id + " " + view + ": " + v.id + " " + String(v.nodes?.[0]?.target) + " " + v.nodes?.[0]?.html?.slice(0, 120));
      const at = await page.evaluate(() => { const r = document.querySelector("[data-live-watch] section")?.getBoundingClientRect(); return r && `${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left)},${Math.round(r.top)}`; });
      if (at) console.log(id, view, "picture place", at);
      await page.screenshot({ path: out + "/" + id + "." + view + ".png" });
    } catch (error) { failed.push(id + " " + view + ": " + String(error).slice(0, 300)); }
    finally { await page.close(); }
  }
}
await Promise.all(Array.from({ length: 6 }, lane));
await browser.close(); server.close();
writeFileSync(out + "/a11y.txt", a11y.join("\n")); writeFileSync(out + "/failed.txt", failed.join("\n"));
console.log(a11y.join("\n")); console.log(failed.length ? failed.join("\n") : "every story reached its screen");
process.exit(failed.length ? 1 : 0);
