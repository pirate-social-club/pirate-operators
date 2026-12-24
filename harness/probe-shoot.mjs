// node shoot.mjs <storybook> <out> <title regex>
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(process.cwd() + "/package.json")("@playwright/test");
const [root, out, titles] = process.argv.slice(2);
const T = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = createServer(async (q, a) => {
  try { const p = new URL(q.url, "http://x").pathname; const b = await readFile(join(root, p)); a.setHeader("content-type", T[extname(p)] ?? "application/octet-stream"); a.end(b); }
  catch { a.statusCode = 404; a.end(); }
}).listen(0);
await new Promise((r) => server.once("listening", r));
const origin = "http://localhost:" + server.address().port, re = new RegExp(titles);
const wanted = Object.values(JSON.parse(await readFile(join(root, "index.json"), "utf8")).entries).filter((e) => e.type === "story" && re.test(e.title));
await mkdir(out, { recursive: true });
const jobs = wanted.flatMap((e) => [["phone", 390, 844], ["computer", 1280, 900]].map((v) => [e, ...v]));
const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] }); const notes = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job; (job = jobs.shift());) {
    const [e, view, width, height] = job;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
    page.on("pageerror", (x) => notes.push(`${e.id} ${view} ${x.message.slice(0, 200)}`));
    try {
      await page.goto(`${origin}/iframe.html?viewMode=story&id=${e.id}&globals=theme:dark`);
      await page.waitForTimeout(5000);
      if (await page.evaluate(() => document.body.classList.contains("sb-show-errordisplay"))) notes.push(`${e.id} ${view} STORY FAILED`);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (wide > 0) notes.push(`${e.id} ${view} scrolls sideways ${wide}`);
      await page.screenshot({ path: join(out, `${e.id}.${view}.png`), fullPage: true });
    } catch (x) { notes.push(`${e.id} ${view} ${String(x).slice(0, 200)}`); }
    await page.close();
  }
}));
await writeFile(join(out, "notes.txt"), notes.join("\n")); await browser.close(); server.close();
console.log("pictures of", wanted.length, "stories\n" + notes.join("\n"));
