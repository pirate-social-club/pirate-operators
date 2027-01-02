/** Private Cloudflare Worker entrypoint for the installation verifier.
 * Bound only via Cloudflare Service Binding (no workers.dev or public route).
 * Validates stage profile, canonical private endpoint, HMAC keys, DNS-over-HTTPS
 * public A-record resolution, and pinned TLS 1.3 transport. Fails closed when
 * any required binding or secret is missing or malformed. */
import { createHash } from "node:crypto";
import { connect as tlsConnect } from "node:tls";
import { exact, insist, object, text } from "../../packages/community/common.ts";
import { selectedNetwork } from "../network.ts";
import { createPrivateVerifierBinding } from "./binding.ts";
import { createInstallationVerifier } from "./index.ts";
import { assertPublicIpv4, refuse, VerifierRefusal } from "./safety.ts";
import {
  createDirectSiteChallengeTransport,
  createDohSiteDnsResolver,
  createSiteObserver,
  SITE_OBSERVATION_REQUEST_SCHEMA,
  type PlainTcpConnector,
  type SiteChallengeTransport,
  type SiteDnsResolver,
} from "./site.ts";
import { createPinnedTlsTransport, type PinnedTlsConnector } from "./transport.ts";
import type { HandshakeAuthorityResolver, PinnedInstallationTransport, Web2Resolver } from "./types.ts";

export interface VerifierWorkerEnv {
  NETWORK: string;
  SERVICE_ORIGIN: string;
  INSTALLATION_VERIFIER_CONFIG?: string;
  INSTALLATION_VERIFIER_KEYS?: string;
  /** HTTPS JSON DNS-over-HTTPS endpoint (e.g. https://cloudflare-dns.com/dns-query). */
  WEB2_DOH_ENDPOINT?: string;
}

export interface VerifierWorkerOverrides {
  web2?: Web2Resolver;
  handshake?: HandshakeAuthorityResolver;
  transport?: PinnedInstallationTransport;
  siteDns?: SiteDnsResolver;
  siteChallenge?: SiteChallengeTransport;
  connectTcp?: PlainTcpConnector;
  connectTls?: PinnedTlsConnector;
  clock?: () => number;
  dohFetch?: typeof fetch;
  maxConcurrent?: number;
}

function parseConfig(input: unknown, stage: string, serviceOrigin: string) {
  const row = object(JSON.parse(text(input, 4096)));
  exact(row, ["network", "verifierId", "endpoint"]);
  const verifierId = text(row.verifierId, 128);
  const endpoint = text(row.endpoint, 300);
  const target = new URL(endpoint);
  const service = new URL(serviceOrigin);
  insist(
    row.network === stage &&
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
  return { verifierId, endpoint };
}

function parseKeys(input: unknown, verifierId: string) {
  const row = object(JSON.parse(text(input, 4096)));
  exact(row, ["verifierId", "requestKey", "answerKey"]);
  insist(row.verifierId === verifierId, "central_verifier_unavailable", 503);
  return {
    requestKey: text(row.requestKey, 64),
    answerKey: text(row.answerKey, 64),
  };
}

export function createDohWeb2Resolver(
  endpoint: string,
  fetcher: typeof fetch = fetch,
  clock: () => number = () => Math.floor(Date.now() / 1000),
): Web2Resolver {
  const base = new URL(endpoint);
  refuse(
    base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash,
    500,
    "web2_resolver_incomplete",
  );
  const resolverId = `doh:${base.hostname}`;
  return {
    resolverId,
    async resolve({ hostname, signal }) {
      const url = new URL(base.toString());
      url.searchParams.set("name", hostname);
      url.searchParams.set("type", "A");
      const response = await fetcher(url.toString(), {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        headers: { accept: "application/dns-json" },
        signal,
      });
      refuse(response.status === 200 && !response.redirected, 503, "web2_resolution_unavailable");
      const payload = object(await response.json());
      refuse(payload.Status === 0 && Array.isArray(payload.Answer), 503, "web2_resolution_empty");
      const ipv4Addresses: string[] = [];
      let minTtl = 30;
      for (const entry of payload.Answer as unknown[]) {
        const answer = object(entry);
        if (answer.type !== 1) continue;
        const ip = assertPublicIpv4(answer.data, "destination_not_public");
        if (!ipv4Addresses.includes(ip)) ipv4Addresses.push(ip);
        if (typeof answer.TTL === "number" && Number.isSafeInteger(answer.TTL) && answer.TTL >= 1) {
          minTtl = Math.min(minTtl, Math.max(1, Math.min(answer.TTL, 30)));
        }
      }
      refuse(ipv4Addresses.length >= 1 && ipv4Addresses.length <= 8, 503, "web2_resolution_empty");
      const observedAt = clock();
      return {
        resolverId,
        hostname,
        ipv4Addresses,
        observedAt,
        expiresAt: observedAt + Math.max(1, minTtl),
      };
    },
  };
}

function verifierErrorResponse(error: unknown): Response {
  const status = error instanceof VerifierRefusal ? error.status : 503;
  const reason = error instanceof VerifierRefusal ? error.reason : "central_verifier_unavailable";
  return new Response(null, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-pirate-verifier": reason,
    },
  });
}

function envCacheKey(env: VerifierWorkerEnv): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        env.NETWORK ?? "",
        env.SERVICE_ORIGIN ?? "",
        env.INSTALLATION_VERIFIER_CONFIG ?? "",
        env.INSTALLATION_VERIFIER_KEYS ?? "",
        env.WEB2_DOH_ENDPOINT ?? "",
      ]),
    )
    .digest("hex");
}

/** Build one stateful installation verifier + site observer handler scoped to a
 * single stage configuration so anti-replay seen maps and maxConcurrent bounds
 * persist across requests on the same server without sharing state across stages. */
export function createInstallationVerifierHandler(
  env: VerifierWorkerEnv,
  overrides: VerifierWorkerOverrides = {},
) {
  const network = selectedNetwork(env.NETWORK);
  const serviceOrigin = text(env.SERVICE_ORIGIN, 300);
  const { verifierId, endpoint } = parseConfig(env.INSTALLATION_VERIFIER_CONFIG, network.stage, serviceOrigin);
  const { requestKey, answerKey } = parseKeys(env.INSTALLATION_VERIFIER_KEYS, verifierId);
  const clock = overrides.clock ?? (() => Math.floor(Date.now() / 1000));
  const web2 = overrides.web2 ?? (env.WEB2_DOH_ENDPOINT
    ? createDohWeb2Resolver(env.WEB2_DOH_ENDPOINT, overrides.dohFetch, clock)
    : undefined);
  const transport = overrides.transport ?? createPinnedTlsTransport({
    connectTls: overrides.connectTls ?? ((opts) => tlsConnect({
      host: opts.host,
      port: opts.port,
      servername: opts.servername,
      minVersion: opts.minVersion,
      rejectUnauthorized: opts.rejectUnauthorized,
      ...(opts.ca ? { ca: opts.ca } : {}),
    })),
    clock,
  });
  const verifier = createInstallationVerifier({
    verifierId,
    requestKey,
    answerKey,
    network: network.stage,
    chainId: network.chainId,
    serviceOrigin,
    web2,
    handshake: overrides.handshake,
    transport,
    clock,
    maxConcurrent: overrides.maxConcurrent,
  });
  const siteDns = overrides.siteDns ?? (env.WEB2_DOH_ENDPOINT
    ? createDohSiteDnsResolver(env.WEB2_DOH_ENDPOINT, overrides.dohFetch, clock)
    : undefined);
  const siteChallenge = overrides.siteChallenge ?? createDirectSiteChallengeTransport({
    connectTcp: overrides.connectTcp,
    connectTls: overrides.connectTls,
    clock,
  });
  const siteObserver = createSiteObserver({
    verifierId,
    requestKey,
    answerKey,
    network: network.stage,
    chainId: network.chainId,
    serviceOrigin,
    siteDns,
    siteChallenge,
    clock,
    maxConcurrent: overrides.maxConcurrent,
  });
  const dispatcher = {
    async exchange(init: RequestInit): Promise<Response> {
      let isSite = false;
      try {
        const bytes = init.body instanceof Uint8Array
          ? init.body
          : init.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : undefined;
        if (bytes && bytes.byteLength > 0) {
          const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          if (parsed && typeof parsed === "object" && (parsed as { schema?: unknown }).schema === SITE_OBSERVATION_REQUEST_SCHEMA) {
            isSite = true;
          }
        }
      } catch {
        isSite = false;
      }
      return isSite ? siteObserver.exchange(init) : verifier.exchange(init);
    },
  };
  const binding = createPrivateVerifierBinding({ endpoint, verifier: dispatcher });
  return {
    endpoint,
    async handle(request: Request): Promise<Response> {
      try {
        return await binding.handle(request);
      } catch (error) {
        return verifierErrorResponse(error);
      }
    },
  };
}

export function createInstallationVerifierWorker(overrides: VerifierWorkerOverrides = {}) {
  const handlers = new Map<string, ReturnType<typeof createInstallationVerifierHandler>>();
  return {
    async fetch(request: Request, env: VerifierWorkerEnv): Promise<Response> {
      try {
        const key = envCacheKey(env);
        let handler = handlers.get(key);
        if (!handler) {
          handler = createInstallationVerifierHandler(env, overrides);
          if (handlers.size >= 8) {
            const oldest = handlers.keys().next().value;
            if (oldest !== undefined) handlers.delete(oldest);
          }
          handlers.set(key, handler);
        }
        return await handler.handle(request);
      } catch (error) {
        return verifierErrorResponse(error);
      }
    },
  } satisfies ExportedHandler<VerifierWorkerEnv>;
}

export default createInstallationVerifierWorker();
