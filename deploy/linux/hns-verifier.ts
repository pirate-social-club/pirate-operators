// Disabled registrar service. The caller owns the HTTPS listener and all
// destinations. This process has no enrollment store or registration signer.
import { createServer } from "node:https";
import { connect } from "node:tls";
import {
  authenticate, checkChallenge, lifetimeMs, remaining, requireValid, verifierKeys,
  verifyTag, type VerifierKeys,
} from "../../packages/community/hns-verifier-exchange.ts";
import { createRegistrarHnsReader } from "./hns-installation-reader.ts";

type Reader = Parameters<typeof createRegistrarHnsReader>[0];
type Options = VerifierKeys & {
  cert: Buffer;
  key: Buffer;
  site: Omit<Reader, "connectTls"> & Partial<Pick<Reader, "connectTls">>;
};

export function createHnsVerifier(options: Options) {
  const keys = verifierKeys(options);
  const origin = "https://" + options.site.hostname;
  const read = createRegistrarHnsReader({ connectTls: connect, ...options.site });
  // Retain only short-lived refusals of duplicate requests, never answers.
  const seen = new Map<string, number>();
  let active = 0;

  const server = createServer({
    cert: options.cert, key: options.key, minVersion: "TLSv1.3",
    handshakeTimeout: lifetimeMs, requestTimeout: lifetimeMs, headersTimeout: lifetimeMs,
    maxHeaderSize: 4096,
  }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("connection", "close");
    if (req.method !== "POST" || req.url !== "/check" || req.headers["content-type"] !== "application/json" ||
        req.headers["content-encoding"] !== undefined) {
      res.writeHead(400).end();
      return;
    }
    if (active >= 2) {
      res.writeHead(503).end();
      return;
    }
    active++;
    const stop = new AbortController();
    const cancel = () => { stop.abort(); res.destroy(); };
    res.once("close", () => stop.abort());
    let timer = setTimeout(cancel, lifetimeMs);
    let status = 403;
    try {
      const tag = req.headers["x-pirate-request"];
      requireValid(typeof tag === "string");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        requireValid(size <= 1024);
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      await verifyTag(keys.request, tag, body);
      const { url, issuedAt, id } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      checkChallenge(url, origin);
      requireValid(typeof id === "string" && /^[0-9a-f]{64}$/.test(id) &&
        body.equals(Buffer.from(JSON.stringify({ url, issuedAt, id }))));
      // The Worker started the clock. Network and authentication time count.
      const budget = remaining(issuedAt);
      clearTimeout(timer);
      timer = setTimeout(cancel, budget);
      const now = Date.now();
      for (const [key, until] of seen) if (until <= now) seen.delete(key);
      requireValid(!seen.has(id));
      status = 503;
      requireValid(seen.size < 1024);
      seen.set(id, issuedAt + lifetimeMs);
      const reply = await read(url, {
        method: "GET", cache: "no-store", redirect: "manual", signal: stop.signal,
        headers: { accept: "application/json" },
      });
      const bytes = new Uint8Array(await reply.arrayBuffer());
      const answer = await authenticate(keys.answer, bytes, tag);
      stop.signal.throwIfAborted();
      remaining(issuedAt);
      res.writeHead(200, { "content-type": "application/json", "x-pirate-answer": answer }).end(bytes);
    } catch {
      if (!res.destroyed && !res.headersSent) res.writeHead(status).end();
    } finally {
      clearTimeout(timer);
      active--;
    }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  return server;
}
