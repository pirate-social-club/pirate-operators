import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import { memberAction } from "../../packages/community/member-actions.ts";
import { memberDancePages } from "./member-dance-pages.ts";
import type { Read } from "./phone-reads.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";

export async function phonePractice(f: Awaited<ReturnType<typeof ingressFixture>>, ca: Buffer, read: Read) {
  const page = "https://page.example", post = "0x" + "a".repeat(64), path = "/api/named/actions/karaoke/posts/" + post + "/instrumental";
  const headers = { Origin: page, Authorization: "Bearer " + "a".repeat(64) };
  let missing = false;
  f.setApplicationHandler((req, res) => {
    assert.equal(req.url, path);
    res.setHeader("Access-Control-Allow-Origin", page);
    if (missing) res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"public_song_not_found"}');
    else res.writeHead(200, { "Content-Type": "audio/mpeg" }).end("backing");
  });
  const audio = await read(path, headers);
  assert.deepEqual([audio.status, audio.body, audio.headers["content-type"]], [200, "backing", "audio/mpeg"]);
  missing = true;
  const gone = await read(path, headers);
  assert.equal(gone.status, 404);
  assert.equal(JSON.parse(gone.body).error, "public_song_not_found");
  assert.equal((await read(path + "?extra", headers)).status, 403);
  const { songKey, first, second } = await memberDancePages(`0x${"ab".repeat(32)}`);
  const prefix = "/api/named/actions/", next = prefix + "dance/catalogue?songKey=" + songKey + "&cursor=";
  const path2 = next + encodeURIComponent(first.cursor!);
  const dance = { ...headers, "x-dance-account": first.accountId };
  const media = { ...headers, "x-media-account": first.accountId };
  const forwarded: string[] = [];
  f.setApplicationHandler((req, res) => {
    forwarded.push(req.url!);
    res.setHeader("Access-Control-Allow-Origin", page);
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(second));
  });
  const preflight = { Origin: page, "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "authorization,x-dance-account" };
  assert.equal((await read(path2, preflight, "OPTIONS")).status, 204);
  assert.deepEqual(JSON.parse((await read(path2, dance)).body), second);
  // The wire limit counts each percent escape once. Only the catalogue changes.
  for (const [base, fields, limit] of [
    [next, dance, 2048], [prefix + "dance/reference?target=", dance, 2048],
    [prefix + "media?cursor=", media, 255],
    [prefix + "study/lessons?song=", { ...headers, "x-study-account": "0x" + "a".repeat(40) }, 2000],
  ] as const) {
    const atLimit = base + "%2B" + "a".repeat(limit - 1);
    assert.ok(memberAction(atLimit, "GET", new Headers(fields)));
    assert.equal((await read(atLimit, fields)).status, 200);
    assert.equal(memberAction(atLimit + "a", "GET", new Headers(fields)), undefined);
    assert.equal((await read(atLimit + "a", fields)).status, 403);
  }
  for (const bad of ["", "%", "%ZZ", "x&cursor=y", "x&extra=y"]) {
    assert.equal(memberAction(next + bad, "GET", new Headers(dance)), undefined);
    assert.equal((await read(next + bad, dance)).status, 403);
  }
  assert.equal((await read(path2, media)).status, 403);
  assert.deepEqual(forwarded.slice(0, 2), [path2, path2]);
  assert.equal(forwarded.length, 6);
  const key = Buffer.alloc(16, 4).toString("base64");
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const route = "/attempt?ticketId=" + post + "&proof=" + "e".repeat(64);
  f.upstream.once("upgrade", (req, socket) => {
    assert.equal(req.url, route);
    assert.equal(req.headers.origin, page);
    assert.equal(req.headers.authorization, undefined);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    socket.once("data", () => socket.end(Buffer.from([129, 2, 111, 107])));
  });
  const connect = (path: string, origin = page) => new Promise<number>((resolve, reject) => {
    const ip = "192.0.2.1";
    const client = request({ hostname: "127.0.0.1", ca, servername: "", agent: false, path, signal: AbortSignal.timeout(6000),
      checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer),
      headers: { Host: ip, Origin: origin, Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" } });
    client.on("error", reject);
    client.on("response", res => { res.resume(); resolve(res.statusCode!); });
    client.on("upgrade", (res, socket) => {
      assert.equal(res.headers["sec-websocket-accept"], accept);
      socket.once("data", chunk => {
        assert.deepEqual(chunk, Buffer.from([129, 2, 111, 107]));
        socket.destroy();
        resolve(101);
      });
      socket.once("error", reject);
      socket.once("close", () => reject(Error("Scoring connection ended before the answer")));
      // Wait longer than this listener's 150 ms HTTP write deadline.
      setTimeout(() => socket.write(Buffer.from([129, 128, 1, 2, 3, 4])), 350);
    });
    client.end();
  });
  assert.equal(await connect(route + "&extra"), 403);
  assert.equal(await connect(route, "https://different.eth"), 403);
  assert.equal(await connect(route), 101);

  // One shared address (Wi-Fi / mobile CGNAT) gets up to 24 concurrent
  // Karaoke sockets while the site-wide cap remains 50.
  const onKaraokeUpgrade = (_req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex) => {
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  };
  f.upstream.on("upgrade", onKaraokeUpgrade);
  const openKaraoke = (localAddress: string) => new Promise<{ status: number; socket?: import("node:stream").Duplex }>((resolve, reject) => {
    const ip = "192.0.2.1";
    const client = request({ hostname: "127.0.0.1", localAddress, ca, servername: "", agent: false, path: route,
      signal: AbortSignal.timeout(6000), checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer),
      headers: { Host: ip, Origin: page, Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" } });
    client.on("error", reject);
    client.on("response", res => { res.resume(); resolve({ status: res.statusCode! }); });
    client.on("upgrade", (res, socket) => {
      assert.equal(res.headers["sec-websocket-accept"], accept);
      socket.on("error", () => {});
      resolve({ status: 101, socket });
    });
    client.end();
  });
  const heldKaraoke: import("node:stream").Duplex[] = [];
  try {
    const peerA = await Promise.all(Array.from({ length: 24 }, () => openKaraoke("127.0.0.2")));
    for (const item of peerA) if (item.socket) heldKaraoke.push(item.socket);
    assert.ok(peerA.every(item => item.status === 101),
      "expected 24 Karaoke sockets for one address, got " + JSON.stringify(peerA.map(item => item.status)));
    assert.equal((await openKaraoke("127.0.0.2")).status, 429, "25th Karaoke socket for one address was not refused");
    const peerBC = await Promise.all([
      ...Array.from({ length: 24 }, () => openKaraoke("127.0.0.3")),
      ...Array.from({ length: 2 }, () => openKaraoke("127.0.0.4")),
    ]);
    for (const item of peerBC) if (item.socket) heldKaraoke.push(item.socket);
    assert.ok(peerBC.every(item => item.status === 101), "expected 50 total Karaoke sockets across peers");
    assert.equal((await openKaraoke("127.0.0.5")).status, 429, "51st Karaoke socket site-wide was not refused");
  } finally {
    for (const socket of heldKaraoke) socket.destroy();
    await delay(100);
    f.upstream.off("upgrade", onKaraokeUpgrade);
  }

  // Slow progressing media downloads survive past @ordinary's 150 ms write
  // deadline while stalled downloads are still cut.
  const mediaId = "01234567-89ab-cdef-0123-456789abcdef";
  const mediaPaths: [string, string, Record<string, string>][] = [
    [path, "audio/mpeg", headers],
    [prefix + "media/" + mediaId + "/playback", "video/mp4", headers],
    ["/api/public/posts/" + post + "/audio", "audio/mpeg", { Origin: page }],
    ["/api/media/" + mediaId + "/playback", "video/mp4", { Origin: page }],
  ];
  let stall = false;
  f.setApplicationHandler(async (req, res) => {
    const isNamed = req.url?.startsWith("/api/named/");
    if (isNamed) res.setHeader("Access-Control-Allow-Origin", page);
    const type = req.url?.endsWith("/playback") ? "video/mp4" : "audio/mpeg";
    res.writeHead(200, { "Content-Type": type });
    res.write("part1-");
    if (stall) return;
    await delay(180);
    if (res.destroyed) return;
    res.write("part2-");
    await delay(180);
    if (!res.destroyed) res.end("part3");
  });
  for (const [target, type, reqHeaders] of mediaPaths) {
    const reply = await read(target, reqHeaders);
    assert.deepEqual([reply.status, reply.body, reply.headers["content-type"]], [200, "part1-part2-part3", type], target);
  }
  stall = true;
  await assert.rejects(() => read(mediaPaths[0][0], mediaPaths[0][2]), mediaPaths[0][0]);
  stall = false;

  // Study voice clip PUT uses @upload so slow phones are not cut by @ordinary,
  // while stalled senders are still cut by idleMs.
  const studyPath = prefix + "study/lessons/lesson-1234567890ab/attempts/attempt-1234567890/audio";
  const communityId = "0x" + "ab".repeat(32);
  let studyBody = "", heldFeeds = 0;
  const releaseFeeds = Promise.withResolvers<void>();
  f.setApplicationHandler(async (req, res) => {
    if (req.url === "/api/feed") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write(" ");
      heldFeeds++;
      const tick = setInterval(() => { if (!res.destroyed) res.write(" "); }, 80);
      await releaseFeeds.promise;
      clearInterval(tick);
      if (!res.destroyed) res.end("{}");
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", page);
    if (req.url === prefix + "profile/owner") {
      return void res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ communityId, accountId: first.accountId }));
    }
    assert.equal(req.url, studyPath);
    assert.equal(req.method, "PUT");
    assert.equal(req.headers["x-pirate-upload"], undefined);
    let body = "";
    try { for await (const chunk of req) body += chunk; } catch { return; }
    studyBody = body;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  const sendStudy = (uploadId: string | null, finish: boolean, signal = AbortSignal.timeout(4000)) =>
    new Promise<{ status: number; body: string; contentType: string | undefined }>((resolve, reject) => {
      const ip = "192.0.2.1";
      const req = request({
        hostname: "127.0.0.1", port: 443, ca, servername: "", agent: false, path: studyPath, method: "PUT",
        signal,
        checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer),
        headers: {
          Host: ip, Origin: page, Authorization: headers.Authorization,
          "Content-Type": "audio/webm", "X-Study-Account": "0x" + "a".repeat(40),
          "X-Study-Duration-Ms": "1500", "Content-Length": "12",
          ...(uploadId ? { "X-Pirate-Upload": uploadId + " 0 12" } : {}),
        },
      }, res => {
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.once("error", reject);
        res.once("end", () => {
          req.destroy();
          resolve({ status: res.statusCode!, body, contentType: res.headers["content-type"] });
        });
      });
      req.once("error", reject);
      req.write("aaaa");
      if (!finish) return;
      setTimeout(() => req.write("bbbb"), 180);
      setTimeout(() => req.end("cccc"), 360);
    });
  const uploaded = await sendStudy("11111111-1111-4111-8111-111111111111", true);
  assert.equal(uploaded.status, 200);
  assert.equal(studyBody, "aaaabbbbcccc");
  // Stall both clip places for this account; the relay must close before the
  // client timeout, and both places must be free again immediately afterwards.
  const stallSignal = AbortSignal.timeout(4000);
  const stallStart = performance.now();
  const stalled = await Promise.all([
    sendStudy("22222222-2222-4222-8222-222222222222", false, stallSignal).catch(() => ({ status: 0, body: "", contentType: undefined })),
    sendStudy("33333333-3333-4333-8333-333333333333", false, stallSignal).catch(() => ({ status: 0, body: "", contentType: undefined })),
  ]);
  const stallMs = performance.now() - stallStart;
  assert.equal(stallSignal.aborted, false,
    "client timeout fired before the relay closed the stalled clip: " + JSON.stringify({ stallMs: Math.round(stallMs), stalled }));
  assert.ok(stallMs < 3000, "relay took too long to cut stalled clip: " + Math.round(stallMs) + " ms");
  for (const cut of stalled) assert.ok([0, 409, 502, 503].includes(cut.status), "expected stall cut, got " + cut.status);
  const afterStall = await Promise.all([
    sendStudy("44444444-4444-4444-8444-444444444444", true),
    sendStudy("55555555-5555-4555-8555-555555555555", true),
  ]);
  assert.deepEqual(afterStall.map(r => r.status), [200, 200], "clip places stayed occupied after stall cut");

  // Older .eth pages send Study clips without the part header: fill the other
  // 22 of 24 per-address entrance places so a stalled clip must free both its
  // clip place and its entrance place at idleMs (900 ms, before idleMs * 2).
  const feeds = Array.from({ length: 22 }, () => read("/api/feed", { Origin: page }));
  for (let i = 0; i < 100 && heldFeeds < 22; i++) await delay(10);
  assert.equal(heldFeeds, 22, "expected 22 held feed requests to occupy entrance places");
  try {
    const plainSignal = AbortSignal.timeout(4000);
    const plainStart = performance.now();
    const plainStalled = await Promise.all([
      sendStudy(null, false, plainSignal),
      sendStudy(null, false, plainSignal),
    ]);
    const plainMs = performance.now() - plainStart;
    assert.equal(plainSignal.aborted, false, "client timeout fired on non-part stalled clip");
    assert.ok(plainMs < 1500, "non-part stalled clip waited past idleMs: " + Math.round(plainMs) + " ms");
    for (const cut of plainStalled) {
      assert.equal(cut.status, 409);
      assert.equal(cut.contentType, "application/json");
      assert.equal(JSON.parse(cut.body).error, "member_request_refused");
    }
    const afterPlain = await Promise.all([
      sendStudy(null, true),
      sendStudy(null, true),
    ]);
    const totalMs = performance.now() - plainStart;
    assert.deepEqual(afterPlain.map(r => r.status), [200, 200], "clip or entrance places stayed occupied after non-part stall");
    assert.ok(totalMs < 1750, "entrance places waited until idleMs * 2: " + Math.round(totalMs) + " ms");
  } finally {
    releaseFeeds.resolve();
  }
  for (const feed of await Promise.all(feeds)) assert.equal(feed.status, 200);
}
