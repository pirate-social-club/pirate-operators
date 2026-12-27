// A viewer can pause a replay after its first picture and before playback starts.
// Real browser and built page: the order of the browser's own media events is what matters.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { ALL_FORMATS, BufferSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output } from "mediabunny";

const here = (path: string) => resolve(fileURLToPath(new URL(path, import.meta.url)));
const DIST = here("../dist/live");
const CLIP = here("../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4");
const POST = `0x${"1".repeat(64)}`;
const PLAYLIST = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
segment-1.m4s
#EXT-X-ENDLIST
`;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Repackage the four-second clip as one HLS segment, without re-encoding it. */
async function recording() {
  const target = new BufferTarget();
  const conversion = await Conversion.init({
    input: new Input({ source: new BufferSource(await readFile(CLIP)), formats: ALL_FORMATS }),
    output: new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target }),
  });
  await conversion.execute();
  const file = Buffer.from(target.buffer!);
  const init: Buffer[] = [], media: Buffer[] = [];
  for (let at = 0; at < file.length;) {
    const size = file.readUInt32BE(at), type = file.toString("latin1", at + 4, at + 8);
    if (size < 8) throw new Error(`unexpected MP4 box ${type}`);
    if (type === "ftyp" || type === "moov") init.push(file.subarray(at, at + size));
    if (type === "moof" || type === "mdat") media.push(file.subarray(at, at + size));
    at += size;
  }
  return { init: Buffer.concat(init), segment: Buffer.concat(media) };
}

async function replayPage() {
  const { init, segment } = await recording();
  const files: Record<string, [string, string | Buffer]> = {
    "live.m3u8": ["application/vnd.apple.mpegurl", PLAYLIST],
    "init.mp4": ["video/mp4", init],
    "segment-1.m4s": ["video/mp4", segment],
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url!, "http://fixture").pathname;
    const reply = (type: string, body: string | Buffer, status = 200) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (path === "/api/public/live-post/fixture") return reply("application/json", JSON.stringify({ broadcast: {
      postId: POST, slug: "fixture", title: "Fixture replay", state: "ended",
      startedAtMs: 1, endedAtMs: 2, replayUntilMs: Date.now() + 3_600_000, playlistPath: "live.m3u8",
    } }));
    const media = path.startsWith(`/api/public/live/${POST}/`) ? files[path.split("/").at(-1)!] : undefined;
    if (media) return reply(...media);
    if (path.startsWith("/api/")) return reply("application/json", JSON.stringify({ error: "not_found" }), 404);
    try {
      const file = path.startsWith("/posts/") ? "/index.html" : path;
      reply(TYPES[extname(file)] ?? "application/octet-stream", await readFile(join(DIST, file)));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/posts/fixture/`,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    },
  };
}

test("a pause before replay playback starts is kept until the viewer plays", async ({ page }) => {
  await using fixture = await replayPage();
  // Exercise the built entry including its separate early-read script. Public
  // playback must work with no chat in the reply and no session check.
  const privateReads: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/session" || path.startsWith("/api/live-chat/")) privateReads.push(path);
  });
  await page.addInitScript(() => {
    const seen = { playing: false, startedBeforePause: false, pausedWhileStarting: false, playsAfterPause: 0 };
    (window as unknown as { __pause: typeof seen }).__pause = seen;
    document.addEventListener("playing", () => { seen.playing = true; }, true);
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (seen.pausedWhileStarting) seen.playsAfterPause += 1;
      return play.call(this);
    };
    // The first picture is ready here and playback has not begun.
    document.addEventListener("loadeddata", event => {
      const video = event.target as HTMLVideoElement;
      seen.startedBeforePause = seen.playing;
      seen.pausedWhileStarting = !video.paused;
      video.pause();
    }, { capture: true, once: true });
  });
  await page.goto(fixture.url);
  const video = page.locator("video");
  const seen = () => page.evaluate(() => (window as unknown as { __pause: Record<string, boolean | number> }).__pause);
  await expect.poll(async () => (await seen()).pausedWhileStarting).toBe(true);
  expect((await seen()).startedBeforePause).toBe(false);
  // Enough data to play is loaded, so only the pause can be holding it.
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(3);
  const at = await video.evaluate((node: HTMLVideoElement) => node.currentTime);
  await page.waitForTimeout(750);
  expect(await video.evaluate((node: HTMLVideoElement) => ({ paused: node.paused, at: node.currentTime }))).toEqual({ paused: true, at });
  // A "playing" event queued before the pause can still arrive, so count the page's requests instead.
  expect((await seen()).playsAfterPause).toBe(0);
  await video.evaluate((node: HTMLVideoElement) => node.play());
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(at + 0.25);
  expect(privateReads).toEqual([]);
});
