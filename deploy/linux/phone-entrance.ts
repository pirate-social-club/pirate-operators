import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { request } from "node:https";
import { once } from "node:events";
import { openRegularNoSymlinkFile } from "./hns-redirect-entrance.ts";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import { phoneActions, type ActionTimes } from "./phone-actions.ts";
import { phoneRead } from "../../packages/community/member-reads.ts";
import { hash, type OperationLease } from "./backend-state.ts";
import { addressAnswer, type PhoneAddress } from "./phone-address.ts";
import type { PublicIngress } from "./public-ingress.ts";

// The IP and the name share one socket. TLS clients omit SNI for an IP.
// Each HTTP route checks its own pair before any request can leave Caddy.
export function phoneSite({ ipv4 }: PhoneAddress) {
  return `https://${ipv4} {
  tls {
    renewal_window_ratio 0.5
    issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      profile shortlived
      disable_tlsalpn_challenge
    }
  }
  @wrong expression \`{http.request.tls.server_name} != "" || !({http.request.hostport} in ["${ipv4}", "${ipv4}:443"])\`
  @waiting expression \`!file({'root': '/proc/self/fd/8', 'try_files': ['ready']})\`
  @upload {
    method PUT
    path /api/named/actions/uploads/*/audio /api/named/actions/uploads/*/artwork /api/named/actions/uploads/*/stems/* /api/named/actions/media/*/upload
  }
  @proxyAuth header Proxy-Authorization *
  @upgrade header Upgrade *
  @wrongTarget expression \`!{http.request.orig_uri}.startsWith("/") || {http.request.orig_uri} != {http.request.uri}\`
  route {
    respond @wrong 421
    respond @waiting 503
    respond @proxyAuth 403
    respond @upgrade 403
    respond @wrongTarget 403
    header @upload {
      match status 4xx 5xx
      Connection close
    }
    reverse_proxy @upload unix//proc/self/fd/8/upload.sock {
      header_up Host ${ipv4}
      header_up X-Phone-Peer {http.request.remote.host}
      transport http {
        compression off
      }
    }
    reverse_proxy unix//proc/self/fd/8/phone.sock {
      header_up Host ${ipv4}
      header_up X-Phone-Peer {http.request.remote.host}
      transport http {
        compression off
      }
    }
  }
}
https://:443 {
  respond 421
}
`;
}

// Caddy logs issuance failures asynchronously, including after a good start.
// Keep only the transition and its fixed reason in the owner's boot records.
function certificateWatch(ip: string, lease: OperationLease) {
  let last = "", saved = Promise.resolve();
  function record(state: "failed" | "ready") {
    if (state === last) return;
    last = state;
    saved = saved.then(async () => {
      await lease.record("phone-certificate-" + state, state === "failed" ? { reason: "phone_certificate_failed" } : {});
    }).catch(() => { console.error("phone_certificate_status_unavailable"); });
  }
  return {
    observe(stream: NodeJS.ReadableStream) {
      const lines = createInterface({ input: stream });
      lines.on("line", line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.identifier !== ip || !["tls.obtain", "tls.renew"].includes(event.logger)) return;
        if (event.level === "error") record("failed");
        if (/certificate (obtained|renewed) successfully/.test(event.msg)) record("ready");
      });
    },
    // A cached leaf can serve requests after restart without another order.
    served() { if (!last) record("ready"); },
    flush: () => saved,
  };
}

const refuse = (response: ServerResponse, status: number) => {
  response.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
  response.end("Unavailable");
};

// Admission is local to one listener. Only the socket peer supplied by Caddy
// counts. The proof has its own allowance even while every reader is busy.
function allowance(perPeer: number, total: number) {
  const peers = new Map<string, number>();
  let active = 0;
  return (peer: string, res: ServerResponse) => {
    const count = peers.get(peer) ?? 0;
    if (count >= perPeer || active >= total) {
      res.setHeader("Retry-After", "1");
      refuse(res, 503);
      return false;
    }
    active++;
    peers.set(peer, count + 1);
    res.once("close", () => {
      active--;
      const left = peers.get(peer)! - 1;
      if (left) peers.set(peer, left);
      else peers.delete(peer);
    });
    return true;
  };
}

function readLimits() {
  return { public: allowance(6, 50), proof: allowance(2, 10) };
}

async function bounded(response: IncomingMessage, limit: number) {
  assert(Number(response.headers["content-length"] ?? 0) <= limit);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    assert(size <= limit);
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

// The app serves complete Live objects. Forward only the selected portion,
// respecting downstream backpressure and closing the source at its last byte.
async function sendRange(res: ServerResponse, source: IncomingMessage, range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || !Number.isSafeInteger(start) || start > end) {
    res.setHeader("Content-Range", "bytes */" + size);
    return refuse(res, 416);
  }
  res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
  res.writeHead(206, { "Content-Length": end - start + 1 });
  async function* slice() {
    let offset = 0;
    for await (const chunk of source) {
      if (offset + chunk.length > start)
        yield chunk.subarray(Math.max(0, start - offset), end + 1 - offset);
      offset += chunk.length;
      if (offset > end) return;
    }
    throw Error("phone_short_segment");
  }
  await pipeline(slice(), res);
}

async function forward(p: PublicIngress, ca: Buffer, req: IncomingMessage, res: ServerResponse,
  path: string, kind: string) {
  const binary = kind === "image" || kind === "segment" || kind === "audio" || kind === "video";
  const range = binary && kind !== "image" && req.headers.range;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  async function open() {
    const upstream = request(p.upstream, {
      ca, servername: p.upstreamServerName, path, method: req.method, agent: false,
      signal: controller.signal, timeout: 20000,
      headers: {
        Host: new URL(p.origin).host, "X-Pirate-Setup-Peer": "external", "Accept-Encoding": "identity",
        ...(range && { Range: range }),
        ...(range && req.headers["if-range"] && { "If-Range": req.headers["if-range"] }),
      },
    });
    upstream.once("timeout", () => upstream.destroy(Error("phone_read_timeout")));
    const pending = once(upstream, "response");
    upstream.on("error", () => {}); // A downstream disconnect can also abort after headers.
    upstream.end();
    const [response] = await pending as [IncomingMessage];
    return response;
  }
  let reply = await open();
  try {
    const status = reply.statusCode!, h = reply.headers;
    const type = h["content-type"]?.split(";")[0].trim().toLowerCase();
    if (status >= 400 && type !== "application/json") {
      if (status === 416 && h["content-range"] && /^bytes \*\/\d+$/.test(h["content-range"]))
        res.setHeader("Content-Range", h["content-range"]);
      return refuse(res, status);
    }
    assert(!h.location && !h["content-encoding"] && (status === 200 || status >= 400 || status === 206 && range));
    assert(type && (kind === "json" || status >= 400 ? type === "application/json" :
      kind === "playlist" ? type === "application/vnd.apple.mpegurl" :
      kind === "image" ? (type === "image/jpeg" || path.endsWith("/artwork") && ["image/png", "image/webp"].includes(type)) :
      kind === "audio" ? /^audio\/[a-z0-9.+-]+$/.test(type) : type === "video/mp4"));
    if (req.method === "HEAD" && (!binary || status >= 400)) {
      if (Number(h["content-length"]) > 0) res.setHeader("Content-Length", h["content-length"]!);
      res.writeHead(status, { "Content-Type": type });
      return void res.end();
    }
    if (!binary || status >= 400) {
      const body = await bounded(reply, type === "application/json" ? 1024 * 1024 : 512 * 1024);
      res.writeHead(status, { "Content-Type": type, "Content-Length": body.length });
      return void res.end(body);
    }
    res.setHeader("Content-Type", type);
    if (kind !== "image") res.setHeader("Accept-Ranges", "bytes");
    if (h.etag) res.setHeader("ETag", h.etag);
    if (status === 206) {
      assert(h["content-range"] && /^bytes \d+-\d+\/\d+$/.test(h["content-range"]));
      res.setHeader("Content-Range", h["content-range"]);
    }
    if (status === 200 && range && kind === "segment" && req.method === "GET" &&
        (!req.headers["if-range"] || req.headers["if-range"] === h.etag)) {
      let size = Number(h["content-length"]);
      if (h["content-length"] === undefined) {
        // A chunked response gives no length for suffix ranges or Content-Range.
        // Count without retaining chunks, then reopen this same public object.
        size = 0;
        for await (const chunk of reply) size += chunk.length;
        reply = await open();
        assert(reply.statusCode === 200 && reply.headers.etag === h.etag && !reply.headers.location &&
          !reply.headers["content-encoding"] && reply.headers["content-type"] === h["content-type"]);
      }
      assert(Number.isSafeInteger(size) && size >= 0);
      await sendRange(res, reply, range, size);
      return;
    }
    if (h["content-length"]) res.setHeader("Content-Length", h["content-length"]);
    res.writeHead(status);
    await pipeline(reply, res);
  } finally { reply.destroy(); }
}

async function serve(p: PublicIngress, ca: Buffer, communityId: string, limits: ReturnType<typeof readLimits>,
  req: IncomingMessage, res: ServerResponse) {
  const phone = p.phone!, path = req.url!, kind = phoneRead(path), h = req.headers;
  const proof = kind === "proof";
  const origin = h.origin;
  if (!kind || !origin || !phone.origins.includes(origin) ||
      (h["sec-fetch-mode"] !== undefined && h["sec-fetch-mode"] !== "cors") ||
      (h["sec-fetch-dest"] !== undefined && !["empty", "audio", "video"].includes(String(h["sec-fetch-dest"])) &&
        !(kind === "image" && h["sec-fetch-dest"] === "image")))
    return refuse(res, 403);
  if (h.cookie !== undefined || h.authorization !== undefined || h["proxy-authorization"] !== undefined ||
      h["transfer-encoding"] || Number(h["content-length"] ?? 0) !== 0)
    return refuse(res, proof ? 400 : 403);
  const method = req.method === "OPTIONS" ? h["access-control-request-method"] : req.method;
  if (method !== "GET" && !(method === "HEAD" && kind !== "json" && !proof)) return refuse(res, proof ? 400 : 403);
  if (req.method === "OPTIONS" && h["access-control-request-headers"]?.split(",").some(
    field => !/^(accept|range|if-range)$/i.test(field.trim()))) return refuse(res, 403);
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, ETag, Retry-After");
  const peer = h["x-phone-peer"];
  if (typeof peer !== "string" || !peer) return refuse(res, 403);
  if (!(proof ? limits.proof : limits.public)(peer, res)) return;
  if (proof) {
    const nonce = /^\?nonce=([0-9a-f]{64})$/.exec(path.slice(path.indexOf("?")))?.[1];
    if (!nonce || req.method !== "GET") return refuse(res, 400);
    const answer = await addressAnswer(p.dataDirectory, phone, communityId, nonce).catch(() => null);
    if (!answer) return refuse(res, 503);
    res.writeHead(200, { "Content-Type": "application/json" });
    return void res.end(JSON.stringify(answer));
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Methods": method, "Access-Control-Allow-Headers": "Accept, Range, If-Range" });
    return void res.end();
  }
  await forward(p, ca, req, res, path, kind);
}

/** The supervisor already holds this launch's private directory. Only the
 * child inherits it as fd 8. No additional network port or persistent socket. */
export async function openPhoneEntrance(p: PublicIngress, fd: number, lease: OperationLease, communityId: string, times?: ActionTimes) {
  assert(p.tls.kind === "hns-primary" && p.phone);
  const file = await openRegularNoSymlinkFile(p.upstreamCaFile, 2 ** 20, "ingress_upstream_trust_changed");
  const ca = await file.readFile().finally(() => file.close());
  assert.equal(hash(ca), p.upstreamCaSha256);
  const watch = certificateWatch(p.phone.ipv4, lease);
  const limits = readLimits();
  const actions = phoneActions(p, ca, communityId, times);
  const listen = (upload: boolean) => createServer({
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: upload ? 0 : 10000,
  }, (req, res) => {
    watch.served();
    res.setTimeout(25000, () => res.destroy());
    const named = upload || req.url?.startsWith("/api/named/");
    if (named && !limits.public(String(req.headers["x-phone-peer"]), res)) return;
    void (named ? actions.serve(req, res, upload) : serve(p, ca, communityId, limits, req, res)).catch(() => {
      if (!res.headersSent) refuse(res, 502);
      else res.destroy();
    });
  });
  const servers = [listen(false), listen(true)];
  await Promise.all(servers.map((server, i) => once(server.listen(
    "/proc/self/fd/" + fd + (i ? "/upload.sock" : "/phone.sock")), "listening")));
  return {
    observe: watch.observe,
    async close() {
      actions.close();
      await Promise.all(servers.map(async server => {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }));
      await watch.flush();
    },
  };
}
