import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium } from "@playwright/test";
const [root, out] = process.argv.slice(2);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = createServer(async (q, a) => {
  try { const p = new URL(q.url, "http://x").pathname; const b = await readFile(join(root, p)); a.setHeader("content-type", TYPES[extname(p)] ?? "application/octet-stream"); a.end(b); }
  catch { a.statusCode = 404; a.end(); }
}).listen(0);
await new Promise(r => server.once("listening", r));
const origin = "http://localhost:" + server.address().port;
const index = JSON.parse(await readFile(join(root, "index.json"), "utf8")).entries;
const wanted = Object.values(index).filter(e => e.type === "story" && (
  /^Live\/Flows\//.test(e.title) || /^(LiveNow|LiveReplay|YourLivestream|LivePost|Replay)/.test(e.exportName ?? "") ||
  /your-livestream|live-now|live-replay|--live-post|--replay-/.test(e.id)));
await mkdir(out, { recursive: true });
const jobs = wanted.flatMap(e => [["phone", 390, 844], ["computer", 1280, 900]].map(v => [e, ...v]));
const browser = await chromium.launch(); const notes = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job; (job = jobs.shift());) {
    const [e, name, width, height] = job;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
    page.on("pageerror", x => notes.push(e.id + " " + name + " " + x.message.slice(0, 200)));
    const beside = name === "computer" && e.title === "Live/Screens/Watch" ? "&args=besideSidebar:!true" : "";
    await page.goto(`${origin}/iframe.html?viewMode=story&id=${e.id}${beside}`);
    await page.waitForTimeout(/reconnecting|device/.test(e.id) ? 9_000 : 5_000);
    await page.screenshot({ path: join(out, `${e.id}.${name}.png`) });
    await page.close();
  }
}));
await writeFile(join(out, "notes.txt"), notes.join("\n")); await browser.close(); server.close();
console.log("pictures of", wanted.length, "stories,", notes.length, "page errors");
