// Side branch only, never to be merged. A visitor on a phone opens Home and swipes, over a shaped TLS connection,
// against the built page and the real routes with a local chain. Says when each part ends and when a picture is on screen.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import http2 from "node:http2";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
const { chromium } = createRequire(new URL("../apps/web/package.json", import.meta.url))("@playwright/test");
const DIST = new URL("../apps/web/dist/live", import.meta.url).pathname, PORT = 8443, HOST = "web2.community.example", CERTS = process.env.CERTS!;
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };

const NETS = [{ net: "good 4G", down: "9mbit", up: "3mbit", rtt: 100 }, { net: "slow 4G", down: "1600kbit", up: "750kbit", rtt: 150 }];
/** Never blocks: the server under test lives in this process. */
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (row: object) => console.log("ROW " + JSON.stringify(row));
const tc = (...args: string[]) => execFileSync("sudo", ["tc", ...args], { stdio: "pipe", timeout: 5000 });
function shape({ down, up, rtt }: (typeof NETS)[number]) {
  try { tc("qdisc", "del", "dev", "lo", "root"); } catch { /* none yet */ }
  tc("qdisc", "add", "dev", "lo", "root", "handle", "1:", "prio", "bands", "5", "priomap", ..."0000000000000000".split(""));
  for (const [band, rate, side] of [["4", down, "sport"], ["5", up, "dport"]] as const) {
    tc("qdisc", "add", "dev", "lo", "parent", `1:${band}`, "handle", `${band}0:`, "netem", "delay", `${rtt / 2}ms`, "rate", rate, "limit", "400");
    tc("filter", "add", "dev", "lo", "parent", "1:", "protocol", "ip", "u32", "match", "ip", side, String(PORT), "0xffff", "flowid", `1:${band}`);
  }
}
/** Runs in the page: every sign of life of every video, by the page's own clock. */
function watch() {
  const w = window as any, log: unknown[] = (w.__log = []), seen = new WeakSet();
  const hook = (v: HTMLVideoElement) => {
    if (seen.has(v)) return; seen.add(v);
    const id = () => v.closest<HTMLElement>("[data-media-post]")?.dataset.mediaPost;
    for (const e of ["loadedmetadata", "loadeddata", "playing", "waiting", "error"]) v.addEventListener(e, () => log.push([e, id(), performance.now(), v.currentTime]));
    const frame = () => { log.push(["frame", id(), performance.now(), v.currentTime]); v.requestVideoFrameCallback(frame); };
    v.requestVideoFrameCallback(frame);
  };
  new MutationObserver(() => document.querySelectorAll("video").forEach(hook)).observe(document, { childList: true, subtree: true });
}

for (const weight of ["light"]) test(`phone ${weight}`, { timeout: 900_000 }, async (t) => {
  process.env.CLIP_FILES = [1, 2, 3, 4].map((n) => `${process.env.CLIPS_DIR}/${weight}-${n}.mp4`).join(",");
  const { f, ids } = await publishedClips(4);
  t.after(f.close);
  const { env } = f.application;
  let work: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = createPublicResults();
  env.LIVE_WAIT_UNTIL = (promise: Promise<unknown>) => { work.push(promise); };
  const settle = async () => { while (work.length) { const all = work; work = []; await Promise.allSettled(all); } };
  const tick = async () => {
    env.PUBLIC_RESULTS_RENEW = true;
    for (const a of await Promise.all(["/api/feed", "/api/media/feed"].map((p) => f.application.fetch(p)))) assert.equal(a.status, 200, await a.clone().text());
    env.PUBLIC_RESULTS_RENEW = undefined;
    await settle();
  };
  await tick();
  f.chain.delayReplies(200);
  const packed = new Map<string, Buffer>();
  let served: { path: string; ms: number; bytes: number; status: number }[] = [];
  let wire: { path: string; range?: string; from: number; out: number; sent: number; bytes: number }[] = [];
  const server = http2.createSecureServer({ key: readFileSync(`${CERTS}/key.pem`), cert: readFileSync(`${CERTS}/cert.pem`), allowHTTP1: true }, async (req, res) => {
    const seen = { path: req.url!.replace(/[0-9a-f-]{36}/, (id) => `clip${ids.indexOf(id) + 1}`), range: req.headers.range, from: Math.round(performance.now()), out: 0, sent: 0, bytes: 0 };
    wire.push(seen); const end = res.end.bind(res); (res as any).end = (body?: any) => { seen.out = Math.round(performance.now()); seen.bytes = body?.length ?? 0; return end(body); };
    res.on("finish", () => { seen.sent = Math.round(performance.now()); });
    const url = new URL(req.url!, `https://${HOST}`), path = url.pathname, start = performance.now();
    try {
      const file = join(DIST, path === "/" ? "index.html" : path);
      if (path === "/shape-test") return void res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.alloc(1_000_000, 7));
      if (!path.startsWith("/api/") && !path.startsWith("/.well-known/") && existsSync(file)) {
        const type = TYPES[extname(file)] ?? "application/octet-stream", zip = !file.endsWith(".woff2");
        if (!packed.has(file)) packed.set(file, zip ? gzipSync(readFileSync(file)) : readFileSync(file));
        const bytes = packed.get(file)!;
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache", ...(zip ? { "content-encoding": "gzip" } : {}), "content-length": bytes.length });
        res.end(bytes);
        return void served.push({ path, ms: Math.round(performance.now() - start), bytes: bytes.length, status: 200 });
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(":") && typeof v === "string" && !["host", "connection"].includes(k)) headers[k] = v;
      const answer = await f.application.fetch(path + url.search, { method: req.method!, headers }), bytes = Buffer.from(await answer.arrayBuffer());
      served.push({ path: path.replace(/[0-9a-f-]{36}/, (id) => `clip${ids.indexOf(id) + 1}`), ms: Math.round(performance.now() - start), bytes: bytes.length, status: answer.status });
      const out: Record<string, string> = {};
      answer.headers.forEach((v, k) => { if (!["connection", "transfer-encoding", "content-length"].includes(k)) out[k] = v; });
      if (!res.stream?.destroyed) res.writeHead(answer.status, { ...out, ...(answer.status === 304 || answer.status === 204 ? {} : { "content-length": String(bytes.length) }) }).end(bytes);
    } catch (error) { console.log("SERVER", path, String(error)); if (!res.headersSent) res.writeHead(500).end(); }
  });
  await new Promise<void>((ready) => server.listen(PORT, "127.0.0.1", ready));
  t.after(() => { try { tc("qdisc", "del", "dev", "lo", "root"); } catch { /* gone */ } server.close(); });
  const browser = await chromium.launch({ channel: "chrome", args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${PORT}`, "--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());
  for (const net of NETS) {
    shape(net);
    say({ net: net.net, shape: (await run("curl", ["-ksS", "--max-time", "60", "-o", "/dev/null", "--connect-to", `${HOST}:443:127.0.0.1:${PORT}`, "-w", "connect %{time_connect} tls %{time_appconnect} first %{time_starttransfer} total %{time_total} bytes/s %{speed_download}", `https://${HOST}/shape-test`])).stdout });
    for (const [n, mode] of Array(5).fill("tap").entries()) {
      const visit = { net: net.net, weight, n:n+1, mode };
      let stage = "tick";
      console.log("VISIT", JSON.stringify(visit));
      const limit = setTimeout(() => {
        console.error("TIMEOUT", stage, JSON.stringify(visit));
        process.exit(1);
      }, 60_000);
      await tick(); served = []; wire = []; const zero = performance.now();
      // A new context has an empty cache and opens its own connection.
      stage = "context";
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
      const page = await context.newPage(), cdp = await context.newCDPSession(page);
      page.on("pageerror", (e: Error) => console.log("PAGE", e.message.slice(0, 200)));
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.addInitScript(watch);
      const firstFrame = (id: string, after = 0, limit = 40_000) => page.waitForFunction(([id, after]: [string, number]) =>
        (window as any).__log.find((x: any[]) => x[0] === "frame" && x[1] === id && x[2] >= after && (after === 0 || x[3] > 0))?.[2], [id, after], { timeout: limit }).then((h: any) => h.jsonValue());
      try {
        stage = "open";
        await page.goto(`https://${HOST}/`, { waitUntil: "commit" });
        stage = "first frame";
        const shown = await firstFrame(ids[0]!);
        const parts = await page.evaluate(() => {
          const at = (e?: PerformanceResourceTiming) => e && { asked: Math.round(e.startTime), first: Math.round(e.responseStart), end: Math.round(e.responseEnd), kB: Math.round(e.transferSize / 1000) };
          const all = performance.getEntriesByType("resource") as PerformanceResourceTiming[], nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming, find = (s: string) => at(all.find((e) => e.name.includes(s)));
          const code = all.filter((e) => /\/app\/assets\/.*\.(js|css)$/.test(e.name));
          return { tls: Math.round(nav.connectEnd), page: Math.round(nav.responseEnd), painted: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0),
            code: { files: code.length, kB: Math.round(code.reduce((s, e) => s + e.transferSize, 0) / 1000), end: Math.round(Math.max(...code.map((e) => e.responseEnd))) },
            startCode: Math.round(Math.max(...code.filter((e) => e.startTime < nav.responseEnd + 400).map((e) => e.responseEnd))),
            settings: find("pirate-client.json"), community: find("/api/public/community"), feed: find("/api/media/feed"), clip: find("/playback") };
        });
        const signs = await page.evaluate((id: string) => Object.fromEntries((window as any).__log.filter((x: any[]) => x[1] === id && x[0] !== "frame").map((x: any[]) => [x[0], Math.round(x[2])]).reverse()), ids[0]);
        say({ net: net.net, weight, n: n + 1, wire: wire.map((w) => ({ ...w, from: Math.round(w.from - zero), out: Math.round(w.out - zero), sent: w.sent ? Math.round(w.sent - zero) : null })) });
        say({ net: net.net, weight, n: n + 1, resources: await page.evaluate(() => performance.getEntriesByType("resource").map((e: any) => [e.name.replace(location.origin, "").replace(/[0-9a-f-]{36}/, "clip").slice(0, 70), e.initiatorType, Math.round(e.startTime), Math.round(e.responseStart), Math.round(e.responseEnd), e.transferSize])) });
        say({ net: net.net, weight, mode, n: n + 1, firstPicture: Math.round(shown), ...parts, signs, server: served.filter((s) => s.path.includes("/api/") || s.path.includes("well-known")) });
        if (mode === "tap") {
          stage = "navigation";
          await sleep(1000);
          const songs = page.getByRole("button", { name: "Your Songs", exact: true }).filter({visible:true}).first();
          await songs.waitFor({state:"visible",timeout:5000});
          await songs.evaluate((el) => el.addEventListener("pointerdown", () => (window as any).__tap = performance.now(), {once:true}));
          await songs.tap({timeout: 5000});
          await page.getByRole("region", { name: "Your songs" }).waitFor({state:"visible",timeout:20000});
          const result = await page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return { tapMs: Math.round(performance.now() - (window as any).__tap),
              routes: (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter(e => e.name.includes("/community-pages-")).map(e => [Math.round(e.startTime),Math.round(e.responseEnd),e.transferSize]) };
          });
          say({ net: net.net, weight, mode, n:n+1, ...result });
          assert.ok(Number.isFinite(result.tapMs));
          assert.equal(wire.filter(r=>r.path==="/api/media/feed").length,1);
          assert.equal(wire.filter(r=>r.path==="/api/media/clip1/playback" && r.range==="bytes=0-").length,1);
          continue;
        }
        for (const to of [2, 3]) {
          stage = "swipe";
          await sleep(mode === "calm" ? 4_000 : 150);
          const id = ids[to - 1]!;
          await page.waitForSelector(`[data-media-post="${id}"]`, { state: "attached" });
          const before = await page.evaluate((id: string) => { const v = document.querySelector(`[data-media-post="${id}"] video`) as HTMLVideoElement | null; return { ready: v?.readyState ?? null, buffered: v?.buffered.length ? Math.round(v.buffered.end(0) * 10) / 10 : 0 }; }, id);
          const send = (type: string, y?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 195, y, id: 1 }] });
          await send("touchStart", 700);
          for (let step = 1; step <= 10; step++) await send("touchMove", 700 - 55 * step);
          await send("touchEnd");
          const lifted = await page.evaluate(() => performance.now()), moves = await firstFrame(id, lifted);
          await sleep(1_500);
          const waits = await page.evaluate(([id, from]: [string, number]) => (window as any).__log.filter((x: any[]) => x[0] === "waiting" && x[1] === id && x[2] > from).length, [id, moves]);
          say({ net: net.net, weight, mode, n: n + 1, swipe: to, afterFinger: Math.round(moves - lifted), before, stops: waits });
        }
      } catch (error) {
        say({ net: net.net, weight, mode, n: n + 1, failed: String(error).slice(0, 300), text: (await page.evaluate(() => document.body?.innerText ?? "").catch(() => "")).slice(0, 200), log: await page.evaluate(() => (window as any).__log?.slice(0, 12)).catch(() => null), served });
        process.exitCode = 1;
      } finally {
        stage = "context.close";
        await context.close();
        stage = "settle";
        await settle();
        clearTimeout(limit);
        console.log("DONE", JSON.stringify(visit));
      }
    }
  }
});
