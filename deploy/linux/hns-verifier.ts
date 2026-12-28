// Disabled registrar service. The caller owns the HTTPS listener and all
// destinations. This process has no enrollment store or registration signer.
import { createServer } from "node:https";
import { connect } from "node:tls";
import {
  authenticate, checkChallenge, lifetimeMs, observationLimit, observedPeer, requireValid, verifierKeys, verifierWindow,
  verifyTag, type VerifierKeys,
} from "../../packages/community/hns-verifier-exchange.ts";
import { createRegistrarHnsReader, ObservationFailure } from "./hns-installation-reader.ts";

type Reader = Parameters<typeof createRegistrarHnsReader>[0];
type Options = VerifierKeys & {
  service?: { clientCa: string; machine: { active: number } };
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
  const authTimeoutMs = 2000;
  let authenticating = 0;
  let active = 0;

  const machine = options.service?.machine ?? { active: 0 };
  const server = createServer({
    ...(options.service ? { ca: options.service.clientCa, requestCert: true, rejectUnauthorized: true } : {}),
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
    if (authenticating >= 4) {
      res.writeHead(503, { "x-pirate-verifier": "hns_verifier_busy" }).end();
      return;
    }
    const receivedAt = Date.now();
    authenticating++;
    let checking = false;
    const stop = new AbortController();
    const cancel = () => { stop.abort(); res.destroy(); };
    res.once("close", () => stop.abort());
    let timer = setTimeout(cancel, authTimeoutMs);
    let status = 403;
    try {
      const tag = req.headers["x-pirate-request"];
      requireValid(typeof tag === "string" && /^[0-9a-f]{64}$/.test(tag));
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
      stop.signal.throwIfAborted();
      const now = Date.now();
      requireValid(now - receivedAt < authTimeoutMs);
      const { deadline, rememberUntil } = verifierWindow(issuedAt, receivedAt);
      requireValid(now >= receivedAt && now < deadline);
      for (const [key, until] of seen) if (until <= now) seen.delete(key);
      requireValid(!seen.has(id));
      status = 503;
      if (active >= 2 || machine.active >= 3 || seen.size >= 1024) {
        res.writeHead(503, { "x-pirate-verifier": "hns_verifier_busy" }).end();
        return;
      }
      // Transfer the slot only after all checks, without yielding.
      authenticating--;
      checking = true;
      active++;
      machine.active++;
      seen.set(id, rememberUntil);
      clearTimeout(timer);
      timer = setTimeout(cancel, deadline - now);
      const reply = await read(url, {
        method: "GET", cache: "no-store", redirect: "manual", signal: stop.signal,
        headers: { accept: "application/json" },
      });
      const observed = observedPeer(reply);
      requireValid(observed);
      const metadata = Buffer.from(JSON.stringify({ observed }) + "\n");
      requireValid(metadata.length <= observationLimit);
      const bytes = Buffer.concat([metadata, Buffer.from(await reply.arrayBuffer())]);
      const answer = await authenticate(keys.answer, bytes, tag);
      stop.signal.throwIfAborted();
      const finishedAt = Date.now();
      requireValid(finishedAt >= now && finishedAt < deadline);
      res.writeHead(200, { "content-type": "application/json", "x-pirate-answer": answer }).end(bytes);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) {
        if (status === 503) res.setHeader("x-pirate-verifier",
          error instanceof ObservationFailure ? error.reason : "hns_verifier_unavailable");
        res.writeHead(status).end();
      }
    } finally {
      clearTimeout(timer);
      if (checking) {
        active--;
        machine.active--;
      } else authenticating--;
    }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  return server;
}
