import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, extname } from "node:path";
const S = process.env.PICTURES;
const root = process.cwd() + "/";
const wizardRequire = createRequire(root + "apps/community-wizard/package.json");
const { chromium } = wizardRequire("@playwright/test");
const esbuild = createRequire(wizardRequire.resolve("tsx"))("esbuild");
const source = await readFile(root + "deploy/linux/bootstrap-local-target.ts", "utf8");
const part = source.slice(source.indexOf("const PAGE_STYLE"), source.indexOf("/** Only this proxy may set it."));
await writeFile(S + "/pages.mjs", (await esbuild.transform(part + "\nexport { PAIRING_PAGE_HTML, PAIRING_REQUIRED_HTML, FOREIGN_LINK_HTML, refusedCodePages };", { loader: "ts", format: "esm" })).code);
const pages = await import(S + "/pages.mjs");
const codes = { "/code": pages.PAIRING_PAGE_HTML, "/wrong": pages.refusedCodePages(false).wrong, "/locked": pages.refusedCodePages(false).locked,
  "/expired": pages.refusedCodePages(false).expired, "/required": pages.PAIRING_REQUIRED_HTML, "/foreign": pages.FOREIGN_LINK_HTML };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), p = url.pathname;
  if (codes[p]) return void res.setHeader("content-type", "text/html; charset=utf-8").end(codes[p]);
  const [, kind, ...rest] = p.split("/");
  const dir = { stories: S + "/storybook", old: S + "/old", new: S + "/new" }[kind];
  try { const body = await readFile(join(dir, rest.join("/"))); res.setHeader("content-type", types[extname(p)] ?? "application/octet-stream").end(body); }
  catch { res.statusCode = 404; res.end(); }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const origin = "http://127.0.0.1:" + server.address().port;
const index = Object.values(JSON.parse(await readFile(S + "/storybook/index.json", "utf8")).entries);
const story = (name) => { const e = index.filter((x) => x.name === name && !x.title.includes("prototype")); if (e.length !== 1) throw new Error(name + " " + e.map((x) => x.id)); return "/stories/iframe.html?viewMode=story&id=" + e[0].id; };
const shots = [
  ["code", "a1CB8", "/code"], ["code-wrong", "a1A4P", "/wrong"], ["code-locked", "a1A44", "/locked"], ["code-expired", "a1A3J", "/expired"],
  ["code-required", null, "/required"], ["code-foreign-link", null, "/foreign"],
  ["domains", "a1C85", story("addresses")], ["domains-added", "a1BC3", story("addresses-domain-added")], ["domain-points-elsewhere", "a1AR9", story("addresses-domain-elsewhere")],
  ["storage-key-rejected", "a1APO", story("key-rejected")], ["speech-key-rejected", "a1AKW", story("speech-key-rejected")], ["telegram-token-rejected", "a1AG1", story("telegram-token-rejected")],
  ["signing-before", null, "/old/moss-signing.html"], ["signing-after", null, "/new/moss-signing.html"],
];
const out = S + "/pictures"; await mkdir(out, { recursive: true });
const browser = await chromium.launch();
for (const [name, , path] of shots) for (const [label, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]]) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(origin + path); await page.waitForTimeout(name.startsWith("signing") ? 300 : 900);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (wide > 0) console.log(name, label, "scrolls sideways", wide);
  await page.screenshot({ path: `${out}/${name}-${label}.png` }); await page.close();
}
await browser.close(); server.close();
