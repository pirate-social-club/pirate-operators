import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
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
