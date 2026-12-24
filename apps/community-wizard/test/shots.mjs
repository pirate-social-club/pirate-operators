// Pictures of built stories: node shots.mjs <storybook dir> <out dir> <list>
import { mkdir, readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { preview } from "vite";
const [root, out, list] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const known = JSON.parse(await readFile(`${root}/index.json`, "utf8")).entries;
const server = await preview({ root, configFile: false, build: { outDir: root }, preview: { port: 6201 } });
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const sizes = { computer: [1280, 800], wide: [1440, 900], phone: [390, 844] };
let failed = 0;
for (const line of (await readFile(list, "utf8")).split("\n").filter(Boolean)) {
  const [story, size, mode = "dark"] = line.split(" ");
  if (!known[story]) { console.log(Object.keys(known).filter((k) => k.split("--")[1] === story.split("--")[1]).join(" ")); console.log("MISSING", story); failed++; continue; }
  const [width, height] = sizes[size];
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
  await page.goto(`http://localhost:6201/iframe.html?id=${story}&viewMode=story&globals=theme:${mode === "light" ? "light" : "dark"};direction:${mode === "rtl" ? "rtl" : "auto"}`);
  await page.waitForSelector("#storybook-root > *", { timeout: 25000, state: "attached" }).catch(() => { console.log("EMPTY", story); failed++; });
  if (mode === "rtl") await page.evaluate(() => { document.documentElement.dir = "rtl"; });
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/${story}-${size}-${mode}.png` });
  console.log("shot", line);
  await page.close();
}
await browser.close(); await server.close();
process.exit(failed ? 1 : 0);
