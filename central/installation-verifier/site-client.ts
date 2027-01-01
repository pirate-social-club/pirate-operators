/** Pure Worker-safe client for authenticated site-observation requests over the
 * private INSTALLATION_VERIFIER binding. Zero node:net/node:tls/node:http imports. */
import type { Hex } from "viem";
import { canonical, exact, hashJson, insist, integer, object } from "../../packages/community/common.ts";
import { authenticate, lifetimeMs, verifierKeys, verifyTag } from "../../packages/community/hns-verifier-exchange.ts";
import type { SharedVerifierBinding } from "../worker.ts";

function refuse(condition: unknown, status: number, code: string): asserts condition {
  insist(condition, code, status);
}

export const SITE_OBSERVATION_REQUEST_SCHEMA = "pirate.site-observation-request/1";
export const SITE_OBSERVATION_RESPONSE_SCHEMA = "pirate.site-observation/1";
export const SITE_CHALLENGE_PATH = "/.well-known/pirate-site-challenge";
const MAX_OBSERVATION_BYTES = 8192;
const LIFETIME_SECONDS = lifetimeMs / 1000;

export interface SiteObservationRequest {
  schema: typeof SITE_OBSERVATION_REQUEST_SCHEMA;
  network: string;
  chainId: number;
  serviceOrigin: string;
  verifierId: string;
  observationNonce: string;
  requestSha256: string;
  hostname: string;
  expectedIpv4: string;
  issuedAt: number;
  validUntil: number;
}

export interface SiteObservationAnswer {
  schema: typeof SITE_OBSERVATION_RESPONSE_SCHEMA;
  requestHash: Hex;
  verifierId: string;
  requestSha256: string;
  hostname: string;
  observedAt: number;
  expiresAt: number;
  addresses: string[];
  txt: string;
  peerIpv4: string;
  http: string;
  https: string;
}

/** Client helper invoked by the central Worker over the private INSTALLATION_VERIFIER binding. */
export async function observeSiteViaBinding(input: {
  binding: SharedVerifierBinding;
  endpoint: string;
  verifierId: string;
  requestKey: string;
  answerKey: string;
  network: string;
  chainId: number;
  serviceOrigin: string;
  requestSha256: string;
  hostname: string;
  expectedIpv4: string;
  now: () => number;
  signal?: AbortSignal;
}): Promise<SiteObservationAnswer> {
  const keys = verifierKeys({ requestKey: input.requestKey, answerKey: input.answerKey });
  const issuedAt = input.now();
  const validUntil = issuedAt + LIFETIME_SECONDS;
  const nonceBytes = new Uint8Array(32);
  crypto.getRandomValues(nonceBytes);
  const observationNonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const reqObj: SiteObservationRequest = {
    schema: SITE_OBSERVATION_REQUEST_SCHEMA,
    network: input.network,
    chainId: input.chainId,
    serviceOrigin: input.serviceOrigin,
    verifierId: input.verifierId,
    observationNonce,
    requestSha256: input.requestSha256,
    hostname: input.hostname,
    expectedIpv4: input.expectedIpv4,
    issuedAt,
    validUntil,
  };
  const requestHash = hashJson(reqObj);
  const bodyBytes = new TextEncoder().encode(canonical(reqObj));
  const requestTag = await authenticate(keys.request, bodyBytes);
  const signal = input.signal ?? AbortSignal.timeout(lifetimeMs);
  const response = await input.binding.fetch(input.endpoint, {
    method: "POST",
    redirect: "manual",
    cache: "no-store",
    signal,
    headers: {
      "content-type": "application/json",
      "x-pirate-request": requestTag,
    },
    body: bodyBytes,
  });
  refuse(response.status === 200, 503, "site_observation_unavailable");
  const answerTag = response.headers.get("x-pirate-answer");
  refuse(typeof answerTag === "string" && /^[a-f0-9]{64}$/.test(answerTag), 503, "site_observation_unavailable");
  const answerBytes = new Uint8Array(await response.arrayBuffer());
  refuse(answerBytes.byteLength > 0 && answerBytes.byteLength <= MAX_OBSERVATION_BYTES, 503, "site_observation_unavailable");
  await verifyTag(keys.answer, answerTag, answerBytes, requestTag);

  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(answerBytes);
  const parsed = object(JSON.parse(decoded));
  exact(parsed, [
    "schema", "requestHash", "verifierId", "requestSha256", "hostname",
    "observedAt", "expiresAt", "addresses", "txt", "peerIpv4", "http", "https",
  ]);
  refuse(
    canonical(parsed) === decoded &&
      parsed.schema === SITE_OBSERVATION_RESPONSE_SCHEMA &&
      parsed.requestHash === requestHash &&
      parsed.verifierId === input.verifierId &&
      parsed.requestSha256 === input.requestSha256 &&
      parsed.hostname === input.hostname &&
      Array.isArray(parsed.addresses) &&
      typeof parsed.txt === "string" &&
      typeof parsed.peerIpv4 === "string" &&
      typeof parsed.http === "string" &&
      typeof parsed.https === "string",
    503,
    "site_observation_unavailable",
  );
  const observedAt = integer(parsed.observedAt, 1, Number.MAX_SAFE_INTEGER);
  const expiresAt = integer(parsed.expiresAt, observedAt + 1, observedAt + 300);
  const now = input.now();
  refuse(observedAt <= now + 1 && now < expiresAt, 503, "site_observation_stale");
  return {
    schema: SITE_OBSERVATION_RESPONSE_SCHEMA,
    requestHash,
    verifierId: input.verifierId,
    requestSha256: input.requestSha256,
    hostname: input.hostname,
    observedAt,
    expiresAt,
    addresses: parsed.addresses as string[],
    txt: parsed.txt,
    peerIpv4: parsed.peerIpv4,
    http: parsed.http,
    https: parsed.https,
  };
}
