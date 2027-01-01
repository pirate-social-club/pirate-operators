import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect as tcpConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Hex } from "viem";
import { canonicalizeIpAddress } from "../../packages/community-names/hns-ds-lifecycle.ts";
import { canonical, exact, hashJson, integer, object, text } from "../../packages/community/common.ts";
import { authenticate, lifetimeMs, verifierKeys, verifyTag } from "../../packages/community/hns-verifier-exchange.ts";
import { selectedNetwork, type ActiveNetworkProfile } from "../network.ts";
import {
  assertPublicIpv4,
  assertPublicOrigin,
  assertServiceOrigin,
  MAX_REQUEST_BYTES,
  refuse,
  VerifierRefusal,
  verifyPeerLeafCertificate,
} from "./safety.ts";
import {
  SITE_CHALLENGE_PATH,
  SITE_OBSERVATION_REQUEST_SCHEMA,
  SITE_OBSERVATION_RESPONSE_SCHEMA,
  observeSiteViaBinding,
  type SiteObservationAnswer,
  type SiteObservationRequest,
} from "./site-client.ts";
import type { PinnedTlsConnector } from "./transport.ts";

export {
  SITE_CHALLENGE_PATH,
  SITE_OBSERVATION_REQUEST_SCHEMA,
  SITE_OBSERVATION_RESPONSE_SCHEMA,
  observeSiteViaBinding,
  type SiteObservationAnswer,
  type SiteObservationRequest,
};

const MAX_CHALLENGE_BYTES = 1024;
const MAX_OBSERVATION_BYTES = 8192;
const LIFETIME_SECONDS = lifetimeMs / 1000;

export interface SiteDnsAnswer {
  addresses: string[];
  txt: string;
  observedAt: number;
  expiresAt: number;
}

export interface SiteDnsResolver {
  resolveSiteDns(input: { hostname: string; signal: AbortSignal }): Promise<SiteDnsAnswer>;
}

export interface SiteChallengeResponse {
  status: number;
  body: string;
  peerIpv4: string;
}

export interface SiteChallengeTransport {
  readChallenge(input: {
    hostname: string;
    ipv4: string;
    port: 80 | 443;
    path: string;
    signal: AbortSignal;
  }): Promise<SiteChallengeResponse>;
}

export type PlainTcpConnector = (options: { host: string; port: 80; signal: AbortSignal }) => Socket;

function hasNoStore(cacheControl: string | null | undefined): boolean {
  if (!cacheControl) return false;
  return cacheControl.split(",").some((part) => part.trim().toLowerCase() === "no-store");
}

function unquoteTxt(raw: unknown): string {
  refuse(typeof raw === "string" && raw.length > 0 && raw.length <= 512, 503, "site_dns_txt_invalid");
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/"\s+"/g, "");
  }
  return trimmed;
}

export function createDohSiteDnsResolver(
  endpoint: string,
  fetcher: typeof fetch = fetch,
  clock: () => number = () => Math.floor(Date.now() / 1000),
): SiteDnsResolver {
  const base = new URL(endpoint);
  refuse(
    base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash,
    500,
    "web2_resolver_incomplete",
  );

  async function query(name: string, type: "A" | "AAAA" | "TXT", signal: AbortSignal) {
    const url = new URL(base.toString());
    url.searchParams.set("name", name);
    url.searchParams.set("type", type);
    const res = await fetcher(url.toString(), {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: { accept: "application/dns-json" },
      signal,
    });
    refuse(res.status === 200 && !res.redirected, 503, "site_dns_unavailable");
    const payload = object(await res.json());
    refuse(payload.Status === 0 || payload.Status === 3, 503, "site_dns_unavailable");
    return Array.isArray(payload.Answer) ? (payload.Answer as unknown[]) : [];
  }

  return {
    async resolveSiteDns({ hostname, signal }) {
      const [aRows, aaaaRows, txtRows] = await Promise.all([
        query(hostname, "A", signal),
        query(hostname, "AAAA", signal),
        query(`_pirate-site.${hostname}`, "TXT", signal),
      ]);
      const addresses: string[] = [];
      let minTtl = 60;
      for (const entry of aRows) {
        const ans = object(entry);
        if (ans.type !== 1) continue;
        const ip = assertPublicIpv4(ans.data, "destination_not_public");
        if (!addresses.includes(ip)) addresses.push(ip);
        if (typeof ans.TTL === "number" && Number.isSafeInteger(ans.TTL) && ans.TTL >= 1) {
          minTtl = Math.min(minTtl, Math.max(1, Math.min(ans.TTL, 180)));
        }
      }
      for (const entry of aaaaRows) {
        const ans = object(entry);
        if (ans.type !== 28) continue;
        const ip6 = text(ans.data, 128);
        if (!addresses.includes(ip6)) addresses.push(ip6);
      }
      const txtValues: string[] = [];
      for (const entry of txtRows) {
        const ans = object(entry);
        if (ans.type !== 16) continue;
        txtValues.push(unquoteTxt(ans.data));
        if (typeof ans.TTL === "number" && Number.isSafeInteger(ans.TTL) && ans.TTL >= 1) {
          minTtl = Math.min(minTtl, Math.max(1, Math.min(ans.TTL, 180)));
        }
      }
      refuse(addresses.length >= 1 && txtValues.length === 1, 503, "site_dns_incomplete");
      const observedAt = clock();
      return {
        addresses,
        txt: txtValues[0]!,
        observedAt,
        expiresAt: observedAt + Math.max(1, minTtl),
      };
    },
  };
}

export function createDirectSiteChallengeTransport(options: {
  connectTcp?: PlainTcpConnector;
  connectTls?: PinnedTlsConnector;
  ca?: string;
  clock?: () => number;
} = {}): SiteChallengeTransport {
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const connectTcp: PlainTcpConnector = options.connectTcp ?? ((opts) => tcpConnect({ host: opts.host, port: opts.port }));
  const connectTls: PinnedTlsConnector = options.connectTls ?? ((opts) =>
    tlsConnect({
      host: opts.host,
      port: opts.port,
      servername: opts.servername,
      minVersion: opts.minVersion,
      rejectUnauthorized: opts.rejectUnauthorized,
      ...(opts.ca ? { ca: opts.ca } : {}),
    }));

  return {
    async readChallenge({ hostname, ipv4, port, path, signal }) {
      const pinnedIpv4 = assertPublicIpv4(ipv4, "destination_not_public");
      refuse(path === SITE_CHALLENGE_PATH, 503, "site_challenge_path_invalid");
      signal.throwIfAborted();

      const socket = port === 443
        ? connectTls({
            host: pinnedIpv4,
            port: 443,
            servername: hostname,
            minVersion: "TLSv1.3",
            rejectUnauthorized: true,
            signal,
            ...(options.ca ? { ca: options.ca } : {}),
          })
        : connectTcp({ host: pinnedIpv4, port: 80, signal });

      try {
        if (port === 443) {
          await once(socket, "secureConnect", { signal });
          signal.throwIfAborted();
          const tlsSock = socket as ReturnType<PinnedTlsConnector>;
          refuse(tlsSock.authorized === true && tlsSock.getProtocol() === "TLSv1.3", 503, "tls_verification_failed");
          const cert = tlsSock.getPeerX509Certificate();
          refuse(cert !== undefined, 503, "tls_certificate_missing");
          verifyPeerLeafCertificate({ cert, hostname, primary: false, nowMs: clock() * 1000 });
        } else {
          await once(socket, "connect", { signal });
          signal.throwIfAborted();
        }

        const peer = socket.remoteAddress;
        refuse(
          typeof peer === "string" && !peer.includes("%") && isIP(peer) === 4 && canonicalizeIpAddress(peer) === pinnedIpv4,
          503,
          "peer_address_mismatch",
        );

        const req = httpRequest({
          createConnection: () => socket,
          method: "GET",
          path,
          signal,
          headers: {
            Host: hostname,
            Accept: "text/plain, application/json",
            "Cache-Control": "no-store",
            Connection: "close",
          },
        });
        const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
          req.once("response", resolve);
          req.once("error", reject);
        });
        req.end();
        const message = await responsePromise;
        refuse(message.statusCode === 200, 503, "site_status_invalid");
        refuse(!message.headers.location, 503, "site_redirect_refused");
        refuse(!message.headers["content-encoding"], 503, "site_encoding_refused");
        const cacheHeader = message.headersDistinct["cache-control"];
        refuse(cacheHeader && cacheHeader.length === 1 && hasNoStore(cacheHeader[0]), 503, "site_cache_control_invalid");

        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of message) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          refuse(size <= MAX_CHALLENGE_BYTES, 503, "site_response_too_large");
          chunks.push(buf);
        }
        refuse(message.complete, 503, "site_response_truncated");
        const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).trim();
        return { status: 200, body, peerIpv4: pinnedIpv4 };
      } finally {
        socket.destroy();
      }
    },
  };
}

export interface SiteObserverOptions {
  verifierId: string;
  requestKey: string;
  answerKey: string;
  network: string;
  chainId: number;
  serviceOrigin: string;
  siteDns?: SiteDnsResolver;
  siteChallenge: SiteChallengeTransport;
  clock?: () => number;
  maxConcurrent?: number;
}

export function createSiteObserver(options: SiteObserverOptions) {
  const keys = verifierKeys({ requestKey: options.requestKey, answerKey: options.answerKey });
  let network: ActiveNetworkProfile;
  try {
    network = selectedNetwork(options.network);
  } catch {
    throw new VerifierRefusal(500, "verifier_network_unsupported");
  }
  refuse(options.chainId === network.chainId, 500, "verifier_network_unsupported");
  const maxConcurrent = options.maxConcurrent ?? 16;
  refuse(
    Number.isSafeInteger(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= 32,
    500,
    "verifier_concurrency_invalid",
  );
  const serviceOrigin = assertServiceOrigin(options.serviceOrigin);
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const seen = new Map<string, number>();
  let active = 0;

  return {
    async exchange(init: RequestInit): Promise<Response> {
      try {
        refuse(init && typeof init === "object", 400, "request_invalid");
        refuse(
          init.method === "POST" && init.redirect === "manual" && init.cache === "no-store",
          400,
          "request_method_invalid",
        );
        refuse(init.signal instanceof AbortSignal, 400, "request_signal_missing");
        init.signal.throwIfAborted();

        const headers = new Headers(init.headers);
        refuse(headers.get("content-type") === "application/json", 400, "request_content_type_invalid");
        const requestTag = headers.get("x-pirate-request");
        refuse(typeof requestTag === "string" && /^[a-f0-9]{64}$/.test(requestTag), 403, "request_tag_invalid");

        const bodyBytes = init.body instanceof Uint8Array
          ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
          : init.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : null;
        refuse(bodyBytes !== null && bodyBytes.byteLength > 0 && bodyBytes.byteLength <= MAX_REQUEST_BYTES, 400, "request_body_size_invalid");

        try {
          await verifyTag(keys.request, requestTag, bodyBytes);
        } catch {
          throw new VerifierRefusal(403, "request_authentication_failed");
        }

        const now = clock();
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
        const parsed = object(JSON.parse(decoded));
        exact(parsed, [
          "schema", "network", "chainId", "serviceOrigin", "verifierId",
          "observationNonce", "requestSha256", "hostname", "expectedIpv4", "issuedAt", "validUntil",
        ]);
        refuse(canonical(parsed) === decoded, 400, "request_not_canonical");
        refuse(parsed.schema === SITE_OBSERVATION_REQUEST_SCHEMA, 400, "request_schema_invalid");
        refuse(parsed.network === network.stage && parsed.chainId === network.chainId, 403, "request_network_mismatch");
        refuse(parsed.serviceOrigin === serviceOrigin && parsed.verifierId === options.verifierId, 403, "request_verifier_mismatch");

        const observationNonce = text(parsed.observationNonce, 64);
        const requestSha256 = text(parsed.requestSha256, 64);
        refuse(/^[0-9a-f]{64}$/.test(observationNonce) && /^[0-9a-f]{64}$/.test(requestSha256), 400, "request_fields_invalid");
        const hostname = assertPublicOrigin(`https://${text(parsed.hostname, 200)}`, false);
        const expectedIpv4 = assertPublicIpv4(parsed.expectedIpv4, "destination_not_public");
        const issuedAt = integer(parsed.issuedAt, 1, Number.MAX_SAFE_INTEGER);
        const validUntil = integer(parsed.validUntil, 1, Number.MAX_SAFE_INTEGER);
        refuse(validUntil === issuedAt + LIFETIME_SECONDS && issuedAt <= now + 1 && now < validUntil, 403, "request_not_fresh");

        const reqObj: SiteObservationRequest = {
          schema: SITE_OBSERVATION_REQUEST_SCHEMA,
          network: network.stage,
          chainId: network.chainId,
          serviceOrigin,
          verifierId: options.verifierId,
          observationNonce,
          requestSha256,
          hostname,
          expectedIpv4,
          issuedAt,
          validUntil,
        };
        const requestHash = hashJson(reqObj);
        for (const [k, until] of seen) {
          if (until <= now) seen.delete(k);
        }
        refuse(!seen.has(requestHash) && !seen.has(requestTag), 403, "request_replayed");
        refuse(active < maxConcurrent, 503, "hns_verifier_busy");
        seen.set(requestHash, validUntil + 1);
        seen.set(requestTag, validUntil + 1);
        active++;
        try {
          refuse(options.siteDns !== undefined, 503, "web2_mode_disabled");
          const signal = AbortSignal.any([init.signal, AbortSignal.timeout(Math.min(lifetimeMs, (validUntil - now) * 1000))]);
          const dns = await options.siteDns.resolveSiteDns({ hostname, signal });
          refuse(
            Array.isArray(dns.addresses) && dns.addresses.length >= 1 && dns.addresses.includes(expectedIpv4),
            503,
            "site_dns_mismatch",
          );

          const [httpRes, httpsRes] = await Promise.all([
            options.siteChallenge.readChallenge({ hostname, ipv4: expectedIpv4, port: 80, path: SITE_CHALLENGE_PATH, signal }),
            options.siteChallenge.readChallenge({ hostname, ipv4: expectedIpv4, port: 443, path: SITE_CHALLENGE_PATH, signal }),
          ]);
          refuse(httpRes.status === 200 && httpsRes.status === 200, 503, "site_challenge_unavailable");
          refuse(httpRes.peerIpv4 === expectedIpv4 && httpsRes.peerIpv4 === expectedIpv4, 503, "peer_address_mismatch");

          const observedAt = clock();
          const expiresAt = Math.min(dns.expiresAt, observedAt + 180);
          refuse(observedAt >= dns.observedAt && observedAt < expiresAt, 503, "observation_stale");

          const answer: SiteObservationAnswer = {
            schema: SITE_OBSERVATION_RESPONSE_SCHEMA,
            requestHash,
            verifierId: options.verifierId,
            requestSha256,
            hostname,
            observedAt,
            expiresAt,
            addresses: dns.addresses,
            txt: dns.txt,
            peerIpv4: expectedIpv4,
            http: httpRes.body,
            https: httpsRes.body,
          };
          const answerBytes = new TextEncoder().encode(canonical(answer));
          refuse(answerBytes.byteLength <= MAX_OBSERVATION_BYTES, 503, "observation_too_large");
          const answerTag = await authenticate(keys.answer, answerBytes, requestTag);
          return new Response(answerBytes, {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
              age: "0",
              "x-pirate-answer": answerTag,
            },
          });
        } finally {
          active--;
        }
      } catch (error) {
        const status = error instanceof VerifierRefusal ? error.status : 503;
        const reason = error instanceof VerifierRefusal ? error.reason : "site_observation_unavailable";
        return new Response(null, {
          status,
          headers: { "cache-control": "no-store", "x-pirate-verifier": reason },
        });
      }
    },
  };
}
