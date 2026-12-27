import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Agent, get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import { LIVE_AUDIO_BITRATE, LIVE_VIDEO_BITRATE } from "../../packages/community/live.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { Read } from "./phone-reads.ts";

const ip = "192.0.2.1", name = "upstream.test", shared = "127.0.0.2";
const headers = { Origin: "https://page.example", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
const live = "/api/public/live/0x" + "ab".repeat(32) + "/";
const period = 2000, bytes = (LIVE_AUDIO_BITRATE + LIVE_VIDEO_BITRATE) * period / 8000;
const viewers = 50, rounds = 20;

export async function phoneLive(f: Awaited<ReturnType<typeof ingressFixture>>, read: Read, ca: Buffer, pid: number) {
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

  const phones = Array.from({ length: viewers }, (_, index) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const localAddress = index < 10 ? shared : "127.0.0." + (index + 3);
    async function fetchFile(file: string, slow = false) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = get({ host: "127.0.0.1", localAddress, servername: "", ca, agent, path: live + file,
          headers: { ...headers, Host: ip }, checkServerIdentity: (_, cert) => checkServerIdentity(ip, cert),
          signal: AbortSignal.timeout(4000) }, res => {
          if (req.reusedSocket) reused++;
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
    return { agent, fetchFile };
  });

  async function page() {
    await delay(500);
    assert(active > 0);
    const paths = ["/api/feed", ...Array.from({ length: 30 }, (_, i) =>
      "/api/public/posts/0x" + (i + 1).toString(16).padStart(64, "0") + "/artwork")];
    await Promise.all(paths.map(async path => {
      const result = await read(path, headers, "GET", ip, "", shared);
      assert.equal(result.status, 200);
      assert.equal(result.body.length, path === "/api/feed" ? 2 : block.length);
    }));
  }

  const sampleTimer = setInterval(sample, 100);
  try {
    await Promise.all(phones.map(async phone => assert.equal(await phone.fetchFile("init.m4s"), "init")));
    const start = performance.now();
    for (sequence = 1; sequence <= rounds; sequence++) {
      const tick = start + (sequence - 1) * period;
      await delay(tick - performance.now());
      const watching = phones.map(async phone => {
        const playlist = await phone.fetchFile("live.m3u8");
        const next = playlist.trim().split("\n").at(-1)!;
        assert.equal(next, segment());
        await phone.fetchFile(next, true);
        const elapsed = performance.now() - tick;
        peak.roundMs = Math.max(peak.roundMs, Math.ceil(elapsed));
        assert(elapsed <= period, "piece late " + JSON.stringify({ sequence, elapsed, peak }));
      });
      if (sequence > rounds / 2) watching.push(page());
      const results = await Promise.allSettled(watching);
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    }
    assert.equal(pieces, viewers * rounds);
    assert.equal(reused, viewers * rounds * 2);
    assert.equal(peak.pieces, viewers);
  } finally {
    clearInterval(sampleTimer);
    for (const phone of phones) phone.agent.destroy();
  }

  // Hold the admitted responses until the excess viewer has a retryable
  // refusal. The named site must still work during admission and after it.
  const release = Promise.withResolvers<void>(), full = Promise.withResolvers<void>();
  let admitted = 0;
  f.setApplicationHandler(async (req, res) => {
    if (req.url === "/") return void res.end("named page");
    admitted++;
    await release.promise;
    res.writeHead(200, { "Content-Type": "video/mp4" }).end("piece");
  });
  const watch = (i: number) => read(live + "segment-1.m4s", headers, "GET", ip, "", "127.0.0." + (i + 2));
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
  } finally { release.resolve(); }
  const statuses = await crowd;
  assert(statuses.every(status => status === 200 || status === 503));
  await delay(1000);
  assert.equal((await watch(199)).body, "piece");
  assert.equal((await read("/", {}, "GET", name, name)).body, "named page");
  return { viewers, pieces, bytes, reused, peak, refused: statuses.filter(status => status === 503).length + 1 };
}
