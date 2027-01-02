import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign as cryptoSign, X509Certificate } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import type { TLSSocket } from "node:tls";
import { Miniflare } from "miniflare";
import type { Hex } from "viem";
import { canonical, hashJson, publicId } from "../../packages/community/common.ts";
import { enrollmentTypedData } from "../../packages/community/hosted-enrollment.ts";
import { loadEnrollment } from "../../packages/community/hosted-enrollment-store.ts";
import { authenticate } from "../../packages/community/hns-verifier-exchange.ts";
import { installationPlanCommitmentTypedData } from "../../packages/community/web2-installation-commitment.ts";
import { primaryConfiguration, primaryRuntime } from "../../services/hosted-primary-runtime.ts";
import { hostedFixture } from "../../test/fixtures/hosted-community-enrollment.ts";
import { createRegistration } from "../registration.ts";
import { migrate } from "../stack/offline.ts";
import {
  createInstallationVerifier,
  createPinnedTlsTransport,
  VerifierRefusal,
  type HandshakeAuthorityResolver,
  type InstallationObservationRequest,
  type PinnedDestinationRequest,
  type PinnedInstallationTransport,
  type PinnedTlsResponse,
  type Web2Resolver,
} from "./index.ts";

// Dynamic P-256 X.509 v3 leaf certificate builder for offline TLS verification tests.
function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  if (len < 256) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...parts: Buffer[]): Buffer { return derTag(0x30, Buffer.concat(parts)); }
function derSet(...parts: Buffer[]): Buffer { return derTag(0x31, Buffer.concat(parts)); }
function derInt(bytes: Buffer): Buffer {
  return derTag(0x02, bytes[0]! >= 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
}
function derBitString(bytes: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes])); }
function derOctetString(bytes: Buffer): Buffer { return derTag(0x04, bytes); }
function derOid(bytes: readonly number[]): Buffer { return derTag(0x06, Buffer.from(bytes)); }
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const str = String(date.getUTCFullYear() % 100).padStart(2, "0") +
    pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) +
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + "Z";
  return derTag(0x17, Buffer.from(str, "ascii"));
}
function derContext(num: number, content: Buffer, constructed = true): Buffer {
  return derTag((constructed ? 0xa0 : 0x80) | num, content);
}

function makeLeafCert(options: {
  hostname: string;
  nowSeconds: number;
  isCa?: boolean;
  expired?: boolean;
  sanOverride?: readonly string[];
}): { cert: X509Certificate; spkiSha256: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(options.hostname, "utf8")))));
  const nowMs = options.nowSeconds * 1000;
  const notBeforeMs = options.expired ? nowMs - 7_200_000 : nowMs - 3_600_000;
  const notAfterMs = options.expired ? nowMs - 60_000 : nowMs + 86_400_000 * 30;
  const validity = derSeq(derUtcTime(new Date(notBeforeMs)), derUtcTime(new Date(notAfterMs)));
  const bcValue = options.isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq();
  const sans = options.sanOverride ?? [options.hostname];
  const extensions: Buffer[] = [
    derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctetString(bcValue)),
  ];
  if (sans.length > 0) {
    extensions.push(derSeq(
      derOid([0x55, 0x1d, 0x11]),
      derOctetString(derSeq(...sans.map((item) => derContext(2, Buffer.from(item, "ascii"), false)))),
    ));
  }
  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const tbs = derSeq(
    derContext(0, derInt(Buffer.from([0x02])), true),
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    derContext(3, derSeq(...extensions), true),
  );
  const sig = cryptoSign("sha256", tbs, pair.privateKey);
  const der = derSeq(tbs, sigAlg, derBitString(sig));
  return { cert: new X509Certificate(der), spkiSha256 };
}

function makeSignedRequestInit(
  requestKeyHex: string,
  payload: Record<string, unknown>,
  overrides?: Partial<RequestInit> & { tagOverride?: string; rawBody?: Uint8Array<ArrayBuffer> },
): Promise<RequestInit> {
  const raw = overrides?.rawBody ?? new TextEncoder().encode(canonical(payload));
  const keyBytes = new Uint8Array(requestKeyHex.match(/../g)!.map((p) => parseInt(p, 16)));
  return authenticate(keyBytes, raw).then((tag): RequestInit => ({
    method: "POST",
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
    body: raw,
    ...overrides,
    headers: {
      "content-type": "application/json",
      "x-pirate-request": overrides?.tagOverride ?? tag,
      ...(overrides?.headers as Record<string, string> | undefined),
    },
  }));
}

function baseObservationRequest(now: number, overrides: Partial<InstallationObservationRequest> = {}): InstallationObservationRequest {
  const enrollmentId = overrides.enrollmentId ?? publicId();
  const communityId = overrides.communityId ?? publicId();
  const installationId = overrides.installationId ?? publicId();
  const nonce = overrides.nonce ?? publicId();
  const origin = overrides.origin ?? "https://community.example";
  const challenge = overrides.challenge ??
    `${origin}/.well-known/pirate-community.json?enrollmentId=${enrollmentId}&communityId=${communityId}&installationId=${installationId}&nonce=${nonce}`;
  return {
    schema: "pirate.installation-observation-request/1",
    network: "testnet",
    chainId: 6343,
    serviceOrigin: "https://enroll.invalid",
    verifierId: "testnet-verifier",
    mode: "web2",
    enrollmentId,
    communityId,
    installationId,
    origin,
    planCommitment: publicId(),
    challenge,
    nonce,
    authorizationHash: publicId(),
    previousSequence: 0,
    issuedAt: now,
    validUntil: now + 10,
    ...overrides,
  };
}

test("installation verifier refuses incomplete trust, unapproved destinations, replay and transport faults", async () => {
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");
  let clock = 1_798_800_000;
  let transportCalls = 0;

  const web2Leaf = makeLeafCert({ hostname: "community.example", nowSeconds: clock });
  const hnsLeaf = makeLeafCert({ hostname: "site.community", nowSeconds: clock });
  const otherHnsLeaf = makeLeafCert({ hostname: "site.community", nowSeconds: clock });
  const wrongHostLeaf = makeLeafCert({ hostname: "other.example", nowSeconds: clock });
  const expiredLeaf = makeLeafCert({ hostname: "community.example", nowSeconds: clock, expired: true });

  const noopTransport: PinnedInstallationTransport = {
    async read() {
      transportCalls++;
      return {
        status: 200,
        redirected: false,
        headers: { "content-type": "application/json", "cache-control": "no-store", age: "0" },
        body: new TextEncoder().encode('{"ok":true}'),
        tlsVerified: true,
        tlsProtocol: "TLSv1.3",
        peerIpv4: "93.184.216.34",
        peerIpv6: null,
        peerCertificate: web2Leaf.cert,
        peerSpkiSha256: web2Leaf.spkiSha256,
      };
    },
  };

  // Refuse incomplete trust or non-testnet configuration at construction.
  assert.throws(
    () => createInstallationVerifier({
      verifierId: "v1", requestKey, answerKey, network: "testnet", chainId: 6343,
      serviceOrigin: "https://enroll.invalid", transport: noopTransport,
    }),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_trust_incomplete",
  );
  assert.throws(
    () => createInstallationVerifier({
      verifierId: "v1", requestKey, answerKey, network: "mainnet" as "testnet", chainId: 6343,
      serviceOrigin: "https://enroll.invalid",
      web2: { resolverId: "r1", resolve: async () => { throw new Error("unused"); } },
      transport: noopTransport,
    }),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_network_unsupported",
  );
  assert.throws(
    () => createInstallationVerifier({
      verifierId: "v1", requestKey, answerKey: requestKey, network: "testnet", chainId: 6343,
      serviceOrigin: "https://enroll.invalid",
      web2: { resolverId: "r1", resolve: async () => { throw new Error("unused"); } },
      transport: noopTransport,
    }),
  );

  // Web2-only verifier refuses hns-primary before touching transport.
  let web2Addresses: string[] = ["93.184.216.34"];
  let web2ExpiresAt = clock + 60;
  let web2ResolverCalls = 0;
  const web2Only = createInstallationVerifier({
    verifierId: "testnet-verifier",
    requestKey,
    answerKey,
    network: "testnet",
    chainId: 6343,
    serviceOrigin: "https://enroll.invalid",
    clock: () => clock,
    web2: {
      resolverId: "trusted-web2-dns",
      async resolve({ hostname }) {
        web2ResolverCalls++;
        return {
          resolverId: "trusted-web2-dns",
          hostname,
          ipv4Addresses: web2Addresses,
          observedAt: clock,
          expiresAt: web2ExpiresAt,
        };
      },
    },
    transport: noopTransport,
  });

  const hnsReq = baseObservationRequest(clock, { mode: "hns-primary", origin: "https://site.community" });
  const unsupportedMode = await web2Only.exchange(await makeSignedRequestInit(requestKey, hnsReq as unknown as Record<string, unknown>));
  assert.equal(unsupportedMode.status, 503);
  assert.equal(unsupportedMode.headers.get("x-pirate-verifier"), "handshake_mode_disabled");
  assert.equal(transportCalls, 0);

  // Bad HMAC tag is rejected before resolver or transport.
  const req1 = baseObservationRequest(clock);
  const badTag = await web2Only.exchange(await makeSignedRequestInit(requestKey, req1 as unknown as Record<string, unknown>, {
    tagOverride: "a".repeat(64),
  }));
  assert.equal(badTag.status, 403);
  assert.equal(web2ResolverCalls, 0);
  assert.equal(transportCalls, 0);

  // Stale request is rejected before resolver or transport.
  const staleReq = baseObservationRequest(clock - 20);
  const staleRes = await web2Only.exchange(await makeSignedRequestInit(requestKey, staleReq as unknown as Record<string, unknown>));
  assert.equal(staleRes.status, 403);
  assert.equal(staleRes.headers.get("x-pirate-verifier"), "request_not_fresh");
  assert.equal(web2ResolverCalls, 0);
  assert.equal(transportCalls, 0);

  // Unapproved private/special-use destinations are rejected BEFORE connecting.
  for (const badIps of [
    ["127.0.0.1"],
    ["10.0.0.1"],
    ["169.254.169.254"],
    ["172.16.0.1"],
    ["192.168.1.1"],
    ["100.64.0.1"],
    ["192.0.2.10"],
    ["198.51.100.10"],
    ["203.0.113.10"],
    ["93.184.216.34", "10.0.0.2"],
  ]) {
    web2Addresses = badIps;
    const req = baseObservationRequest(clock);
    const res = await web2Only.exchange(await makeSignedRequestInit(requestKey, req as unknown as Record<string, unknown>));
    assert.equal(res.status, 503, `expected refusal for ${badIps.join(",")}`);
    assert.equal(res.headers.get("x-pirate-verifier"), "destination_not_public");
    assert.equal(transportCalls, 0, `transport must not be called for ${badIps.join(",")}`);
  }
  web2Addresses = ["93.184.216.34"];

  // Expired DNS resolution is rejected before connecting.
  web2ExpiresAt = clock;
  const expiredDnsRes = await web2Only.exchange(await makeSignedRequestInit(requestKey, baseObservationRequest(clock) as unknown as Record<string, unknown>));
  assert.equal(expiredDnsRes.status, 503);
  assert.equal(expiredDnsRes.headers.get("x-pirate-verifier"), "web2_resolution_stale");
  assert.equal(transportCalls, 0);
  web2ExpiresAt = clock + 60;

  // Valid request succeeds once, and exact replay is rejected without a second transport call.
  const validInit = await makeSignedRequestInit(requestKey, req1 as unknown as Record<string, unknown>);
  const ok = await web2Only.exchange(validInit);
  assert.equal(ok.status, 200);
  assert.equal(transportCalls, 1);
  const replayed = await web2Only.exchange(validInit);
  assert.equal(replayed.status, 403);
  assert.equal(replayed.headers.get("x-pirate-verifier"), "request_replayed");
  assert.equal(transportCalls, 1);

  // Transport-level peer, TLS, redirect, cache and certificate mismatches are refused.
  let responseOverride: Partial<PinnedTlsResponse> = {};
  const dualVerifier = createInstallationVerifier({
    verifierId: "testnet-verifier",
    requestKey,
    answerKey,
    network: "testnet",
    chainId: 6343,
    serviceOrigin: "https://enroll.invalid",
    clock: () => clock,
    web2: {
      resolverId: "trusted-web2-dns",
      async resolve({ hostname }) {
        return {
          resolverId: "trusted-web2-dns",
          hostname,
          ipv4Addresses: ["93.184.216.34"],
          observedAt: clock,
          expiresAt: clock + 60,
        };
      },
    },
    handshake: {
      authorityId: "trusted-hns",
      async resolve({ hostname, tld }) {
        return {
          authorityId: "trusted-hns",
          hostname,
          tld,
          controlConfirmed: true,
          independentConfirmed: true,
          ipv4: "198.51.101.42",
          expectedSpkiSha256: [hnsLeaf.spkiSha256],
          observedAt: clock,
          expiresAt: clock + 60,
        };
      },
    },
    transport: {
      async read(target) {
        const isHns = target.mode === "hns-primary";
        const leaf = isHns ? hnsLeaf : web2Leaf;
        return {
          status: 200,
          redirected: false,
          headers: { "content-type": "application/json", "cache-control": "no-store", age: "0" },
          body: new TextEncoder().encode('{"ok":true}'),
          tlsVerified: true,
          tlsProtocol: "TLSv1.3",
          peerIpv4: target.ipv4,
          peerIpv6: null,
          peerCertificate: leaf.cert,
          peerSpkiSha256: leaf.spkiSha256,
          ...responseOverride,
        };
      },
    },
  });

  const faultCases: [string, Partial<PinnedTlsResponse>, Partial<InstallationObservationRequest>?][] = [
    ["peer_address_mismatch", { peerIpv4: "93.184.216.35" }],
    ["peer_ipv6_unsupported", { peerIpv6: "2001:db8::1" }],
    ["tls_verification_failed", { tlsVerified: false }],
    ["tls_verification_failed", { tlsProtocol: "TLSv1.2" }],
    ["site_redirect_refused", { redirected: true }],
    ["site_redirect_refused", { headers: { "content-type": "application/json", "cache-control": "no-store", location: "https://other.example/" } }],
    ["site_response_cached", { headers: { "content-type": "application/json", "cache-control": "no-store", age: "5" } }],
    ["site_cache_control_invalid", { headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } }],
    ["site_encoding_refused", { headers: { "content-type": "application/json", "cache-control": "no-store", "content-encoding": "gzip" } }],
    ["site_body_size_invalid", { body: new Uint8Array(128 * 1024 + 1) }],
    ["tls_hostname_mismatch", { peerCertificate: wrongHostLeaf.cert, peerSpkiSha256: wrongHostLeaf.spkiSha256 }],
    ["tls_certificate_expired", { peerCertificate: expiredLeaf.cert, peerSpkiSha256: expiredLeaf.spkiSha256 }],
    ["tls_certificate_invalid", { peerCertificate: web2Leaf.cert, peerSpkiSha256: web2Leaf.spkiSha256 }, { mode: "hns-primary", origin: "https://site.community" }],
    ["peer_spki_mismatch", { peerCertificate: otherHnsLeaf.cert, peerSpkiSha256: otherHnsLeaf.spkiSha256 }, { mode: "hns-primary", origin: "https://site.community" }],
  ];
  for (const [expectedReason, override, reqOverride] of faultCases) {
    responseOverride = override;
    const req = baseObservationRequest(clock, reqOverride);
    const res = await dualVerifier.exchange(await makeSignedRequestInit(requestKey, req as unknown as Record<string, unknown>));
    assert.equal(res.status, 503, `fault ${expectedReason}`);
    assert.equal(res.headers.get("x-pirate-verifier"), expectedReason);
  }
});

test("createPinnedTlsTransport pins public destination and verifies TLS 1.3 socket before HTTP GET", async () => {
  const clock = 1_798_800_000;
  const leaf = makeLeafCert({ hostname: "site.community", nowSeconds: clock });
  const receivedTargets: PinnedDestinationRequest[] = [];
  const connectCalls: { host: string; port: number; servername: string }[] = [];

  function makeFakeTlsSocket(options: {
    remoteAddress: string;
    authorized: boolean;
    protocol: string;
    cert: X509Certificate;
    httpReply: string;
  }): TLSSocket {
    let sent = false;
    const stream = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        if (!sent) {
          sent = true;
          queueMicrotask(() => {
            stream.push(Buffer.from(options.httpReply, "utf8"));
            stream.push(null);
          });
        }
        callback();
      },
    }) as unknown as TLSSocket;
    Object.defineProperty(stream, "authorized", { value: options.authorized });
    Object.defineProperty(stream, "remoteAddress", { value: options.remoteAddress });
    (stream as unknown as { getProtocol: () => string }).getProtocol = () => options.protocol;
    (stream as unknown as { getPeerX509Certificate: () => X509Certificate }).getPeerX509Certificate = () => options.cert;
    (stream as unknown as { setTimeout: () => TLSSocket }).setTimeout = () => stream;
    (stream as unknown as { setNoDelay: () => TLSSocket }).setNoDelay = () => stream;
    (stream as unknown as { setKeepAlive: () => TLSSocket }).setKeepAlive = () => stream;
    queueMicrotask(() => stream.emit("secureConnect"));
    return stream;
  }

  let nextReply =
    "HTTP/1.1 200 OK\r\n" +
    "Content-Type: application/json\r\n" +
    "Cache-Control: no-store\r\n" +
    "Age: 0\r\n" +
    "Content-Length: 14\r\n" +
    "Connection: close\r\n\r\n" +
    '{"hello":true}';
  let nextRemoteAddress = "198.51.101.42";

  const transport = createPinnedTlsTransport({
    clock: () => clock,
    connectTls(opts) {
      connectCalls.push({ host: opts.host, port: opts.port, servername: opts.servername });
      return makeFakeTlsSocket({
        remoteAddress: nextRemoteAddress,
        authorized: true,
        protocol: "TLSv1.3",
        cert: leaf.cert,
        httpReply: nextReply,
      });
    },
  });

  const target: PinnedDestinationRequest = {
    ipv4: "198.51.101.42",
    port: 443,
    hostname: "site.community",
    path: `/.well-known/pirate-community.json?enrollmentId=${publicId()}&communityId=${publicId()}&installationId=${publicId()}&nonce=${publicId()}`,
    mode: "hns-primary",
    expectedSpkiSha256: [leaf.spkiSha256],
    signal: AbortSignal.timeout(5000),
    maxBytes: 128 * 1024,
  };
  receivedTargets.push(target);

  const ok = await transport.read(target);
  assert.equal(ok.status, 200);
  assert.equal(ok.peerIpv4, "198.51.101.42");
  assert.equal(ok.peerSpkiSha256, leaf.spkiSha256);
  assert.equal(new TextDecoder().decode(ok.body), '{"hello":true}');
  assert.deepEqual(connectCalls, [{ host: "198.51.101.42", port: 443, servername: "site.community" }]);

  // Unapproved private IPv4 is refused BEFORE connectTls is invoked.
  await assert.rejects(
    transport.read({ ...target, ipv4: "127.0.0.1" }),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "destination_not_public",
  );
  assert.equal(connectCalls.length, 1);

  // Peer IPv4 mismatch after TLS handshake is refused.
  nextRemoteAddress = "198.51.101.99";
  await assert.rejects(
    transport.read(target),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "peer_address_mismatch",
  );
  nextRemoteAddress = "198.51.101.42";

  // Redirect response over TLS is refused.
  nextReply =
    "HTTP/1.1 302 Found\r\n" +
    "Location: https://other.example/\r\n" +
    "Content-Length: 0\r\n" +
    "Connection: close\r\n\r\n";
  await assert.rejects(
    transport.read(target),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "site_status_invalid",
  );
});

test("real createRegistration consumes createInstallationVerifier for independent web2 and hns-primary sites", async (t) => {
  const f = await hostedFixture({}, { chainId: 6343 });
  t.after(() => f.close());
  const directory = await mkdtemp(join(tmpdir(), "verifier-reg-"));
  const storage = new Miniflare({
    modules: true,
    script: "export default {}",
    compatibilityDate: "2026-08-06",
    d1Persist: directory,
    d1Databases: { DB: "registrar", COMMUNITIES: "communities" },
  });
  t.after(() => storage.dispose());
  const journal = await storage.getD1Database("DB");
  const communities = await storage.getD1Database("COMMUNITIES");
  const schemaContext = await migrate(journal, communities);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const route = {
    origin: "https://unused.example",
    endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE",
    serviceId: randomUUID(),
  };
  const primary = primaryConfiguration({
    keyId: "fixture",
    routes: [route],
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  });
  const signer = primaryRuntime(primary, {
    HOSTED_PRIMARY_KEYS: JSON.stringify({
      privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    }),
  });

  const webOrigin = "https://community.example";
  const hnsOrigin = "https://site.community";
  const webHost = "community.example";
  const hnsHost = "site.community";

  const webLeaf = makeLeafCert({ hostname: webHost, nowSeconds: f.state.clock });
  let hnsLeaf = makeLeafCert({ hostname: hnsHost, nowSeconds: f.state.clock });

  let webIp = "93.184.216.34";
  let hnsIp = "198.51.101.42";
  let hnsControlConfirmed = true;
  let webResolutionExpired = false;
  let siteFault: "" | "stale-header" | "changed-proof" | "wrong-identity" | "wrong-spki" = "";
  let transportReads = 0;
  const observedTargets: PinnedDestinationRequest[] = [];

  const web2Resolver: Web2Resolver = {
    resolverId: "offline-web2-dns",
    async resolve({ hostname }) {
      assert.equal(hostname, webHost);
      return {
        resolverId: "offline-web2-dns",
        hostname,
        ipv4Addresses: [webIp],
        observedAt: f.state.clock,
        expiresAt: webResolutionExpired ? f.state.clock : f.state.clock + 60,
      };
    },
  };

  const handshakeResolver: HandshakeAuthorityResolver = {
    authorityId: "offline-hns-authority",
    async resolve({ hostname, tld }) {
      assert.equal(hostname, hnsHost);
      assert.equal(tld, "community");
      return {
        authorityId: "offline-hns-authority",
        hostname,
        tld,
        controlConfirmed: hnsControlConfirmed as true,
        independentConfirmed: true,
        ipv4: hnsIp,
        expectedSpkiSha256: [hnsLeaf.spkiSha256],
        observedAt: f.state.clock,
        expiresAt: f.state.clock + 60,
      };
    },
  };

  const sitesByIp = new Map<string, string>();
  const refreshSiteMap = () => {
    sitesByIp.clear();
    sitesByIp.set(webIp, webOrigin);
    sitesByIp.set(hnsIp, hnsOrigin);
  };
  refreshSiteMap();

  const transport: PinnedInstallationTransport = {
    async read(target) {
      transportReads++;
      observedTargets.push(target);
      const expectedOrigin = sitesByIp.get(target.ipv4);
      assert.equal(expectedOrigin, "https://" + target.hostname, "pinned IP must match site");
      const challengeUrl = expectedOrigin + target.path;

      // Read the real signed installation readback from the disposable fixture site.
      const reply = await f.runtime.readInstallation!(challengeUrl);
      let bodyBytes = new Uint8Array(await reply.arrayBuffer());

      if (siteFault === "changed-proof") {
        // Tamper with the signed publisher proof nonce.
        const doc = JSON.parse(new TextDecoder().decode(bodyBytes));
        doc.proof.nonce = publicId();
        bodyBytes = new TextEncoder().encode(JSON.stringify(doc));
      } else if (siteFault === "wrong-identity") {
        // Serve a different communityId in the readback payload.
        const doc = JSON.parse(new TextDecoder().decode(bodyBytes));
        doc.proof.communityId = publicId();
        bodyBytes = new TextEncoder().encode(JSON.stringify(doc));
      }

      const leaf = target.mode === "hns-primary" ? hnsLeaf : webLeaf;
      const presentedLeaf = siteFault === "wrong-spki" ? webLeaf : leaf;

      return {
        status: 200,
        redirected: false,
        headers: siteFault === "stale-header"
          ? { "content-type": "application/json", "cache-control": "no-store", age: "45" }
          : { "content-type": "application/json", "cache-control": "no-store", age: "0" },
        body: bodyBytes,
        tlsVerified: true,
        tlsProtocol: "TLSv1.3",
        peerIpv4: target.ipv4,
        peerIpv6: null,
        peerCertificate: presentedLeaf.cert,
        peerSpkiSha256: presentedLeaf.spkiSha256,
      };
    },
  };

  const verifier = createInstallationVerifier({
    verifierId: "testnet-offline-verifier",
    requestKey: randomBytes(32).toString("hex"),
    answerKey: randomBytes(32).toString("hex"),
    network: "testnet",
    chainId: 6343,
    serviceOrigin: f.policy.serviceOrigin,
    clock: () => f.state.clock,
    web2: web2Resolver,
    handshake: handshakeResolver,
    transport,
  });

  f.state.hostFingerprint = "1".repeat(64);
  const handler = createRegistration(
    {
      ...f.runtime,
      schemaContext,
      db: journal,
      primary: signer.primary,
      registrar: { ...f.runtime.registrar, assertCanSign: async () => f.state.clock + 600 },
      readInstallation: async () => assert.fail("registrar must never bypass the private verifier"),
    },
    communities,
    primary,
    2,
    verifier,
  );
  const post = (path: string, body: unknown) => f.post(path, body, handler);

  async function prepareSite(hns: boolean) {
    const actor = hns ? f.accounts.stranger : f.accounts.controller;
    const site = await f.permissionless(
      hns
        ? { origin: hnsOrigin, controller: actor.address, publisher: f.accounts.controller.address }
        : { origin: webOrigin },
    );
    const mode = hns ? { hostnameMode: "hns-primary" } : {};
    const reply = await post("/prepare", { ...site.body, ...mode });
    assert.equal(reply.status, 200, JSON.stringify(reply));
    const e = await loadEnrollment(journal, reply.body.enrollmentId as Hex);
    const auth = { enrollmentId: e.id, controllerSignature: await actor.signTypedData(enrollmentTypedData(e)) };
    const installation = {
      enrollmentId: e.id,
      communityId: site.profile.communityId,
      installationId: site.profile.installationId,
      hostFingerprint: f.state.hostFingerprint,
      generation: 1,
      planId: "web2-" + e.id.slice(2),
      durableScope: "a".repeat(64),
      releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
      releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
      targetDigest: "d".repeat(64),
    };
    const redeem = {
      ...auth,
      ...mode,
      installationCommitment: {
        schema: "pirate.web2-installation-plan-commitment/1",
        ...installation,
        controllerSignature: await actor.signTypedData(installationPlanCommitmentTypedData(e.plan.profile, installation)),
      },
    };
    return { auth, redeem, ...site };
  }

  const [web, hns] = await Promise.all([prepareSite(false), prepareSite(true)]);

  // 1. Rejection BEFORE connecting to an unapproved destination (both modes).
  webIp = "169.254.169.254";
  assert.equal((await post("/redeem", web.redeem)).body.error, "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  webIp = "93.184.216.34";

  hnsIp = "127.0.0.1";
  assert.equal((await post("/redeem", hns.redeem)).body.error, "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  hnsIp = "198.51.101.42";

  // 2. Unconfirmed Handshake control rejected before connecting.
  hnsControlConfirmed = false;
  assert.equal((await post("/redeem", hns.redeem)).body.error, "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  hnsControlConfirmed = true;

  // 3. Stale resolution and stale site response rejected.
  webResolutionExpired = true;
  assert.equal((await post("/redeem", web.redeem)).body.error, "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  webResolutionExpired = false;

  siteFault = "stale-header";
  assert.equal((await post("/redeem", web.redeem)).body.error, "hns_verifier_unavailable");
  assert.equal(transportReads, 1);

  // 4. Changed proof rejected by the real registrar after verifier delivers exact raw bytes.
  siteFault = "changed-proof";
  assert.equal((await post("/redeem", web.redeem)).body.error, "installation_proof_invalid");

  // 5. Wrong identity (readback proof identity mismatch AND TLS peer SPKI mismatch).
  siteFault = "wrong-identity";
  assert.equal((await post("/redeem", web.redeem)).body.error, "installation_proof_invalid");

  siteFault = "wrong-spki";
  assert.equal((await post("/redeem", hns.redeem)).body.error, "hns_verifier_unavailable");
  siteFault = "";

  // Zero admissions or registrations happened during all failed attempts.
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM installation_admissions").first("n"), 0);
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n"), 0);

  // 6. Both independent sites succeed through the real registrar and settle on Anvil.
  for (const site of [web, hns]) {
    const redeemed = await post("/redeem", site.redeem);
    assert.equal(redeemed.status, 200, JSON.stringify(redeemed));
    await f.mine();
    const status = await post("/status", site.auth);
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.equal(!!status.body.primaryApproval, site === hns);
  }

  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM installation_admissions").first("n"), 2);
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n"), 2);

  const webAdmission = await communities
    .prepare("SELECT binding, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(web.auth.enrollmentId)
    .first<{ binding: string; observation: string }>();
  const hnsAdmission = await communities
    .prepare("SELECT binding, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(hns.auth.enrollmentId)
    .first<{ binding: string; observation: string }>();
  assert(webAdmission && hnsAdmission);
  assert.deepEqual(JSON.parse(webAdmission.observation).peer, {
    ipv4: webIp,
    ipv6: null,
    spkiSha256: webLeaf.spkiSha256,
  });
  assert.equal(JSON.parse(webAdmission.observation).authority, "web2-dns");
  assert.deepEqual(JSON.parse(hnsAdmission.observation).peer, {
    ipv4: hnsIp,
    ipv6: null,
    spkiSha256: hnsLeaf.spkiSha256,
  });
  assert.equal(JSON.parse(hnsAdmission.observation).authority, "handshake-control-and-resolution");

  // 7. Handshake primary move (/primary-recheck) rotates public IPv4 + leaf cert cleanly.
  f.state.hostFingerprint = "2".repeat(64);
  hnsIp = "198.51.101.77";
  hnsLeaf = makeLeafCert({ hostname: hnsHost, nowSeconds: f.state.clock });
  refreshSiteMap();

  const moveMessage = {
    origin: hnsOrigin,
    communityId: hns.profile.communityId,
    installationId: hns.profile.installationId,
    enrollmentId: hns.auth.enrollmentId,
    previousSequence: "1",
    nonce: publicId(),
    validUntil: String(f.state.clock + 600),
    hostFingerprint: ("0x" + f.state.hostFingerprint) as Hex,
  };
  const moveSig = await f.accounts.stranger.signTypedData({
    domain: { name: "Pirate Handshake Primary", version: "1", chainId: 6343, verifyingContract: f.directory },
    primaryType: "PrimaryRecheck",
    types: {
      PrimaryRecheck: [
        { name: "origin", type: "string" },
        { name: "communityId", type: "bytes32" },
        { name: "installationId", type: "bytes32" },
        { name: "enrollmentId", type: "bytes32" },
        { name: "hostFingerprint", type: "bytes32" },
        { name: "previousSequence", type: "uint64" },
        { name: "nonce", type: "bytes32" },
        { name: "validUntil", type: "uint64" },
      ],
    },
    message: { ...moveMessage, previousSequence: 1n, validUntil: BigInt(moveMessage.validUntil) },
  });
  const moved = await post("/primary-recheck", {
    schema: "pirate.hns-primary-recheck/1",
    message: moveMessage,
    controllerSignature: moveSig,
  });
  assert.equal(moved.status, 200, JSON.stringify(moved));
  const approval = moved.body.primaryApproval as { body: Record<string, unknown> };
  assert.equal(approval.body.sequence, 2);
  assert.equal(approval.body.ipv4, hnsIp);
  assert.equal(approval.body.spkiSha256, hnsLeaf.spkiSha256);
  assert.equal(approval.body.hostFingerprint, f.state.hostFingerprint);

  // 8. Settings readback works independently for both communities.
  const webSettings = await post("/settings", web.auth);
  const hnsSettings = await post("/settings", hns.auth);
  assert.equal(webSettings.status, 200);
  assert.equal(hnsSettings.status, 200);
  assert.equal(webSettings.body.origin, webOrigin);
  assert.equal(hnsSettings.body.origin, hnsOrigin);
  assert.equal(hashJson(webSettings.body) !== hashJson(hnsSettings.body), true);
});
