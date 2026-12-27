import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { request } from "node:https";
import { once } from "node:events";
import { openRegularNoSymlinkFile } from "./hns-redirect-entrance.ts";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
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
  @proxyAuth header Proxy-Authorization *
  route {
    respond @wrong 421
    respond @waiting 503
    respond @proxyAuth 403
    reverse_proxy unix//proc/self/fd/8/phone.sock {
      header_up Host ${ipv4}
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

async function bounded(response: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    assert(size <= 16 * 1024 ** 2);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// Live storage returns complete objects. Song and video handlers already
// implement ranges and stream their own 206 responses.
function sendRange(res: ServerResponse, body: Buffer, range: string) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, body.length - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(body.length - 1, Number(match[2])) : body.length - 1;
  if (!match || !Number.isSafeInteger(start) || start > end) {
    res.setHeader("Content-Range", "bytes */" + body.length);
    return refuse(res, 416);
  }
  res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + body.length);
  res.writeHead(206, { "Content-Length": end - start + 1 });
  res.end(body.subarray(start, end + 1));
}

async function forward(p: PublicIngress, ca: Buffer, req: IncomingMessage, res: ServerResponse,
  path: string, kind: string) {
  const binary = kind === "image" || kind === "segment" || kind === "audio" || kind === "video";
  const range = binary && kind !== "image" && req.headers.range;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const upstream = request(p.upstream, {
    ca, servername: p.upstreamServerName, path, method: req.method, agent: false,
    signal: controller.signal, timeout: 30000,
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
  const [reply] = await pending as [IncomingMessage];
  try {
    const status = reply.statusCode!, h = reply.headers;
    if (status >= 400) {
      if (status === 416 && h["content-range"] && /^bytes \*\/\d+$/.test(h["content-range"]))
        res.setHeader("Content-Range", h["content-range"]);
      return refuse(res, status);
    }
    assert(!h.location && !h["content-encoding"] && (status === 200 || status === 206 && range));
    const type = h["content-type"]?.split(";")[0].trim().toLowerCase();
    assert(type && (kind === "json" ? type === "application/json" :
      kind === "playlist" ? type === "application/vnd.apple.mpegurl" :
      kind === "image" ? (type === "image/jpeg" || path.endsWith("/artwork") && ["image/png", "image/webp"].includes(type)) :
      kind === "audio" ? /^audio\/[a-z0-9.+-]+$/.test(type) : type === "video/mp4"));
    const ip = p.phone!.ipv4;
    if (!binary) {
      const body = await bounded(reply);
      const text = body.toString("utf8");
      assert(!text.includes(ip));
      if (kind === "json") assert(!JSON.stringify(JSON.parse(text)).includes(ip));
      res.writeHead(status, { "Content-Type": type, "Content-Length": body.length });
      return void res.end(body);
    }
    res.setHeader("Content-Type", type);
    if (kind !== "image") res.setHeader("Accept-Ranges", "bytes");
    if (h.etag && !h.etag.includes(ip)) res.setHeader("ETag", h.etag);
    if (status === 206) {
      assert(h["content-range"] && /^bytes \d+-\d+\/\d+$/.test(h["content-range"]));
      res.setHeader("Content-Range", h["content-range"]);
    }
    if (status === 200 && range && kind === "segment" && req.method === "GET" &&
        (!req.headers["if-range"] || req.headers["if-range"] === h.etag))
      return sendRange(res, await bounded(reply), range);
    if (h["content-length"]) res.setHeader("Content-Length", h["content-length"]);
    res.writeHead(status);
    await pipeline(reply, res);
  } finally { reply.destroy(); }
}

async function serve(p: PublicIngress, ca: Buffer, communityId: string, req: IncomingMessage, res: ServerResponse) {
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
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, ETag");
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
export async function openPhoneEntrance(p: PublicIngress, fd: number, lease: OperationLease, communityId: string) {
  assert(p.tls.kind === "hns-primary" && p.phone);
  const file = await openRegularNoSymlinkFile(p.upstreamCaFile, 2 ** 20, "ingress_upstream_trust_changed");
  const ca = await file.readFile().finally(() => file.close());
  assert.equal(hash(ca), p.upstreamCaSha256);
  const watch = certificateWatch(p.phone.ipv4, lease);
  const server = createServer((req, res) => {
    watch.served();
    void serve(p, ca, communityId, req, res).catch(() => {
      if (!res.headersSent) refuse(res, 502);
      else res.destroy();
    });
  });
  await once(server.listen("/proc/self/fd/" + fd + "/phone.sock"), "listening");
  return {
    observe: watch.observe,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      await watch.flush();
    },
  };
}
