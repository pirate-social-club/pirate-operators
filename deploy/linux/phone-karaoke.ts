import type { Server, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { request } from "node:https";
import { createHash } from "node:crypto";
import type { TLSSocket } from "node:tls";
import type { applicationPools } from "./phone-entrance.ts";
import type { PublicIngress } from "./public-ingress.ts";

// The one-use opening is checked by the application. No browser cookies,
// extension negotiation, subprotocols or arbitrary upstream headers cross.
export function karaokeUpgrades(server: Server, p: PublicIngress, pools: Awaited<ReturnType<typeof applicationPools>>) {
  const peers = new Map<string, number>();
  let active = 0;
  async function upgrade(req: IncomingMessage, downstream: Duplex, head: Buffer) {
    const h = req.headers, path = req.url!, peer = h["x-phone-peer"], key = h["sec-websocket-key"];
    const reject = (status: number) => downstream.end("HTTP/1.1 " + status + " Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    if (req.method !== "GET" || !/^\/attempt\?ticketId=0x[a-f0-9]{64}&proof=[a-f0-9]{64}$/.test(path) ||
      head.length || !h.origin || !p.phone!.origins.includes(h.origin) || typeof peer !== "string" || !peer ||
      h.upgrade?.toLowerCase() !== "websocket" || h["sec-websocket-version"] !== "13" ||
      !key || !/^[a-zA-Z0-9+/]{22}==$/.test(key) ||
      ["cookie","authorization","proxy-authorization","transfer-encoding","sec-websocket-protocol"].some(k => k in h) ||
      Number(h["content-length"] ?? 0) !== 0) return reject(403);
    if (active >= 50 || (peers.get(peer) ?? 0) >= 24) return reject(429);
    active++;
    peers.set(peer, (peers.get(peer) ?? 0) + 1);
    const abort = new AbortController();
    downstream.once("close", () => {
      active--;
      const left = peers.get(peer)! - 1;
      if (left) peers.set(peer, left);
      else peers.delete(peer);
      abort.abort();
    });
    const pool = await pools.get();
    if (downstream.destroyed) return;
    if (!pool || pool.signal.aborted) return reject(503);
    const signal = AbortSignal.any([pool.signal, abort.signal]);
    const client = request(p.upstream, {
      path, agent: pool.agent, signal,
      headers: { Host: new URL(p.origin).host, Origin: h.origin, "X-Pirate-Setup-Peer": "external",
        Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
    });
    const timer = setTimeout(() => client.destroy(), 20000);
    client.once("close", () => clearTimeout(timer));
    client.once("error", () => {
      if (!signal.aborted && (client.socket as TLSSocket | null)?.authorizationError) pool.invalidate();
      downstream.destroy();
    });
    client.once("response", reply => {
      reply.destroy();
      reject(reply.statusCode === 503 ? 503 : 403);
    });
    client.once("upgrade", (reply, upstream, bytes) => {
      clearTimeout(timer);
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      if (signal.aborted || reply.statusCode !== 101 || reply.headers.upgrade?.toLowerCase() !== "websocket" ||
          reply.headers["sec-websocket-accept"] !== accept || reply.headers["sec-websocket-extensions"]) {
        upstream.destroy();
        return void reject(502);
      }
      // The short HTTP deadline ends at upgrade. The pinned generation,
      // either peer disconnecting, or a silent scoring peer ends the stream.
      const stop = () => { upstream.destroy(); downstream.destroy(); };
      signal.addEventListener("abort", stop, { once: true });
      upstream.on("error", stop).once("close", stop);
      upstream.setTimeout(90000, stop);
      downstream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
      if (bytes.length) downstream.write(bytes);
      downstream.pipe(upstream).pipe(downstream);
    });
    client.end();
  }
  server.on("upgrade", (req, stream, head) => {
    stream.on("error", () => stream.destroy());
    void upgrade(req, stream, head).catch(() => stream.destroy());
  });
}
