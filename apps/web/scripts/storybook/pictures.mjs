import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(process.cwd() + "/package.json")("@playwright/test");
const [build, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const { entries } = JSON.parse(readFileSync(build + "/index.json", "utf8"));
const ids = Object.values(entries).filter((e) => e.type === "story" && /Wizard\/Screens\/ENS name/.test(e.title + "#" + e.name)).map((e) => e.id);
if (!ids.length) throw new Error("no stories");
const types = { html: "text/html", js: "text/javascript", css: "text/css", json: "application/json", svg: "image/svg+xml", woff2: "font/woff2", png: "image/png" };
const server = createServer((q, r) => {
  const p = new URL(q.url, "http://x").pathname;
  try { const b = readFileSync(join(build, p)); r.writeHead(200, { "content-type": types[p.split(".").pop()] ?? "application/octet-stream" }).end(b); } catch { r.writeHead(404).end(); }
});
await new Promise((d) => server.listen(6191, "127.0.0.1", d));
const browser = await chromium.launch();
await Promise.all([["phone", 390, 844], ["computer", 1280, 900]].map(async ([view, width, height]) => {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
  for (const id of ids) {
    await page.goto("http://127.0.0.1:6191/iframe.html?viewMode=story&id=" + id);
    await page.waitForSelector("#storybook-root > *", { state: "attached" });
    await page.waitForTimeout(800);
    await page.screenshot({ path: out + "/" + id + "." + view + ".png" });
  }
}));
await browser.close(); server.close(); console.log(ids.length + " stories");
