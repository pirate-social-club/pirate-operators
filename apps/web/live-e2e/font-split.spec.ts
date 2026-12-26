import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const DIST_LIVE = resolve(fileURLToPath(new URL("../dist/live", import.meta.url)));
const FONTS_DIR = resolve(fileURLToPath(new URL("../src/styles/fonts", import.meta.url)));
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "a".repeat(64);
const POST_ID = "0x" + "b".repeat(64);
const AUTHOR_ID = "0x" + "c".repeat(64);

// Every non-ASCII sign rendered by English app and setup texts, plus Intl en-US time spacing.
const ENGLISH_SIGNS_TITLE =
  "Harbor · Live – 0–10 — It’s ‘live’ “now” • Loading… 2×3 −4 ←↑→↓↗ ‹Chats› ○ ✓ $5 £3 €4\u00a0" +
  new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(1796582400000);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startFontLiveServer(options: {
  title?: string;
  description?: string;
  lang?: "en" | "ar";
  holdLatinExt?: Promise<void>;
  onLatinExtRequest?: () => void;
  missingFontPattern?: RegExp;
  rewriteCss?: (css: string) => string;
} = {}) {
  let origin = "";
  const requests: { path: string; status: number }[] = [];
  let missingFontPattern = options.missingFontPattern;

  const song = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: POST_ID,
      authorId: AUTHOR_ID,
      title: options.title ?? ENGLISH_SIGNS_TITLE,
      language: options.lang ?? "en",
      rating: "general",
      declarationSource: "operator_declared",
      automatedContent: "deferred",
    },
    audioUrl: `/api/public/posts/${POST_ID}/audio`,
    postUrl: `/#song-${POST_ID}`,
    transactionHash: "0x" + "e".repeat(64),
    lyricsText: "[Verse]\nCheck signs and timing 10:08.",
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const finish = (status: number, headers: Record<string, string>, body?: Buffer | string) => {
      requests.push({ path: p, status });
      res.writeHead(status, headers);
      res.end(body);
    };

    if (p === "/.well-known/pirate-client.json") {
      requests.push({ path: p, status: 200 });
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        canonicalOrigin: origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: options.lang ?? "en",
        supportedLanguages: ["en", "ar"],
        mirrors: [],
      });
    }
    if (p === "/api/public/community") {
      requests.push({ path: p, status: 200 });
      return json(res, 200, {
        communityId: COMMUNITY_ID,
        name: options.lang === "ar" ? "صوت الميناء" : "Harbor Sound · Community",
        description: options.description ?? "Songs released by this community — ready to play…",
        lang: options.lang ?? "en",
        dir: options.lang === "ar" ? "rtl" : "ltr",
        revision: 1,
        posts: [song],
      });
    }
    if (p === "/api/feed") {
      requests.push({ path: p, status: 200 });
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: [song],
      });
    }
    if (p === "/api/session") {
      requests.push({ path: p, status: 401 });
      return json(res, 401, { error: "session_required" });
    }
    if (p === "/api/capabilities") {
      requests.push({ path: p, status: 200 });
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        membership: false,
        study: false,
        signIn: true,
        creatorConnection: false,
        upload: false,
        publication: true,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (p === "/api/public/authors") {
      requests.push({ path: p, status: 200 });
      return json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_ID,
            authorId: AUTHOR_ID,
            revision: 1,
            displayName: "Community Host",
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
    }
    if (p === "/__compare-full.woff2") {
      const full = await readFile(join(FONTS_DIR, "InterVariable.woff2"));
      return finish(200, { "content-type": "font/woff2", "cache-control": "no-store" }, full);
    }
    if (p === "/__compare-full.html") {
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>
        @font-face { font-family: "Inter"; src: url("/__compare-full.woff2") format("woff2"); font-style: normal; font-weight: 100 900; font-display: swap; }
        :root { --font-sans: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "Noto Sans", "Noto Sans Arabic", "Noto Sans Hebrew", Arial, sans-serif; font-synthesis: none; }
        body { margin: 0; font-family: var(--font-sans); -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
      </style></head><body><p>Post a song</p><div id="probe"></div></body></html>`;
      return finish(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, html);
    }
    if (p.startsWith("/api/")) {
      requests.push({ path: p, status: 404 });
      return json(res, 404, { error: "not_found" });
    }

    if (p.includes("/InterVariable-latin-ext-")) {
      options.onLatinExtRequest?.();
      if (options.holdLatinExt) await options.holdLatinExt;
    }

    if (missingFontPattern?.test(p)) {
      return finish(404, { "cache-control": "no-store" }, "");
    }

    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      if (rel.endsWith(".css") && options.rewriteCss) {
        return finish(200, { "content-type": "text/css; charset=utf-8" }, options.rewriteCss(buf.toString("utf8")));
      }
      return finish(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
        ...(p.startsWith("/app/assets/") ? { "cache-control": "public, max-age=31536000, immutable" } : {}),
      }, buf);
    } catch {
      // Match assets.worker.mjs / releaseFile: missing hashed assets are plain 404 no-store.
      if (p.startsWith("/app/assets/")) {
        return finish(404, { "cache-control": "no-store" }, "");
      }
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      return finish(200, { "content-type": "text/html; charset=utf-8" }, idx);
    }
  });

  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });

  return {
    origin,
    requests,
    setMissingFontPattern(pattern: RegExp | undefined) {
      missingFontPattern = pattern;
    },
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}

test("English page with all app signs fetches only core font, keeps tnum/weights/metrics, and adds no preload", async ({
  page,
  context,
}) => {
  // No preload link in built HTML, and all three WOFF2 files emitted separately without CSS inlining.
  const builtHtml = await readFile(join(DIST_LIVE, "index.html"), "utf8");
  expect(builtHtml).not.toMatch(/rel=["']preload["'][^>]*as=["']font["']/i);
  expect(builtHtml).not.toMatch(/as=["']font["'][^>]*rel=["']preload["']/i);

  const assetsDir = join(DIST_LIVE, "app/assets");
  const assetFiles = await readdir(assetsDir);
  expect(assetFiles.some((f) => /^InterVariable-core-.*\.woff2$/.test(f))).toBe(true);
  expect(assetFiles.some((f) => /^InterVariable-latin-ext-.*\.woff2$/.test(f))).toBe(true);
  expect(assetFiles.some((f) => /^InterVariable-(?!core-|latin-ext-).*\.woff2$/.test(f))).toBe(true);
  for (const cssFile of assetFiles.filter((f) => f.endsWith(".css"))) {
    const css = await readFile(join(assetsDir, cssFile), "utf8");
    expect(css).not.toContain("data:font/woff2");
    expect(css).not.toContain("font/woff2;base64");
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFontLiveServer();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect(page.locator("[data-community-post]")).toContainText("Harbor · Live");
    await expect(page.locator("[data-community-post]")).toContainText("€4");
    await page.evaluate(() => document.fonts.ready);

    const fontRequests = srv.requests.filter((r) => r.path.endsWith(".woff2"));
    expect(fontRequests.some((r) => /^\/app\/assets\/InterVariable-core-.*\.woff2$/.test(r.path) && r.status === 200)).toBe(true);
    expect(fontRequests.filter((r) => !r.path.includes("/InterVariable-core-"))).toEqual([]);
    expect(srv.requests.some((r) => r.path.endsWith(".ttf"))).toBe(false);

    // Verify tabular figures, variable weight axis, and exact metric parity against full InterVariable.woff2.
    const measureProbe = async (target: Page) =>
      target.evaluate(async () => {
        const host = document.createElement("div");
        host.id = "font-metric-probe";
        host.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;white-space:nowrap;";
        const samples = [
          { id: "tnum-1", style: "font:500 16px/1.4 var(--font-sans);font-variant-numeric:tabular-nums", text: "111111" },
          { id: "tnum-8", style: "font:500 16px/1.4 var(--font-sans);font-variant-numeric:tabular-nums", text: "888888" },
          { id: "pnum-1", style: "font:500 16px/1.4 var(--font-sans);font-variant-numeric:normal", text: "111111" },
          { id: "pnum-8", style: "font:500 16px/1.4 var(--font-sans);font-variant-numeric:normal", text: "888888" },
          { id: "w400", style: "font:400 16px/1.4 var(--font-sans)", text: "Post a song · 10:08 — It’s “live”… $5 £3 €4 → ↗ ✓" },
          { id: "w600", style: "font:600 24px/1.4 var(--font-sans)", text: "Post a song · 10:08 — It’s “live”… $5 £3 €4 → ↗ ✓" },
          { id: "w700", style: "font:700 36px/1.4 var(--font-sans)", text: "AVATAR To. We’re 12:30 2×3 −4" },
        ];
        const result: Record<string, [number, number]> = {};
        for (const s of samples) {
          const span = document.createElement("span");
          span.style.cssText = s.style;
          span.textContent = s.text;
          host.append(span);
        }
        document.body.append(host);
        host.getBoundingClientRect();
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        await document.fonts.ready;
        for (let i = 0; i < samples.length; i++) {
          const range = document.createRange();
          range.selectNodeContents(host.children[i]!);
          const rect = range.getBoundingClientRect();
          result[samples[i]!.id] = [rect.width, rect.height];
        }
        host.remove();
        return result;
      });

    const splitMetrics = await measureProbe(page);
    expect(splitMetrics["tnum-1"]![0]).toBe(splitMetrics["tnum-8"]![0]);
    expect(splitMetrics["pnum-1"]![0]).not.toBe(splitMetrics["pnum-8"]![0]);
    expect(splitMetrics["w700"]![0]).toBeGreaterThan(splitMetrics["w400"]![0]);

    // Still only core font fetched after measuring all English signs and figures.
    expect(srv.requests.filter((r) => r.path.endsWith(".woff2") && !r.path.includes("/InterVariable-core-"))).toEqual([]);

    const compare = await context.newPage();
    try {
      await compare.goto(`${srv.origin}/__compare-full.html`, { waitUntil: "domcontentloaded" });
      await compare.evaluate(() => document.fonts.ready);
      const fullMetrics = await measureProbe(compare);
      expect(splitMetrics).toEqual(fullMetrics);
    } finally {
      await compare.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("Latin-Extended loads on demand without jumping Basic Latin text width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let releaseLatinExt!: () => void;
  const holdLatinExt = new Promise<void>((r) => { releaseLatinExt = r; });
  let sawLatinExt!: () => void;
  const latinExtRequested = new Promise<void>((r) => { sawLatinExt = r; });

  const srv = await startFontLiveServer({
    holdLatinExt,
    onLatinExtRequest: () => sawLatinExt(),
  });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);

    expect(srv.requests.filter((r) => r.path.endsWith(".woff2") && !r.path.includes("/InterVariable-core-"))).toEqual([]);

    const measureBasicLatin = () =>
      page.evaluate(() => {
        let box = document.getElementById("basic-latin-stability-probe");
        if (!box) {
          box = document.createElement("div");
          box.id = "basic-latin-stability-probe";
          box.innerHTML =
            `<p style="font:400 16px/1.5 var(--font-sans)">Post a song · It’s live — 10:08…</p>` +
            `<p style="font:600 20px/1.4 var(--font-sans);font-variant-numeric:tabular-nums">12:34 · $5.00 · 88%</p>` +
            `<p style="font:700 28px/1.3 var(--font-sans)">Harbor Sound Community</p>`;
          document.body.append(box);
        }
        return [...box.querySelectorAll("p")].map((p) => {
          const r = document.createRange();
          r.selectNodeContents(p);
          const rect = r.getBoundingClientRect();
          return [rect.width, rect.height];
        });
      });

    const before = await measureBasicLatin();

    // Now render Latin-Extended text so Chromium fetches InterVariable-latin-ext-*.woff2.
    await page.evaluate(() => {
      const ext = document.createElement("p");
      ext.id = "latin-ext-trigger";
      ext.style.cssText = "font:500 18px/1.4 var(--font-sans)";
      ext.textContent = "İstanbul, Şanlıurfa, Đà Nẵng, Köln, Orléans, Łódź";
      document.body.append(ext);
    });

    await latinExtRequested;
    // Basic Latin width must not change while Latin-Extended is in flight.
    expect(await measureBasicLatin()).toEqual(before);

    releaseLatinExt();
    await expect
      .poll(() =>
        page.evaluate(() => [...document.fonts].filter((face) => face.status === "loaded").length),
      )
      .toBeGreaterThanOrEqual(2);
    await page.evaluate(async () => {
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      await document.fonts.ready;
    });

    // Basic Latin width and height must not jump after Latin-Extended arrives.
    expect(await measureBasicLatin()).toEqual(before);

    const fontPaths = srv.requests.filter((r) => r.path.endsWith(".woff2")).map((r) => r.path);
    expect(fontPaths.some((p) => p.includes("/InterVariable-core-"))).toBe(true);
    expect(fontPaths.some((p) => p.includes("/InterVariable-latin-ext-"))).toBe(true);
    // The 351 kB full font is still not fetched for Latin-Extended languages.
    expect(fontPaths.filter((p) => !p.includes("/InterVariable-core-") && !p.includes("/InterVariable-latin-ext-"))).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    releaseLatinExt();
    await srv.close();
  }
});

test("Arabic pages stay unchanged and never fetch Latin-Extended or full Inter", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const arabicTitle = "أغنية جديدة · «المطالبة» — جارٍ التحميل… \u200fVery.org \u206810 USDm\u2069";
  const srv = await startFontLiveServer({
    lang: "ar",
    title: arabicTitle,
    description: "أغنية من القاهرة ١٢٣",
  });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.goto(`${srv.origin}/?lang=ar`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect(page.locator("[data-community-post]")).toContainText("«المطالبة»");
    await page.evaluate(() => document.fonts.ready);

    // Arabic page fetches only the small core file (for ASCII/punctuation), never latin-ext or full.
    const fontRequests = srv.requests.filter((r) => r.path.endsWith(".woff2"));
    expect(fontRequests.some((r) => r.path.includes("/InterVariable-core-"))).toBe(true);
    expect(fontRequests.filter((r) => !r.path.includes("/InterVariable-core-"))).toEqual([]);

    const measureArabic = (target: Page) =>
      target.evaluate(async (title) => {
        const samples = [
          { id: "word", text: "المطالبة", family: "var(--font-sans)" },
          {
            id: "word-fallback",
            text: "المطالبة",
            family:
              'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "Noto Sans", "Noto Sans Arabic", "Noto Sans Hebrew", Arial, sans-serif',
          },
          { id: "phrase", text: "أغنية جديدة من القاهرة ١٢٣", family: "var(--font-sans)" },
          { id: "mixed", text: title, family: "var(--font-sans)" },
        ];
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;visibility:hidden;white-space:nowrap;";
        for (const s of samples) {
          const p = document.createElement("p");
          p.dir = "rtl";
          p.lang = "ar";
          p.style.cssText = `font:500 18px/1.5 ${s.family}`;
          p.textContent = s.text;
          host.append(p);
        }
        document.body.append(host);
        host.getBoundingClientRect();
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        await document.fonts.ready;
        const out: Record<string, [number, number]> = {};
        for (let i = 0; i < samples.length; i++) {
          const r = document.createRange();
          r.selectNodeContents(host.children[i]!);
          const rect = r.getBoundingClientRect();
          out[samples[i]!.id] = [rect.width, rect.height];
        }
        host.remove();
        return out;
      }, arabicTitle);

    const splitArabic = await measureArabic(page);
    // Arabic glyphs themselves render identically with or without Inter in the stack.
    expect(splitArabic.word).toEqual(splitArabic["word-fallback"]);

    // Full mixed Arabic + punctuation + ASCII phrases match the unchanged monolithic InterVariable.woff2.
    const compare = await context.newPage();
    try {
      await compare.goto(`${srv.origin}/__compare-full.html`, { waitUntil: "domcontentloaded" });
      await compare.evaluate(() => document.fonts.ready);
      const fullArabic = await measureArabic(compare);
      expect(splitArabic).toEqual(fullArabic);
    } finally {
      await compare.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("older open tabs fall back quietly when a pre-update font hash is 404 and keep finding unchanged full Inter", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  // 1. Simulate an open tab whose stylesheet points at a pre-update core font hash now returning 404.
  const staleServer = await startFontLiveServer({
    rewriteCss: (css) => css.replace(/InterVariable-core-[A-Za-z0-9_-]+\.woff2/g, "InterVariable-core-OLDHASH01.woff2"),
  });
  const staleErrors: string[] = [];
  page.on("pageerror", (err) => staleErrors.push(err.message));
  try {
    await page.goto(staleServer.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect
      .poll(() =>
        staleServer.requests.some(
          (r) => r.path.endsWith("/InterVariable-core-OLDHASH01.woff2") && r.status === 404,
        ),
      )
      .toBe(true);
    await page.evaluate(() => document.fonts.ready);

    await expect(page.locator("[data-community-post]")).toContainText("Harbor · Live");
    expect(staleErrors).toEqual([]);
  } finally {
    await staleServer.close();
  }

  // 2. Simulate an open post-update tab after a rollback to launch: latin-ext returns 404 while
  //    unchanged InterVariable.woff2 still returns 200 for Cyrillic.
  const rollbackServer = await startFontLiveServer();
  const rollbackErrors: string[] = [];
  const onError = (err: Error) => rollbackErrors.push(err.message);
  page.on("pageerror", onError);
  try {
    await page.goto(rollbackServer.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);

    rollbackServer.setMissingFontPattern(/\/InterVariable-latin-ext-.*\.woff2$/);

    await page.evaluate(() => {
      const box = document.createElement("div");
      box.innerHTML =
        `<p id="ext-fallback" style="font:400 16px/1.4 var(--font-sans)">İstanbul</p>` +
        `<p id="cyrillic-live" style="font:400 16px/1.4 var(--font-sans)">Русский</p>`;
      document.body.append(box);
      box.getBoundingClientRect();
    });
    await expect
      .poll(() =>
        rollbackServer.requests.some((r) => r.path.includes("/InterVariable-latin-ext-") && r.status === 404),
      )
      .toBe(true);
    await expect
      .poll(() =>
        rollbackServer.requests.some(
          (r) =>
            /^\/app\/assets\/InterVariable-(?!core-|latin-ext-).*\.woff2$/.test(r.path) && r.status === 200,
        ),
      )
      .toBe(true);
    await page.evaluate(() => document.fonts.ready);

    await expect(page.locator("#ext-fallback")).toBeVisible();
    await expect(page.locator("#cyrillic-live")).toBeVisible();
    expect(rollbackErrors).toEqual([]);
  } finally {
    page.off("pageerror", onError);
    await rollbackServer.close();
  }
});
