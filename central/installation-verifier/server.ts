/** Runnable private Node verifier server for one stage, mounted behind the
 * private Cloudflare VPC Service Binding (INSTALLATION_VERIFIER).
 * Preserves full Node TLS 1.3 peer leaf X.509 certificate verification,
 * remoteAddress pinning, public IPv4 validation, and HMAC request/answer
 * authentication because Cloudflare workerd does not implement
 * TLSSocket.getPeerX509Certificate(). Never expose this server publicly. */
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from "node:https";
import type { AddressInfo } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { createSecureContext, type SecureContext, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { exact, insist, object, text } from "../../packages/community/common.ts";
import { selectedNetwork } from "../network.ts";
import { createPrivateVerifierBinding } from "./binding.ts";
import { MAX_REQUEST_BYTES, refuse, VerifierRefusal } from "./safety.ts";
import {
  createDohWeb2Resolver,
  createInstallationVerifierHandler,
  type VerifierWorkerEnv,
  type VerifierWorkerOverrides,
} from "./worker.ts";

const MAX_TLS_FILE_BYTES = 256 * 1024;
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;

export interface NodeVerifierTlsMaterial {
  /** PEM-encoded server leaf certificate and optional intermediate chain. */
  cert: string | Buffer;
  /** PEM-encoded private key matching the server leaf certificate. */
  key: string | Buffer;
  /** PEM-encoded client CA certificate(s) authorized for mutual TLS. */
  clientCa: string | Buffer;
}

export interface NodeVerifierTlsFiles {
  certFile: string;
  keyFile: string;
  clientCaFile: string;
}

export interface NodeVerifierServerOptions {
  env: VerifierWorkerEnv;
  overrides?: VerifierWorkerOverrides;
  host?: string;
  port?: number;
  requestTimeoutMs?: number;
  /** Mutual TLS material. Required for the production entry point; omitted only
   * by legacy in-process offline tests. */
  tls?: NodeVerifierTlsMaterial;
  /** Explicit disarmed mode: requires mTLS, forbids INSTALLATION_VERIFIER_KEYS,
   * and returns 503 central_verifier_unavailable on authorized POST without
   * HMAC keys or outbound network work. */
  disarmed?: boolean;
}

export interface NodeVerifierServer {
  readonly server: HttpServer | HttpsServer;
  readonly endpoint: string;
  readonly disarmed: boolean;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  handle(request: Request): Promise<Response>;
}

export function parseDisarmedFlag(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new VerifierRefusal(500, "verifier_disarmed_flag_invalid");
}

function createDisarmedVerifierHandler(env: VerifierWorkerEnv) {
  refuse(
    env.INSTALLATION_VERIFIER_KEYS === undefined || env.INSTALLATION_VERIFIER_KEYS === "",
    500,
    "verifier_disarmed_keys_forbidden",
  );
  const network = selectedNetwork(env.NETWORK);
  const serviceOrigin = text(env.SERVICE_ORIGIN, 300);
  const row = object(JSON.parse(text(env.INSTALLATION_VERIFIER_CONFIG, 4096)));
  exact(row, ["network", "verifierId", "endpoint"]);
  const verifierId = text(row.verifierId, 128);
  const endpoint = text(row.endpoint, 300);
  const target = new URL(endpoint);
  const service = new URL(serviceOrigin);
  insist(
    row.network === network.stage &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(verifierId) &&
      target.protocol === "https:" &&
      !target.username &&
      !target.password &&
      !target.search &&
      !target.hash &&
      endpoint === target.origin + target.pathname &&
      target.pathname.startsWith("/") &&
      target.origin !== service.origin,
    "central_verifier_unavailable",
    503,
  );
  const binding = createPrivateVerifierBinding({
    endpoint,
    verifier: {
      async exchange(): Promise<Response> {
        return new Response(null, {
          status: 503,
          headers: {
            "cache-control": "no-store",
            "x-pirate-verifier": "central_verifier_unavailable",
            "x-pirate-verifier-state": "disarmed",
          },
        });
      },
    },
  });
  return {
    endpoint,
    async handle(request: Request): Promise<Response> {
      return binding.handle(request);
    },
  };
}

export function assertLoopbackHost(host: unknown): string {
  refuse(host === "127.0.0.1" || host === "::1", 500, "verifier_listen_host_not_loopback");
  return host;
}

export function parseListenPort(value: unknown): number {
  if (typeof value === "number") {
    refuse(Number.isSafeInteger(value) && value >= 0 && value <= 65535, 500, "verifier_listen_port_invalid");
    return value;
  }
  if (typeof value === "string") {
    refuse(/^\d{1,5}$/.test(value), 500, "verifier_listen_port_invalid");
    const parsed = Number(value);
    refuse(Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 65535, 500, "verifier_listen_port_invalid");
    return parsed;
  }
  throw new VerifierRefusal(500, "verifier_listen_port_invalid");
}

function readPrivateTlsFile(filePath: unknown, requireOwnerOnlyMode: boolean): string {
  refuse(
    typeof filePath === "string" &&
      filePath.length > 0 &&
      !filePath.includes("\0") &&
      isAbsolute(filePath),
    500,
    "verifier_tls_material_missing",
  );
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new VerifierRefusal(500, "verifier_tls_material_invalid");
    }
    throw new VerifierRefusal(500, "verifier_tls_material_missing");
  }
  try {
    const stat = fstatSync(fd);
    refuse(stat.isFile(), 500, "verifier_tls_material_invalid");
    refuse(stat.size > 0 && stat.size <= MAX_TLS_FILE_BYTES, 500, "verifier_tls_material_invalid");
    if (requireOwnerOnlyMode) {
      refuse((stat.mode & 0o077) === 0, 500, "verifier_tls_key_permissions_invalid");
    }
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof VerifierRefusal) throw error;
    throw new VerifierRefusal(500, "verifier_tls_material_missing");
  } finally {
    closeSync(fd);
  }
}

export function loadNodeVerifierTlsFromFiles(files: NodeVerifierTlsFiles): NodeVerifierTlsMaterial {
  refuse(files && typeof files === "object", 500, "verifier_tls_material_missing");
  return {
    cert: readPrivateTlsFile(files.certFile, false),
    key: readPrivateTlsFile(files.keyFile, true),
    clientCa: readPrivateTlsFile(files.clientCaFile, false),
  };
}

function extractPemCertificates(input: string | Buffer, reason: string): string[] {
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  refuse(typeof text === "string" && text.trim().length > 0, 500, reason);
  const blocks = text.match(PEM_CERT_BLOCK);
  refuse(blocks !== null && blocks.length > 0, 500, reason);
  const remainder = text.replace(PEM_CERT_BLOCK, "").trim();
  refuse(remainder.length === 0, 500, reason);
  return blocks;
}

function assertCertificateValidAt(cert: X509Certificate, nowMs: number, reason: string): void {
  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  refuse(
    Number.isFinite(validFromMs) &&
      Number.isFinite(validToMs) &&
      nowMs >= validFromMs &&
      nowMs < validToMs,
    500,
    reason,
  );
}

interface ValidatedTlsMaterial {
  cert: Buffer;
  key: Buffer;
  clientCa: Buffer;
  secureContext: SecureContext;
}

function validateNodeVerifierTlsMaterial(
  tls: NodeVerifierTlsMaterial,
  expectedHostname: string,
  nowMs: number,
): ValidatedTlsMaterial {
  refuse(tls && typeof tls === "object", 500, "verifier_tls_material_missing");
  const certBlocks = extractPemCertificates(tls.cert, "verifier_tls_cert_invalid");
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certBlocks[0]!);
  } catch {
    throw new VerifierRefusal(500, "verifier_tls_cert_invalid");
  }
  refuse(!leaf.ca, 500, "verifier_tls_cert_is_ca");
  assertCertificateValidAt(leaf, nowMs, "verifier_tls_cert_expired");
  refuse(
    leaf.checkHost(expectedHostname, { wildcards: false, subject: "never" }) !== undefined,
    500,
    "verifier_tls_cert_hostname_mismatch",
  );
  const certFingerprints = new Set<string>([leaf.fingerprint256]);
  for (const chainPem of certBlocks.slice(1)) {
    let chainCert: X509Certificate;
    try {
      chainCert = new X509Certificate(chainPem);
    } catch {
      throw new VerifierRefusal(500, "verifier_tls_cert_invalid");
    }
    assertCertificateValidAt(chainCert, nowMs, "verifier_tls_cert_expired");
    certFingerprints.add(chainCert.fingerprint256);
  }

  const keyBuf = Buffer.isBuffer(tls.key) ? tls.key : Buffer.from(tls.key, "utf8");
  refuse(keyBuf.byteLength > 0, 500, "verifier_tls_key_invalid");
  let keyObj: ReturnType<typeof createPrivateKey>;
  try {
    keyObj = createPrivateKey(keyBuf);
  } catch {
    throw new VerifierRefusal(500, "verifier_tls_key_invalid");
  }
  refuse(keyObj.type === "private", 500, "verifier_tls_key_invalid");
  const derivedSpki = createPublicKey(keyObj).export({ type: "spki", format: "der" });
  const leafSpki = leaf.publicKey.export({ type: "spki", format: "der" });
  refuse(Buffer.from(derivedSpki).equals(Buffer.from(leafSpki)), 500, "verifier_tls_key_mismatch");

  const caBlocks = extractPemCertificates(tls.clientCa, "verifier_tls_client_ca_invalid");
  for (const caPem of caBlocks) {
    let caCert: X509Certificate;
    try {
      caCert = new X509Certificate(caPem);
    } catch {
      throw new VerifierRefusal(500, "verifier_tls_client_ca_invalid");
    }
    refuse(caCert.ca, 500, "verifier_tls_client_ca_invalid");
    assertCertificateValidAt(caCert, nowMs, "verifier_tls_client_ca_expired");
    refuse(!certFingerprints.has(caCert.fingerprint256), 500, "verifier_tls_client_ca_invalid");
    let verifiesServerLeaf = false;
    try {
      verifiesServerLeaf = leaf.verify(caCert.publicKey);
    } catch {
      verifiesServerLeaf = false;
    }
    refuse(!verifiesServerLeaf, 500, "verifier_tls_client_ca_invalid");
  }

  const certBuf = Buffer.from(certBlocks.join("\n") + "\n", "utf8");
  const caBuf = Buffer.from(caBlocks.join("\n") + "\n", "utf8");
  let secureContext: SecureContext;
  try {
    secureContext = createSecureContext({
      cert: certBuf,
      key: keyBuf,
      ca: caBuf,
      minVersion: "TLSv1.3",
    });
  } catch {
    throw new VerifierRefusal(500, "verifier_tls_context_invalid");
  }
  return { cert: certBuf, key: keyBuf, clientCa: caBuf, secureContext };
}

function isAllowedHostHeader(
  hostHeader: unknown,
  expectedHostname: string,
  canonicalPort: string,
  listeningPort: number | undefined,
): boolean {
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return false;
  const parts = hostHeader.split(":");
  if (parts.length === 1) {
    return parts[0]!.toLowerCase() === expectedHostname;
  }
  if (parts.length === 2) {
    const [name, portStr] = parts;
    if (!name || !portStr || name.toLowerCase() !== expectedHostname) return false;
    if (!/^\d{1,5}$/.test(portStr)) return false;
    return portStr === canonicalPort || (listeningPort !== undefined && portStr === String(listeningPort));
  }
  return false;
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
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const port = parseListenPort(options.port ?? 0);
  const disarmed = options.disarmed === true;
  if (disarmed) {
    refuse(Boolean(options.tls), 500, "verifier_tls_material_missing");
  }
  let effectiveOverrides = options.overrides;
  if (!disarmed && !options.overrides?.web2 && options.env.WEB2_DOH_ENDPOINT) {
    let dohResolver: ReturnType<typeof createDohWeb2Resolver>;
    try {
      dohResolver = createDohWeb2Resolver(
        options.env.WEB2_DOH_ENDPOINT,
        options.overrides?.dohFetch,
        options.overrides?.clock,
      );
    } catch (error) {
      if (error instanceof VerifierRefusal) throw error;
      throw new VerifierRefusal(500, "web2_resolver_incomplete");
    }
    const normalizedId = dohResolver.resolverId.replace(":", "-");
    effectiveOverrides = {
      ...options.overrides,
      web2: {
        resolverId: normalizedId,
        async resolve(input) {
          const result = await dohResolver.resolve(input);
          return { ...result, resolverId: normalizedId };
        },
      },
    };
  }
  const handler = disarmed
    ? createDisarmedVerifierHandler(options.env)
    : createInstallationVerifierHandler(options.env, effectiveOverrides);
  const canonicalUrl = new URL(handler.endpoint);
  const expectedHostname = canonicalUrl.hostname.toLowerCase();
  const canonicalPort = canonicalUrl.port || "443";
  const expectedPath = canonicalUrl.pathname;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const nowMs = () => (options.overrides?.clock ? options.overrides.clock() * 1000 : Date.now());
  const validatedTls = options.tls
    ? validateNodeVerifierTlsMaterial(options.tls, expectedHostname, nowMs())
    : undefined;

  async function handle(request: Request): Promise<Response> {
    return handler.handle(request);
  }

  let server: HttpServer | HttpsServer;

  const requestListener = async (req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    req.once("close", () => {
      if (!req.complete) controller.abort();
    });
    try {
      if (validatedTls) {
        const tlsSocket = req.socket as TLSSocket;
        const peerCert = typeof tlsSocket.getPeerX509Certificate === "function"
          ? tlsSocket.getPeerX509Certificate()
          : undefined;
        if (!tlsSocket.encrypted || !tlsSocket.authorized || !peerCert) {
          res.writeHead(403, {
            "cache-control": "no-store",
            "x-pirate-verifier": "client_certificate_required",
          });
          res.end();
          return;
        }
        const sni = typeof tlsSocket.servername === "string" ? tlsSocket.servername.toLowerCase() : "";
        const addr = server.address();
        const listeningPort = addr && typeof addr === "object" ? addr.port : undefined;
        if (
          sni !== expectedHostname ||
          !isAllowedHostHeader(req.headers.host, expectedHostname, canonicalPort, listeningPort)
        ) {
          res.writeHead(421, {
            "cache-control": "no-store",
            "x-pirate-verifier": "verifier_origin_mismatch",
          });
          res.end();
          return;
        }
      }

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
  };

  if (validatedTls) {
    server = createHttpsServer(
      {
        cert: validatedTls.cert,
        key: validatedTls.key,
        ca: validatedTls.clientCa,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: "TLSv1.3",
        handshakeTimeout: Math.min(10_000, timeoutMs),
        maxHeaderSize: 8_192,
        SNICallback(servername, cb) {
          if (typeof servername !== "string" || servername.toLowerCase() !== expectedHostname) {
            cb(new Error("tls_sni_mismatch"));
            return;
          }
          cb(null, validatedTls.secureContext);
        },
      },
      requestListener,
    );
  } else {
    server = createHttpServer({ maxHeaderSize: 8_192 }, requestListener);
  }

  server.requestTimeout = timeoutMs;
  server.headersTimeout = Math.min(5_000, timeoutMs);
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 64;

  const protocol = validatedTls ? "https" : "http";

  return {
    server,
    endpoint: handler.endpoint,
    disarmed,
    async listen() {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      const addr = server.address() as AddressInfo;
      const formattedHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
      return {
        host: addr.address,
        port: addr.port,
        url: `${protocol}://${formattedHost}:${addr.port}${expectedPath}`,
      };
    },
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
    handle,
  };
}

/** Production entrypoint factory: always requires loopback bind and operator-supplied
 * private mTLS certificate, key, and client CA files. Never falls back to HTTP. */
export function createProductionNodeVerifierServer(
  rawEnv: NodeJS.ProcessEnv = process.env,
  overrides?: VerifierWorkerOverrides,
): NodeVerifierServer {
  const host = assertLoopbackHost(rawEnv.VERIFIER_LISTEN_HOST ?? "127.0.0.1");
  const port = parseListenPort(rawEnv.VERIFIER_LISTEN_PORT ?? "8790");
  const disarmed = parseDisarmedFlag(rawEnv.VERIFIER_DISARMED);
  const tls = loadNodeVerifierTlsFromFiles({
    certFile: rawEnv.VERIFIER_TLS_CERT_FILE ?? "",
    keyFile: rawEnv.VERIFIER_TLS_KEY_FILE ?? "",
    clientCaFile: rawEnv.VERIFIER_TLS_CLIENT_CA_FILE ?? "",
  });
  if (!disarmed && !overrides?.web2 && !overrides?.siteDns) {
    refuse(
      typeof rawEnv.WEB2_DOH_ENDPOINT === "string" && rawEnv.WEB2_DOH_ENDPOINT.trim().length > 0,
      500,
      "web2_resolver_incomplete",
    );
  }
  const env: VerifierWorkerEnv = {
    NETWORK: rawEnv.NETWORK ?? "",
    SERVICE_ORIGIN: rawEnv.SERVICE_ORIGIN ?? "",
    INSTALLATION_VERIFIER_CONFIG: rawEnv.INSTALLATION_VERIFIER_CONFIG,
    INSTALLATION_VERIFIER_KEYS: rawEnv.INSTALLATION_VERIFIER_KEYS,
    WEB2_DOH_ENDPOINT: rawEnv.WEB2_DOH_ENDPOINT,
  };
  return createNodeVerifierServer({ env, overrides, host, port, tls, disarmed });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const instance = createProductionNodeVerifierServer(process.env);
    const { host, port } = await instance.listen();
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      instance.server.closeAllConnections();
      void instance.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    const displayHost = host.includes(":") ? `[${host}]` : host;
    const modeSuffix = instance.disarmed ? " (disarmed)" : "";
    process.stdout.write(`pirate-installation-verifier listening on https://${displayHost}:${port}${modeSuffix}\n`);
  } catch (error) {
    const reason = error instanceof VerifierRefusal ? error.reason : "verifier_start_failed";
    process.stderr.write(`pirate-installation-verifier refused startup: ${reason}\n`);
    process.exitCode = 1;
  }
}
