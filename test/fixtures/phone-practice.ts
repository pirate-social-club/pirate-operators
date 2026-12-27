import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:https";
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
}
