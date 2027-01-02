import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign as cryptoSign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashText, publicId } from "../packages/community/common.ts";
import { enrollmentTypedData, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { loadEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { installationPlanCommitmentTypedData } from "../packages/community/web2-installation-commitment.ts";
import { primaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { hostedFixture } from "../test/fixtures/hosted-community-enrollment.ts";
import { createPrivateVerifierBinding } from "./installation-verifier/binding.ts";
import {
  createInstallationVerifier,
  type HandshakeAuthorityResolver,
  type PinnedInstallationTransport,
  type Web2Resolver,
} from "./installation-verifier/index.ts";
import { migrate } from "./stack/offline.ts";
import worker from "./worker.ts";

const releaseDigest = "8c7a8d47c93f3f441c0aa473bc0df4be8cd8fd6864eceb7ecb7044568149b45d";

// Dynamic P-256 X.509 v3 leaf certificate builder for disposable TLS fixtures.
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

function makeLeafCert(hostname: string, nowSeconds: number): { cert: X509Certificate; spkiSha256: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(hostname, "utf8")))));
  const nowMs = nowSeconds * 1000;
  const validity = derSeq(derUtcTime(new Date(nowMs - 3_600_000)), derUtcTime(new Date(nowMs + 86_400_000 * 30)));
  const extensions: Buffer[] = [
    derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctetString(derSeq())),
    derSeq(
      derOid([0x55, 0x1d, 0x11]),
      derOctetString(derSeq(derContext(2, Buffer.from(hostname, "ascii"), false))),
    ),
  ];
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

test("shared primary configuration omits static routes while preserving legacy validation", () => {
  const spki = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const shared = primaryConfiguration({ keyId: "shared", spki, routes: [], shared: true });
  assert.deepEqual(shared.routes, []);
  assert.equal(shared.shared, true);
  // Legacy configurations without shared: true still require at least one route or installation.
  assert.throws(() => primaryConfiguration({ keyId: "legacy", spki, routes: [] }), /hosted_primary_configuration_invalid/);
  const route = {
    origin: "https://site.community", endpoint: "https://verifier.invalid/check",
    binding: "HNS_LEGACY", serviceId: randomUUID(),
  };
  assert.throws(() => primaryConfiguration({ keyId: "shared", spki, routes: [route], shared: true }),
    /hosted_primary_configuration_invalid/);
  assert.throws(() => primaryConfiguration({ keyId: "shared", spki, routes: [], shared: false }),
    /hosted_primary_configuration_invalid/);
  const legacy = primaryConfiguration({ keyId: "legacy", spki, routes: [route] });
  assert.equal(legacy.routes.length, 1);
  assert.equal("shared" in legacy, false);
});

test("real Worker entry point joins install availability to unknown Web2 and Handshake registration via real private verifier", async t => {
  const registrarKey = generatePrivateKey();
  const registrarAddress = privateKeyToAddress(registrarKey).toLowerCase() as Hex;
  const f = await hostedFixture({ registrar: registrarAddress, registrarRevision: "2" }, { chainId: 6343 });
  t.after(() => f.close());

  await f.rpc("anvil_setBalance", [registrarAddress, "0x56bc75e2d63100000"]);
  const configureTx = await f.wallet.writeContract({
    address: f.directory,
    abi: f.compiled.CommunityDirectoryV3!.abi,
    functionName: "configureRegistrar",
    args: [registrarAddress, BigInt(Math.floor(Date.now() / 1000) + 30 * 86400), 100n, 1n],
  });
  await f.local.waitForTransactionReceipt({ hash: configureTx });
  await f.mine();

  const directory = await mkdtemp(join(tmpdir(), "central-worker-"));
  const open = () => new Miniflare({
    modules: true, script: "export default {}", compatibilityDate: "2026-08-06",
    d1Persist: directory, d1Databases: { DB: "registrar", COMMUNITIES: "communities" },
  });
  let storage = open();
  t.after(() => storage.dispose());
  let journal = await storage.getD1Database("DB");
  let communities = await storage.getD1Database("COMMUNITIES");
  const schemaContext = await migrate(journal, communities);

  const availabilityDb = openSqliteD1(":memory:");
  t.after(() => availabilityDb.close());
  await availabilityDb.exec(readFileSync("central/availability-route/store.sql", "utf8"));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const primary = primaryConfiguration({
    keyId: "shared-testnet",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    routes: [],
    shared: true,
  });
  const rpcUrl = "https://rpc.invalid/";
  const gatewayUrl = "https://gateway.invalid/ipfs/";
  const configuration = canonical({
    schema: "pirate.hosted-community-runtime/1",
    schemaContext,
    primary,
    policy: policyDocument(f.policy),
    rpcUrl,
    configurationGateway: gatewayUrl,
  });
  const configurationSha256 = hashText(configuration);
  const serviceOrigin = f.policy.serviceOrigin;

  // Route only the configured RPC and IPFS gateway to the offline local fixture.
  // Any direct fetch to a community origin or arbitrary destination fails the test.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (raw === rpcUrl) return realFetch(f.proxyUrl, init);
    if (raw.startsWith(gatewayUrl)) return realFetch(f.proxyUrl + "/ipfs/" + raw.slice(gatewayUrl.length), init);
    if (raw.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    assert.fail("unexpected external or direct installation fetch: " + raw);
  });

  const verifierId = "testnet-shared-verifier";
  const verifierEndpoint = "https://verifier.internal/observe";
  const requestKey = randomBytes(32);
  const answerKey = randomBytes(32);
  const webHost = "community.example";
  const hnsHost = "site.community";
  const webOrigin = `https://${webHost}`;
  const hnsOrigin = `https://${hnsHost}`;
  const nowSec = () => Math.floor(Date.now() / 1000);

  // Disposable external boundary fixtures: Web2 DNS, Handshake authority, and pinned TLS transport.
  let webIp = "93.184.216.34";
  let hnsIp = "198.51.101.42";
  let webLeaf = makeLeafCert(webHost, nowSec());
  let hnsLeaf = makeLeafCert(hnsHost, nowSec());
  const wrongLeaf = makeLeafCert(hnsHost, nowSec());
  let webResolutionExpired = false;
  let hnsControlConfirmed = true;
  let hnsResolutionExpired = false;
  let verifierClockOffset = 0;
  let siteFault = "";
  let bindingFault = "";
  let transportReads = 0;
  let bindingCalls = 0;
  let lastSignedReply: Response | undefined;

  const web2Resolver: Web2Resolver = {
    resolverId: "fixture-web2-dns",
    async resolve({ hostname }) {
      assert.equal(hostname, webHost);
      const tNow = nowSec() + verifierClockOffset;
      return {
        resolverId: "fixture-web2-dns",
        hostname,
        ipv4Addresses: [webIp],
        observedAt: tNow - 1,
        expiresAt: webResolutionExpired ? tNow - 1 : tNow + 120,
      };
    },
  };

  const handshakeResolver: HandshakeAuthorityResolver = {
    authorityId: "fixture-hns-authority",
    async resolve({ hostname, tld }) {
      assert.equal(hostname, hnsHost);
      assert.equal(tld, "community");
      const tNow = nowSec() + verifierClockOffset;
      return {
        authorityId: "fixture-hns-authority",
        hostname,
        tld,
        controlConfirmed: hnsControlConfirmed as true,
        independentConfirmed: true,
        ipv4: hnsIp,
        expectedSpkiSha256: [hnsLeaf.spkiSha256],
        observedAt: tNow - 1,
        expiresAt: hnsResolutionExpired ? tNow - 1 : tNow + 120,
      };
    },
  };

  const transport: PinnedInstallationTransport = {
    async read(target) {
      transportReads++;
      assert.equal(target.port, 443);
      assert.ok(target.signal instanceof AbortSignal);
      if (siteFault === "internal-error") {
        throw new Error("secret-internal-socket-detail:10.0.0.5");
      }
      const isHns = target.hostname === hnsHost;
      assert.equal(target.mode, isHns ? "hns-primary" : "web2");
      assert.equal(target.ipv4, isHns ? hnsIp : webIp);
      const challengeUrl = `https://${target.hostname}${target.path}`;
      const siteReply = await f.runtime.readInstallation!(challengeUrl);
      let bodyBytes = new Uint8Array(await siteReply.arrayBuffer());
      if (siteFault === "wrong-identity") {
        const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
        parsed.proof.installationId = "0x" + "9".repeat(64);
        bodyBytes = new TextEncoder().encode(JSON.stringify(parsed));
      }
      const leaf = siteFault === "wrong-spki" ? wrongLeaf : isHns ? hnsLeaf : webLeaf;
      const headers: Record<string, string> = siteFault === "stale-header"
        ? { "content-type": "application/json", "cache-control": "public, max-age=60", age: "15" }
        : { "content-type": "application/json", "cache-control": "no-store", age: "0" };
      return {
        status: 200,
        redirected: false,
        headers,
        body: bodyBytes,
        tlsVerified: true,
        tlsProtocol: "TLSv1.3",
        peerIpv4: target.ipv4,
        peerIpv6: null,
        peerCertificate: leaf.cert,
        peerSpkiSha256: leaf.spkiSha256,
      };
    },
  };

  const realVerifier = createInstallationVerifier({
    verifierId,
    requestKey: requestKey.toString("hex"),
    answerKey: answerKey.toString("hex"),
    network: "testnet",
    chainId: 6343,
    serviceOrigin,
    web2: web2Resolver,
    handshake: handshakeResolver,
    transport,
    clock: () => nowSec() + verifierClockOffset,
  });

  const privateBinding = createPrivateVerifierBinding({
    endpoint: verifierEndpoint,
    verifier: realVerifier,
  });

  // Verify the private binding refuses invalid endpoints, methods, and oversized bodies directly.
  const badPathReply = await privateBinding.handle(new Request("https://verifier.internal/other", {
    method: "POST", redirect: "manual", cache: "no-store", body: "{}",
  }));
  assert.equal(badPathReply.status, 404);
  assert.equal(await badPathReply.text(), "");
  const badMethodReply = await privateBinding.handle(new Request(verifierEndpoint, {
    method: "GET", redirect: "manual", cache: "no-store",
  }));
  assert.equal(badMethodReply.status, 400);
  const hugeBodyReply = await privateBinding.handle(new Request(verifierEndpoint, {
    method: "POST", redirect: "manual", cache: "no-store", body: new Uint8Array(5000),
    headers: { "content-type": "application/json", "x-pirate-request": "a".repeat(64) },
  }));
  assert.equal(hugeBodyReply.status, 400);

  // Fault-injecting wrapper around the real private binding for reply loss / unavailable / replay tests.
  const verifierBinding = {
    async fetch(url: string, init: RequestInit): Promise<Response> {
      bindingCalls++;
      if (bindingFault === "lost") throw new Error("lost verifier reply");
      if (bindingFault === "unavailable") return new Response(null, { status: 503 });
      if (bindingFault === "replay") return lastSignedReply!.clone();
      const response = await privateBinding.fetch(url, init);
      assert.ok(response instanceof Response);
      if (response.status === 200) lastSignedReply = response.clone();
      return response;
    },
  };

  const approvedHead = "a".repeat(40);
  const wrongHead = "f".repeat(40);
  type WorkerEnv = Parameters<typeof worker.fetch>[1];
  const makeEnv = (overrides: Partial<WorkerEnv> = {}): WorkerEnv => ({
    DB: journal,
    COMMUNITIES: communities,
    NETWORK: "testnet",
    DAILY_SETTINGS_READS: "2",
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: configuration,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: configurationSha256,
    HOSTED_REGISTRAR_PRIVATE_KEY: registrarKey,
    HOSTED_REGISTRAR_UNTIL: String(nowSec() + 600),
    HOSTED_PRIMARY_KEYS: JSON.stringify({
      privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    }),
    INSTALLATION_VERIFIER: verifierBinding,
    INSTALLATION_VERIFIER_CONFIG: JSON.stringify({
      network: "testnet", verifierId, endpoint: verifierEndpoint,
    }),
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({
      verifierId, requestKey: requestKey.toString("hex"), answerKey: answerKey.toString("hex"),
    }),
    INSTALL_AVAILABILITY: availabilityDb as unknown as D1Database,
    INSTALL_APPROVED_RELEASES: JSON.stringify([
      { sourceHead: approvedHead, files: { "service-interface.json": releaseDigest } },
    ]),
    ...overrides,
  });

  const conditions = ["registration", "capacity", "signing", "publishing", "recognition"] as const;
  const conditionValues = { registration: "open", capacity: 2, signing: true, publishing: true, recognition: true };
  async function writeObservations(ts = nowSec()) {
    for (const condition of conditions) {
      const record = JSON.stringify({
        condition,
        value: conditionValues[condition],
        chainId: 6343,
        serviceOrigin,
        configurationSha256,
        serviceInterfaceSha256: releaseDigest,
        observedAt: ts - 5,
        validUntil: ts + 120,
      });
      await availabilityDb.prepare(`UPDATE install_state SET ${condition}=?`).bind(record).run();
    }
  }

  let env = makeEnv();
  const getInstall = (head = approvedHead, currentEnv = env) =>
    worker.fetch(new Request(`${serviceOrigin}/install/v1/${head}`), currentEnv);
  const postWorker = async (path: string, body: unknown, currentEnv = env) => {
    const response = await worker.fetch(new Request(`${serviceOrigin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), currentEnv);
    const raw = await response.text();
    return { status: response.status, headers: response.headers, raw, body: JSON.parse(raw) as Record<string, unknown> };
  };

  // 1. Install availability starts closed, opens only after scheduled collection,
  // and refuses wrong release, missing trust, and incomplete verifier bindings.
  assert.equal((await getInstall()).status, 503);
  await writeObservations();
  await worker.scheduled({} as ScheduledController, env);
  const openInstall = await getInstall();
  assert.equal(openInstall.status, 200);
  assert.deepEqual(await openInstall.json(), {
    ready: true, chainId: 6343, sourceHead: approvedHead, serviceInterfaceSha256: releaseDigest,
  });
  assert.equal((await getInstall(wrongHead)).status, 503);
  assert.equal((await getInstall(approvedHead, makeEnv({ INSTALL_APPROVED_RELEASES: undefined }))).status, 503);
  assert.equal((await getInstall(approvedHead, makeEnv({ INSTALLATION_VERIFIER: undefined }))).status, 503);
  assert.equal((await getInstall(approvedHead, makeEnv({ INSTALLATION_VERIFIER_KEYS: undefined }))).status, 503);
  assert.equal((await getInstall(approvedHead, makeEnv({ HOSTED_PRIMARY_KEYS: undefined }))).status, 503);

  // 2. Prepare two previously unknown installations (Web2 and Handshake) via worker.fetch.
  f.state.hostFingerprint = "1".repeat(64);
  async function prepareUnknown(hns: boolean) {
    const actor = hns ? f.accounts.stranger : f.accounts.controller;
    const site = await f.permissionless(hns ? {
      origin: hnsOrigin, controller: actor.address, publisher: f.accounts.controller.address,
    } : { origin: webOrigin });
    const mode = hns ? { hostnameMode: "hns-primary" } : {};
    const reply = await postWorker("/prepare", { ...site.body, ...mode });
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

  const [web, hns] = await Promise.all([prepareUnknown(false), prepareUnknown(true)]);
  assert.notEqual(web.profile.communityId, hns.profile.communityId);
  assert.notEqual(web.profile.installationId, hns.profile.installationId);

  // 3. Saved enrollment POST /readiness works alongside GET /install/v1/<head>,
  // and reports closed if registrar or verifier is unavailable.
  assert.deepEqual((await postWorker("/readiness", { enrollmentId: hns.auth.enrollmentId })).body, {
    schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: hns.auth.enrollmentId, registration: "open",
  });
  assert.deepEqual((await postWorker("/readiness", { enrollmentId: hns.auth.enrollmentId },
    makeEnv({ INSTALLATION_VERIFIER: undefined }))).body, {
    schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: hns.auth.enrollmentId, registration: "closed",
  });
  assert.deepEqual((await postWorker("/readiness", { enrollmentId: hns.auth.enrollmentId },
    makeEnv({ HOSTED_REGISTRAR_PRIVATE_KEY: undefined }))).body, {
    schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: hns.auth.enrollmentId, registration: "closed",
  });

  // 4. Reject arbitrary destinations, no new top-up, unavailable/wrong bindings,
  // rejected observations, stale challenge, wrong installation identity, and internal faults
  // with zero failure leakage and zero enrollment effects.
  const unsafe = await f.permissionless({ origin: "https://127.0.0.1" });
  assert.equal((await postWorker("/prepare", unsafe.body)).body.error, "installation_origin_invalid");
  assert.equal((await postWorker("/unknown-route", web.auth)).status, 404);
  assert.equal((await postWorker("/initial-topup", web.auth)).status, 400);
  assert.equal((await postWorker("/redeem", web.redeem, makeEnv({ INSTALLATION_VERIFIER: undefined }))).status, 503);
  assert.equal((await postWorker("/redeem", web.redeem, makeEnv({
    INSTALLATION_VERIFIER_CONFIG: JSON.stringify({ network: "mainnet", verifierId, endpoint: verifierEndpoint }),
  }))).status, 503);
  assert.equal((await postWorker("/redeem", web.redeem, makeEnv({
    INSTALLATION_VERIFIER_CONFIG: JSON.stringify({ network: "testnet", verifierId, endpoint: "https://verifier.internal/wrong" }),
  }))).body.error, "hns_verifier_unavailable");
  assert.equal((await postWorker("/redeem", web.redeem, makeEnv({
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({
      verifierId: "wrong-id", requestKey: requestKey.toString("hex"), answerKey: answerKey.toString("hex"),
    }),
  }))).status, 503);
  assert.equal((await postWorker("/redeem", web.redeem, makeEnv({
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({
      verifierId, requestKey: randomBytes(32).toString("hex"), answerKey: answerKey.toString("hex"),
    }),
  }))).body.error, "hns_verifier_unavailable");
  assert.equal((await postWorker("/redeem", { ...hns.redeem, ...web.auth, enrollmentId: hns.auth.enrollmentId })).status, 403);

  function assertNoLeak(reply: Awaited<ReturnType<typeof postWorker>>, expectedError: string) {
    assert.deepEqual(reply.body, { error: expectedError });
    assert.equal(reply.headers.has("x-pirate-verifier"), false);
    assert.equal(reply.raw.includes("verifier.internal"), false);
    assert.equal(reply.raw.includes("secret-internal"), false);
    assert.equal(reply.raw.includes("destination_not_public"), false);
    assert.equal(reply.raw.includes("request_not_fresh"), false);
  }

  // Private/non-public IPs and unconfirmed Handshake control rejected before connecting.
  webIp = "169.254.169.254";
  assertNoLeak(await postWorker("/redeem", web.redeem), "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  webIp = "93.184.216.34";

  hnsIp = "127.0.0.1";
  assertNoLeak(await postWorker("/redeem", hns.redeem), "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  hnsIp = "198.51.101.42";

  hnsControlConfirmed = false;
  assertNoLeak(await postWorker("/redeem", hns.redeem), "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  hnsControlConfirmed = true;

  // Stale DNS resolution and stale challenge window rejected before connecting.
  webResolutionExpired = true;
  assertNoLeak(await postWorker("/redeem", web.redeem), "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  webResolutionExpired = false;

  verifierClockOffset = 120;
  assertNoLeak(await postWorker("/redeem", hns.redeem), "hns_verifier_unavailable");
  assert.equal(transportReads, 0);
  verifierClockOffset = 0;

  // Cached site response, wrong TLS SPKI, internal transport error, and wrong identity readback.
  siteFault = "stale-header";
  assertNoLeak(await postWorker("/redeem", web.redeem), "hns_verifier_unavailable");
  siteFault = "wrong-spki";
  assertNoLeak(await postWorker("/redeem", hns.redeem), "hns_verifier_unavailable");
  siteFault = "internal-error";
  assertNoLeak(await postWorker("/redeem", web.redeem), "hns_verifier_unavailable");
  siteFault = "wrong-identity";
  assertNoLeak(await postWorker("/redeem", web.redeem), "installation_proof_invalid");
  siteFault = "";

  // Binding-level reply loss and unavailability.
  for (bindingFault of ["lost", "unavailable"]) {
    const failed = await postWorker("/redeem", hns.redeem);
    assert.equal(failed.status, 503, bindingFault);
    assertNoLeak(failed, "hns_verifier_unavailable");
  }
  bindingFault = "";

  // Prove zero enrollment effects after all invalid observations and binding faults.
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n"), 0);
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM installation_admissions").first("n"), 0);
  assert.equal(f.state.sendCount, 0);

  // 5. Exercise lost RPC reply, held safe head, D1 restart, and retry with no duplicate registration.
  f.state.heldSafe = ("0x" + (await f.local.getBlock({ blockTag: "safe" })).number.toString(16)) as Hex;
  f.state.dropSend = 1;
  await Promise.all([web, hns].map(site => postWorker("/redeem", site.redeem)));
  assert.equal(f.state.dropSend, 0);
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n"), 0);

  await storage.dispose();
  storage = open();
  journal = await storage.getD1Database("DB");
  communities = await storage.getD1Database("COMMUNITIES");
  env = makeEnv();
  f.state.heldSafe = undefined;
  await f.mine();

  for (const site of [web, hns]) {
    const retry = await postWorker("/redeem", site.redeem);
    assert.equal(retry.status, 200, JSON.stringify(retry));
    await f.mine();
    const status = await postWorker("/status", site.auth);
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.equal(!!status.body.primaryApproval, site === hns);
    assert.deepEqual((await postWorker("/status", site.auth)).body, status.body);
  }

  // Verify no duplicate registration and distinct verified observations across both installation identities.
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n"), 2);
  assert.equal(await communities.prepare("SELECT COUNT(*) AS n FROM installation_admissions").first("n"), 2);
  assert.equal(f.state.sendCount, 2);
  const ops = await journal.prepare("SELECT state, nonce, attempts FROM hosted_operations ORDER BY nonce").all();
  assert.deepEqual(ops.results.map(r => [r.state, r.attempts]), [["consumed", 1], ["consumed", 1]]);
  assert.notEqual(ops.results[0]!.nonce, ops.results[1]!.nonce);

  const webAdmission = await communities
    .prepare("SELECT installation_id, community_id, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(web.auth.enrollmentId)
    .first<{ installation_id: string; community_id: string; observation: string }>();
  const hnsAdmission = await communities
    .prepare("SELECT installation_id, community_id, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(hns.auth.enrollmentId)
    .first<{ installation_id: string; community_id: string; observation: string }>();
  assert.ok(webAdmission && hnsAdmission);
  assert.equal(webAdmission.installation_id, web.profile.installationId);
  assert.equal(hnsAdmission.installation_id, hns.profile.installationId);
  assert.equal(JSON.parse(webAdmission.observation).authority, "web2-dns");
  assert.deepEqual(JSON.parse(webAdmission.observation).peer, {
    ipv4: webIp, ipv6: null, spkiSha256: webLeaf.spkiSha256,
  });
  assert.equal(JSON.parse(hnsAdmission.observation).authority, "handshake-control-and-resolution");
  assert.deepEqual(JSON.parse(hnsAdmission.observation).peer, {
    ipv4: hnsIp, ipv6: null, spkiSha256: hnsLeaf.spkiSha256,
  });

  // 6. Verify settings quota and independent isolation per community through worker.fetch.
  const webSettings = await Promise.all(Array.from({ length: 3 }, () => postWorker("/settings", web.auth)));
  assert.deepEqual(webSettings.map(r => r.status).sort(), [200, 200, 429]);
  const hnsSettings = await postWorker("/settings", hns.auth);
  assert.equal(hnsSettings.status, 200);
  assert.equal(hnsSettings.body.origin, hnsOrigin);
  assert.equal(hnsSettings.body.remaining, 1);

  // 7. Verify verifier replay refusal on /primary-recheck, then valid move to sequence 2.
  f.state.hostFingerprint = "2".repeat(64);
  hnsIp = "198.51.101.77";
  hnsLeaf = makeLeafCert(hnsHost, nowSec());
  const moveMessage = {
    origin: hnsOrigin,
    communityId: hns.profile.communityId,
    installationId: hns.profile.installationId,
    enrollmentId: hns.auth.enrollmentId,
    previousSequence: "1",
    nonce: publicId(),
    validUntil: String(nowSec() + 600),
    hostFingerprint: ("0x" + f.state.hostFingerprint) as Hex,
  };
  const moveBody = {
    schema: "pirate.hns-primary-recheck/1",
    message: moveMessage,
    controllerSignature: await f.accounts.stranger.signTypedData({
      domain: { name: "Pirate Handshake Primary", version: "1", chainId: 6343, verifyingContract: f.directory },
      primaryType: "PrimaryRecheck",
      types: {
        PrimaryRecheck: [
          { name: "origin", type: "string" }, { name: "communityId", type: "bytes32" },
          { name: "installationId", type: "bytes32" }, { name: "enrollmentId", type: "bytes32" },
          { name: "hostFingerprint", type: "bytes32" }, { name: "previousSequence", type: "uint64" },
          { name: "nonce", type: "bytes32" }, { name: "validUntil", type: "uint64" },
        ],
      },
      message: { ...moveMessage, previousSequence: 1n, validUntil: BigInt(moveMessage.validUntil) },
    }),
  };
  bindingFault = "replay";
  assert.equal((await postWorker("/primary-recheck", moveBody)).status, 503);
  bindingFault = "";
  const moved = await postWorker("/primary-recheck", moveBody);
  assert.equal(moved.status, 200, JSON.stringify(moved));
  const approval = moved.body.primaryApproval as { body: { sequence: number; ipv4: string; spkiSha256: string } };
  assert.equal(approval.body.sequence, 2);
  assert.equal(approval.body.ipv4, hnsIp);
  assert.equal(approval.body.spkiSha256, hnsLeaf.spkiSha256);
  assert.ok(bindingCalls > 0);
  assert.ok(transportReads > 0);
});
