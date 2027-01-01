import type { Hex } from "viem";
import {
  parseEntranceHostname,
  verifyEntranceDnssecChain,
} from "../../packages/community-names/hns-entrance-records.ts";
import { bytes32, canonical, exact, hashJson, integer, object } from "../../packages/community/common.ts";
import {
  authenticate,
  checkChallenge,
  lifetimeMs,
  verifierKeys,
  verifyTag,
} from "../../packages/community/hns-verifier-exchange.ts";
import { selectedNetwork, type ActiveNetworkProfile } from "../network.ts";
import type { SharedVerifier } from "../registration.ts";
import {
  assertPublicIpv4,
  assertPublicOrigin,
  assertServiceOrigin,
  assertSpkiSha256,
  MAX_OBSERVATION_LINE_BYTES,
  MAX_READBACK_BYTES,
  MAX_REQUEST_BYTES,
  refuse,
  VerifierRefusal,
  verifyPeerLeafCertificate,
} from "./safety.ts";
import type {
  HandshakeAuthorityResolver,
  InstallationObservation,
  InstallationObservationRequest,
  InstallationVerifierOptions,
  ObservationAuthority,
  PinnedTlsResponse,
  Web2Resolver,
} from "./types.ts";

export { createPinnedTlsTransport, type PinnedTlsConnectOptions, type PinnedTlsConnector } from "./transport.ts";
export {
  assertPublicIpv4,
  assertPublicOrigin,
  assertServiceOrigin,
  assertSpkiSha256,
  MAX_OBSERVATION_LINE_BYTES,
  MAX_READBACK_BYTES,
  MAX_REQUEST_BYTES,
  VerifierRefusal,
  verifyPeerLeafCertificate,
} from "./safety.ts";
export type {
  EntranceDnssecResponses,
  HandshakeAuthorityResolver,
  HandshakeControlAndResolution,
  InstallationObservation,
  InstallationObservationRequest,
  InstallationVerifierOptions,
  ObservationAuthority,
  ObservationMode,
  PinnedDestinationRequest,
  PinnedInstallationTransport,
  PinnedTlsResponse,
  Web2DnsResolution,
  Web2Resolver,
} from "./types.ts";

const REQUEST_SCHEMA = "pirate.installation-observation-request/1";
const REQUEST_FIELDS = [
  "schema",
  "network",
  "chainId",
  "serviceOrigin",
  "verifierId",
  "mode",
  "enrollmentId",
  "communityId",
  "installationId",
  "origin",
  "planCommitment",
  "challenge",
  "nonce",
  "authorizationHash",
  "previousSequence",
  "issuedAt",
  "validUntil",
] as const;
const MAX_SEEN_REQUESTS = 1024;
const LIFETIME_SECONDS = lifetimeMs / 1000;

function readBodyBytes(body: RequestInit["body"]): Uint8Array {
  if (body instanceof Uint8Array) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  throw new VerifierRefusal(400, "request_body_invalid");
}

function toHeaders(input: Headers | Record<string, string>): Headers {
  if (input instanceof Headers) return input;
  const headers = new Headers();
  for (const [k, v] of Object.entries(input)) {
    refuse(typeof v === "string", 503, "site_header_invalid");
    headers.set(k, v);
  }
  return headers;
}

function hasNoStoreDirective(cacheControl: string | null): boolean {
  if (!cacheControl) return false;
  return cacheControl
    .split(",")
    .some((part) => part.trim().toLowerCase() === "no-store");
}

function validateWeb2Provider(web2: Web2Resolver | undefined): Web2Resolver | undefined {
  if (web2 === undefined) return undefined;
  refuse(
    typeof web2 === "object" &&
      web2 !== null &&
      typeof web2.resolverId === "string" &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(web2.resolverId) &&
      typeof web2.resolve === "function",
    500,
    "web2_resolver_incomplete",
  );
  return web2;
}

function validateHandshakeProvider(
  handshake: HandshakeAuthorityResolver | undefined,
): HandshakeAuthorityResolver | undefined {
  if (handshake === undefined) return undefined;
  refuse(
    typeof handshake === "object" &&
      handshake !== null &&
      typeof handshake.authorityId === "string" &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(handshake.authorityId) &&
      typeof handshake.resolve === "function",
    500,
    "handshake_authority_incomplete",
  );
  return handshake;
}

/** Private installation observation exchange consumed by createRegistration.
 * Validates the authenticated registrar request, resolves only through
 * independently configured providers, pins a verified public IPv4 destination
 * before connecting, checks TLS and peer identity, and signs the observation
 * envelope over the exact bounded fresh readback bytes. */
export function createInstallationVerifier(options: InstallationVerifierOptions): SharedVerifier {
  refuse(
    typeof options.verifierId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(options.verifierId),
    500,
    "verifier_id_invalid",
  );
  const keys = verifierKeys({ requestKey: options.requestKey, answerKey: options.answerKey });
  let network: ActiveNetworkProfile;
  try {
    network = selectedNetwork(options.network);
  } catch {
    throw new VerifierRefusal(500, "verifier_network_unsupported");
  }
  refuse(
    options.chainId === network.chainId,
    500,
    "verifier_network_unsupported",
  );
  const serviceOrigin = assertServiceOrigin(options.serviceOrigin);
  const web2 = validateWeb2Provider(options.web2);
  const handshake = validateHandshakeProvider(options.handshake);
  refuse(web2 !== undefined || handshake !== undefined, 500, "verifier_trust_incomplete");
  refuse(
    typeof options.transport === "object" &&
      options.transport !== null &&
      typeof options.transport.read === "function",
    500,
    "verifier_transport_required",
  );
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const maxClockSkewSeconds = options.maxClockSkewSeconds ?? 1;
  const maxConcurrent = options.maxConcurrent ?? 4;
  refuse(
    Number.isSafeInteger(maxClockSkewSeconds) && maxClockSkewSeconds >= 0 && maxClockSkewSeconds <= 5,
    500,
    "verifier_skew_invalid",
  );
  refuse(
    Number.isSafeInteger(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= 32,
    500,
    "verifier_concurrency_invalid",
  );

  const verifierId = options.verifierId;
  const transport = options.transport;
  const seen = new Map<string, number>();
  let active = 0;

  function readClock(): number {
    const value = clock();
    refuse(Number.isSafeInteger(value) && value > 0, 503, "verifier_clock_invalid");
    return value;
  }

  function parseRequest(bodyBytes: Uint8Array, now: number): {
    request: InstallationObservationRequest;
    requestHash: Hex;
    hostname: string;
    challengePath: string;
  } {
    let decoded: string;
    let parsed: Record<string, unknown>;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
      parsed = object(JSON.parse(decoded));
      exact(parsed, REQUEST_FIELDS);
      refuse(canonical(parsed) === decoded, 400, "request_not_canonical");
    } catch (error) {
      if (error instanceof VerifierRefusal) throw error;
      throw new VerifierRefusal(400, "request_json_invalid");
    }

    refuse(parsed.schema === REQUEST_SCHEMA, 400, "request_schema_invalid");
    refuse(parsed.network === network.stage && parsed.chainId === network.chainId, 403, "request_network_mismatch");
    refuse(parsed.serviceOrigin === serviceOrigin, 403, "request_service_origin_mismatch");
    refuse(parsed.verifierId === verifierId, 403, "request_verifier_mismatch");
    refuse(parsed.mode === "web2" || parsed.mode === "hns-primary", 400, "request_mode_unsupported");

    const mode = parsed.mode;
    const primary = mode === "hns-primary";
    const hostname = assertPublicOrigin(parsed.origin, primary);

    let enrollmentId: Hex;
    let communityId: Hex;
    let installationId: Hex;
    let planCommitment: Hex;
    let nonce: Hex;
    let authorizationHash: Hex;
    let previousSequence: number;
    let issuedAt: number;
    let validUntil: number;
    try {
      enrollmentId = bytes32(parsed.enrollmentId);
      communityId = bytes32(parsed.communityId);
      installationId = bytes32(parsed.installationId);
      planCommitment = bytes32(parsed.planCommitment);
      nonce = bytes32(parsed.nonce);
      authorizationHash = bytes32(parsed.authorizationHash);
      previousSequence = integer(parsed.previousSequence, 0, Number.MAX_SAFE_INTEGER);
      issuedAt = integer(parsed.issuedAt, 1, Number.MAX_SAFE_INTEGER);
      validUntil = integer(parsed.validUntil, 1, Number.MAX_SAFE_INTEGER);
    } catch {
      throw new VerifierRefusal(400, "request_fields_invalid");
    }

    refuse(primary || previousSequence === 0, 400, "web2_sequence_nonzero");
    refuse(validUntil === issuedAt + LIFETIME_SECONDS, 400, "request_window_invalid");
    refuse(issuedAt <= now + maxClockSkewSeconds && now < validUntil, 403, "request_not_fresh");

    const origin = parsed.origin as string;
    const challenge = parsed.challenge;
    try {
      checkChallenge(challenge, origin);
    } catch {
      throw new VerifierRefusal(400, "challenge_invalid");
    }
    const challengeUrl = new URL(challenge);
    refuse(
      challengeUrl.origin === origin &&
        challengeUrl.pathname === "/.well-known/pirate-community.json" &&
        challengeUrl.searchParams.get("enrollmentId") === enrollmentId &&
        challengeUrl.searchParams.get("communityId") === communityId &&
        challengeUrl.searchParams.get("installationId") === installationId &&
        challengeUrl.searchParams.get("nonce") === nonce,
      400,
      "challenge_binding_mismatch",
    );

    const request: InstallationObservationRequest = {
      schema: REQUEST_SCHEMA,
      network: network.stage,
      chainId: network.chainId,
      serviceOrigin,
      verifierId,
      mode,
      enrollmentId,
      communityId,
      installationId,
      origin,
      planCommitment,
      challenge,
      nonce,
      authorizationHash,
      previousSequence,
      issuedAt,
      validUntil,
    };
    return {
      request,
      requestHash: hashJson(request),
      hostname,
      challengePath: challengeUrl.pathname + challengeUrl.search,
    };
  }

  async function resolveDestination(
    request: InstallationObservationRequest,
    requestHash: Hex,
    hostname: string,
    now: number,
    signal: AbortSignal,
  ): Promise<{
    ipv4: string;
    authority: ObservationAuthority;
    expectedSpkiSha256?: readonly string[];
    expiresAt: number;
  }> {
    if (request.mode === "web2") {
      refuse(web2 !== undefined, 503, "web2_mode_disabled");
      const resolved = await web2.resolve({ hostname, requestHash, signal });
      refuse(resolved && typeof resolved === "object", 503, "web2_resolution_missing");
      refuse(resolved.resolverId === web2.resolverId, 503, "web2_resolver_mismatch");
      refuse(resolved.hostname === hostname, 503, "web2_hostname_mismatch");
      refuse(
        Number.isSafeInteger(resolved.observedAt) &&
          Number.isSafeInteger(resolved.expiresAt) &&
          resolved.observedAt <= now + maxClockSkewSeconds &&
          resolved.expiresAt > now,
        503,
        "web2_resolution_stale",
      );
      refuse(
        Array.isArray(resolved.ipv4Addresses) &&
          resolved.ipv4Addresses.length >= 1 &&
          resolved.ipv4Addresses.length <= 8,
        503,
        "web2_resolution_empty",
      );
      // Validate every returned address so a mixed private/public answer is
      // rejected before any connection is attempted.
      const approved = resolved.ipv4Addresses.map((ip) => assertPublicIpv4(ip, "destination_not_public"));
      return {
        ipv4: approved[0]!,
        authority: "web2-dns",
        expiresAt: resolved.expiresAt,
      };
    }

    refuse(handshake !== undefined, 503, "handshake_mode_disabled");
    const parsedName = parseEntranceHostname(hostname);
    refuse(parsedName.hostname === hostname, 400, "hns_origin_invalid");
    const resolved = await handshake.resolve({
      hostname: parsedName.hostname,
      tld: parsedName.tld,
      requestHash,
      signal,
    });
    refuse(resolved && typeof resolved === "object", 503, "handshake_resolution_missing");
    refuse(resolved.authorityId === handshake.authorityId, 503, "handshake_authority_mismatch");
    refuse(
      resolved.hostname === parsedName.hostname && resolved.tld === parsedName.tld,
      503,
      "handshake_hostname_mismatch",
    );
    refuse(
      resolved.controlConfirmed === true && resolved.independentConfirmed === true,
      503,
      "handshake_control_unconfirmed",
    );
    refuse(
      Number.isSafeInteger(resolved.observedAt) &&
        Number.isSafeInteger(resolved.expiresAt) &&
        resolved.observedAt <= now + maxClockSkewSeconds &&
        resolved.expiresAt > now,
      503,
      "handshake_resolution_stale",
    );
    const ipv4 = assertPublicIpv4(resolved.ipv4, "destination_not_public");
    refuse(
      Array.isArray(resolved.expectedSpkiSha256) &&
        resolved.expectedSpkiSha256.length >= 1 &&
        resolved.expectedSpkiSha256.length <= 2,
      503,
      "handshake_tlsa_missing",
    );
    const expectedSpkiSha256 = resolved.expectedSpkiSha256.map((digest) =>
      assertSpkiSha256(digest, "handshake_tlsa_invalid"),
    );

    if (resolved.dnssec !== undefined) {
      const proof = verifyEntranceDnssecChain({
        hostname: parsedName.hostname,
        zone: parsedName.zone,
        parentDs: resolved.dnssec.parentDs,
        responses: resolved.dnssec.responses,
        expectedIpv4: [ipv4],
        expectedIpv6: [],
        expectedSpkiSha256,
        nowSeconds: now,
      });
      refuse(proof.valid, 503, "handshake_dnssec_invalid");
    }

    return {
      ipv4,
      authority: "handshake-control-and-resolution",
      expectedSpkiSha256,
      expiresAt: resolved.expiresAt,
    };
  }

  function validateSiteResponse(
    response: PinnedTlsResponse,
    pinnedIpv4: string,
    hostname: string,
    primary: boolean,
    expectedSpkiSha256: readonly string[] | undefined,
    nowSeconds: number,
  ): { spkiSha256: string; body: Uint8Array } {
    refuse(response && typeof response === "object", 503, "site_response_missing");
    refuse(response.redirected === false, 503, "site_redirect_refused");
    refuse(response.status === 200, 503, "site_status_invalid");
    refuse(response.tlsVerified === true && response.tlsProtocol === "TLSv1.3", 503, "tls_verification_failed");
    refuse(response.peerIpv6 === null, 503, "peer_ipv6_unsupported");
    const peerIpv4 = assertPublicIpv4(response.peerIpv4, "peer_not_public");
    refuse(peerIpv4 === pinnedIpv4, 503, "peer_address_mismatch");

    let certSpki: string | undefined;
    if (response.peerCertificate !== undefined) {
      certSpki = verifyPeerLeafCertificate({
        cert: response.peerCertificate,
        hostname,
        primary,
        nowMs: nowSeconds * 1000,
      }).spkiSha256;
    }
    const reportedSpki =
      response.peerSpkiSha256 !== undefined ? assertSpkiSha256(response.peerSpkiSha256) : undefined;
    refuse(certSpki !== undefined || reportedSpki !== undefined, 503, "peer_spki_missing");
    if (certSpki !== undefined && reportedSpki !== undefined) {
      refuse(certSpki === reportedSpki, 503, "peer_spki_mismatch");
    }
    const spkiSha256 = certSpki ?? reportedSpki!;
    if (expectedSpkiSha256 !== undefined) {
      refuse(expectedSpkiSha256.includes(spkiSha256), 503, "peer_spki_mismatch");
    }

    const headers = toHeaders(response.headers);
    refuse(!headers.has("location"), 503, "site_redirect_refused");
    refuse(!headers.has("content-encoding"), 503, "site_encoding_refused");
    refuse(headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json", 503, "site_content_type_invalid");
    refuse(hasNoStoreDirective(headers.get("cache-control")), 503, "site_cache_control_invalid");
    refuse(!headers.has("age") || headers.get("age") === "0", 503, "site_response_cached");

    refuse(
      response.body instanceof Uint8Array &&
        response.body.byteLength > 0 &&
        response.body.byteLength <= MAX_READBACK_BYTES,
      503,
      "site_body_size_invalid",
    );
    return { spkiSha256, body: response.body };
  }

  return {
    verifierId,
    requestKey: options.requestKey,
    answerKey: options.answerKey,
    async exchange(init: RequestInit): Promise<Response> {
      let acquired = false;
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
        refuse(
          typeof requestTag === "string" && /^[a-f0-9]{64}$/.test(requestTag),
          403,
          "request_tag_invalid",
        );

        const bodyBytes = readBodyBytes(init.body);
        refuse(bodyBytes.byteLength > 0 && bodyBytes.byteLength <= MAX_REQUEST_BYTES, 400, "request_body_size_invalid");

        try {
          await verifyTag(keys.request, requestTag, bodyBytes);
        } catch {
          throw new VerifierRefusal(403, "request_authentication_failed");
        }
        init.signal.throwIfAborted();

        const receivedAt = readClock();
        const { request, requestHash, hostname, challengePath } = parseRequest(bodyBytes, receivedAt);

        for (const [key, until] of seen) {
          if (until <= receivedAt) seen.delete(key);
        }
        refuse(!seen.has(requestHash) && !seen.has(requestTag), 403, "request_replayed");
        refuse(active < maxConcurrent && seen.size + 2 <= MAX_SEEN_REQUESTS, 503, "hns_verifier_busy");

        const rememberUntil = request.validUntil + maxClockSkewSeconds;
        seen.set(requestHash, rememberUntil);
        seen.set(requestTag, rememberUntil);
        active++;
        acquired = true;

        const remainingMs = Math.max(1, (request.validUntil - receivedAt) * 1000);
        const signal = AbortSignal.any([init.signal, AbortSignal.timeout(Math.min(lifetimeMs, remainingMs))]);
        signal.throwIfAborted();

        const destination = await resolveDestination(request, requestHash, hostname, receivedAt, signal);
        signal.throwIfAborted();

        // Final public-IP pin and freshness check immediately before dialing.
        const pinnedIpv4 = assertPublicIpv4(destination.ipv4, "destination_not_public");
        const beforeConnect = readClock();
        refuse(beforeConnect < request.validUntil && beforeConnect < destination.expiresAt, 503, "request_expired");

        const siteResponse = await transport.read({
          ipv4: pinnedIpv4,
          port: 443,
          hostname,
          path: challengePath,
          mode: request.mode,
          expectedSpkiSha256: destination.expectedSpkiSha256,
          signal,
          maxBytes: MAX_READBACK_BYTES,
        });
        signal.throwIfAborted();

        const observedAt = readClock();
        const validUntil = Math.min(request.validUntil, destination.expiresAt);
        refuse(
          observedAt >= request.issuedAt && observedAt < validUntil,
          503,
          "observation_stale",
        );

        const primary = request.mode === "hns-primary";
        const { spkiSha256, body } = validateSiteResponse(
          siteResponse,
          pinnedIpv4,
          hostname,
          primary,
          destination.expectedSpkiSha256,
          observedAt,
        );

        const observation: InstallationObservation = {
          requestHash,
          verifierId,
          observedAt,
          validUntil,
          authority: destination.authority,
          tlsVerified: true,
          peer: { ipv4: pinnedIpv4, ipv6: null, spkiSha256 },
        };

        const headerBytes = new TextEncoder().encode(canonical(observation) + "\n");
        refuse(headerBytes.byteLength > 0 && headerBytes.byteLength < MAX_OBSERVATION_LINE_BYTES, 503, "observation_too_large");

        const answerBytes = new Uint8Array(headerBytes.byteLength + body.byteLength);
        answerBytes.set(headerBytes, 0);
        answerBytes.set(body, headerBytes.byteLength);

        const answerTag = await authenticate(keys.answer, answerBytes, requestTag);
        signal.throwIfAborted();

        return new Response(answerBytes, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            age: "0",
            "x-pirate-answer": answerTag,
          },
        });
      } catch (error) {
        const status = error instanceof VerifierRefusal ? error.status : 503;
        const reason = error instanceof VerifierRefusal ? error.reason : "hns_verifier_unavailable";
        return new Response(null, {
          status,
          headers: {
            "cache-control": "no-store",
            "x-pirate-verifier": reason,
          },
        });
      } finally {
        if (acquired) active--;
      }
    },
  };
}
