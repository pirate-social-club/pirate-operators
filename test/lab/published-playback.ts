// Detached lab. Real media, on-chain receipt and application handlers, simulated providers.
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { web2FirstSongFixture } from "../fixtures/web2-first-song.ts";

function mp3(hz: number) {
  const bytes = execFileSync("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
    "sine=frequency=" + hz + ":sample_rate=48000:duration=42",
    "-ac", "2", "-ar", "48000", "-c:a", "libmp3lame", "-b:a", "128k",
    "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1",
  ], { maxBuffer: 4 * 1024 * 1024 });
  return new Uint8Array(bytes);
}

test("a listener can play the returned feed media after one ERC-1271 owner upload", async (t) => {
  const web = createRequire(new URL("../../apps/web/package.json", import.meta.url));
  const { chromium } = web("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const f = await web2FirstSongFixture({
    http: true, contractController: true, authorizationVersion: 2,
    song: { title: "Signal at sea", audio: mp3(440), instrumental: mp3(330), vocals: mp3(550) },
  });
  t.after(f.close);
  const owner = await f.login();
  assert.equal(owner.session.publisher, true);
  const published = await f.publish(owner);
  assert.equal(published.job.phase, "published");
  assert.equal(f.effects.broadcasts, 1);
  assert.equal(f.effects.catalogUploads, 1);
  const { post } = await f.assertPublicSong(published);
  assert.match(post.audioUrl, /^\/[^/]/);

  let served = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "GET") {
        res.writeHead(405, { allow: "GET" }).end();
        return;
      }
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<audio controls></audio><button onclick="document.querySelector(\'audio\').play()">Play</button>');
        return;
      }
      if (req.url !== "/api/feed" && req.url !== post.audioUrl) {
        res.writeHead(404).end();
        return;
      }
      const response = await f.application.fetch(req.url, {
        headers: req.headers.range ? { range: req.headers.range } : {},
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      for (const name of ["content-type", "content-range", "accept-ranges"]) {
        const header = response.headers.get(name);
        if (header) res.setHeader(name, header);
      }
      if (req.url === post.audioUrl && response.ok) served += bytes.length;
      res.setHeader("content-length", bytes.length);
      res.writeHead(response.status).end(bytes);
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + address.port);
  const url = await page.evaluate(async () => {
    const response = await fetch("/api/feed");
    if (!response.ok) throw new Error("feed_request_failed");
    const { posts } = await response.json() as { posts: Array<{ audioUrl: string }> };
    if (posts.length !== 1 || !posts[0].audioUrl.startsWith("/") || posts[0].audioUrl.startsWith("//"))
      throw new Error("feed_media_path");
    document.querySelector("audio")!.src = posts[0].audioUrl;
    return posts[0].audioUrl;
  });
  assert.equal(url, post.audioUrl);
  await page.getByRole("button", { name: "Play", exact: true }).last().click();
  await page.waitForFunction(() => {
    const audio = document.querySelector("audio")!;
    if (audio.error) throw new Error("decode_error_" + audio.error.code);
    return audio.currentTime > 0.5 && !audio.paused && audio.readyState >= 2;
  });
  const result = await page.evaluate(() => {
    const audio = document.querySelector("audio")!;
    audio.pause();
    return { duration: audio.duration, position: audio.currentTime, paused: audio.paused };
  });
  assert(result.duration > 41 && result.duration < 43);
  assert(result.paused && served > 0);
  console.log("Playback", { ...result, served, broadcasts: f.effects.broadcasts });
});
