// Probe only: node member-pictures.mjs <static-dir> <out> <shard> <shards>
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
const [dir, out, shard, shards] = process.argv.slice(2);
const need = createRequire(resolve("package.json"));
const { chromium } = need("@playwright/test");
const { preview } = await import(need.resolve("vite").replace(/index\.cjs$/, "dist/node/index.js"));
mkdirSync(out, { recursive: true });
const { entries } = JSON.parse(readFileSync(dir + "/index.json", "utf8"));
const want = /^(Wallet\/|Studying\/|Karaoke\/|Dance\/|Community\/Flows\/Sign in|Shell\/Flows\/Choose handle|Shell\/Screens\/|Shell\/Parts\/(Navigation|VerifySheet|Owner videos)|Components\/Feedback\/(PageStates|ErrorState|ListSkeleton))/i;
const jobs = Object.values(entries).filter((e) => e.type === "story" && want.test(e.title))
  .flatMap((e) => [["phone", 390, 844], ["desktop", 1280, 900]].map((v) => [e.id, ...v]))
  .filter((_, i) => i % Number(shards) === Number(shard));
console.log(jobs.length, "pictures");
const server = await preview({ configFile: false, root: resolve(dir, ".."), build: { outDir: resolve(dir) }, preview: { host: "127.0.0.1", port: 6200 } });
const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const shoot = async ([id, view, width, height]) => {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: view === "phone", hasTouch: view === "phone" });
  try {
    await page.goto(`http://127.0.0.1:6200/iframe.html?viewMode=story&id=${id}&globals=theme:dark`, { timeout: 30000 });
    await page.waitForSelector("#storybook-root > *, [role=dialog]", { state: "attached", timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(2500);
    const failed = await page.evaluate(() => document.body.classList.contains("sb-show-errordisplay"));
    await page.screenshot({ path: `${out}/${id}.${view}.png` });
    if (failed) console.log("STORY FAILED", id, view);
  } catch (e) { console.log("FAILED", id, view, String(e).split("\n")[0]); } finally { await page.close(); }
};
await Promise.all([0, 1, 2, 3].map(async () => { while (jobs.length) await shoot(jobs.shift()); }));
await browser.close(); await server.close(); process.exit(0);
