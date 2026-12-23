// Side branch only, never to be merged. The same text under the old and the new font rule, picture against picture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
const { chromium } = createRequire(new URL("../apps/web/package.json", import.meta.url))("@playwright/test");
const S = new URL("../apps/web/src/styles/", import.meta.url), CORE = "InterVariable-core.woff2", FULL = "InterVariable.woff2";
const NEW = readFileSync(new URL("fonts.css", S), "utf8"), ROOT = NEW.slice(NEW.indexOf(":root"));
const OLD = `@font-face{font-family:"Inter";src:url("./fonts/${FULL}") format("woff2");font-style:normal;font-weight:100 900;font-display:swap}${ROOT}`;
const VI = "Đà Nẵng, Huế, Cần Thơ: nghệ thuật, đường phố, những bài hát được yêu thích ở Việt Nam";
const TEXT: [string, string, string[]][] = [
  ["English", "Post a song. It’s live — 3 likes… “Join” ‘now’ • 50% off! AVATAR To. We’re fi fl ffi", [CORE]],
  ["figures", "0123456789 1:11 10:08 1,111.11 €4.50 £3 $7 ₺9 ₫5 1/2 2×3 −4 ±1 11.11.2026 #1 @7 (12) 3x4", [CORE]],
  ["German", "Köln, Düsseldorf, Straße, GROẞE Übergröße: „schöne Grüße“ äöüÄÖÜß", [CORE]],
  ["French", "Orléans, Besançon, cœur, Noël, où, déjà, garçon, L’Haÿ « ça va » Œuvre", [CORE]],
  ["Spanish", "Málaga, A Coruña, Logroño, ¿Qué tal? ¡Olé! pingüino, canción nº 1ª", [CORE]],
  ["Turkish", "İstanbul, Iğdır, Şanlıurfa, Muğla, Çeşme, ığüşöç İĞÜŞÖÇ", [CORE]],
  ["Vietnamese", VI, [CORE]],
  ["Vietnamese, separate accents", VI.normalize("NFD"), [CORE]],
  ["Polish, Czech, Romanian", "Łódź, Gdańsk, źdźbło, Příbram, Třebíč, Iași, București, Timișoara, ő ű", [CORE]],
  ["arrows and signs", "Next → back ← up ↑ down ↓ open ↗ ✓ ✗ ● ○ ≤ ≥ ≠ ≈ № ™ © ® § ¶ ‹ › -> <- =>", [CORE]],
  ["Russian", "Русский: Москва, песня 12:30", [CORE, FULL]],
  ["Greek", "Ελληνικά: Αθήνα, τραγούδι 7", [CORE, FULL]],
  ["Arabic", "أغنية جديدة من القاهرة ١٢٣", [CORE]],
  ["Hebrew", "שיר חדש מתל אביב 12", [CORE]],
];
test("text looks the same", { timeout: 300_000 }, async (t) => {
  const asked: string[] = [];
  const server = http.createServer((q, r) => {
    const url = new URL(q.url!, "http://x"), file = url.pathname.split("/").at(-1)!;
    if (file.endsWith(".woff2")) { asked.push(file); return void r.writeHead(200, { "content-type": "font/woff2" }).end(readFileSync(new URL(`fonts/${file}`, S))); }
    if (file.endsWith(".css")) return void r.writeHead(200, { "content-type": "text/css" }).end(file === "old.css" ? OLD : NEW);
    const text = TEXT[Number(url.searchParams.get("n"))]![1], rows = [];
    for (const size of [12, 14, 16, 20, 24, 36, 72]) for (const weight of [400, 500, 600, 700]) for (const nums of ["normal", "tabular-nums"]) rows.push(`<p dir="auto" style="font:${weight} ${size}px/1.4 var(--font-sans);font-variant-numeric:${nums}">${text.replaceAll("<", "&lt;")}</p>`);
    r.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><link rel=stylesheet href="/${url.searchParams.get("css")}.css"><style>p{margin:2px;width:760px}</style>${rows.join("")}`);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok)); t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as any).port}`, browser = await chromium.launch({ channel: "chrome" }); t.after(() => browser.close());
  const wrong: string[] = [];
  for (const [n, [name, , files]] of TEXT.entries()) {
    const shots: Buffer[] = [], got: string[][] = [], widths: string[] = [];
    for (const css of ["old", "new", "none"]) {
      const context = await browser.newContext({ viewport: { width: 800, height: 900 }, deviceScaleFactor: 2 }), page = await context.newPage(); asked.length = 0;
      await page.goto(`${at}/?n=${n}&css=${css === "none" ? "old" : css}`); await page.evaluate(() => document.fonts.ready);
      if (css === "none") await page.addStyleTag({ content: "p{font-family:sans-serif!important}" });
      shots.push(await page.screenshot({ fullPage: true })); got.push([...new Set(asked)].sort());
      widths.push(await page.evaluate(() => JSON.stringify([...document.querySelectorAll("p")].map((p) => { const r = document.createRange(); r.selectNodeContents(p); const b = r.getBoundingClientRect(); return [b.width, b.height]; }))));
      await context.close();
    }
    const same = shots[0]!.equals(shots[1]!), row = { text: name, samePicture: same, sameSize: widths[0] === widths[1], otherFontDiffers: !shots[0]!.equals(shots[2]!), files: got[1], bytes: got[1]!.reduce((s, f) => s + readFileSync(new URL(`fonts/${f}`, S)).length, 0) };
    console.log("PICTURE " + JSON.stringify(row));
    if (!same || !row.sameSize || JSON.stringify(got[1]) !== JSON.stringify([...files].sort())) wrong.push(name);
  }
  assert.deepEqual(wrong, []);
});
