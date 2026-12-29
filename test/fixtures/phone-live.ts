import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Agent, get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import { LIVE_AUDIO_BITRATE, LIVE_VIDEO_BITRATE } from "../../packages/community/live.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { PhoneTiming } from "../../deploy/linux/phone-entrance.ts";
import type { Read } from "./phone-reads.ts";

const ip = "192.0.2.1", name = "upstream.test", shared = "127.0.0.2";
const headers = { Origin: "https://page.example", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
const live = "/api/public/live/0x" + "ab".repeat(32) + "/";
const period = 2000, bytes = (LIVE_AUDIO_BITRATE + LIVE_VIDEO_BITRATE) * period / 8000;
const viewers = 50, rounds = 20;

// The fixture, upstream and entrance share a monotonic clock. The viewer ID
// stops at the bridge. Nothing about the measurement is sent to the application.
export function upstreamTimings() {
  const byViewer = new Map<string, PhoneTiming>();
  let opened = 0, reused = 0, totalMs = 0, maxMs = 0;
  return {
    observe(req: IncomingMessage, timing: PhoneTiming) {
      if (timing.reused) reused++;
      else {
        opened++;
        totalMs += timing.opening;
        maxMs = Math.max(maxMs, timing.opening);
      }
      const id = req.headers["x-fixture-viewer"];
      if (id !== undefined) byViewer.set(id + ":" + req.url, timing);
    },
    take(index: number, file: string) {
      const key = index + ":" + live + file;
      const timing = byViewer.get(key);
      byViewer.delete(key);
      return timing;
    },
    summary() { return { opened, reused, meanMs: totalMs / Math.max(1, opened), maxMs }; },
  };
}

export async function phoneLive(f: Awaited<ReturnType<typeof ingressFixture>>, read: Read, ca: Buffer, pid: number,
  upstream: ReturnType<typeof upstreamTimings>) {
  const before = f.handshakes();
  const summary = () => ({ handshakes: f.handshakes() - before, ...upstream.summary() });
  let slowest: { elapsed: number } | undefined;
  const failures = new Map<string, unknown>();
  async function collect(label: string, requests: Promise<void>[]) {
    const failed = (await Promise.allSettled(requests)).find(r => r.status === "rejected");
    if (failed && !failures.has(label)) {
      console.error(label, failed.reason);
      failures.set(label, failed.reason);
    }
    return !failed;
  }
  const peak = { nodeKiB: 0, caddyKiB: 0, nodeFiles: 0, caddyFiles: 0, pieces: 0, roundMs: 0 };
  function sample() {
    const proc = "/proc/" + pid;
    const status = readFileSync(proc + "/status", "utf8");
    peak.caddyKiB = Math.max(peak.caddyKiB, Number(/^VmRSS:\s+(\d+)/m.exec(status)![1]));
    peak.nodeKiB = Math.max(peak.nodeKiB, process.memoryUsage.rss() / 1024);
    peak.caddyFiles = Math.max(peak.caddyFiles, readdirSync(proc + "/fd").length);
    peak.nodeFiles = Math.max(peak.nodeFiles, readdirSync("/proc/self/fd").length);
  }

  let sequence = 0, active = 0, pieces = 0, reused = 0;
  const segment = () => "segment-" + sequence + ".m4s";
  const block = Buffer.alloc(bytes / 10, 1);
  f.setApplicationHandler(async (req, res) => {
    if (req.url === live + "live.m3u8") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return void res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:" + sequence +
        '\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\n' + segment() + "\n");
    }
    if (req.url === live + "init.m4s") return void res.writeHead(200, { "Content-Type": "video/mp4" }).end("init");
    if (req.url === live + segment()) {
      // Pace the source too. Otherwise loopback can buffer an entire piece
      // before the viewer has read it and release the entrance slot early.
      peak.pieces = Math.max(peak.pieces, ++active);
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": bytes });
      for (let i = 0; i < 10; i++) {
        if (i) await delay(130);
        res.write(block);
      }
      active--;
      return void res.end();
    }
    if (req.url === "/api/feed") return void res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    assert(req.url?.endsWith("/artwork"));
    res.writeHead(200, { "Content-Type": "image/jpeg" }).end(block);
  });

  let flagged = 0, closes = 0, checks = 0, pages = 0;
  const phones = Array.from({ length: viewers }, (_, index) => {
    const sockets = new Set<IncomingMessage["socket"]>();
    const agent = new Agent({
      keepAlive: true, maxSockets: 1, ca, servername: "",
      checkServerIdentity(_, cert) {
        checks++;
        return checkServerIdentity(ip, cert);
      },
    });
    const localAddress = index < 10 ? shared : "127.0.0." + (index + 3);
    async function fetchFile(file: string, slow = false) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = get({ host: "127.0.0.1", localAddress, agent, path: live + file,
          headers: { ...headers, Host: ip, "X-Fixture-Viewer": String(index) },
          signal: AbortSignal.timeout(4000) }, res => {
          // Record the actual TLS socket before Node detaches it at EOF.
          if (sockets.has(res.socket)) reused++;
          sockets.add(res.socket);
          if (req.reusedSocket) flagged++;
          if (res.headers.connection === "close") closes++;
          resolve(res);
        }).once("error", reject);
      });
      assert.equal(response.statusCode, 200, "viewer " + index + " " + file + " status " + response.statusCode);
      const start = performance.now();
      let body = "", size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (slow) await delay(start + 1500 * size / bytes - performance.now());
        else body += chunk;
      }
      if (slow) {
        assert.equal(size, bytes);
        pieces++;
      }
      return body;
    }
    return { agent, fetchFile, index, sockets };
  });

  async function page() {
    await delay(500);
    const overlapping = active > 0;
    const paths = ["/api/feed", ...Array.from({ length: 30 }, (_, i) =>
      "/api/public/posts/0x" + (i + 1).toString(16).padStart(64, "0") + "/artwork")];
    const complete = await collect("pictures and feed", paths.map(async path => {
      const result = await read(path, headers, "GET", ip, "", shared);
      assert.equal(result.status, 200);
      assert.equal(result.body.length, path === "/api/feed" ? 2 : block.length);
    }));
    assert(overlapping);
    if (complete) pages++;
  }

  const clients = () => ({ sockets: phones.reduce((count, phone) => count + phone.sockets.size, 0),
    checks, reused, flagged, closes });
  const sampleTimer = setInterval(sample, 100);
  try {
    await collect("initialization", phones.map(async phone => assert.equal(await phone.fetchFile("init.m4s"), "init")));
    const start = performance.now();
    for (sequence = 1; sequence <= rounds; sequence++) {
      const tick = start + (sequence - 1) * period;
      await delay(tick - performance.now());
      const watching = phones.map(async phone => {
        const playlist = await phone.fetchFile("live.m3u8");
        const playlistMs = performance.now() - tick;
        const next = playlist.trim().split("\n").at(-1)!;
        assert.equal(next, segment());
        await phone.fetchFile(next, true);
        const elapsed = performance.now() - tick;
        const timing = { sequence, elapsed, playlistMs,
          playlist: upstream.take(phone.index, "live.m3u8"), piece: upstream.take(phone.index, next) };
        if (!slowest || elapsed > slowest.elapsed) slowest = timing;
        peak.roundMs = Math.max(peak.roundMs, Math.ceil(elapsed));
        assert(elapsed <= period, "piece late " + JSON.stringify({ ...timing, peak, upstream: summary() }));
      });
      await Promise.all([collect("Live pieces", watching),
        sequence > rounds / 2 ? collect("page overlap", [page()]) : undefined]);
    }
    if (failures.size) throw new AggregateError(failures.values(), "Live reads");
    assert.equal(pieces, viewers * rounds);
    assert.equal(reused, viewers * rounds * 2);
    assert(phones.every(phone => phone.sockets.size === 1));
    assert.equal(checks, viewers);
    assert.equal(peak.pieces, viewers);
  } finally {
    console.error("Live connections", JSON.stringify({ connections: summary(), clients: clients(),
      slowest, peak, pieces, pages }));
    clearInterval(sampleTimer);
    for (const phone of phones) phone.agent.destroy();
  }

  const connections = summary();
  assert(connections.reused > 0 && connections.handshakes < viewers * rounds);
  return { viewers, pieces, bytes, clients: clients(), pages, peak, connections, slowest };
}

export async function phoneOverload(f: Awaited<ReturnType<typeof ingressFixture>>, read: Read) {
  // Hold the admitted responses until the excess viewer has a retryable
  // refusal. The named site and separate playback/Live buckets must still work.
  const video = "/api/media/01234567-89ab-cdef-0123-456789abcdef/playback";
  let release = Promise.withResolvers<void>();
  let holdTarget = live + "segment-1.m4s";
  let admitted = 0;
  f.setApplicationHandler(async (req, res) => {
    if (req.url === "/") return void res.end("named page");
    if (req.url === holdTarget) {
      admitted++;
      await release.promise;
      if (req.url === "/api/feed") return void res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return void res.writeHead(200, { "Content-Type": "video/mp4" }).end("piece");
    }
    if (req.url === "/api/feed") return void res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    if (req.url === live + "live.m3u8") return void res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" }).end("#EXTM3U\n");
    if (req.url === video) return void res.writeHead(200, { "Content-Type": "video/mp4" }).end("video");
    if (req.url === live + "segment-1.m4s") return void res.writeHead(200, { "Content-Type": "video/mp4" }).end("piece");
    res.writeHead(404).end();
  });
  const watch = (i: number) => read(live + "segment-1.m4s", headers, "GET", ip, "", "127.0.0." + (i + 2));
  const full = Promise.withResolvers<void>();
  const crowd = Promise.all(Array.from({ length: 199 }, async (_, i) => {
    const response = await watch(i);
    if (response.status === 503) full.resolve();
    return response.status;
  }));
  try {
    await Promise.race([full.promise, crowd]);
    const extra = await watch(199);
    assert.equal(extra.status, 503);
    assert.equal(extra.headers["retry-after"], "1");
    for (let i = 0; admitted < 64 && i < 100; i++) await delay(10);
    assert.equal(admitted, 64);
    assert.equal((await read("/", {}, "GET", name, name)).body, "named page");
    // Full Live places must not push out video playback or feed reads.
    const vid = await read(video, headers, "GET", ip, "", "127.0.0.210");
    assert.equal(vid.status, 200, "full Live pushed out video playback");
    assert.equal(vid.body, "video");
  } finally { release.resolve(); }
  const statuses = await crowd;
  assert(statuses.every(status => status === 200 || status === 503));
  await delay(1000);
  assert.equal((await watch(199)).body, "piece");
  assert.equal((await read("/", {}, "GET", name, name)).body, "named page");

  // Full video playback places must not push out Live segments or playlists.
  release = Promise.withResolvers<void>();
  holdTarget = video;
  admitted = 0;
  const videos = Promise.all(Array.from({ length: 64 }, (_, i) =>
    read(video, headers, "GET", ip, "", "127.0.0." + (i + 2))));
  try {
    for (let i = 0; admitted < 64 && i < 200; i++) await delay(10);
    assert.equal(admitted, 64);
    const livePiece = await read(live + "segment-1.m4s", headers, "GET", ip, "", "127.0.0.211");
    assert.equal(livePiece.status, 200, "full video playback pushed out Live piece");
    const livePlaylist = await read(live + "live.m3u8", headers, "GET", ip, "", "127.0.0.212");
    assert.equal(livePlaylist.status, 200, "full video playback pushed out Live playlist");
  } finally { release.resolve(); }
  assert((await videos).every(r => r.status === 200));

  // Full short places (feed reads) must not push out Live playlists.
  release = Promise.withResolvers<void>();
  holdTarget = "/api/feed";
  admitted = 0;
  const feeds = Promise.all(Array.from({ length: 50 }, (_, i) =>
    read("/api/feed", headers, "GET", ip, "", "127.0.0." + (2 + (i % 3)))));
  try {
    for (let i = 0; admitted < 50 && i < 200; i++) await delay(10);
    assert.equal(admitted, 50);
    const livePlaylist = await read(live + "live.m3u8", headers, "GET", ip, "", "127.0.0.2");
    assert.equal(livePlaylist.status, 200, "full short reads pushed out Live playlist");
  } finally { release.resolve(); }
  assert((await feeds).every(r => r.status === 200));

  const refused = statuses.filter(status => status === 503).length + 1;
  console.error("Viewer 200 passed", JSON.stringify({ refused }));
  return refused;
}
