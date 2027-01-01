import assert from "node:assert/strict";
import { isIPv4 } from "node:net";
import { getAddress, type Hex } from "viem";
import { canonicalDigest, verifyRecord, type SignedRecord, type TrustAnchor } from "../record-signing.ts";
import type { VerifyLogin } from "../../packages/community/accounts.ts";
import { CommunityError } from "../../packages/community/common.ts";
import { namedHost } from "../../packages/community/named-host.ts";
import { ordinarySignInMessage } from "../../packages/community/ordinary-sign-in.ts";
import { selectedNetwork } from "../network.ts";

export interface SiteRequest {
  schema: "pirate.web2-site-request/1";
  chainId: number;
  audience: string;
  nonce: string;
  origin: string;
  hostnameMode: "web2";
  installationId: string;
  shipmentSha256: string;
  uid: number;
  service: string;
  draft: { hostname: string; serverIpv4: string; features: string[]; comments: boolean };
}

export interface SiteRelease {
  network?: string;
  audience: string;
  sourceHead: string;
  shipmentSha256: string;
  trust: TrustAnchor;
}

export interface SiteLogin {
  requestSha256: string;
  controller: string;
  signature: Hex;
  issuedAt: number;
  expiresAt: number;
}

export interface SiteObservation {
  requestSha256: string;
  hostname: string;
  observedAt: number;
  expiresAt: number;
}

export interface SiteEvidence {
  schema: "pirate.web2-site-evidence/1";
  request: SiteRequest;
  controller: string;
  issuedAt: number;
  expiresAt: number;
  nameControlled: true;
  reachable: true;
}

// Only service code supplies these lookups. They read independently authenticated
// observations by digest. None may resolve or connect to an input destination.
// Times are Unix seconds. currentLogin must exclude signed-out or replaced sessions.
export interface Authority {
  currentLogin(id: string): Promise<SiteLogin | null>;
  verifyLogin: VerifyLogin;
  // Complete A and AAAA answer set and the control TXT value for this name.
  dns(id: string): Promise<SiteObservation & { addresses: string[]; txt: string } | null>;
  // Challenge responses observed externally at this peer on ports 80 and 443.
  reachability(id: string): Promise<SiteObservation & { peerIpv4: string; http: string; https: string } | null>;
  sign(body: SiteEvidence): SignedRecord<SiteEvidence>;
  now?: () => number;
}

const features = new Set(["study", "karaoke", "dance", "live", "rewards", "telegram"]);
const sha256 = /^[0-9a-f]{64}$/;
// Match account-signature-verifier.ts / web2-wallet.ts (up to 16 KiB wrapped ERC-6492/ERC-8010 signatures)
// while keeping the existing 65-byte lower bound.
const siteSignature = /^0x(?:[0-9a-fA-F]{2}){65,16384}(?![\s\S])/;
const maxLoginBodyBytes = 40 * 1024;
const maxLogoutBodyBytes = 36 * 1024;
const invalid = "site_request_invalid";
const unavailable = "site_evidence_unavailable";

function closed(value: unknown, keys: string[]) {
  assert(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), invalid);
}

function publicPeer(ip: string) {
  if (typeof ip !== "string" || !isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

export function validateSiteRequest(input: unknown, release: SiteRelease, chainId: number): asserts input is SiteRequest {
  closed(input, ["schema", "chainId", "audience", "nonce", "origin", "hostnameMode",
    "installationId", "shipmentSha256", "uid", "service", "draft"]);
  const r = input as SiteRequest;
  assert(r.schema === "pirate.web2-site-request/1" && r.chainId === chainId && r.hostnameMode === "web2" &&
    r.audience === release.audience && r.service === release.audience + "/install/v1/" + release.sourceHead &&
    r.shipmentSha256 === release.shipmentSha256 && Number.isSafeInteger(r.uid) && r.uid > 0 &&
    typeof r.installationId === "string" && /^[0-9a-f]{32}$/.test(r.installationId) &&
    typeof r.nonce === "string" && sha256.test(r.nonce), invalid);
  closed(r.draft, ["hostname", "serverIpv4", "features", "comments"]);
  const { hostname, serverIpv4, features: selected, comments } = r.draft;
  assert(typeof hostname === "string" && hostname.length <= 200 && hostname.includes(".") && namedHost(hostname) &&
    !hostname.endsWith(".eth") && !hostname.endsWith(".localhost") && r.origin === "https://" + hostname &&
    publicPeer(serverIpv4) && typeof comments === "boolean" && Array.isArray(selected) &&
    selected.length <= features.size && new Set(selected).size === selected.length &&
    selected.every(f => features.has(f)) &&
    (selected.includes("dance") || !(selected.includes("study") || selected.includes("karaoke"))), invalid);
}

export function siteScope(request: SiteRequest) {
  const { nonce: _nonce, ...scope } = request;
  return scope;
}

export function siteChallenges(request: SiteRequest, controller: string) {
  const requestSha256 = canonicalDigest(request);
  const siteScopeSha256 = canonicalDigest(siteScope(request));
  return {
    dns: {
      recordType: "TXT" as const,
      name: `_pirate-site.${request.draft.hostname}`,
      // Bind DNS TXT to the pending site scope (excluding the short-lived login nonce)
      // plus controller so an owner does not have to re-edit DNS after a short login
      // expires during DNS propagation or ACME certificate issuance, while any change
      // to controller, hostname, IPv4, installation, draft, or release invalidates it.
      value: canonicalDigest({ purpose: "pirate.web2-site-dns/1", siteScopeSha256, controller }),
    },
    http: {
      url: `http://${request.draft.hostname}/.well-known/pirate-site-challenge`,
      value: canonicalDigest({ purpose: "pirate.web2-site-http/1", requestSha256, controller }),
    },
    https: {
      url: `https://${request.draft.hostname}/.well-known/pirate-site-challenge`,
      value: canonicalDigest({ purpose: "pirate.web2-site-https/1", requestSha256, controller }),
    },
  };
}

function fresh(start: number, end: number, now: number) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= now && now < end && end <= start + 300;
}

export function createSiteIssuer(pins: SiteRelease, authority: Authority) {
  const release = structuredClone(pins);
  const network = selectedNetwork(release.network ?? "testnet");
  const now = authority.now ?? (() => Math.floor(Date.now() / 1000));
  const url = new URL(release.audience);
  assert(url.protocol === "https:" && url.origin === release.audience && namedHost(url.hostname) &&
    /^[0-9a-f]{40}$/.test(release.sourceHead) && sha256.test(release.shipmentSha256) &&
    release.trust.keyId && release.trust.spki, unavailable);

  return async (input: unknown): Promise<SignedRecord<SiteEvidence>> => {
    const request = structuredClone(input);
    validateSiteRequest(request, release, network.chainId);
    const id = canonicalDigest(request);
    const login = structuredClone(await authority.currentLogin(id));
    assert(login && login.requestSha256 === id && fresh(login.issuedAt, login.expiresAt, now()) &&
      typeof login.controller === "string" && /^0x(?!0{40})[0-9a-f]{40}$/.test(login.controller) &&
      typeof login.signature === "string" && siteSignature.test(login.signature), unavailable);
    const { controller } = login;
    const account = getAddress(controller);
    const message = ordinarySignInMessage(request.origin, account, request.nonce, login.issuedAt * 1000);
    assert(await authority.verifyLogin(account, message, login.signature) === true, unavailable);

    const [dns, reach] = await Promise.all([authority.dns(id), authority.reachability(id)]);
    const expected = siteChallenges(request, controller);
    const { hostname, serverIpv4 } = request.draft;
    assert(dns && reach && dns.hostname === hostname && reach.hostname === hostname &&
      dns.requestSha256 === id && reach.requestSha256 === id &&
      Array.isArray(dns.addresses) && dns.addresses.length === 1 && dns.addresses[0] === serverIpv4 &&
      dns.txt === expected.dns.value && reach.peerIpv4 === serverIpv4 &&
      reach.http === expected.http.value && reach.https === expected.https.value,
      unavailable);

    // The session can change while the provider reads or proof verification run.
    const current = await authority.currentLogin(id);
    const issuedAt = now();
    assert(current && canonicalDigest(current) === canonicalDigest(login) &&
      fresh(login.issuedAt, login.expiresAt, issuedAt) && fresh(dns.observedAt, dns.expiresAt, issuedAt) &&
      fresh(reach.observedAt, reach.expiresAt, issuedAt), unavailable);
    const expiresAt = Math.min(login.expiresAt, dns.expiresAt, reach.expiresAt);
    const body: SiteEvidence = { schema: "pirate.web2-site-evidence/1", request, controller, issuedAt, expiresAt,
      nameControlled: true, reachable: true };
    const signed = authority.sign(structuredClone(body));
    assert(canonicalDigest(verifyRecord(signed, release.trust)) === canonicalDigest(body) &&
      now() < expiresAt, unavailable);
    return signed;
  };
}

export interface SiteEvidenceRouteSource {
  origin: string;
  issue(input: unknown): Promise<SignedRecord<SiteEvidence>>;
}

export interface SiteLoginRouteSource {
  release: SiteRelease;
  verifyLogin: VerifyLogin;
  saveLogin(record: SiteLogin & { origin: string }): Promise<void>;
  readLogin(requestSha256: string): Promise<(SiteLogin & { origin: string }) | null>;
  readLoginState?(requestSha256: string): Promise<(SiteLogin & { origin: string; revoked: boolean }) | null>;
  revokeLogin(requestSha256: string): Promise<void>;
  now?: () => number;
}

const routeHeaders = { "cache-control": "no-store" };
const routeError = (status: number, error: string) => Response.json({ error }, { status, headers: routeHeaders });

async function readCompactJson(request: Request, maxBytes = 16 * 1024): Promise<unknown> {
  if (request.headers.get("content-type") !== "application/json" || request.headers.has("content-encoding") || !request.body) {
    throw new Error(invalid);
  }
  const reader = request.body.getReader();
  const buf = Buffer.alloc(maxBytes);
  let len = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (len + value.length > buf.length) throw new Error(invalid);
      buf.set(value, len);
      len += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const raw = buf.subarray(0, len);
  const parsed = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw));
  assert(raw.equals(Buffer.from(JSON.stringify(parsed))), invalid);
  return parsed;
}

export async function siteEvidenceLoginRoute(request: Request, source?: SiteLoginRouteSource): Promise<Response> {
  if (request.method !== "POST") return routeError(405, "post_required");
  if (!source) return routeError(503, unavailable);
  const url = new URL(request.url);
  if (request.url !== source.release.audience + "/v1/site-evidence/login" ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      request.headers.has("cookie")) {
    return routeError(404, "unknown_endpoint");
  }
  let parsed: unknown;
  try {
    parsed = await readCompactJson(request, maxLoginBodyBytes);
  } catch {
    return routeError(400, invalid);
  }
  let network;
  try {
    network = selectedNetwork(source.release.network ?? "testnet");
  } catch {
    return routeError(503, unavailable);
  }
  const now = source.now ?? (() => Math.floor(Date.now() / 1000));
  let body: {
    schema: string;
    request: SiteRequest;
    controller: string;
    issuedAt: number;
    expiresAt: number;
    signature: Hex;
  };
  try {
    closed(parsed, ["schema", "request", "controller", "issuedAt", "expiresAt", "signature"]);
    body = parsed as typeof body;
    assert(body.schema === "pirate.web2-site-login/1", invalid);
    validateSiteRequest(body.request, source.release, network.chainId);
    assert(
      typeof body.controller === "string" && /^0x(?!0{40})[0-9a-f]{40}$/.test(body.controller) &&
        typeof body.signature === "string" && siteSignature.test(body.signature) &&
        fresh(body.issuedAt, body.expiresAt, now()),
      invalid,
    );
  } catch {
    return routeError(400, invalid);
  }
  try {
    const account = getAddress(body.controller);
    const message = ordinarySignInMessage(body.request.origin, account, body.request.nonce, body.issuedAt * 1000);
    assert(await source.verifyLogin(account, message, body.signature) === true, "login_invalid");
  } catch {
    return routeError(403, "site_login_invalid");
  }
  try {
    const requestSha256 = canonicalDigest(body.request);
    const prior = source.readLoginState
      ? await source.readLoginState(requestSha256)
      : await source.readLogin(requestSha256).then((row) => (row ? { ...row, revoked: false } : null));
    if (prior) {
      if (
        prior.revoked ||
        prior.origin !== body.request.origin ||
        prior.controller !== body.controller ||
        body.issuedAt <= prior.issuedAt ||
        body.signature === prior.signature
      ) {
        return routeError(403, "site_login_invalid");
      }
    }
    await source.saveLogin({
      requestSha256,
      origin: body.request.origin,
      controller: body.controller,
      signature: body.signature,
      issuedAt: body.issuedAt,
      expiresAt: body.expiresAt,
    });
    const challenges = siteChallenges(body.request, body.controller);
    const reply = {
      schema: "pirate.web2-site-challenges/1",
      requestSha256,
      controller: body.controller,
      issuedAt: body.issuedAt,
      expiresAt: body.expiresAt,
      ...challenges,
    };
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { ...routeHeaders, "content-type": "application/json" },
    });
  } catch (error) {
    if (error instanceof CommunityError && error.status === 403) {
      return routeError(403, error.code);
    }
    return routeError(503, unavailable);
  }
}

export async function siteEvidenceLogoutRoute(request: Request, source?: SiteLoginRouteSource): Promise<Response> {
  if (request.method !== "POST") return routeError(405, "post_required");
  if (!source) return routeError(503, unavailable);
  const url = new URL(request.url);
  if (request.url !== source.release.audience + "/v1/site-evidence/logout" ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      request.headers.has("cookie")) {
    return routeError(404, "unknown_endpoint");
  }
  let parsed: unknown;
  try {
    parsed = await readCompactJson(request, maxLogoutBodyBytes);
  } catch {
    return routeError(400, invalid);
  }
  const now = source.now ?? (() => Math.floor(Date.now() / 1000));
  let body: {
    schema: string;
    requestSha256: string;
    controller: string;
    issuedAt: number;
    signature: Hex;
  };
  try {
    closed(parsed, ["schema", "requestSha256", "controller", "issuedAt", "signature"]);
    body = parsed as typeof body;
    assert(
      body.schema === "pirate.web2-site-logout/1" &&
        typeof body.requestSha256 === "string" && sha256.test(body.requestSha256) &&
        typeof body.controller === "string" && /^0x(?!0{40})[0-9a-f]{40}$/.test(body.controller) &&
        typeof body.signature === "string" && siteSignature.test(body.signature) &&
        Number.isSafeInteger(body.issuedAt) && body.issuedAt <= now() && now() < body.issuedAt + 300,
      invalid,
    );
  } catch {
    return routeError(400, invalid);
  }
  try {
    const existing = await source.readLogin(body.requestSha256);
    if (!existing || existing.controller !== body.controller) return routeError(403, "site_login_invalid");
    const account = getAddress(body.controller);
    const message = ordinarySignInMessage(existing.origin, account, body.requestSha256, body.issuedAt * 1000);
    assert(await source.verifyLogin(account, message, body.signature) === true, "login_invalid");
    await source.revokeLogin(body.requestSha256);
    return new Response(JSON.stringify({ schema: "pirate.web2-site-logout-result/1", revoked: true }), {
      status: 200,
      headers: { ...routeHeaders, "content-type": "application/json" },
    });
  } catch {
    return routeError(403, "site_login_invalid");
  }
}

export async function siteEvidenceRoute(request: Request, source?: SiteEvidenceRouteSource): Promise<Response> {
  if (request.method !== "POST") return routeError(405, "post_required");
  if (!source) return routeError(503, unavailable);
  const url = new URL(request.url);
  if (request.url !== source.origin + "/v1/site-evidence" ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      request.headers.has("cookie")) {
    return routeError(404, "unknown_endpoint");
  }
  let parsed: unknown;
  try {
    parsed = await readCompactJson(request);
  } catch {
    return routeError(400, invalid);
  }
  try {
    const signed = await source.issue(parsed);
    return new Response(JSON.stringify(signed), {
      status: 200,
      headers: { ...routeHeaders, "content-type": "application/json" },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg === invalid) return routeError(400, invalid);
    return routeError(503, unavailable);
  }
}
