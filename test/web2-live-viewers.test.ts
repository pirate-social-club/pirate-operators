// Two hundred people watch one Live through the writer's real proxy. Bee is a stand-in.
// Ways this can fail:
// 1. Every viewer's fetch reads the piece from Bee again.
// 2. Two hundred viewers fall behind the Live, or some are refused.
// 3. Viewers together take more of the line than they may, and the site has none left.
// 4. A refused viewer gets an answer after which the player never asks again.
// 5. Somebody who leaves takes the piece away from the others who wait for it.
// 6. A failure of Bee is kept and answered to everybody who comes later.
// 7. The kept pieces fill the memory, or a full memory stops playback.
// 8. A part of a piece is cut at the wrong place.
// 9. A piece that made room is out of the count and still in memory, so many viewers of
//    replays at different places end the proxy, and the host's uploads with it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Agent, createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const gatewayHost = "gateway.test", origin = "https://community.test";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const PIECE = 300_000; // Two seconds of picture and sound.

async function writer(t: TestContext, viewerMbit?: number, answer?: (res: ServerResponse, body: Buffer) => unknown) {
  const base = await mkdtemp(join(tmpdir(), "viewers-"));
  await mkdir(join(base, "bindings"), { mode: 0o700 });
  await writeFile(join(base, "bindings/batches.json"), '{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}', { mode: 0o600 });
  const pieces = new Map<string, Buffer>(), asked = new Map<string, number>();
  const bee = createServer((req, res) => {
    asked.set(req.url!, (asked.get(req.url!) ?? 0) + 1);
    const body = pieces.get(req.url!)!;
    if (answer) return void answer(res, body);
    res.writeHead(200, { "content-type": "video/mp4", "content-length": body.length }).end(body);
  });
  bee.listen(0, "127.0.0.1");
  await once(bee, "listening");
  const { startProxy } = await import(new URL("../deploy/bee-writer/bee-proxy.mjs", import.meta.url).href);
  const proxy: Server = startProxy({ writerHost: "writer.test", gatewayHost, deniedBatches: [],
    batchBindingsFile: join(base, "bindings/batches.json"), ...(viewerMbit && { viewerMbit }),
    sites: [{ id: "site", serviceIP: "203.0.113.10", serviceHash: "1".repeat(64), feedOwner: "a".repeat(40), allowedOrigins: [origin] }] },
  { beePort: (bee.address() as AddressInfo).port, listenPort: 0 });
  await once(proxy, "listening");
  const agent = new Agent({ keepAlive: true });
  t.after(async () => {
    agent.destroy();
    for (const server of [proxy, bee]) { server.closeAllConnections(); server.close(); }
    await rm(base, { recursive: true, force: true });
  });
  const piece = (seed: number, size = PIECE) => {
    const url = `/bzz/${seed.toString(16).padStart(64, "0")}/`;
    pieces.set(url, Buffer.alloc(size, createHash("sha512").update(String(seed)).digest()));
    return url;
  };
  const watch = (url: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    new Promise<{ status: number; body: Buffer; range?: string }>((resolve, reject) => {
      request({ host: "127.0.0.1", port: (proxy.address() as AddressInfo).port, path: url, agent, signal,
        headers: { host: gatewayHost, "x-real-ip": "192.0.2.19", origin, ...headers } }, async res => {
        try {
          const parts: Buffer[] = [];
          for await (const part of res) parts.push(part);
          resolve({ status: res.statusCode!, body: Buffer.concat(parts), range: res.headers["content-range"] });
        } catch (error) { reject(error); }
      }).on("error", reject).end();
    });
  return { pieces, asked, piece, watch };
}
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 1000 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(ready());
};

test("two hundred viewers keep up with a Live within their share of the line", { timeout: 90_000 }, async t => {
  // A line of 500 Mbit/s: three quarters, without the 40 that Bee may use itself.
  const viewerMbit = 335, w = await writer(t, viewerMbit), urls = Array.from({ length: 9 }, (_, i) => w.piece(i + 1));
  const wanted = new Map(urls.map(url => [url, digest(w.pieces.get(url)!)]));
  const slowest: number[] = [];
  // The playlist moves every six seconds, by three pieces, for everybody at once.
  for (let turn = 0; turn < 3; turn++) {
    const begun = performance.now();
    await Promise.all(Array.from({ length: 200 }, async () => {
      for (const url of urls.slice(turn * 3, turn * 3 + 3)) {
        const { status, body } = await w.watch(url);
        assert.equal(status, 200);
        assert.equal(digest(body), wanted.get(url));
      }
    }));
    slowest.push((performance.now() - begun) / 1000);
  }
  t.diagnostic(`seconds for six seconds of Live: ${slowest.map(s => s.toFixed(2)).join(", ")}`);
  assert.deepEqual([...w.asked.values()], urls.map(() => 1), "Bee is asked once for each piece");
  const mbit = 200 * 3 * PIECE * 8 / 1e6;
  for (const seconds of slowest) {
    assert.ok(seconds < 6, `the viewers fell behind: ${seconds}`);
    assert.ok(mbit / seconds < viewerMbit, `more than the viewers' share: ${mbit / seconds}`);
  }
});

test("a viewer without a place is told to ask again, and then gets the piece", { timeout: 60_000 }, async t => {
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  // A line of 100 Mbit/s has places for 27.
  const w = await writer(t, 35, async (res, body) => { await gate; res.writeHead(200, { "content-type": "video/mp4" }).end(body); });
  const url = w.piece(1), first = Array.from({ length: 40 }, () => w.watch(url));
  const refused: number[] = [];
  for (const one of first) void one.then(({ status, body }) => { if (status !== 200) { refused.push(status); assert.equal(body.length, 0); } });
  await until(() => refused.length === 13);
  open();
  const statuses = (await Promise.all(first)).map(one => one.status);
  assert.deepEqual(statuses.filter(status => status !== 200), Array(13).fill(503));
  assert.equal((await w.watch(url)).status, 200);
  assert.equal(w.asked.get(url), 1);
});

test("one who leaves takes nothing from the others, and a failure of Bee is not kept", { timeout: 60_000 }, async t => {
  const waiting: (() => void)[] = [];
  let status = 200;
  const w = await writer(t, undefined, (res, body) => waiting.push(() =>
    res.writeHead(status, { "content-type": "video/mp4" }).end(status === 200 ? body : "detail")));
  const url = w.piece(1), leaving = new AbortController();
  const left = assert.rejects(w.watch(url, {}, leaving.signal));
  await until(() => waiting.length === 1);
  const stays = w.watch(url);
  leaving.abort();
  await left;
  waiting.shift()!();
  assert.equal(digest((await stays).body), digest(w.pieces.get(url)!));

  const missing = w.piece(2);
  for (const [answer, seen] of [[404, 404], [429, 503], [500, 502], [200, 200]] as const) {
    const both = [w.watch(missing), w.watch(missing)];
    await until(() => waiting.length === 1);
    // The second has joined the first once a piece that is already here was answered after it.
    assert.equal((await w.watch(url)).status, 200);
    status = answer;
    waiting.shift()!();
    for (const { status: got, body } of await Promise.all(both)) {
      assert.equal(got, seen);
      assert.equal(body.length, seen === 200 ? PIECE : 0);
    }
  }
  assert.equal(w.asked.get(missing), 4);
});

test("old pieces make room, and a part of a piece is exact", { timeout: 60_000 }, async t => {
  const w = await writer(t), big = 8 * 1024 * 1024, first = w.piece(1, big);
  assert.equal((await w.watch(first)).body.length, big);
  // The memory for pieces is 64 MiB.
  for (let i = 2; i <= 9; i++) assert.equal((await w.watch(w.piece(i, big))).status, 200);
  assert.equal((await w.watch(w.piece(9, big))).status, 200);
  assert.equal((await w.watch(first)).status, 200);
  assert.deepEqual([w.asked.get(first), w.asked.get(w.piece(9, big))], [2, 1]);

  const url = w.piece(20), whole = w.pieces.get(url)!;
  for (const [range, from, to] of [["bytes=0-1", 0, 2], ["bytes=70000-", 70_000, PIECE], ["bytes=-5", PIECE - 5, PIECE],
    ["bytes=299999-999999", PIECE - 1, PIECE]] as const) {
    const part = await w.watch(url, { range });
    assert.deepEqual([part.status, part.range], [206, `bytes ${from}-${to - 1}/${PIECE}`]);
    assert.ok(part.body.equals(whole.subarray(from, to)));
  }
  const beyond = await w.watch(url, { range: `bytes=${PIECE}-` });
  assert.deepEqual([beyond.status, beyond.range, beyond.body.length], [416, `bytes */${PIECE}`, 0]);
});

test("two hundred viewers of replays at different places do not fill the proxy's memory", { timeout: 90_000 }, async t => {
  const body = Buffer.alloc(PIECE, "replay"), asked = new Set<string>();
  const bee = createServer((req, res) => {
    asked.add(req.url!);
    res.writeHead(200, { "content-type": "video/mp4", "content-length": PIECE }).end(body);
  });
  bee.listen(0, "127.0.0.1");
  await once(bee, "listening");
  // A process of its own, as on a server, so its memory is only the proxy's.
  const settings = { writerHost: "writer.test", gatewayHost, deniedBatches: [], batchBindingsFile: "/proc/none/batches.json",
    sites: [{ id: "site", serviceIP: "203.0.113.10", serviceHash: "1".repeat(64), feedOwner: "a".repeat(40), allowedOrigins: [origin] }] };
  const proxy = spawn(process.execPath, ["--input-type=module", "-e", `
    const { startProxy } = await import(${JSON.stringify(new URL("../deploy/bee-writer/bee-proxy.mjs", import.meta.url).href)});
    const server = startProxy(${JSON.stringify(settings)}, { beePort: ${(bee.address() as AddressInfo).port}, listenPort: 0 });
    server.on("listening", () => console.log(server.address().port));`], { stdio: ["ignore", "pipe", "inherit"] });
  const agent = new Agent({ keepAlive: true });
  t.after(() => { agent.destroy(); proxy.kill(); bee.closeAllConnections(); bee.close(); });
  const port = Number(String((await once(proxy.stdout!, "data"))[0]));
  const watch = (path: string) => new Promise<[number, number]>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, agent, headers: { host: gatewayHost, "x-real-ip": "192.0.2.19", origin } }, async res => {
      try {
        let bytes = 0;
        for await (const part of res) bytes += part.length;
        resolve([res.statusCode!, bytes]);
      } catch (error) { reject(error); }
    }).on("error", reject).end();
  });
  // 2.4 GB of different pieces, as much as a line of 500 Mbit/s carries in the minute that a piece is kept.
  let asks = 0;
  await Promise.all(Array.from({ length: 200 }, async (_, viewer) => {
    for (let at = 0; at < 40; at++) {
      const path = `/bzz/${(viewer * 1000 + at + 1).toString(16).padStart(64, "0")}/`;
      for (;; asks++) {
        const [status, bytes] = await watch(path);
        if (status === 200) { assert.equal(bytes, PIECE); break; }
        assert.equal(status, 503);
        await new Promise(resolve => setTimeout(resolve, 100)); // The player asks again, and more slowly.
      }
    }
  }));
  assert.equal(asked.size, 8000);
  const peak = Number(/VmHWM:\s+(\d+) kB/.exec(await readFile(`/proc/${proxy.pid}/status`, "utf8"))![1]) / 1024;
  t.diagnostic(`peak memory of the proxy: ${Math.round(peak)} MiB, asked again after 503: ${asks} times`);
  // The service of one site may use 616 MiB, and 16 uploads of 16 MiB must still fit.
  assert.ok(peak < 360, `${Math.round(peak)} MiB`);
});
