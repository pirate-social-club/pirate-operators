/** Runnable private Node verifier server for one stage, mounted behind the
 * private Cloudflare VPC Service Binding (INSTALLATION_VERIFIER).
 * Preserves full Node TLS 1.3 peer leaf X.509 certificate verification,
 * remoteAddress pinning, public IPv4 validation, and HMAC request/answer
 * authentication because Cloudflare workerd does not implement
 * TLSSocket.getPeerX509Certificate(). Never expose this server publicly. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { MAX_REQUEST_BYTES } from "./safety.ts";
import {
  createInstallationVerifierHandler,
  type VerifierWorkerEnv,
  type VerifierWorkerOverrides,
} from "./worker.ts";

export interface NodeVerifierServerOptions {
  env: VerifierWorkerEnv;
  overrides?: VerifierWorkerOverrides;
  host?: string;
  port?: number;
  requestTimeoutMs?: number;
}

export interface NodeVerifierServer {
  readonly server: Server;
  readonly endpoint: string;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  handle(request: Request): Promise<Response>;
}

async function readBoundedNodeBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new Error("request_body_too_large");
    chunks.push(buf);
  }
  const combined = Buffer.concat(chunks, total);
  const out = new Uint8Array(new ArrayBuffer(combined.byteLength));
  out.set(combined);
  return out;
}

export function createNodeVerifierServer(options: NodeVerifierServerOptions): NodeVerifierServer {
  const handler = createInstallationVerifierHandler(options.env, options.overrides);
  const canonicalUrl = new URL(handler.endpoint);
  const expectedPath = canonicalUrl.pathname;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;

  async function handle(request: Request): Promise<Response> {
    return handler.handle(request);
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    req.once("close", () => {
      if (!req.complete) controller.abort();
    });
    try {
      const reqPath = (req.url ?? "").split("?")[0];
      if (req.method !== "POST" || req.url !== expectedPath || reqPath !== expectedPath) {
        res.writeHead(404, { "cache-control": "no-store" });
        res.end();
        return;
      }
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = await readBoundedNodeBody(req, MAX_REQUEST_BYTES);
      } catch {
        res.writeHead(400, { "cache-control": "no-store", "x-pirate-verifier": "request_body_size_invalid" });
        res.end();
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const request = new Request(handler.endpoint, {
        method: "POST",
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
        headers,
        body,
      });
      const response = await handle(request);
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(response.status, outHeaders);
      const outBytes = new Uint8Array(await response.arrayBuffer());
      res.end(outBytes);
    } catch {
      if (!res.headersSent) {
        res.writeHead(503, { "cache-control": "no-store", "x-pirate-verifier": "central_verifier_unavailable" });
      }
      res.end();
    } finally {
      clearTimeout(timer);
    }
  });
  server.requestTimeout = timeoutMs;
  server.headersTimeout = Math.min(5_000, timeoutMs);
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;

  return {
    server,
    endpoint: handler.endpoint,
    async listen() {
      const host = options.host ?? "127.0.0.1";
      const port = options.port ?? 0;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const addr = server.address() as AddressInfo;
      return { host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}${expectedPath}` };
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    handle,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.VERIFIER_LISTEN_HOST ?? "127.0.0.1";
  const port = Number(process.env.VERIFIER_LISTEN_PORT ?? "8790");
  const env: VerifierWorkerEnv = {
    NETWORK: process.env.NETWORK ?? "",
    SERVICE_ORIGIN: process.env.SERVICE_ORIGIN ?? "",
    INSTALLATION_VERIFIER_CONFIG: process.env.INSTALLATION_VERIFIER_CONFIG,
    INSTALLATION_VERIFIER_KEYS: process.env.INSTALLATION_VERIFIER_KEYS,
    WEB2_DOH_ENDPOINT: process.env.WEB2_DOH_ENDPOINT,
  };
  const instance = createNodeVerifierServer({ env, host, port });
  instance.listen().then(({ host: h, port: p }) => {
    process.stdout.write(`pirate-installation-verifier listening on ${h}:${p}\n`);
  });
}
