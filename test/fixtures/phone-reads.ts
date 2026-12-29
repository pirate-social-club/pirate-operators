import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { get, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:http2";
import { request } from "node:https";
import { checkServerIdentity, connect as tls } from "node:tls";
import type { ingressFixture } from "./linux-web2-installation.ts";

type Reply = { status: number; body: string; headers: IncomingHttpHeaders };
type Fields = Record<string, string | string[] | undefined>;
export type Read = (path?: string, fields?: Fields, method?: string, host?: string, sni?: string, localAddress?: string, body?: string) => Promise<Reply>;

const ip = "192.0.2.1", name = "upstream.test", origin = "https://page.example";
const post = "0x" + "ab".repeat(32), feed = "/api/feed", live = "/api/public/live/" + post;
const livePost = "/api/public/live-post/sample-live", livePayment = "/api/public/live-payment/" + "a".repeat(64);
const upstreamDate = "Tue, 29 Dec 2026 06:00:00 GMT";
const playlist = live + "/live.m3u8", segment = live + "/segment-1.m4s";
const video = "/api/media/01234567-89ab-cdef-0123-456789abcdef/playback";
const proof = "/.well-known/pirate-address.json?nonce=" + "cd".repeat(32);
const headers = { Origin: origin, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
const images = ["/api/public/community/avatar.jpg", "/api/public/community/cover.jpg", "/api/public/posts/" + post + "/artwork",
  "/api/public/authors/" + post + "/media/avatar/" + "1".repeat(64) + ".png",
  "/api/public/authors/" + post + "/media/cover/" + "2".repeat(64) + ".png"];

// Use ordinary HTTP clients and the same isolated listener as the issuer test.
// No refused request may reach even the application's public routes.
async function refusals(read: Read, ca: Buffer, namedCa: Buffer) {
  function refused(status: number, h: IncomingHttpHeaders, body: string) {
    assert([400, 403, 413, 414, 421, 431].includes(status), String(status));
    assert(!h.location && !h["set-cookie"]);
    assert(!body.includes(ip) && !body.includes("named page") && !body.includes("<html"));
  }
  const paths = ["/api%2Ffeed", "/api//feed", "/api/./feed", "/api/posts/../feed", "/_operator", "/"];
  for (const path of [...paths, "https://" + ip + feed]) {
    const reply = await read(path);
    refused(reply.status, reply.headers, reply.body);
    const clear = await new Promise<import("node:http").IncomingMessage>((resolve, reject) =>
      get({ host: "127.0.0.1", path, headers: { ...headers, Host: ip }, agent: false,
        signal: AbortSignal.timeout(3000) }, resolve).once("error", reject));
    let body = "";
    for await (const chunk of clear) body += chunk;
    refused(clear.statusCode!, clear.headers, body);
  }
  const cases: [string[], string?][] = [
    [["Host", ip]], [["Origin", origin]], [["Connection", "Upgrade", "Upgrade", "websocket"]],
    [["Content-Length", "1"], "x"], [["X-Fixture", "a".repeat(32768)]],
  ];
  for (const [extra, body] of cases) {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) =>
      request({ host: "127.0.0.1", path: feed, ca, servername: "", agent: false,
        checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer), signal: AbortSignal.timeout(3000),
        headers: ["Host", ip, "Origin", origin, ...extra] }, resolve).once("error", reject).end(body));
    let text = "";
    for await (const chunk of response) text += chunk;
    refused(response.statusCode!, response.headers, text);
  }
  for (const sni of ["", name]) {
    const client = connect("https://" + (sni || ip), { createConnection: () => tls({
      host: "127.0.0.1", port: 443, servername: sni, ca: sni ? namedCa : ca, ALPNProtocols: ["h2"],
      checkServerIdentity: (_, peer) => checkServerIdentity(sni || ip, peer),
    }) });
    try {
      await once(client, "connect");
      assert.equal(client.alpnProtocol, "h2");
      const requests: [string, string, Fields?, string?][] = sni ? [[feed, ip]] : [
        ...paths.map(path => [path, ip] as [string, string]), [feed, name], [feed, ip, { origin: [origin, origin] }],
        [feed, ip, { "content-length": "1" }, "x"], [feed, ip, { "x-fixture": "a".repeat(12000) }],
      ];
      for (const [path, host, fields, body] of requests) {
        const stream = client.request({ ":path": path, ":authority": host, origin, ...fields }, { endStream: !body });
        if (body) stream.end(body);
        const [response] = await once(stream, "response");
        let content = "";
        for await (const chunk of stream) content += chunk;
        refused(response[":status"], response, content);
      }
    } finally { client.destroy(); }
  }
}

export async function phoneReads(f: Awaited<ReturnType<typeof ingressFixture>>, read: Read, ca: Buffer, namedCa: Buffer) {
  const errors: unknown[] = [];
  let feedsOpened: { of20: number; of40: number; othersOf2: number } | undefined;
  const check = async (label: string, run: () => Promise<void>) => {
    try { await run(); } catch (error) { errors.push(error); console.error(label, error); }
  };
  const named = (path: string) => read(path, {}, "GET", name, name);
  let memberText = "a post", imageType = "image/jpeg";
  const finish = Promise.withResolvers<void>();
  let pending = 0;
  const held = Promise.withResolvers<void>();
  await check("member value", async () => {
    const literal = await read("/api/media/feed?video=leak");
    assert.equal(literal.status, 200);
    assert.equal(JSON.parse(literal.body), ip);
  });
  await check("phone protocols", async () => {
    assert.doesNotMatch(String((await read(feed)).headers["alt-svc"]), /h3/);
  });
  f.setApplicationHandler(async (req, res) => {
    const path = req.url!;
    if (path === "/") return void res.end("named page");
    if (path === "/api/media/feed?video=hold") {
      pending++;
      await held.promise;
    }
    if (path === segment) {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": "8" });
      res.write("abcd");
      await finish.promise;
      return void res.end("efgh");
    }
    if (path === playlist) return void res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" })
      .end(req.method === "HEAD" ? undefined : "#EXTM3U\nsegment-1.m4s\n");
    if (images.includes(path)) {
      if (imageType === "redirect") return void res.writeHead(302, { Location: "/" }).end();
      return void res.writeHead(200, { "Content-Type": imageType }).end("picture");
    }
    res.setHeader("Content-Type", "application/json");
    if (path === live || path === livePost || path === livePayment) {
      res.setHeader("Date", upstreamDate);
      if (path === live) return void res.writeHead(404).end('{"error":"live_broadcast_not_found"}');
      return void res.writeHead(200).end('{"ok":true}');
    }
    if (path === "/api/media/feed?video=large") return void res.end(JSON.stringify("x".repeat(1024 * 1024)));
    res.end(JSON.stringify({ posts: [{ text: memberText, link: "https://" + req.headers.host + "/song" }] }));
  });
  await check("same public bytes", async () => {
    for (const path of [feed, playlist, live]) {
      const original = await named(path), phone = await read(path);
      assert.equal(phone.status, original.status);
      assert.equal(phone.body, original.body);
      assert(!phone.body.includes(ip));
    }
    for (const path of [live, livePost, livePayment]) {
      const phone = await read(path);
      assert.equal(phone.headers.date, upstreamDate, path);
      const exposed = String(phone.headers["access-control-expose-headers"] ?? "")
        .split(",").map(s => s.trim().toLowerCase());
      assert(exposed.includes("date"), "Date missing from Access-Control-Expose-Headers on " + path);
    }
  });
  await check("member text", async () => {
    memberText = "I typed " + ip;
    const phone = await read(feed);
    assert.equal(phone.status, 200);
    assert.equal(phone.body, (await named(feed)).body);
    assert.equal(JSON.parse(phone.body).posts[0].text, memberText);
  });
  await check("playlist size", async () => {
    const full = await read(playlist), head = await read(playlist, headers, "HEAD");
    assert(full.body.length > 0);
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    const size = head.headers["content-length"];
    if (size !== undefined) assert.equal(Number(size), Buffer.byteLength(full.body));
  });
  await check("streamed range", async () => {
    try {
      const range = await read(segment, { ...headers, Range: "bytes=1-2" });
      assert.equal(range.status, 206);
      assert.equal(range.headers["content-range"], "bytes 1-2/8");
      assert.equal(range.body, "bc");
    } finally { finish.resolve(); }
    assert.equal((await read(segment, { ...headers, Range: "bytes=-2" })).body, "gh");
    assert.equal((await read(segment, { ...headers, Range: "bytes=8-" })).status, 416);
  });
  await check("picture reads", async () => {
    const image = { ...headers, "Sec-Fetch-Dest": "image" };
    for (const path of images) {
      for (imageType of path.endsWith(".png") ? ["image/png"] : path.endsWith("/artwork") ? ["image/jpeg", "image/png", "image/webp"] : ["image/jpeg"]) {
        const picture = await read(path, image);
        assert.equal(picture.status, 200);
        assert.equal(picture.headers["content-type"], imageType);
        assert.equal(picture.body, "picture");
      }
      for (imageType of ["image/svg+xml", "redirect"]) {
        const blocked = await read(path, image);
        assert.equal(blocked.status, 502);
        assert(!blocked.headers.location);
      }
      assert.equal((await read(path + "?any", image)).status, 403);
      assert.equal((await read(path, { ...image, Origin: "https://foreign.example" })).status, 403);
    }
    assert.equal((await read(feed, image)).status, 403);
  });
  await check("request boundaries", async () => {
    const before = f.requests();
    await refusals(read, ca, namedCa);
    assert.equal(f.requests(), before);
  });
  await check("ten clients", async () => {
    const reads: Promise<Reply>[] = [];
    const hold = (client: number) => {
      const readBack = read("/api/media/feed?video=hold", headers, "GET", ip, "", "127.0.0." + client);
      void readBack.catch(() => {});
      reads.push(readBack);
    };
    async function full() {
      for (let i = 0; pending < reads.length && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(pending, reads.length);
    }
    const busy = async (client: number) => {
      const reply = await read(feed, { ...headers, "X-Forwarded-For": "127.0.0.99" }, "GET", ip, "", "127.0.0." + client);
      assert.equal(reply.status, 503);
      assert.equal(reply.headers["retry-after"], "1");
      assert.equal(reply.headers["content-type"], "text/plain");
    };
    try {
      for (let i = 0; i < 24; i++) hold(2);
      await full();
      const fromSamePeer = busy(2);
      void fromSamePeer.catch(() => {});
      for (let i = 0; i < 26; i++) hold(3 + i % 9);
      await full();
      await Promise.all([fromSamePeer, busy(12)]);
      assert.equal((await named("/")).body, "named page");
      assert.equal((await read(proof)).status, 200);
    } finally { held.resolve(); }
    for (const response of await Promise.all(reads)) assert.equal(response.status, 200);
    assert.equal((await read(feed)).status, 200);
  });
  await check("large public representations", async () => {
    const large = await read("/api/media/feed?video=large");
    assert.equal(large.status, 200);
    assert.equal(JSON.parse(large.body).length, 1024 * 1024);
    const song = "/api/public/posts/" + post;
    const longPlaylist = live + "/master.m3u8";
    const lyrics = "\u0001".repeat(32768);
    const bodies = new Map([
      [song, JSON.stringify({ lyricsText: lyrics, artist: "a".repeat(200) })],
      [feed, JSON.stringify({ posts: Array.from({ length: 40 }, () => ({ lyricsText: "x".repeat(32768) })) })],
      [longPlaylist, "#EXTM3U\n" + "#EXTINF:2,\nsegment-1.m4s\n".repeat(30000)],
    ]);
    f.setApplicationHandler((req, res) => {
      res.setHeader("Content-Type", req.url === longPlaylist ? "application/vnd.apple.mpegurl" : "application/json");
      res.end(bodies.get(req.url!));
    });
    for (const [path, body] of bodies) {
      const result = await read(path);
      assert.equal(result.status, 200);
      assert(result.body === body);
      assert.equal(result.headers["cache-control"], "no-store");
    }
  });

  await check("one shared address loads each cover even during video playback", async () => {
    const ready = Promise.withResolvers<void>(), stop = Promise.withResolvers<void>();
    let active = 0, peak = 0;
    f.setApplicationHandler(async (req, res) => {
      if (req.url === video) {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.write("playing");
        ready.resolve();
        await stop.promise;
        return void res.end("done");
      }
      active++;
      peak = Math.max(peak, active);
      await delay(15);
      active--;
      res.writeHead(200, { "Content-Type": req.url === feed ? "application/json" : "image/jpeg" });
      res.end(req.url === feed ? "{}" : req.url);
    });
    async function page(number: number) {
      const paths = [feed, ...Array.from({ length: 30 }, (_, i) =>
        "/api/public/posts/0x" + (number * 30 + i + 1).toString(16).padStart(64, "0") + "/artwork")];
      const replies = await Promise.all(paths.map(path => read(path, headers, "GET", ip, "", "127.0.0.2")));
      for (const [i, reply] of replies.entries()) {
        assert.equal(reply.status, 200, paths[i]);
        assert.equal(reply.body, i === 0 ? "{}" : paths[i]);
      }
    }
    await page(0);
    const playing = read(video, headers, "GET", ip, "", "127.0.0.2");
    try {
      await Promise.race([ready.promise, playing.then(() => assert.fail("video did not stay open"))]);
      await Promise.all([page(1), page(2), page(3)]);
    } finally { stop.resolve(); }
    assert.equal((await playing).body, "playingdone");
    assert(peak > 1 && peak <= 24);
  });

  // A mobile network or a household shares one address. The full capabilities take
  // 2.2 to 2.7 s on the real site. The other answers here take 50 ms, an assumption.
  await check("twenty phones behind one address open the feed at once, and leave room for others", async () => {
    let videos = 0;
    const stop = Promise.withResolvers<void>();
    f.setApplicationHandler(async (req, res) => {
      if (req.url === video) {
        videos++;
        res.writeHead(200, { "Content-Type": "video/mp4" }).write("playing");
        await stop.promise;
        return void res.end();
      }
      const slow = req.url!.startsWith("/api/capabilities") && !req.url!.endsWith("/opening");
      await delay(slow ? 2200 + Math.random() * 500 : 50);
      res.writeHead(200, { "Content-Type": req.url!.endsWith("/artwork") ? "image/jpeg" : "application/json" }).end("{}");
    });
    const opened = async (phones: number, address: string) => {
      const open = async (path: string) => (await read(path, headers, "GET", ip, "", address)).status === 200;
      const phone = async (number: number) => {
        const covers = Array.from({ length: 6 }, (_, i) =>
          "/api/public/posts/0x" + (number * 6 + i + 1).toString(16).padStart(64, "0") + "/artwork");
        for (const step of [[proof],
          ["/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening", "/api/media/feed"],
          ["/api/capabilities", ...covers]])
          if (!(await Promise.all(step.map(open))).every(Boolean)) return false;
        return true;
      };
      const all = await Promise.all(Array.from({ length: phones }, (_, i) => phone(i).catch(() => false)));
      return all.filter(Boolean).length;
    };
    const together = await opened(20, "127.0.0.2");
    // Far more than one address may have, beside two phones on another one.
    const [crowd, others] = await Promise.all([opened(40, "127.0.0.2"), delay(500).then(() => opened(2, "127.0.0.3"))]);
    feedsOpened = { of20: together, of40: crowd, othersOf2: others };
    assert.equal(together, 20);
    assert.equal(others, 2);

    // A video keeps its place while it plays.
    const play = (address: string) => read(video, headers, "GET", ip, "", address);
    const playing = Array.from({ length: 24 }, () => play("127.0.0.2"));
    try {
      for (let i = 0; videos < 24 && i < 200; i++) await delay(10);
      assert.equal(videos, 24);
      const refused = play("127.0.0.2");
      playing.push(play("127.0.0.3"));
      assert.equal((await refused).status, 503);
      assert.equal(videos, 25);
    } finally { stop.resolve(); }
    for (const reply of await Promise.all(playing)) assert.equal(reply.status, 200);
  });

  await check("media validators stay with their own cache rules", async () => {
    const media = new Map([
      [images[0], "image/jpeg"], [images[2], "image/webp"], [video, "video/mp4"],
      ["/api/public/posts/" + post + "/audio", "audio/mpeg"], [segment, "video/mp4"],
    ]);
    const etag = '"same"';
    f.setApplicationHandler((req, res) => {
      const type = media.get(req.url!);
      res.setHeader("Cache-Control", req.url === segment ? "public, max-age=60" : "private, no-cache");
      res.setHeader("ETag", etag);
      res.setHeader("Set-Cookie", "fixture=1");
      if (type && req.headers["if-none-match"] === etag) return void res.writeHead(304).end();
      res.writeHead(req.url === live ? 410 : 200, {
        "Content-Type": type ?? (req.url === playlist ? "application/vnd.apple.mpegurl" : "application/json"),
      }).end(type ? "bytes" : req.url === playlist ? "#EXTM3U\n" : "{}");
    });
    for (const path of media.keys()) {
      const got = await read(path), same = await read(path, { ...headers, "If-None-Match": etag });
      assert.equal(got.status, 200);
      assert.equal(same.status, 304);
      assert.equal(same.body, "");
      for (const result of [got, same]) {
        assert.equal(result.headers.etag, etag);
        assert.equal(result.headers["cache-control"], path === segment ? "public, max-age=60" : "private, no-cache");
        assert.equal(result.headers["access-control-allow-origin"], origin);
        assert(!result.headers["set-cookie"]);
      }
      const preflight = await read(path, { ...headers, "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "if-none-match" }, "OPTIONS");
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers["access-control-allow-headers"]!, /if-none-match/i);
    }
    for (const path of [feed, playlist, live, proof]) {
      const result = await read(path);
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(result.headers.etag, undefined);
    }
  });
  if (errors.length) throw new AggregateError(errors, "phone read contract");
  return feedsOpened;
}

// Start each comparison on a fresh proxy before it has contacted the application.
// Count upstream TLS handshakes even if Node refuses a header before dispatch.
export async function namedTransfer(f: Awaited<ReturnType<typeof ingressFixture>>, namedCa: Buffer, read: Read) {
  const fields = (headers: IncomingHttpHeaders) => {
    const { date, "alt-svc": protocols, ...rest } = headers;
    return rest;
  };
  f.setApplicationHandler((_req, res) => { res.end("named page"); });
  const probe = async (kib: number) => {
    const before = f.handshakes(), calls = f.requests();
    const reply = await read("/", { Forwarded: "z".repeat(kib * 1024) }, "GET", name, name);
    return { status: reply.status, body: reply.body, headers: fields(reply.headers),
      connections: f.handshakes() - before, calls: f.requests() - calls };
  };
  const large = await probe(32), small = await probe(12);
  assert.equal(small.status, 200);
  assert.equal(small.body, "named page");
  assert.equal(small.calls, 1);
  assert(large.connections + small.connections > 0);

  // Both pauses exceed the 150 ms write deadline on the phone route.
  f.setApplicationHandler(async (req, res) => {
    assert.equal(req.headers.host, name);
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write(body);
    await delay(350);
    res.end(" reply");
  });
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", servername: name, path: "/upload", method: "POST", ca: namedCa,
      headers: { Host: name, "Content-Length": "6" },
      signal: AbortSignal.timeout(4000), agent: false }, resolve).once("error", reject);
    req.write("up");
    setTimeout(() => req.end("load"), 350);
  });
  assert.equal(response.statusCode, 200);
  let body = "";
  for await (const chunk of response) body += chunk;
  assert.equal(body, "upload reply");
  return { large, small, transfer: { status: response.statusCode, body, headers: fields(response.headers) } };
}
