/** End-to-end offline proof for the unified shared testnet stack via DEFAULT public handlers.
 * Proves with ZERO test authority overrides, ZERO manual SQL into install_state,
 * and ZERO hand-crafted readback/2 proofs:
 * 1. One Alchemy stack per stage using central/network.ts (idempotent plan + migrations,
 *    mainnet closed, rev 10 enforced, contract expiry ceiling enforced,
 *    no OPENAI_API_KEY on Publishing, isolated SigningPage, real Service Bindings).
 * 2. Real scheduled() availability refresh probing chain DirectoryV3.registrarPermission(),
 *    grant pool capacity, SigningPage manifest, Publishing /v1/internal/availability,
 *    and Recognition /v1/internal/availability — opening /install/v1/<head> from empty
 *    install_state, withdrawing on any dependency outage or pool exhaustion, and recovering.
 * 3. Real default POST /v1/site-evidence/login, POST /v1/site-evidence/logout,
 *    POST /v1/site-evidence (via private INSTALLATION_VERIFIER), and POST /v1/host-settings
 *    (backed by D1 site_evidence_records, zero manual per-site rows, failure + restart).
 * 4. Real live services/community-application.ts (via services/linux-community.ts) emitting
 *    readback/2 only when runtime SERVICE_CREDENTIAL_SHA256 matches the signed release
 *    serviceCredentialSha256 (SHA-256 only, no bearer secret), preserving readback/1 when
 *    both are absent, and refusing either one-sided half or any mismatch.
 * 5. Two completely independent ordinary HTTPS songs-only communities without redeployment:
 *    - readback/1 refusal, tampered binding refusal, post-sign digest substitution refusal
 *    - bounded one-time test ETH publisher top-up reusing enrollment controller signature
 *    - single-issuer ten-year grant offer/deliver, short-grant refusal, replay stability,
 *      revocation non-revival, and pool cap exhaustion -> availability withdrawal
 *    - default Publishing Worker attach + /health without OPENAI_API_KEY
 *    - DB-backed shared Recognition across fetch, queue, and scheduled paths with direct
 *      HTTPS collectors, cross-community isolation, and zero-community scheduled boot. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Miniflare } from "miniflare";
import { encodeFunctionResult, keccak256, sha256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  signRecord,
  verifyRecord,
  type SignedRecord,
} from "./record-signing.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { bytes32, canonical, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { enrollmentDocument, enrollmentTypedData, parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { allOperations, ensureBudgetNamespace, loadEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import { ordinarySignInMessage } from "../packages/community/ordinary-sign-in.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { installationPlanCommitmentTypedData } from "../packages/community/web2-installation-commitment.ts";
import { installationReadbackMessage, installationReadbackTypedData } from "../packages/community/web2-installation-readback.ts";
import { initializeWeb2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { selectedWeb2Network, WEB2_NETWORKS } from "../packages/community/web2-network-profile.ts";
import type { ProviderTransport } from "../packages/moderation/provider-http.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import {
  authorizeCanonicalRequest,
  canonicalResponse,
  type CanonicalWireRequest,
} from "../packages/recognition/canonical-protocol.ts";
import { acceptedIntent, originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import type { RecognitionWake } from "../packages/recognition/wake.ts";
import { ownerGrantDigest } from "../packages/release/owner-grant.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import {
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  SUPPORTED_SIGNING_PURPOSES,
} from "../packages/community-setup/operator-signing-preflight.ts";
import communityApplication, { type LinuxCommunityEnv } from "../services/linux-community.ts";
import {
  operatorSigningClosureSha256,
  type OperatorSigningClosure,
} from "../services/managed-publishing-worker.ts";
import {
  configuredDynamicRecognitionRuntime,
  type SharedRecognitionServicePolicy,
} from "../services/shared-recognition-configuration.ts";
import { recognitionWorker } from "../services/shared-recognition-worker.ts";
import { hostedFixture, lower } from "../test/fixtures/hosted-community-enrollment.ts";
import { signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";
import { checkedDelivery, checkedOffer, consentFor, type Delivery, type GrantTerms } from "./grants/delivery.ts";
import { createInstallationVerifierWorker } from "./installation-verifier/worker.ts";
import {
  CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
  CENTRAL_FIXED_GRANT_LIMITS,
  CENTRAL_TEN_YEAR_SECONDS,
  networks,
  selectedNetwork,
} from "./network.ts";
import signingDefaultWorker, { type SigningPageWorkerEnv } from "./publishing/signing-worker.ts";
import publishingDefaultWorker, { type SharedPublishingWorkerEnv } from "./publishing/worker.ts";
import {
  recognitionAvailabilityResponse,
  type SharedRecognitionAvailabilityEnv,
} from "./recognition/availability.ts";
import type { SiteEvidence, SiteRequest } from "./site-evidence/issuer.ts";
import type { SharedStackConfiguration } from "./stack/alchemy.run.ts";
import { migrateSharedStack, plan } from "./stack/offline.ts";
import { initialBootstrapSql, verifyStackMigrations } from "./stack/prepare-deploy.ts";
import centralDefaultWorker, { createCentralWorker, type Env } from "./worker.ts";

function makeEd25519(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    trust,
    pkcs8,
    secretJson: JSON.stringify({ keyId, pkcs8: pkcs8.toString("base64") }),
    sign: <T>(body: T) => signRecord(body, trust, pkcs8),
  };
}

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

function makeAudio(marker: number) {
  const audio = new Uint8Array(417 * 600);
  for (let i = 0; i < audio.length; i += 417) audio.set([0xff, 0xfb, 0x90, 0, marker], i);
  return audio;
}

test("unified shared testnet stack via default public handlers: live availability, site-evidence, host-settings, community-application readback/2, two communities, top-up, ten-year grants, and DB-backed recognition", { timeout: 120_000 }, async (t) => {
  const f = await hostedFixture(
    {
      controllerInitialWei: "0",
      publisherInitialWei: "50000000000000",
      recipientCeiling: "500000000000000000",
      communityCeiling: "500000000000000000",
      globalCeiling: "1000000000000000000",
    },
    { chainId: 6343 },
  );
  t.after(() => f.close());

  const rpcUrl = "https://rpc.testnet.example/";
  const gatewayUrl = "https://ipfs.testnet.example/ipfs/";
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (raw === rpcUrl) return realFetch(f.proxyUrl, init);
    if (raw.startsWith(gatewayUrl)) return realFetch(f.proxyUrl + "/ipfs/" + raw.slice(gatewayUrl.length), init);
    if (raw.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    assert.fail("unexpected external or direct installation fetch: " + raw);
  });

  // 1. Real D1 databases for all 5 stage databases; apply migrations TWICE (idempotent).
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { REGISTRAR: "shared-stack-registrar" },
  });
  const registrarD1 = await mf.getD1Database("REGISTRAR");
  const communitiesDb = openSqliteD1(":memory:");
  const availabilityDb = openSqliteD1(":memory:");
  const publishingDb = openSqliteD1(":memory:");
  const recognitionDb = openSqliteD1(":memory:");
  t.after(async () => {
    await mf.dispose();
    communitiesDb.close();
    availabilityDb.close();
    publishingDb.close();
    recognitionDb.close();
  });

  const dbs = {
    journal: registrarD1 as unknown as D1Database,
    communities: communitiesDb as unknown as D1Database,
    availability: availabilityDb as unknown as D1Database,
    publishing: publishingDb as unknown as D1Database,
    recognition: recognitionDb as unknown as D1Database,
  };
  const schemaContext = await migrateSharedStack(dbs);
  const schemaContextAgain = await migrateSharedStack(dbs);
  assert.deepEqual(schemaContextAgain, schemaContext);

  // 2. Stage cryptographic authorities (one scoped service issuer + primary + signers).
  const serviceIssuer = makeEd25519("central-testnet-service");
  const primaryIssuer = makeEd25519("central-testnet-primary");
  const recognitionSignerKey = generatePrivateKey();
  const recognitionSigner = privateKeyToAccount(recognitionSignerKey);
  const moderationSignerKey = generatePrivateKey();
  const moderationSigner = privateKeyToAccount(moderationSignerKey);
  const verifierRequestKey = randomBytes(32).toString("hex");
  const verifierAnswerKey = randomBytes(32).toString("hex");

  const serviceOrigin = f.runtime.policy.serviceOrigin;
  const publishingOrigin = "https://publishing.central.example";
  const recognitionOrigin = "https://recognition.central.example";
  const signingOrigin = "https://signing.central.example";
  const verifierEndpoint = "https://verifier.central.example/v1/observe";
  const verifierId = "central-testnet-verifier";
  const sourceHead = "a".repeat(40);
  const shipmentSha256 = "b".repeat(64);
  const publisherMinimumWei = "200000000000000";

  const recognitionBinding = {
    schema: "pirate.managed-recognition-binding/1" as const,
    namespace: hashText("shared-testnet-catalog"),
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "1",
    projectId: "shared-testnet-project",
    identifyHost: "identify-eu-west-1.acrcloud.com",
    accessKeySha256: hashJson({ accessKey: "offline-access-key" }),
    associationEvidenceSha256: hashText("shared-association"),
  };
  const recognitionProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: recognitionBinding.namespace,
    origin: recognitionOrigin,
    signer: lower(recognitionSigner.address),
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const recognitionProfile = { ...recognitionProfileBase, sha256: hashJson(recognitionProfileBase) };

  const pubJournal = { epoch: hashText("pub-epoch-1"), restoreAnchorSha256: hashText("pub-anchor-1") };
  const recJournal = { epoch: hashText("rec-epoch-1"), restoreAnchorSha256: hashText("rec-anchor-1") };
  const managedProfileHash = hashText("central-testnet-managed-profile-v1");
  const nowWall = () => Math.floor(Date.now() / 1000);
  const mineSynced = async () => {
    await f.mine();
    const headTs = Number((await f.local.getBlock()).timestamp);
    const waitSec = headTs - nowWall();
    if (waitSec > 0) {
      await new Promise((resolve) => setTimeout(resolve, (waitSec + 1) * 1000));
    }
  };
  const registrarValidUntil = networks.testnet.registrar.validUntil;

  // Signing page closure + static assets
  const signingHtml = new TextEncoder().encode("<!doctype html><html><body>operator-signing</body></html>");
  const signingJs = new TextEncoder().encode("console.log('signing');");
  const signingClosure: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin: signingOrigin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [
      { path: "/operator-signing", sha256: sha256(signingHtml), contentType: "text/html" },
      { path: "/assets/app.js", sha256: sha256(signingJs), contentType: "text/javascript" },
    ],
  };
  const signingClosureSha256 = operatorSigningClosureSha256(signingClosure);

  // One signed static recognition service policy (ZERO static communities!)
  const recognitionServicePolicy: SharedRecognitionServicePolicy = {
    schema: "pirate.shared-recognition-service-policy/1",
    profile: recognitionProfile,
    binding: recognitionBinding,
    journal: recJournal,
    quotas: { service: 10, community: 2 },
    dailySongs: 2,
    publishingOrigin,
    publishingJournal: pubJournal,
    maxCommunities: 100,
  };
  const signedRecognitionPolicy = serviceIssuer.sign(recognitionServicePolicy);

  const registrationConfig = {
    schema: "pirate.hosted-community-runtime/1",
    policy: {
      ...policyDocument(f.runtime.policy),
      registrarRevision: String(networks.testnet.registrar.revision),
    },
    rpcUrl,
    configurationGateway: gatewayUrl,
    schemaContext,
    primary: { ...primaryIssuer.trust, routes: [], shared: true },
  };
  const noticeText = "Disposable pilot: no backup or production availability guarantee";
  const deploymentTemplate = {
    rpcUrl,
    managedOrigin: publishingOrigin,
    ipfsGateways: [gatewayUrl.slice(0, -"/ipfs/".length)],
    postingPeriod: "local",
    freshness: { maxSafeBlockAgeSeconds: String(f.runtime.policy.maxSafeBlockAgeSeconds) },
    posts: f.posts,
  };

  // 3. Prove Alchemy plan idempotency, complete bindings (including service bindings), no OPENAI_API_KEY, and refusals!
  const stackConfig: SharedStackConfiguration = {
    schema: "pirate.central-shared-stack/1",
    network: "testnet",
    registrarValidUntil,
    registration: registrationConfig,
    serviceTrust: serviceIssuer.trust,
    verifier: {
      verifierId,
      endpoint: verifierEndpoint,
      vpcServiceId: "vpc-testnet-verifier-01",
    },
    signingPage: {
      closure: signingClosure,
      closureSha256: signingClosureSha256,
      assetsDirectory: "./operator-signing",
    },
    publishing: {
      origin: publishingOrigin,
      profileHash: managedProfileHash,
      budgetPeriod: "local",
      requestCap: 5,
      journal: pubJournal,
      deployment: deploymentTemplate,
      acrHost: recognitionBinding.identifyHost,
      maxCommunities: 2,
    },
    recognition: {
      servicePolicy: signedRecognitionPolicy,
      acrHost: recognitionBinding.identifyHost,
    },
    hostSettings: {
      sourceHead,
      shipmentSha256,
      serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
      publisherMinimumWei,
      notice: noticeText,
      signingKeyId: "feed",
      moderationSigner: lower(moderationSigner.address),
    },
  };

  // Verify shared public network profile agreement and committed migration parity!
  assert.equal(selectedWeb2Network("testnet").chainId, networks.testnet.chainId);
  assert.equal(Number(WEB2_NETWORKS.testnet.sharedRegistrarRevision), networks.testnet.registrar.revision);
  await verifyStackMigrations();

  const plan1 = await plan("testnet", stackConfig);
  const plan2 = await plan("testnet", stackConfig);
  assert.deepEqual(plan2, plan1, "Alchemy stack plan must be idempotent across runs");

  const byId = new Map(plan1.map((r) => [r.id, r]));
  assert.equal(byId.get("Registrar")?.name, networks.testnet.resources.databases.registrar);
  assert.equal(byId.get("Communities")?.name, networks.testnet.resources.databases.communities);
  assert.equal(byId.get("Availability")?.name, networks.testnet.resources.databases.availability);
  assert.equal(byId.get("PublishingDatabase")?.name, networks.testnet.resources.databases.publishing);
  assert.equal(byId.get("RecognitionDatabase")?.name, networks.testnet.resources.databases.recognition);
  assert.equal(byId.get("PublishingMedia")?.name, networks.testnet.resources.buckets.media);
  assert.equal(byId.get("PublishingJobs")?.name, networks.testnet.resources.queues.publishingJobs);
  assert.equal(byId.get("RecognitionJobs")?.name, networks.testnet.resources.queues.recognitionJobs);
  // Private Node verifier is bound via VPC Service Binding (NOT deployed as a public Worker)
  assert.equal(byId.get("InstallationVerifier"), undefined);
  assert.deepEqual(byId.get("Registration")?.vpcBindings.INSTALLATION_VERIFIER, {
    Type: "Cloudflare.VpcService.VpcService",
    serviceId: "vpc-testnet-verifier-01",
  });
  // Four public Workers have stage-bound custom domains and workersDev disabled!
  assert.equal(byId.get("Registration")?.name, networks.testnet.resources.workers.registration);
  assert.equal(byId.get("Registration")?.domain, new URL(serviceOrigin).hostname);
  assert.equal(byId.get("SigningPage")?.name, networks.testnet.resources.workers.signingPage);
  assert.equal(byId.get("SigningPage")?.domain, new URL(signingOrigin).hostname);
  assert.equal(byId.get("Publishing")?.name, networks.testnet.resources.workers.publishing);
  assert.equal(byId.get("Publishing")?.domain, new URL(publishingOrigin).hostname);
  assert.equal(byId.get("Recognition")?.name, networks.testnet.resources.workers.recognition);
  assert.equal(byId.get("Recognition")?.domain, new URL(recognitionOrigin).hostname);
  for (const w of ["Registration", "SigningPage", "Publishing", "Recognition"]) {
    assert.equal(byId.get(w)?.workersDev?.enabled, false);
  }
  assert.ok(!byId.get("Publishing")!.bindings.includes("OPENAI_API_KEY"), "songs-only Publishing must not bind OPENAI_API_KEY");
  assert.ok(!byId.get("SigningPage")!.bindings.includes("DB"), "SigningPage must have no DB binding");
  for (const b of [
    "INSTALLATION_VERIFIER", "SIGNING_SERVICE", "PUBLISHING_SERVICE", "RECOGNITION_SERVICE",
    "HOST_SETTINGS_CONFIG_JSON", "ACRCLOUD_HOST",
  ]) {
    assert.ok(byId.get("Registration")!.bindings.includes(b), `Registration must bind ${b}`);
  }
  assert.ok(!byId.get("Registration")!.bindings.includes("ACRCLOUD_ACCESS_SECRET"));
  assert.ok(!byId.get("Registration")!.bindings.includes("DISARMED_VERIFIER_PROBE"));
  assert.ok(byId.get("Recognition")!.bindings.includes("RECOGNITION_SERVICE_POLICY_JSON"));

  const disarmedProbePlan = await plan("testnet", stackConfig, { DISARMED_VERIFIER_PROBE: "1" });
  assert.ok(
    disarmedProbePlan.find((r) => r.id === "Registration")!.bindings.includes("DISARMED_VERIFIER_PROBE"),
    "opt-in DISARMED_VERIFIER_PROBE=1 must bind on Registration when all active secrets are absent",
  );
  await assert.rejects(
    () => plan("testnet", stackConfig, { DISARMED_VERIFIER_PROBE: "true" }),
    /disarmed_verifier_probe_invalid/,
  );
  await assert.rejects(
    () => plan("testnet", stackConfig, { DISARMED_VERIFIER_PROBE: "1", INSTALLATION_VERIFIER_KEYS: "{}" }),
    /disarmed_verifier_probe_active_config_forbidden/,
  );
  await assert.rejects(
    () => plan("testnet", stackConfig, { DISARMED_VERIFIER_PROBE: "1", CENTRAL_SERVICE_SIGNING_KEY: "{}" }),
    /disarmed_verifier_probe_active_config_forbidden/,
  );
  await assert.rejects(
    () => plan("testnet", stackConfig, { DISARMED_VERIFIER_PROBE: "1", FILEBASE_IPFS_TOKEN: "tok" }),
    /disarmed_verifier_probe_active_config_forbidden/,
  );
  assert.ok(byId.get("Recognition")!.bindings.includes("ADMISSION_DB"));

  assert.throws(() => selectedNetwork("mainnet"), /central_network_disabled/);
  assert.throws(() => selectedNetwork("unknown"), /central_network_disabled/);
  await assert.rejects(() => plan("mainnet", stackConfig), /central_network_disabled/);
  const staleRev9Config = structuredClone(stackConfig);
  (staleRev9Config.registration as { policy: { registrarRevision: string } }).policy.registrarRevision = "9";
  await assert.rejects(() => plan("testnet", staleRev9Config), /registrar_revision_stale/);
  // Admission cap MUST fit inside signed recognition maxCommunities!
  const overCapConfig = structuredClone(stackConfig);
  overCapConfig.publishing.maxCommunities = 101;
  await assert.rejects(() => plan("testnet", overCapConfig), /central_admission_cap_exceeds_recognition_limit/);
  await assert.rejects(
    () => plan("testnet", stackConfig, {
      HOSTED_REGISTRAR_PRIVATE_KEY: generatePrivateKey(),
      HOSTED_REGISTRAR_UNTIL: String(registrarValidUntil + 1),
    }),
    /registrar_until_exceeds_contract/,
  );

  // 4. External network-boundary mocks ONLY (DNS, port 80/443 challenge reads, TLS readback, ACRCloud).
  const siteReadbacks = new Map<string, (url: URL) => Promise<Response>>();
  const sitePeers = new Map<string, { ipv4: string; leaf: ReturnType<typeof makeLeafCert> }>();
  const siteDnsRecords = new Map<string, { addresses: string[]; txt: string }>();
  const siteChallengeBodies = new Map<string, { http: string; https: string }>();

  const verifierWorker = createInstallationVerifierWorker({
    clock: nowWall,
    web2: {
      resolverId: "offline-dns",
      async resolve({ hostname }) {
        const peer = sitePeers.get(hostname);
        assert.ok(peer, `unknown test hostname ${hostname}`);
        const tNow = nowWall();
        return {
          resolverId: "offline-dns",
          hostname,
          ipv4Addresses: [peer.ipv4],
          observedAt: tNow - 1,
          expiresAt: tNow + 60,
        };
      },
    },
    siteDns: {
      async resolveSiteDns({ hostname }) {
        const row = siteDnsRecords.get(hostname);
        if (!row) throw new Error("dns_not_published");
        const tNow = nowWall();
        return { ...row, observedAt: tNow - 1, expiresAt: tNow + 120 };
      },
    },
    siteChallenge: {
      async readChallenge({ hostname, ipv4, port }) {
        const row = siteChallengeBodies.get(hostname);
        if (!row) throw new Error("challenge_not_published");
        return { status: 200, body: port === 80 ? row.http : row.https, peerIpv4: ipv4 };
      },
    },
    transport: {
      async read(target) {
        const handler = siteReadbacks.get(target.hostname);
        assert.ok(handler, `no site readback for ${target.hostname}`);
        const res = await handler(new URL("https://" + target.hostname + target.path));
        const body = new Uint8Array(await res.arrayBuffer());
        const peer = sitePeers.get(target.hostname)!;
        return {
          status: res.status,
          redirected: false,
          headers: res.headers,
          body,
          tlsVerified: true,
          tlsProtocol: "TLSv1.3",
          peerIpv4: target.ipv4,
          peerIpv6: null,
          peerCertificate: peer.leaf.cert,
          peerSpkiSha256: peer.leaf.spkiSha256,
        };
      },
    },
  });

  const verifierConfigJson = canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint });
  const verifierKeysJson = JSON.stringify({ verifierId, requestKey: verifierRequestKey, answerKey: verifierAnswerKey });
  const verifierBinding = {
    fetch: (input: string | Request, init?: RequestInit) =>
      verifierWorker.fetch(input instanceof Request ? input : new Request(input, init), {
        NETWORK: "testnet",
        SERVICE_ORIGIN: serviceOrigin,
        INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
        INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
      }),
  };

  // Initialize Publishing installation identity + Recognition installation identity via deterministic bootstrap SQL!
  const bootstrap = initialBootstrapSql({
    publishingOrigin,
    publishingJournal: pubJournal,
    recognitionServicePolicy: signedRecognitionPolicy,
    serviceTrust: serviceIssuer.trust,
  });
  await publishingDb.exec(bootstrap.publishingSql);
  await publishingDb.exec(bootstrap.publishingSql);
  await recognitionDb.exec(bootstrap.recognitionSql);
  await recognitionDb.exec(bootstrap.recognitionSql);

  // Configure Anvil DirectoryV3 at verified MegaETH testnet revision 10, limit 1_000_000, expiry 2_112_969_986
  const registrarKeyHex = generatePrivateKey();
  const registrarAccount = privateKeyToAccount(registrarKeyHex);
  const funderKeyHex = generatePrivateKey();
  const funderAccount = privateKeyToAccount(funderKeyHex);
  for (const acct of [registrarAccount, funderAccount]) {
    const txHash = await f.wallet.sendTransaction({
      account: f.accounts.admin,
      to: acct.address,
      value: 1_000_000_000_000_000_000n,
    });
    assert.equal((await f.local.waitForTransactionReceipt({ hash: txHash })).status, "success");
  }
  const { directoryV3Abi } = await import("../packages/community/web2-directory.ts");
  for (let rev = 1; rev < networks.testnet.registrar.revision; rev++) {
    const configRegTx = await f.wallet.writeContract({
      account: f.accounts.admin,
      address: f.policy.deployment.directory,
      abi: directoryV3Abi,
      functionName: "configureRegistrar",
      args: [
        registrarAccount.address,
        BigInt(registrarValidUntil),
        BigInt(networks.testnet.registrar.totalLimit),
        BigInt(rev),
      ],
    });
    assert.equal((await f.local.waitForTransactionReceipt({ hash: configRegTx })).status, "success");
  }
  await mineSynced();

  const liveStagePolicy = {
    ...f.runtime.policy,
    registrar: lower(registrarAccount.address),
    funder: lower(funderAccount.address),
    registrarRevision: String(networks.testnet.registrar.revision),
  };
  await ensureBudgetNamespace(dbs.journal, liveStagePolicy);
  const liveRegistrationConfig = { ...registrationConfig, policy: policyDocument(liveStagePolicy) };
  const regConfigJson = canonical(liveRegistrationConfig);
  const regConfigHash = hashText(regConfigJson);
  const approvedReleasesJson = JSON.stringify([
    { sourceHead, files: { "service-interface.json": CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 } },
  ]);
  const grantServiceConfigJson = canonical({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash,
    deployment: deploymentTemplate,
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 2,
  });
  const hostSettingsConfigJson = canonical({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256,
    publisherMinimumWei,
    notice: noticeText,
    signingKeyId: "feed",
    moderationSigner: lower(moderationSigner.address),
    recognition: {
      profile: recognitionProfile,
      binding: recognitionBinding,
    },
  });

  // Boot DEFAULT SigningPage, Publishing, and Recognition Workers and bind them as Service Bindings!
  const signingAssets = {
    async fetch(input: string | URL | Request) {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url).pathname;
      if (p === "/operator-signing") return new Response(signingHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (p === "/assets/app.js") return new Response(signingJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      return new Response(null, { status: 404 });
    },
  } as unknown as Fetcher;
  const signingEnv: SigningPageWorkerEnv = {
    NETWORK: "testnet",
    PUBLISHING_ORIGIN: publishingOrigin,
    OPERATOR_SIGNING_PROFILE_JSON: canonical(signingClosure),
    OPERATOR_SIGNING_CLOSURE_SHA256: signingClosureSha256,
    ASSETS: signingAssets,
  };
  const signingService = {
    fetch: (input: string | Request, init?: RequestInit) =>
      signingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), signingEnv),
  };

  const pubEnv: SharedPublishingWorkerEnv = {
    NETWORK: "testnet",
    DB: dbs.publishing,
    REGISTRAR_DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    MEDIA: {} as R2Bucket,
    JOBS: { async send() {} } as unknown as Queue<{ admissionId: string }>,
    SERVICE_ORIGIN: publishingOrigin,
    SERVICE_PROFILE_HASH: managedProfileHash,
    SERVICE_BUDGET_PERIOD: "local",
    SERVICE_REQUEST_CAP: "5",
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
    ACRCLOUD_ACCESS_SECRET: "offline-access-secret",
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    PRIMARY_TRUST_JSON: canonical(primaryIssuer.trust),
    PUBLISHING_JOURNAL_JSON: canonical(pubJournal),
    MODERATION_SIGNER_PRIVATE_KEY: moderationSignerKey,
    FILEBASE_IPFS_TOKEN: "offline-filebase-token",
  };
  const publishingService = {
    fetch: (input: string | Request, init?: RequestInit) =>
      publishingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), pubEnv),
  };

  const wakes: RecognitionWake[] = [];
  const httpsHandlers = new Map<string, (req: Request) => Promise<Response>>();
  let acrIdentifyCalls = 0;
  const providerTransport: ProviderTransport = {
    async request(req: Request) {
      const parsed = new URL(req.url);
      if (parsed.hostname === recognitionBinding.identifyHost) {
        acrIdentifyCalls++;
        return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: `fixture-match-${acrIdentifyCalls}` }] } });
      }
      return Response.json({ status: { code: 0, msg: "ok" }, data: { acr_id: "acr-offline-1", state: 1 } });
    },
  };
  const recEnv: SharedRecognitionAvailabilityEnv = {
    NETWORK: "testnet",
    DB: dbs.recognition,
    ADMISSION_DB: dbs.publishing,
    JOBS: { async send(wake: RecognitionWake) { wakes.push(wake); } } as unknown as Queue<RecognitionWake>,
    RECOGNITION_SERVICE_POLICY_JSON: canonical(signedRecognitionPolicy),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    RECOGNITION_SIGNER_PRIVATE_KEY: recognitionSignerKey,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
    ACRCLOUD_ACCESS_SECRET: "offline-access-secret",
    ACRCLOUD_CATALOG_TOKEN: "offline-catalog-token",
  };
  const dynamicRecognitionInner = recognitionWorker([], (env, purpose) =>
    configuredDynamicRecognitionRuntime(env, purpose, {
      httpsTransport: () => (scope) => async (request: Request) => {
        const handler = httpsHandlers.get(scope.origin);
        assert.ok(handler, `direct HTTPS handler missing for ${scope.origin}`);
        return handler(request);
      },
      runtimeOverrides: {
        providerTransport,
        now: () => nowWall() * 1000,
      },
    }),
  );
  const dynamicRecognition = {
    async fetch(request: Request, env: SharedRecognitionAvailabilityEnv) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v1/internal/availability") {
        return recognitionAvailabilityResponse(env);
      }
      return dynamicRecognitionInner.fetch(request as Parameters<typeof dynamicRecognitionInner.fetch>[0], env);
    },
    queue: (batch: MessageBatch<RecognitionWake>, env: SharedRecognitionAvailabilityEnv) =>
      dynamicRecognitionInner.queue(batch, env),
    scheduled: (event: ScheduledController, env: SharedRecognitionAvailabilityEnv) =>
      dynamicRecognitionInner.scheduled(event, env),
  };
  const recognitionService = {
    fetch: (input: string | Request, init?: RequestInit) =>
      dynamicRecognition.fetch(input instanceof Request ? input : new Request(input, init), recEnv),
  };

  const baseEnv: Env = {
    NETWORK: "testnet",
    DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    INSTALL_AVAILABILITY: dbs.availability,
    PUBLISHING_DB: dbs.publishing,
    INSTALLATION_VERIFIER: verifierBinding,
    SIGNING_SERVICE: signingService,
    PUBLISHING_SERVICE: publishingService,
    RECOGNITION_SERVICE: recognitionService,
    INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
    INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
    INSTALL_APPROVED_RELEASES: approvedReleasesJson,
    CONTRACT_REGISTRAR_VALID_UNTIL: String(registrarValidUntil),
    DAILY_SETTINGS_READS: "5",
    REQUIRE_CREDENTIAL_BINDING: "true",
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: regConfigJson,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: regConfigHash,
    HOSTED_REGISTRAR_PRIVATE_KEY: registrarKeyHex,
    HOSTED_REGISTRAR_UNTIL: String(registrarValidUntil),
    HOSTED_FUNDER_PRIVATE_KEY: funderKeyHex,
    HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: primaryIssuer.pkcs8.toString("base64") }),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson,
    GRANT_SERVICE_CONFIG_JSON: grantServiceConfigJson,
    HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
  };

  // 5. Prove REAL scheduled() availability refresh from empty install_state (ZERO manual SQL!)
  const installReq = () => new Request(`${serviceOrigin}/install/v1/${sourceHead}`, { method: "GET" });
  assert.equal((await centralDefaultWorker.fetch(installReq(), baseEnv)).status, 503);

  // Scheduled refresh with missing CENTRAL_SERVICE_SIGNING_KEY stays closed
  await centralDefaultWorker.scheduled({} as ScheduledController, { ...baseEnv, CENTRAL_SERVICE_SIGNING_KEY: undefined });
  assert.equal((await centralDefaultWorker.fetch(installReq(), baseEnv)).status, 503);

  // Real scheduled() probes Anvil DirectoryV3.registrarPermission(), grant pool, SigningPage, Publishing, Recognition!
  await centralDefaultWorker.scheduled({} as ScheduledController, baseEnv);
  const availState = await availabilityDb.prepare("SELECT * FROM install_state WHERE id=1").first();
  const availRes = await centralDefaultWorker.fetch(installReq(), baseEnv);
  assert.equal(availRes.status, 200, JSON.stringify(availState));
  const availBody = (await availRes.json()) as { ready: boolean; chainId: number; sourceHead: string };
  assert.equal(availBody.ready, true);
  assert.equal(availBody.chainId, 6343);
  assert.equal(availBody.sourceHead, sourceHead);

  // Prove live withdrawal when ANY dependency fails, then recovery on next scheduled() tick!
  for (const brokenEnv of [
    {
      ...baseEnv,
      SIGNING_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
    },
    {
      ...baseEnv,
      PUBLISHING_SERVICE: {
        fetch: (input: string | Request, init?: RequestInit) =>
          publishingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), {
            ...pubEnv,
            FILEBASE_IPFS_TOKEN: undefined,
          }),
      },
    },
    {
      ...baseEnv,
      PUBLISHING_SERVICE: {
        fetch: (input: string | Request, init?: RequestInit) =>
          publishingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), {
            ...pubEnv,
            MODERATION_SIGNER_PRIVATE_KEY: undefined as unknown as string,
          }),
      },
    },
    {
      ...baseEnv,
      RECOGNITION_SERVICE: {
        fetch: (input: string | Request, init?: RequestInit) =>
          dynamicRecognition.fetch(input instanceof Request ? input : new Request(input, init), {
            ...recEnv,
            ACRCLOUD_CATALOG_TOKEN: "",
          }),
      },
    },
  ]) {
    await centralDefaultWorker.scheduled({} as ScheduledController, brokenEnv);
    assert.equal((await centralDefaultWorker.fetch(installReq(), baseEnv)).status, 503);
  }
  await centralDefaultWorker.scheduled({} as ScheduledController, baseEnv);
  assert.equal((await centralDefaultWorker.fetch(installReq(), baseEnv)).status, 200);

  // Removing verifier or service signing key closes /install/v1/<head> immediately on GET
  assert.equal((await centralDefaultWorker.fetch(installReq(), { ...baseEnv, INSTALLATION_VERIFIER: undefined })).status, 503);
  assert.equal((await centralDefaultWorker.fetch(installReq(), { ...baseEnv, CENTRAL_SERVICE_SIGNING_KEY: undefined })).status, 503);

  // 6. Verify isolated default SigningPage Worker directly
  const manifestRes = await signingDefaultWorker.fetch(
    new Request(`${signingOrigin}/operator-signing/manifest.json`),
    signingEnv,
  );
  assert.equal(manifestRes.status, 200);
  assert.equal(((await manifestRes.json()) as { closureSha256: string }).closureSha256, signingClosureSha256);
  const pageRes = await signingDefaultWorker.fetch(
    new Request(`${signingOrigin}/operator-signing?openerOrigin=${encodeURIComponent("http://127.0.0.1:4321")}`),
    signingEnv,
  );
  assert.equal(pageRes.status, 200);

  // 7. Zero-community Recognition scheduled() must succeed without error
  await dynamicRecognition.scheduled({} as ScheduledController, recEnv);

  // Helper to onboard one complete independent ordinary HTTPS songs-only community via DEFAULT handlers!
  const enrollCommunity = async (
    label: string,
    hostname: string,
    ipv4: string,
    controller: ReturnType<typeof privateKeyToAccount>,
    publisher: ReturnType<typeof privateKeyToAccount>,
    publisherKeyHex: Hex,
    audioMarker: number,
    options?: { testFailures?: boolean },
  ) => {
    const origin = `https://${hostname}`;
    const hostInstallationId = hostname.split(".").join("-");
    const serviceToken = randomBytes(32).toString("base64url");
    assert.equal(serviceToken.length, 43);
    const credentialSha256 = hashText(serviceToken);
    const hostFingerprint = randomBytes(32).toString("hex");
    const hostIssuer = makeEd25519(`${hostInstallationId}-issuer`);

    sitePeers.set(hostname, { ipv4, leaf: makeLeafCert(hostname, nowWall()) });

    // A) Default POST /v1/site-evidence/login, /v1/site-evidence, /v1/host-settings (ZERO overrides, ZERO manual per-site rows!)
    const siteReq: SiteRequest = {
      schema: "pirate.web2-site-request/1",
      chainId: 6343,
      audience: serviceOrigin,
      nonce: randomBytes(32).toString("hex"),
      origin,
      hostnameMode: "web2",
      installationId: randomBytes(16).toString("hex"),
      shipmentSha256,
      uid: 1000,
      service: `${serviceOrigin}/install/v1/${sourceHead}`,
      draft: { hostname, serverIpv4: ipv4, features: [], comments: false },
    };
    const communityKey = hashText(`community-key-${hostname}`);
    const expectedCommunityId = directoryInstanceId(6343, communityKey);
    const settingsReqBody = {
      schema: "pirate.web2-host-settings-request/1",
      network: "testnet",
      chainId: 6343,
      nonce: randomBytes(32).toString("hex"),
      audience: serviceOrigin,
      origin,
      hostnameMode: "web2",
      installationId: hostInstallationId,
      communityKey,
      communityId: expectedCommunityId,
      controller: lower(controller.address),
      addresses: {
        publisher: lower(publisher.address),
        operator: lower(privateKeyToAccount(generatePrivateKey()).address),
        "live-feed": lower(privateKeyToAccount(generatePrivateKey()).address),
      },
      issuerDigest: canonicalPublicKeyIdentity(hostIssuer.trust),
      rewardsProgramId: hashText(`rewards-${hostname}`),
      features: [],
      discussion: false,
      shipmentSha256,
      serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    };

    // Fail closed BEFORE site-evidence exists: /v1/host-settings returns 403 site_not_approved!
    const preSettings = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/host-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settingsReqBody),
      }),
      baseEnv,
    );
    assert.equal(preSettings.status, 403);
    assert.equal(((await preSettings.json()) as { error: string }).error, "site_not_approved");

    // Fail closed BEFORE login: /v1/site-evidence returns 503!
    const preEvidence = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(siteReq),
      }),
      baseEnv,
    );
    assert.equal(preEvidence.status, 503);

    // Wrong login signature refused (403)
    const loginIssuedAt = nowWall() - 5;
    const loginMsg = ordinarySignInMessage(origin, controller.address, siteReq.nonce, loginIssuedAt * 1000);
    if (options?.testFailures) {
      const badSig = await publisher.signMessage({ message: loginMsg });
      const badLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: loginIssuedAt,
            expiresAt: loginIssuedAt + 240,
            signature: badSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(badLoginRes.status, 403);
    }

    // Valid controller login stores login in D1 and returns challenges!
    const loginSig = await controller.signMessage({ message: loginMsg });
    const loginRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-site-login/1",
          request: siteReq,
          controller: lower(controller.address),
          issuedAt: loginIssuedAt,
          expiresAt: loginIssuedAt + 240,
          signature: loginSig,
        }),
      }),
      baseEnv,
    );
    assert.equal(loginRes.status, 200, await loginRes.clone().text());
    const challenges = (await loginRes.json()) as {
      schema: string;
      requestSha256: string;
      dns: { recordType: string; name: string; value: string };
      http: { url: string; value: string };
      https: { url: string; value: string };
    };
    assert.equal(challenges.schema, "pirate.web2-site-challenges/1");
    assert.equal(challenges.requestSha256, canonicalDigest(siteReq));
    assert.equal(challenges.dns.name, `_pirate-site.${hostname}`);

    // Before challenges are published externally, /v1/site-evidence fails closed (503)!
    const noChallengesRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(siteReq),
      }),
      baseEnv,
    );
    assert.equal(noChallengesRes.status, 503);

    // Publish DNS A + TXT and HTTP/HTTPS challenges at the external host boundary
    siteDnsRecords.set(hostname, { addresses: [ipv4], txt: challenges.dns.value });
    siteChallengeBodies.set(hostname, { http: challenges.http.value, https: challenges.https.value });

    // On first site, prove login ownership, monotonic issuedAt, DNS-retry stability, and logout finality!
    if (options?.testFailures) {
      // a) A different controller cannot overwrite an existing active request_sha256 login (403)
      const otherCtrlMsg = ordinarySignInMessage(origin, publisher.address, siteReq.nonce, (loginIssuedAt + 1) * 1000);
      const otherCtrlSig = await publisher.signMessage({ message: otherCtrlMsg });
      const hijackLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(publisher.address),
            issuedAt: loginIssuedAt + 1,
            expiresAt: loginIssuedAt + 241,
            signature: otherCtrlSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(hijackLoginRes.status, 403);
      assert.equal(((await hijackLoginRes.json()) as { error: string }).error, "site_login_invalid");

      // b) Same controller replaying identical or older issuedAt cannot overwrite active state (403)
      const replaySameRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: loginIssuedAt,
            expiresAt: loginIssuedAt + 240,
            signature: loginSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(replaySameRes.status, 403);
      const olderIssuedAt = loginIssuedAt - 1;
      const olderMsg = ordinarySignInMessage(origin, controller.address, siteReq.nonce, olderIssuedAt * 1000);
      const olderSig = await controller.signMessage({ message: olderMsg });
      const olderLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: olderIssuedAt,
            expiresAt: olderIssuedAt + 240,
            signature: olderSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(olderLoginRes.status, 403);

      // c) Same controller refreshing an unrevoked request with strictly newer issuedAt succeeds (200)
      const newerIssuedAt = loginIssuedAt + 1;
      const newerMsg = ordinarySignInMessage(origin, controller.address, siteReq.nonce, newerIssuedAt * 1000);
      const newerSig = await controller.signMessage({ message: newerMsg });
      const newerLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: newerIssuedAt,
            expiresAt: newerIssuedAt + 240,
            signature: newerSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(newerLoginRes.status, 200, await newerLoginRes.clone().text());

      // d) Fresh same-controller login with new nonce on unchanged draft keeps EXACT same DNS TXT value!
      const retrySiteReq: SiteRequest = { ...siteReq, nonce: randomBytes(32).toString("hex") };
      const retryIssuedAt = nowWall() - 2;
      const retryLoginMsg = ordinarySignInMessage(origin, controller.address, retrySiteReq.nonce, retryIssuedAt * 1000);
      const retryLoginSig = await controller.signMessage({ message: retryLoginMsg });
      const retryLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: retrySiteReq,
            controller: lower(controller.address),
            issuedAt: retryIssuedAt,
            expiresAt: retryIssuedAt + 240,
            signature: retryLoginSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(retryLoginRes.status, 200, await retryLoginRes.clone().text());
      const retryChallenges = (await retryLoginRes.json()) as typeof challenges;
      assert.equal(retryChallenges.dns.value, challenges.dns.value, "DNS TXT must survive login timeout / fresh nonce retry");
      assert.notEqual(retryChallenges.http.value, challenges.http.value);
      assert.notEqual(retryChallenges.https.value, challenges.https.value);
      // Host Caddy serves fresh HTTP/HTTPS challenges while DNS TXT remains UNCHANGED!
      siteChallengeBodies.set(hostname, { http: retryChallenges.http.value, https: retryChallenges.https.value });
      const retryEvidenceRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(retrySiteReq),
        }),
        baseEnv,
      );
      assert.equal(retryEvidenceRes.status, 200, await retryEvidenceRes.clone().text());
      // Log out retrySiteReq too so we can cleanly prove signed-out approvals cannot authorize /v1/host-settings below
      const retryLogoutAt = nowWall();
      const retryLogoutSig = await controller.signMessage({
        message: ordinarySignInMessage(origin, controller.address, retryChallenges.requestSha256, retryLogoutAt * 1000),
      });
      const retryLogoutRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/logout`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-logout/1",
            requestSha256: retryChallenges.requestSha256,
            controller: lower(controller.address),
            issuedAt: retryLogoutAt,
            signature: retryLogoutSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(retryLogoutRes.status, 200);
      // Restore initial HTTP/HTTPS challenge bodies for the primary request below
      siteChallengeBodies.set(hostname, { http: challenges.http.value, https: challenges.https.value });
    }

    // Default POST /v1/site-evidence succeeds and persists SignedRecord<SiteEvidence> in COMMUNITIES!
    const evidenceRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(siteReq),
      }),
      baseEnv,
    );
    assert.equal(evidenceRes.status, 200, await evidenceRes.clone().text());
    const signedEvidence = (await evidenceRes.json()) as SignedRecord<SiteEvidence>;
    const verifiedEvidence = verifyRecord(signedEvidence, serviceIssuer.trust);
    assert.equal(verifiedEvidence.controller, lower(controller.address));
    assert.equal(verifiedEvidence.nameControlled, true);
    assert.equal(verifiedEvidence.reachable, true);

    // Test logout is FINAL for the old request: replaying old login or signing a newer login
    // for the revoked request_sha256 is refused (403), /v1/site-evidence fails closed (503),
    // and only a FRESH SiteRequest (new nonce) can log in again!
    if (options?.testFailures) {
      const logoutIssuedAt = nowWall() - 1;
      const logoutMsg = ordinarySignInMessage(origin, controller.address, challenges.requestSha256, logoutIssuedAt * 1000);
      const logoutSig = await controller.signMessage({ message: logoutMsg });
      const logoutRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/logout`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-logout/1",
            requestSha256: challenges.requestSha256,
            controller: lower(controller.address),
            issuedAt: logoutIssuedAt,
            signature: logoutSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(logoutRes.status, 200);
      // Replaying the captured login for the logged-out request MUST NOT resurrect the session!
      const replayAfterLogout = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: loginIssuedAt,
            expiresAt: loginIssuedAt + 240,
            signature: loginSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(replayAfterLogout.status, 403);
      assert.equal(((await replayAfterLogout.json()) as { error: string }).error, "site_login_invalid");
      // Even a strictly newer timestamp on the revoked request_sha256 is refused!
      const postLogoutNewerAt = nowWall();
      const postLogoutNewerMsg = ordinarySignInMessage(origin, controller.address, siteReq.nonce, postLogoutNewerAt * 1000);
      const postLogoutNewerSig = await controller.signMessage({ message: postLogoutNewerMsg });
      const renewRevokedRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: siteReq,
            controller: lower(controller.address),
            issuedAt: postLogoutNewerAt,
            expiresAt: postLogoutNewerAt + 240,
            signature: postLogoutNewerSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(renewRevokedRes.status, 403);
      assert.equal(((await renewRevokedRes.json()) as { error: string }).error, "site_login_invalid");
      const afterLogoutEvidence = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(siteReq),
        }),
        baseEnv,
      );
      assert.equal(afterLogoutEvidence.status, 503);
      // Signed-out site approvals MUST NOT authorize POST /v1/host-settings (403 site_not_approved)!
      const signedOutSettingsRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...settingsReqBody, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(signedOutSettingsRes.status, 403, await signedOutSettingsRes.clone().text());
      assert.equal(((await signedOutSettingsRes.json()) as { error: string }).error, "site_not_approved");

      // A FRESH SiteRequest (new nonce) after sign-out succeeds cleanly!
      const freshAfterLogoutReq: SiteRequest = { ...siteReq, nonce: randomBytes(32).toString("hex") };
      const freshAt = nowWall();
      const freshMsg = ordinarySignInMessage(origin, controller.address, freshAfterLogoutReq.nonce, freshAt * 1000);
      const freshSig = await controller.signMessage({ message: freshMsg });
      const freshLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: freshAfterLogoutReq,
            controller: lower(controller.address),
            issuedAt: freshAt,
            expiresAt: freshAt + 240,
            signature: freshSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(freshLoginRes.status, 200, await freshLoginRes.clone().text());
      const freshChallenges = (await freshLoginRes.json()) as typeof challenges;
      assert.equal(freshChallenges.dns.value, challenges.dns.value);
      siteChallengeBodies.set(hostname, { http: freshChallenges.http.value, https: freshChallenges.https.value });
      const freshEvidenceRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(freshAfterLogoutReq),
        }),
        baseEnv,
      );
      assert.equal(freshEvidenceRes.status, 200, await freshEvidenceRes.clone().text());

      // Also issue a second same-second approval with DIFFERENT choices (comments: true) AFTER
      // freshAfterLogoutReq (equal or newer issued_at/expires_at) so we prove /v1/host-settings
      // matches approved choices (features + discussion) BEFORE picking an eligible record!
      const altChoicesReq: SiteRequest = {
        ...siteReq,
        nonce: randomBytes(32).toString("hex"),
        draft: { ...siteReq.draft, comments: true },
      };
      const altAt = nowWall();
      const altSig = await controller.signMessage({
        message: ordinarySignInMessage(origin, controller.address, altChoicesReq.nonce, altAt * 1000),
      });
      const altLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: altChoicesReq,
            controller: lower(controller.address),
            issuedAt: altAt,
            expiresAt: altAt + 240,
            signature: altSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(altLoginRes.status, 200, await altLoginRes.clone().text());
      const altChallenges = (await altLoginRes.json()) as typeof challenges;
      siteDnsRecords.set(hostname, { addresses: [ipv4], txt: altChallenges.dns.value });
      siteChallengeBodies.set(hostname, { http: altChallenges.http.value, https: altChallenges.https.value });
      const altEvidenceRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(altChoicesReq),
        }),
        baseEnv,
      );
      assert.equal(altEvidenceRes.status, 200, await altEvidenceRes.clone().text());
      // Restore DNS TXT and challenge bodies for the songs-only siteReq draft
      siteDnsRecords.set(hostname, { addresses: [ipv4], txt: challenges.dns.value });
      siteChallengeBodies.set(hostname, { http: freshChallenges.http.value, https: freshChallenges.https.value });
    }

    // Default POST /v1/host-settings succeeds with ZERO manual per-site rows!
    const settingsRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/host-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settingsReqBody),
      }),
      baseEnv,
    );
    assert.equal(settingsRes.status, 200, await settingsRes.clone().text());
    const verifiedSettings = verifyRecord(await settingsRes.json(), serviceIssuer.trust) as {
      schema: string;
      services: {
        publishingWindow: { validFrom: number; expiresAt: number };
        funding: { publisherMinimumWei: string };
        enrollment: { policy: { registrarRevision: string; publisherInitialWei: string } };
      };
      recognition: { identifyHostChecked: boolean };
    };
    assert.equal(verifiedSettings.schema, "pirate.web2-host-settings/1");
    assert.equal(
      verifiedSettings.services.publishingWindow.expiresAt - verifiedSettings.services.publishingWindow.validFrom,
      CENTRAL_TEN_YEAR_SECONDS,
    );
    assert.equal(verifiedSettings.services.enrollment.policy.registrarRevision, "10");
    assert.equal(verifiedSettings.services.funding.publisherMinimumWei, publisherMinimumWei);
    assert.equal(verifiedSettings.services.enrollment.policy.publisherInitialWei, liveStagePolicy.publisherInitialWei);
    assert.equal(verifiedSettings.recognition.identifyHostChecked, true);

    // Prove slow healthy refresh retains 200 on both /install/v1/<head> and /v1/host-settings,
    // failure withdraws immediately, and concurrent withdrawal fences out late healthy commits!
    if (options?.testFailures) {
      // 1) Slow healthy refresh: keep 200 BEFORE, DURING, and AFTER!
      let releaseSlowHealthy!: () => void;
      let slowHealthyEntered!: () => void;
      const enteredSlowHealthy = new Promise<void>((resolve) => {
        slowHealthyEntered = resolve;
      });
      const slowHealthyPromise = centralDefaultWorker.scheduled({} as ScheduledController, {
        ...baseEnv,
        SIGNING_SERVICE: {
          fetch: async (input: string | Request, init?: RequestInit) => {
            slowHealthyEntered();
            await new Promise<void>((resolve) => {
              releaseSlowHealthy = resolve;
            });
            return baseEnv.SIGNING_SERVICE!.fetch(input, init);
          },
        },
      });
      await enteredSlowHealthy;
      const duringInstall = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/install/v1/${sourceHead}`),
        baseEnv,
      );
      assert.equal(duringInstall.status, 200, "healthy refresh must keep /install/v1/<head> open (200) while probing");
      const duringSettings = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...settingsReqBody, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(duringSettings.status, 200, "healthy refresh must keep /v1/host-settings open (200) while probing");
      releaseSlowHealthy();
      await slowHealthyPromise;
      const afterHealthyInstall = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/install/v1/${sourceHead}`),
        baseEnv,
      );
      assert.equal(afterHealthyInstall.status, 200);

      // 2) Concurrent withdrawal during a slow healthy refresh fences out late success!
      let releaseLateHealthy!: () => void;
      let lateHealthyEntered!: () => void;
      const enteredLateHealthy = new Promise<void>((resolve) => {
        lateHealthyEntered = resolve;
      });
      const lateHealthyPromise = centralDefaultWorker.scheduled({} as ScheduledController, {
        ...baseEnv,
        SIGNING_SERVICE: {
          fetch: async (input: string | Request, init?: RequestInit) => {
            lateHealthyEntered();
            await new Promise<void>((resolve) => {
              releaseLateHealthy = resolve;
            });
            return baseEnv.SIGNING_SERVICE!.fetch(input, init);
          },
        },
      });
      await enteredLateHealthy;
      // Concurrent failing refresh withdraws the snapshot and advances revision!
      await centralDefaultWorker.scheduled({} as ScheduledController, {
        ...baseEnv,
        SIGNING_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
      });
      const closedSettings = await createCentralWorker().fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...settingsReqBody, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(closedSettings.status, 503);
      // Now let the earlier slow healthy refresh finish: its late commit MUST be fenced out!
      releaseLateHealthy();
      await lateHealthyPromise;
      const stillClosedInstall = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/install/v1/${sourceHead}`),
        baseEnv,
      );
      assert.equal(stillClosedInstall.status, 503, "late healthy refresh must NOT overwrite a concurrent withdrawal");
      const stillClosedSettings = await createCentralWorker().fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...settingsReqBody, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(stillClosedSettings.status, 503);

      // 3) Fresh healthy refresh recovers cleanly to 200!
      await centralDefaultWorker.scheduled({} as ScheduledController, baseEnv);
      const recoveredSettings = await createCentralWorker().fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...settingsReqBody, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(recoveredSettings.status, 200);
    }

    // B) Prepare registration + boot REAL services/linux-community.ts (community-application.ts) for readback/2!
    // First wait 2+ real seconds after /v1/host-settings to prove reviewed ten-year publishingWindow dates
    // are preserved EXACTLY across delay, registration, restart, and offer (WINDOW.md)!
    const reviewedWindow = verifiedSettings.services.publishingWindow;
    if (options?.testFailures) {
      await new Promise((resolve) => setTimeout(resolve, 2_100));
    }
    const { config, body } = await f.permissionless({
      origin,
      controller: controller.address,
      publisher: publisher.address,
    });
    config.app.label = label;
    const admissionPolicy = { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH };
    config.policies = {
      admission: admissionPolicy,
      moderationSigner: lower(moderationSigner.address),
      recognition: recognitionProfile,
    };
    const configBytes = new TextEncoder().encode(canonical(config));
    const { uri } = await preparePin(configBytes, "application/json");
    f.pins.set(uri, configBytes);

    // Call POST /v1/host-settings for the exact communityKey + communityId (as the real installer does).
    // Prove:
    // 1) Two genuine /v1/host-settings calls across a >1-second boundary + Worker restart return
    //    BYTE-FOR-BYTE IDENTICAL services JSON (matching approval.py servicesSha256) while refreshing issuedAt/expiresAt!
    // 2) A conflicting verified site passing this same communityId is refused (409 host_settings_conflict)
    //    without overwriting the pending host_settings_windows row!
    const exactSettingsPayload = {
      ...settingsReqBody,
      communityKey: body.profile.communityKey,
      communityId: config.communityId,
    };
    const exactSettingsRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/host-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...exactSettingsPayload, nonce: randomBytes(32).toString("hex") }),
      }),
      baseEnv,
    );
    assert.equal(exactSettingsRes.status, 200, await exactSettingsRes.clone().text());
    const exactSettings = verifyRecord(await exactSettingsRes.json(), serviceIssuer.trust) as {
      issuedAt: number;
      expiresAt: number;
      services: { publishingWindow: { validFrom: number; expiresAt: number } };
    };
    const approvedWindow = exactSettings.services.publishingWindow;
    const firstServicesJson = JSON.stringify(exactSettings.services);
    const firstServicesSha256 = hashText(firstServicesJson);
    assert.equal(approvedWindow.expiresAt - approvedWindow.validFrom, CENTRAL_TEN_YEAR_SECONDS);

    await new Promise((resolve) => setTimeout(resolve, 2_100));

    // Pre-registration refresh across the 2.1s boundary after a Worker restart (mirrors --confirm-setup):
    const refreshedSettingsRes = await createCentralWorker().fetch(
      new Request(`${serviceOrigin}/v1/host-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...exactSettingsPayload, nonce: randomBytes(32).toString("hex") }),
      }),
      baseEnv,
    );
    assert.equal(refreshedSettingsRes.status, 200, await refreshedSettingsRes.clone().text());
    const refreshedSettings = verifyRecord(await refreshedSettingsRes.json(), serviceIssuer.trust) as {
      issuedAt: number;
      expiresAt: number;
      services: { publishingWindow: { validFrom: number; expiresAt: number } };
    };
    assert.ok(refreshedSettings.issuedAt > exactSettings.issuedAt, "freshness timestamp must advance on refresh");
    assert.equal(
      JSON.stringify(refreshedSettings.services),
      firstServicesJson,
      "pre-registration /v1/host-settings refresh must preserve byte-for-byte identical services JSON",
    );
    assert.equal(hashText(JSON.stringify(refreshedSettings.services)), firstServicesSha256);

    if (options?.testFailures) {
      // Conflicting verified site attempting to claim the same pending communityId must be refused (409)
      // without overwriting Site A's host_settings_windows row!
      const conflictHost = "conflict-site.example";
      const conflictOrigin = `https://${conflictHost}`;
      const conflictSlug = conflictHost.split(".").join("-");
      const conflictCtrl = privateKeyToAccount(generatePrivateKey());
      const conflictPub = privateKeyToAccount(generatePrivateKey());
      const conflictOp = privateKeyToAccount(generatePrivateKey());
      const conflictFeed = privateKeyToAccount(generatePrivateKey());
      const conflictIpv4 = "93.184.216.99";
      const conflictSiteReq: SiteRequest = {
        schema: "pirate.web2-site-request/1",
        chainId: 6343,
        audience: serviceOrigin,
        nonce: randomBytes(32).toString("hex"),
        origin: conflictOrigin,
        hostnameMode: "web2",
        installationId: randomBytes(16).toString("hex"),
        shipmentSha256,
        uid: 1001,
        service: `${serviceOrigin}/install/v1/${sourceHead}`,
        draft: { hostname: conflictHost, serverIpv4: conflictIpv4, features: [], comments: false },
      };
      const conflictAt = nowWall() - 1;
      const conflictLoginSig = await conflictCtrl.signMessage({
        message: ordinarySignInMessage(conflictOrigin, conflictCtrl.address, conflictSiteReq.nonce, conflictAt * 1000),
      });
      const conflictLoginRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-login/1",
            request: conflictSiteReq,
            controller: lower(conflictCtrl.address),
            issuedAt: conflictAt,
            expiresAt: conflictAt + 240,
            signature: conflictLoginSig,
          }),
        }),
        baseEnv,
      );
      assert.equal(conflictLoginRes.status, 200, await conflictLoginRes.clone().text());
      const conflictCh = (await conflictLoginRes.json()) as typeof challenges;
      siteDnsRecords.set(conflictHost, { addresses: [conflictIpv4], txt: conflictCh.dns.value });
      siteChallengeBodies.set(conflictHost, { http: conflictCh.http.value, https: conflictCh.https.value });
      const conflictEvRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(conflictSiteReq),
        }),
        baseEnv,
      );
      assert.equal(conflictEvRes.status, 200, await conflictEvRes.clone().text());
      const conflictSettingsRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-host-settings-request/1",
            network: "testnet",
            chainId: 6343,
            nonce: randomBytes(32).toString("hex"),
            audience: serviceOrigin,
            origin: conflictOrigin,
            hostnameMode: "web2",
            installationId: conflictSlug,
            communityKey: body.profile.communityKey,
            communityId: config.communityId,
            controller: lower(conflictCtrl.address),
            addresses: {
              publisher: lower(conflictPub.address),
              operator: lower(conflictOp.address),
              "live-feed": lower(conflictFeed.address),
            },
            issuerDigest: hashText(`conflict-issuer-${conflictHost}`).slice(2),
            rewardsProgramId: hashText(`conflict-rewards-${conflictHost}`),
            features: [],
            discussion: false,
            shipmentSha256,
            serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
          }),
        }),
        baseEnv,
      );
      assert.equal(conflictSettingsRes.status, 409, await conflictSettingsRes.clone().text());
      assert.equal(((await conflictSettingsRes.json()) as { error: string }).error, "host_settings_conflict");
      // Site A's settings remain completely intact and byte-for-byte identical!
      const afterConflictRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/host-settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...exactSettingsPayload, nonce: randomBytes(32).toString("hex") }),
        }),
        baseEnv,
      );
      assert.equal(afterConflictRes.status, 200);
      const afterConflict = verifyRecord(await afterConflictRes.json(), serviceIssuer.trust) as {
        services: Record<string, unknown>;
      };
      assert.equal(JSON.stringify(afterConflict.services), firstServicesJson);
    }

    const prepRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/prepare`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, uri }),
      }),
      baseEnv,
    );
    assert.equal(prepRes.status, 200, await prepRes.clone().text());
    const prepared = (await prepRes.json()) as { enrollmentId: Hex };
    const e = await loadEnrollment(dbs.journal, prepared.enrollmentId);
    const controllerSignature = await controller.signTypedData(enrollmentTypedData(e));
    const installation = {
      enrollmentId: e.id,
      communityId: config.communityId,
      installationId: config.installationId,
      generation: 1,
      planId: "web2-" + e.id.slice(2),
      durableScope: "a".repeat(64),
      releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
      releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
      targetDigest: "d".repeat(64),
      hostFingerprint,
    };
    const installationCommitment = {
      schema: "pirate.web2-installation-plan-commitment/1" as const,
      ...installation,
      controllerSignature: await controller.signTypedData(
        installationPlanCommitmentTypedData(e.plan.profile, installation),
      ),
    };

    // Real local SQLite D1 for this installed Web2 community application
    const siteDb = openSqliteD1(":memory:");
    t.after(() => siteDb.close());
    await siteDb.exec(`
      CREATE TABLE application_identity (id INTEGER PRIMARY KEY CHECK(id = 1), community_id TEXT NOT NULL, community_origin TEXT NOT NULL);
      CREATE TABLE native_application_original (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), original_digest TEXT NOT NULL, original_json TEXT NOT NULL);
      CREATE TABLE native_binding_guards (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid = 1));
    `);

    const siteDeployment = {
      schema: "pirate.community-deployment/2" as const,
      name: config.app.label,
      origin: config.app.origin,
      planId: e.id.slice(2),
      postingPeriod: deploymentTemplate.postingPeriod,
      managedOrigin: publishingOrigin,
      rpcUrl: deploymentTemplate.rpcUrl,
      ipfsGateways: deploymentTemplate.ipfsGateways,
      directoryProfile: body.profile,
      posts: f.posts,
      freshness: deploymentTemplate.freshness,
    };
    const draft = {
      schema: "pirate.linux-web2-draft/1" as const,
      name: config.app.label,
      origin: config.app.origin,
      deployment: siteDeployment,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1" as const,
        enrollmentId: e.id,
        communityId: config.communityId,
        installationId: config.installationId,
        profile: body.profile,
        configurationUri: uri,
        operations: [],
      },
      configuration: config,
      authorization: {
        enrollment: enrollmentDocument(e),
        controllerSignature,
      },
    };
    const installPlanBody = {
      schema: "pirate.linux-web2-install-plan/1" as const,
      planId: installation.planId,
      installationId: hostInstallationId,
      durableScope: installation.durableScope,
      generation: installation.generation,
      draft,
      releaseArtifactDigest: installation.releaseArtifactDigest,
      releaseSourceDigest: installation.releaseSourceDigest,
      targetDigest: installation.targetDigest,
      hostFingerprint: installation.hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-installation-authorization/1" as const,
        enrollmentId: e.id,
        controller: config.controller,
      },
      registrationAuthority: {
        registrar: liveStagePolicy.registrar,
        registrarRevision: liveStagePolicy.registrarRevision,
        maxSafeBlockAgeSeconds: String(liveStagePolicy.maxSafeBlockAgeSeconds),
      },
    };
    const planDigest = nativeDigest(installPlanBody);
    assert.match(planDigest, /^[0-9a-f]{64}$/, "wire planDigest must be raw 64 lowercase hex without 0x prefix");
    const legacyReleaseBody = {
      schema: "pirate.complete-linux-web2-release/1" as const,
      artifactDigest: installation.releaseArtifactDigest,
      sourceDigest: installation.releaseSourceDigest,
      graph: {
        installationId: hostInstallationId,
        durableScope: installation.durableScope,
        directoryRuntimeBinding: JSON.stringify(siteDeployment),
      },
    };
    const sharedReleaseBody = {
      ...legacyReleaseBody,
      serviceCredentialSha256: credentialSha256,
    };
    const legacyOriginal = nativeCanonical({
      schema: "pirate.web2-native-application-original/1" as const,
      trust: hostIssuer.trust,
      durableScope: installation.durableScope,
      record: hostIssuer.sign(installPlanBody),
      release: hostIssuer.sign(legacyReleaseBody),
    });
    const sharedOriginal = nativeCanonical({
      schema: "pirate.web2-native-application-original/1" as const,
      trust: hostIssuer.trust,
      durableScope: installation.durableScope,
      record: hostIssuer.sign(installPlanBody),
      release: hostIssuer.sign(sharedReleaseBody),
    });

    // Legacy site DB (no SERVICE_CREDENTIAL_SHA256)
    const legacySiteDb = openSqliteD1(":memory:");
    t.after(() => legacySiteDb.close());
    await legacySiteDb.exec(`
      CREATE TABLE application_identity (id INTEGER PRIMARY KEY CHECK(id = 1), community_id TEXT NOT NULL, community_origin TEXT NOT NULL);
      CREATE TABLE native_application_original (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), original_digest TEXT NOT NULL, original_json TEXT NOT NULL);
      CREATE TABLE native_binding_guards (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid = 1));
    `);
    await initializeWeb2NativeOriginal(legacySiteDb as unknown as D1Database, legacyOriginal);
    await initializeWeb2NativeOriginal(siteDb as unknown as D1Database, sharedOriginal);

    const legacyCommunityEnv = {
      DB: legacySiteDb as unknown as D1Database,
      MEDIA: {} as R2Bucket,
      JOBS: { async send() {} } as unknown as Queue<never>,
      ASSETS: { async fetch() { return new Response(null, { status: 404 }); } } as unknown as Fetcher,
      COMMUNITY_NAME: config.app.label,
      PLAN_ID: e.id.slice(2),
      APPLICATION_PROFILE_HASH: hashText(`app-profile-${hostname}`),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKeyHex,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(siteDeployment),
      NATIVE_APPLICATION_ORIGINAL_JSON: legacyOriginal,
    } as unknown as LinuxCommunityEnv;
    const sharedCommunityEnv = {
      ...legacyCommunityEnv,
      DB: siteDb as unknown as D1Database,
      NATIVE_APPLICATION_ORIGINAL_JSON: sharedOriginal,
      SERVICE_CREDENTIAL_SHA256: credentialSha256,
    } as unknown as LinuxCommunityEnv;

    // 1) Legacy site (both release and runtime SERVICE_CREDENTIAL_SHA256 absent): emits readback/1, and shared stack refuses v1!
    siteReadbacks.set(hostname, async (url) => {
      const res = await communityApplication.fetch(new Request(url.href), legacyCommunityEnv);
      const cloneText = await res.clone().text();
      assert.ok(!cloneText.includes(serviceToken), "bearer secret must never appear in public readback");
      return res;
    });
    const directV1 = await communityApplication.fetch(
      new Request(
        `${origin}/.well-known/pirate-community.json?enrollmentId=${e.id}&communityId=${config.communityId}&installationId=${config.installationId}&nonce=${hashText("v1-probe")}`,
      ),
      legacyCommunityEnv,
    );
    assert.equal(directV1.status, 200, await directV1.clone().text());
    const directV1Text = await directV1.text();
    assert.ok(!directV1Text.includes(serviceToken), "bearer secret must never appear in legacy readback");
    assert.equal((JSON.parse(directV1Text) as { proof: { schema: string } }).proof.schema, "pirate.web2-installation-readback/1");

    const v1Refused = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentId: e.id, controllerSignature, installationCommitment }),
      }),
      baseEnv,
    );
    assert.equal(v1Refused.status, 409, await v1Refused.clone().text());
    assert.equal(((await v1Refused.json()) as { error: string }).error, "installation_credential_binding_required");

    // 2) One-sided legacy release + runtime SERVICE_CREDENTIAL_SHA256, one-sided signed release without runtime,
    //    and mismatched env.SERVICE_CREDENTIAL_SHA256 vs signed original.release all fail closed (503, no v1 fallback!).
    if (options?.testFailures) {
      const legacyReleasePlusRuntime = await communityApplication.fetch(
        new Request(
          `${origin}/.well-known/pirate-community.json?enrollmentId=${e.id}&communityId=${config.communityId}&installationId=${config.installationId}&nonce=${hashText("legacy-plus-env-probe")}`,
        ),
        { ...legacyCommunityEnv, SERVICE_CREDENTIAL_SHA256: credentialSha256 },
      );
      assert.equal(legacyReleasePlusRuntime.status, 503);
      const legacyPlusRuntimeBody = await legacyReleasePlusRuntime.text();
      assert.ok(!legacyPlusRuntimeBody.includes(serviceToken));
      assert.equal((JSON.parse(legacyPlusRuntimeBody) as { error: string }).error, "installation_readback_unavailable");

      const signedReleaseWithoutRuntime = await communityApplication.fetch(
        new Request(
          `${origin}/.well-known/pirate-community.json?enrollmentId=${e.id}&communityId=${config.communityId}&installationId=${config.installationId}&nonce=${hashText("signed-without-env-probe")}`,
        ),
        { ...sharedCommunityEnv, SERVICE_CREDENTIAL_SHA256: undefined },
      );
      assert.equal(signedReleaseWithoutRuntime.status, 503);
      const signedWithoutRuntimeBody = await signedReleaseWithoutRuntime.text();
      assert.ok(!signedWithoutRuntimeBody.includes(serviceToken));
      assert.equal((JSON.parse(signedWithoutRuntimeBody) as { error: string }).error, "installation_readback_unavailable");

      const mismatchedRes = await communityApplication.fetch(
        new Request(
          `${origin}/.well-known/pirate-community.json?enrollmentId=${e.id}&communityId=${config.communityId}&installationId=${config.installationId}&nonce=${hashText("mismatch-probe")}`,
        ),
        { ...sharedCommunityEnv, SERVICE_CREDENTIAL_SHA256: hashText("wrong-credential") },
      );
      assert.equal(mismatchedRes.status, 503);
      const mismatchedBody = await mismatchedRes.text();
      assert.ok(!mismatchedBody.includes(serviceToken));
      assert.equal((JSON.parse(mismatchedBody) as { error: string }).error, "installation_readback_unavailable");

      // Post-sign digest substitution is also refused by /redeem (409 installation_proof_invalid)
      siteReadbacks.set(hostname, async (url) => {
        const res = await communityApplication.fetch(new Request(url.href), sharedCommunityEnv);
        assert.equal(res.status, 200);
        const data = (await res.json()) as { schema: string; configuration: unknown; proof: Record<string, unknown> };
        data.proof.credentialSha256 = hashText("substituted-credential");
        return new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json", "cache-control": "no-store", age: "0" },
        });
      });
      const subRefused = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enrollmentId: e.id, controllerSignature, installationCommitment }),
        }),
        baseEnv,
      );
      assert.equal(subRefused.status, 409);
      assert.equal(((await subRefused.json()) as { error: string }).error, "installation_proof_invalid");
    }

    // 3) Valid signed SERVICE_CREDENTIAL_SHA256 + original plan: LIVE community-application emits readback/2!
    let liveReadbackV2Count = 0;
    siteReadbacks.set(hostname, async (url) => {
      const res = await communityApplication.fetch(new Request(url.href), sharedCommunityEnv);
      assert.equal(res.status, 200, await res.clone().text());
      const textBody = await res.clone().text();
      assert.ok(!textBody.includes(serviceToken), "bearer secret must never appear in public readback");
      const parsed = JSON.parse(textBody) as {
        proof: { schema: string; credentialSha256: string; planDigest: string; hostInstallationId: string };
      };
      assert.equal(parsed.proof.schema, "pirate.web2-installation-readback/2");
      assert.equal(parsed.proof.credentialSha256, credentialSha256);
      assert.equal(parsed.proof.planDigest, planDigest);
      assert.equal(parsed.proof.hostInstallationId, hostInstallationId);
      liveReadbackV2Count++;
      return res;
    });

    // Redeem via default central worker!
    if (options?.testFailures) {
      // Prove shared registration refuses /redeem BEFORE any on-chain tx if no matching
      // host_settings_windows row exists for that community!
      const unreviewedHost = "unreviewed-window.example";
      const unreviewedOrigin = `https://${unreviewedHost}`;
      const unreviewedSlug = unreviewedHost.split(".").join("-");
      sitePeers.set(unreviewedHost, { ipv4: "93.184.216.100", leaf: makeLeafCert(unreviewedHost, nowWall()) });
      const unreviewedCtrl = privateKeyToAccount(generatePrivateKey());
      const unreviewedPubKey = generatePrivateKey();
      const unreviewedPub = privateKeyToAccount(unreviewedPubKey);
      const unreviewed = await f.permissionless({
        origin: unreviewedOrigin,
        controller: unreviewedCtrl.address,
        publisher: unreviewedPub.address,
      });
      unreviewed.config.policies = {
        admission: admissionPolicy,
        moderationSigner: lower(moderationSigner.address),
        recognition: recognitionProfile,
      };
      const unreviewedBytes = new TextEncoder().encode(canonical(unreviewed.config));
      const unreviewedPin = await preparePin(unreviewedBytes, "application/json");
      f.pins.set(unreviewedPin.uri, unreviewedBytes);
      const uPrepRes = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/prepare`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...unreviewed.body, uri: unreviewedPin.uri }),
        }),
        baseEnv,
      );
      assert.equal(uPrepRes.status, 200, await uPrepRes.clone().text());
      const uPrep = (await uPrepRes.json()) as { enrollmentId: Hex };
      const uEnr = await loadEnrollment(dbs.journal, uPrep.enrollmentId);
      const uCtrlSig = await unreviewedCtrl.signTypedData(enrollmentTypedData(uEnr));
      const uInst = {
        enrollmentId: uEnr.id,
        communityId: unreviewed.config.communityId,
        installationId: unreviewed.config.installationId,
        generation: 1,
        planId: "web2-" + uEnr.id.slice(2),
        durableScope: "e".repeat(64),
        releaseArtifactDigest: ("0x" + "f".repeat(64)) as Hex,
        releaseSourceDigest: ("0x" + "1".repeat(64)) as Hex,
        targetDigest: "2".repeat(64),
        hostFingerprint: randomBytes(32).toString("hex"),
      };
      const uCommit = {
        schema: "pirate.web2-installation-plan-commitment/1" as const,
        ...uInst,
        controllerSignature: await unreviewedCtrl.signTypedData(
          installationPlanCommitmentTypedData(uEnr.plan.profile, uInst),
        ),
      };
      const uCredSha = hashText("unreviewed-token-secret");
      const uPlanBody = {
        schema: "pirate.linux-web2-install-plan/1" as const,
        planId: uInst.planId,
        installationId: unreviewedSlug,
        durableScope: uInst.durableScope,
        generation: 1,
        draft: {
          schema: "pirate.linux-web2-draft/1" as const,
          name: unreviewed.config.app.label,
          origin: unreviewedOrigin,
          deployment: {
            schema: "pirate.community-deployment/2" as const,
            name: unreviewed.config.app.label,
            origin: unreviewedOrigin,
            planId: uEnr.id.slice(2),
            postingPeriod: deploymentTemplate.postingPeriod,
            managedOrigin: publishingOrigin,
            rpcUrl: deploymentTemplate.rpcUrl,
            ipfsGateways: deploymentTemplate.ipfsGateways,
            directoryProfile: unreviewed.body.profile,
            posts: f.posts,
            freshness: deploymentTemplate.freshness,
          },
          enrollment: {
            schema: "pirate.hosted-enrollment-status/1" as const,
            enrollmentId: uEnr.id,
            communityId: unreviewed.config.communityId,
            installationId: unreviewed.config.installationId,
            profile: unreviewed.body.profile,
            configurationUri: unreviewedPin.uri,
            operations: [],
          },
          configuration: unreviewed.config,
          authorization: {
            enrollment: enrollmentDocument(uEnr),
            controllerSignature: uCtrlSig,
            installationCommitment: uCommit,
          },
        },
        releaseArtifactDigest: uInst.releaseArtifactDigest,
        releaseSourceDigest: uInst.releaseSourceDigest,
        targetDigest: uInst.targetDigest,
        hostFingerprint: uInst.hostFingerprint,
        enrollment: {
          schema: "pirate.linux-web2-installation-authorization/1" as const,
          enrollmentId: uEnr.id,
          controller: unreviewed.config.controller,
        },
      };
      const uPlanDigest = nativeDigest(uPlanBody);
      siteReadbacks.set(unreviewedHost, async (url) => {
        const msg = installationReadbackMessage({
          enrollmentId: uEnr.id,
          config: unreviewed.config,
          nonce: url.searchParams.get("nonce") as Hex,
          installation: {
            generation: uInst.generation,
            planId: uInst.planId,
            durableScope: uInst.durableScope,
            releaseArtifactDigest: uInst.releaseArtifactDigest,
            releaseSourceDigest: uInst.releaseSourceDigest,
            targetDigest: uInst.targetDigest,
            hostFingerprint: uInst.hostFingerprint,
          },
          credentialBinding: {
            credentialSha256: uCredSha,
            hostInstallationId: unreviewedSlug,
            planDigest: uPlanDigest,
          },
        });
        const sig = await unreviewedPub.signTypedData(installationReadbackTypedData(unreviewed.config, msg));
        return new Response(
          JSON.stringify({
            schema: "pirate.web2-installation-readback-response/1",
            configuration: unreviewed.config,
            proof: { schema: "pirate.web2-installation-readback/2", ...msg, signature: sig },
          }),
          { headers: { "content-type": "application/json", "cache-control": "no-store", age: "0" } },
        );
      });
      const nonceBeforeUnreviewed = await f.local.getTransactionCount({ address: registrarAccount.address });
      const unreviewedRedeem = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enrollmentId: uEnr.id, controllerSignature: uCtrlSig, installationCommitment: uCommit }),
        }),
        baseEnv,
      );
      assert.equal(unreviewedRedeem.status, 409, await unreviewedRedeem.clone().text());
      assert.equal(((await unreviewedRedeem.json()) as { error: string }).error, "central_host_settings_required");
      const nonceAfterUnreviewed = await f.local.getTransactionCount({ address: registrarAccount.address });
      assert.equal(nonceAfterUnreviewed, nonceBeforeUnreviewed, "missing host_settings_windows must refuse BEFORE sending any chain tx");
    }

    const redeemRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentId: e.id, controllerSignature, installationCommitment }),
      }),
      baseEnv,
    );
    assert.equal(redeemRes.status, 200, await redeemRes.clone().text());
    assert.equal(liveReadbackV2Count, 1, "redeem must have consumed live readback/2 from services/community-application.ts");

    // Reuses exact controllerSignature from enrollment (no second owner prompt!)
    const publisherProof = await publisher.signTypedData(enrollmentTypedData(e));
    const topupBody = JSON.stringify({
      enrollmentId: e.id,
      controllerSignature,
      recipientProofs: [{ recipient: config.publisher, signature: publisherProof }],
    });
    const earlyTopup = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/initial-topup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: topupBody,
      }),
      baseEnv,
    );
    assert.equal(earlyTopup.status, 409, "top-up must be refused before safe registration settles");

    // Advance chain to safe settlement, then simulate restart + lost reply on /status
    await mineSynced();
    const restartedWorker = createCentralWorker();
    const status1 = await restartedWorker.fetch(
      new Request(`${serviceOrigin}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentId: e.id, controllerSignature }),
      }),
      baseEnv,
    );
    assert.equal(status1.status, 200, await status1.clone().text());
    const status2 = await restartedWorker.fetch(
      new Request(`${serviceOrigin}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentId: e.id, controllerSignature }),
      }),
      baseEnv,
    );
    assert.equal(status2.status, 200);

    // Bounded one-time test ETH publisher top-up: disarmed 503 -> armed 200 -> replay idempotency
    const disarmedTopup = await restartedWorker.fetch(
      new Request(`${serviceOrigin}/initial-topup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: topupBody,
      }),
      { ...baseEnv, HOSTED_FUNDER_PRIVATE_KEY: undefined },
    );
    assert.equal(disarmedTopup.status, 503);

    const beforePubBal = await f.local.getBalance({ address: publisher.address });
    const beforeCtrlBal = await f.local.getBalance({ address: controller.address });
    const topupRes = await restartedWorker.fetch(
      new Request(`${serviceOrigin}/initial-topup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: topupBody,
      }),
      baseEnv,
    );
    assert.equal(topupRes.status, 200, await topupRes.clone().text());
    await mineSynced();
    // Prove POST /status settles the dispatched open publisher top-up across worker restart (SITE-JOIN.md)!
    const statusAfterTopup = await createCentralWorker().fetch(
      new Request(`${serviceOrigin}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentId: e.id, controllerSignature }),
      }),
      baseEnv,
    );
    assert.equal(statusAfterTopup.status, 200, await statusAfterTopup.clone().text());
    const settledViaStatus = (await statusAfterTopup.json()) as { operations: { kind: string; state: string }[] };
    assert.equal(settledViaStatus.operations.find((o) => o.kind === "topup")?.state, "consumed");

    const topupReplay = await createCentralWorker().fetch(
      new Request(`${serviceOrigin}/initial-topup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: topupBody,
      }),
      baseEnv,
    );
    assert.equal(topupReplay.status, 200, await topupReplay.clone().text());
    const topupStatus = (await topupReplay.json()) as { operations: { kind: string; state: string }[] };
    assert.equal(topupStatus.operations.find((o) => o.kind === "topup")?.state, "consumed");
    assert.equal((await f.local.getBalance({ address: publisher.address })) - beforePubBal, BigInt(liveStagePolicy.publisherInitialWei));
    assert.equal(await f.local.getBalance({ address: controller.address }), beforeCtrlBal);

    // First Publishing Grant (/v1/publishing-grants/offer + /deliver) via default handler
    // Must preserve the EXACT approved ten-year window from /v1/host-settings despite the 2.1s delay!
    const grantHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${serviceToken}`,
      "x-pirate-installation": hostInstallationId,
    };
    const offerRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/publishing-grants/offer`, {
        method: "POST",
        headers: grantHeaders,
        body: JSON.stringify({ communityId: config.communityId }),
      }),
      baseEnv,
    );
    assert.equal(offerRes.status, 200, await offerRes.clone().text());
    const offerText = await offerRes.text();
    const offer = JSON.parse(offerText) as {
      selection: ReturnType<typeof selectionFor>;
      commitment: Hex;
      requestDigest: Hex;
    };
    assert.equal(JSON.stringify(offer), offerText);
    assert.equal(offer.selection.grant.validFrom, approvedWindow.validFrom, "grant validFrom must match earlier reviewed host-settings window exactly");
    assert.equal(offer.selection.grant.expiresAt, approvedWindow.expiresAt, "grant expiresAt must match earlier reviewed host-settings window exactly");
    assert.equal(offer.selection.grant.expiresAt - offer.selection.grant.validFrom, CENTRAL_TEN_YEAR_SECONDS);
    assert.deepEqual(offer.selection.grant.limits, CENTRAL_FIXED_GRANT_LIMITS);

    // Advance grant clock 120s and replay /offer: validFrom and expiresAt must NEVER reset!
    const savedValidFrom = offer.selection.grant.validFrom;
    const savedExpiresAt = offer.selection.grant.expiresAt;
    const offerReplayRes = await createCentralWorker({ now: () => nowWall() + 120 }).fetch(
      new Request(`${serviceOrigin}/v1/publishing-grants/offer`, {
        method: "POST",
        headers: grantHeaders,
        body: JSON.stringify({ communityId: config.communityId }),
      }),
      baseEnv,
    );
    assert.equal(offerReplayRes.status, 200);
    const offerReplay = (await offerReplayRes.json()) as typeof offer;
    assert.equal(offerReplay.selection.grant.validFrom, savedValidFrom);
    assert.equal(offerReplay.selection.grant.expiresAt, savedExpiresAt);
    assert.equal(offerReplay.commitment, offer.commitment);

    const [regOp] = await allOperations(dbs.journal, e.id);
    assert.ok(regOp?.tx_hash);
    const expectedTerms: GrantTerms = {
      schema: "pirate.publishing-grant-terms/1",
      network: "testnet",
      scope: offer.selection.scope,
      deployment: siteDeployment,
      configurationSha256: hashJson(config),
      custody: (() => {
        const c = { keyReference: "publisher", generation: 1, installationId: hostInstallationId, publisher: config.publisher };
        return { ...c, custodyBindingDigest: hashJson(c) };
      })(),
      credential: { keyReference: "service-auth", generation: 1, sha256: credentialSha256 },
      moderation: { budgetPeriod: "local", requestCap: 5 },
      transactionHash: regOp.tx_hash,
      policyHash: e.policyHash,
      planDigest,
      validFrom: savedValidFrom,
      expiresAt: savedExpiresAt,
      limits: { ...CENTRAL_FIXED_GRANT_LIMITS },
      journal: pubJournal,
      managedProfileHash,
      serviceTrust: serviceIssuer.trust,
    };
    checkedOffer(offer, expectedTerms, nowWall());
    const shortOffer = structuredClone(offer);
    shortOffer.selection.grant.expiresAt = savedValidFrom + 365 * 86_400;
    shortOffer.selection.grant.sha256 = ownerGrantDigest(shortOffer.selection.grant);
    const { selectionDigest: _oldDigest, ...shortSelectionBody } = shortOffer.selection;
    shortOffer.selection.selectionDigest = hashJson(shortSelectionBody);
    assert.throws(() => checkedOffer(shortOffer, expectedTerms, nowWall()), /grant_window_term_invalid/);

    const consent = consentFor(expectedTerms);
    const ownerTyped = ownerAuthorizationTypedData(consent.authorization, {
      schema: "pirate.community-config/4",
      communityId: config.communityId,
      chainId: 6343,
      directory: config.directory,
    });
    assert.equal(hashJson(signingWire(ownerTyped)), offer.requestDigest);
    const ownerSig = await controller.signTypedData(ownerTyped);
    const signedConsent = { authorization: consent.authorization, signature: ownerSig };

    const deliverBody = JSON.stringify({
      communityId: config.communityId,
      commitment: offer.commitment,
      requestDigest: offer.requestDigest,
      signed: signedConsent,
    });
    const deliverRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/publishing-grants/deliver`, {
        method: "POST",
        headers: grantHeaders,
        body: deliverBody,
      }),
      baseEnv,
    );
    assert.equal(deliverRes.status, 200, await deliverRes.clone().text());
    const deliveryText = await deliverRes.text();
    const delivery = JSON.parse(deliveryText) as Delivery;
    checkedDelivery(delivery, expectedTerms, nowWall());
    const installed = authenticateInstalledWeb2ManagedServiceInputs(
      delivery.packet.record,
      serviceIssuer.trust,
      hostInstallationId,
    );

    // Lost reply / restart replay on /deliver returns byte-identical delivery!
    const deliverReplayRes = await createCentralWorker({ now: () => nowWall() + 240 }).fetch(
      new Request(`${serviceOrigin}/v1/publishing-grants/deliver`, {
        method: "POST",
        headers: grantHeaders,
        body: deliverBody,
      }),
      baseEnv,
    );
    assert.equal(deliverReplayRes.status, 200);
    assert.equal(await deliverReplayRes.text(), deliveryText);

    // Attach grant via DEFAULT Publishing Worker!
    const pubHeaders = { ...grantHeaders, "x-pirate-admission": installed.r.admissionReference };
    const prepPub = await publishingDefaultWorker.fetch(
      new Request(`${publishingOrigin}/v1/managed-publishing/prepare`, {
        method: "POST",
        headers: pubHeaders,
        body: canonical({ scope: installed.r.scope }),
      }),
      pubEnv,
    );
    assert.equal(prepPub.status, 200, await prepPub.clone().text());
    const attachPub = await publishingDefaultWorker.fetch(
      new Request(`${publishingOrigin}/v1/managed-publishing/attach`, {
        method: "POST",
        headers: pubHeaders,
        body: canonical({ selectionDigest: offer.selection.selectionDigest }),
      }),
      pubEnv,
    );
    assert.equal(attachPub.status, 200, await attachPub.clone().text());
    assert.equal(((await attachPub.json()) as { state: string }).state, "attached");

    // Default Publishing /health works without OPENAI_API_KEY
    const healthRes = await publishingDefaultWorker.fetch(
      new Request(`${publishingOrigin}/health`, {
        method: "GET",
        headers: {
          "x-pirate-community": config.communityId,
          "x-pirate-owner-grant": installed.r.grant.sha256,
        },
      }),
      pubEnv,
    );
    assert.equal(healthRes.status, 200, await healthRes.clone().text());

    // Direct HTTPS canonical community endpoint for Recognition (no Mailbox!)
    const audio = makeAudio(audioMarker);
    const submissionId = `${label}-song-1`;
    const jobId = `publication:${submissionId}`;
    const postId = hashJson({ label, submissionId });
    const intent = acceptedIntent({
      schema: "pirate.recognition-accepted-intent/1",
      namespace: recognitionProfile.namespace,
      profileSha256: recognitionProfile.sha256,
      communityId: config.communityId,
      communityOrigin: origin,
      configurationRevision: config.configurationRevision,
      jobId,
      submissionId,
      inputHash: hashText(`${label}-input`),
      authoritySha256: hashText(`${label}-auth`),
      ownerAuthorizationSha256: hashJson(consent.authorization),
      creatorKey: `eip155:6343:${lower(controller.address)}`,
      postId,
      publicationRevision: 1,
      audioSha256: sha256(audio),
      audioBytes: audio.length,
      audioObjectKey: `staging/${submissionId}`,
      audioRevision: 1,
      audioEtag: "offline-etag",
      metadataSha256: hashText(`${label}-meta`),
      termsRevision: 1,
      termsSha256: hashText(`${label}-terms`),
      allowsDerivatives: false,
      acceptedAt: nowWall() * 1000,
    });
    const canonicalContext = {
      jobId,
      postId,
      recipient: lower(controller.address),
      admissionId: hashText(`${label}-adm`),
      authorId: hashText(`${label}-author`),
      lineage: "root",
      rating: "general",
      lyrics: createLyrics({ chainId: 6343, postsContract: config.postsContract, communityId: config.communityId, postId }, "lyrics"),
    };
    const songSnapshot = {
      config,
      context: canonicalContext,
      intent,
      ownerAuthorization: signedConsent,
      title: `${label} Song`,
      lyrics: "lyrics",
    };
    let httpsCalls = 0;
    httpsHandlers.set(origin, async (req: Request) => {
      httpsCalls++;
      const wire = (await req.json()) as CanonicalWireRequest;
      await authorizeCanonicalRequest(wire, config, nowWall());
      const { action } = wire.payload;
      if (action === "read") return canonicalResponse(wire, config, publisher, songSnapshot);
      if (action === "authorize") {
        assert.deepEqual(wire.body, { source: intent, operationId: originalOperationId(reservationId(intent)) });
        return canonicalResponse(wire, config, publisher, {
          authorized: true,
          validFrom: savedValidFrom,
          expiresAt: savedExpiresAt,
        });
      }
      if (action === "audio") return canonicalResponse(wire, config, publisher, audio);
      return Response.json({ error: "unexpected_canonical_action" }, { status: 404 });
    });

    return {
      config,
      controller,
      publisher,
      serviceToken,
      credentialSha256,
      planDigest,
      hostInstallationId,
      approvedWindow,
      registration: installed.r,
      intent,
      jobId,
      getHttpsCalls: () => httpsCalls,
    };
  };

  // Onboard TWO completely independent ordinary HTTPS communities that SHARE the same
  // lossy hostname slug ("a-b.example" and "a.b.example" -> BOTH slug to "a-b-example")!
  // Proves no global UNIQUE constraint on the lossy slug while preserving global isolation.
  const ctrl1 = f.accounts.controller;
  const pub1Key = generatePrivateKey();
  const pub1 = privateKeyToAccount(pub1Key);
  const ctrl2 = f.accounts.stranger;
  const pub2Key = generatePrivateKey();
  const pub2 = privateKeyToAccount(pub2Key);

  const c1 = await enrollCommunity("Alpha", "a-b.example", "93.184.216.34", ctrl1, pub1, pub1Key, 1, {
    testFailures: true,
  });
  const c2 = await enrollCommunity("Beta", "a.b.example", "93.184.216.35", ctrl2, pub2, pub2Key, 2);
  assert.equal(c1.hostInstallationId, "a-b-example");
  assert.equal(c2.hostInstallationId, "a-b-example");
  assert.notEqual(c1.approvedWindow.validFrom, c2.approvedWindow.validFrom, "each site must keep its own reviewed window");

  // Prove a genuinely conflicting 3rd admission reusing C1's credentialSha256 is refused BEFORE paying any registration tx!
  const beforeRegCount = (
    await f.local.readContract({
      address: f.policy.deployment.directory,
      abi: directoryV3Abi,
      functionName: "registrarPermission",
    })
  ).totalRegistered;
  const ctrl3 = privateKeyToAccount(generatePrivateKey());
  const pub3Key = generatePrivateKey();
  const pub3 = privateKeyToAccount(pub3Key);
  const conflictHost = "conflict.example";
  sitePeers.set(conflictHost, { ipv4: "93.184.216.36", leaf: makeLeafCert(conflictHost, nowWall()) });
  const c3Prep = await f.permissionless({ origin: `https://${conflictHost}`, controller: ctrl3.address, publisher: pub3.address });
  c3Prep.config.app.label = "Conflict";
  c3Prep.config.policies = {
    admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    moderationSigner: lower(moderationSigner.address),
    recognition: recognitionProfile,
  };
  const c3Bytes = new TextEncoder().encode(canonical(c3Prep.config));
  const { uri: c3Uri } = await preparePin(c3Bytes, "application/json");
  f.pins.set(c3Uri, c3Bytes);
  const c3Prepared = (await (await centralDefaultWorker.fetch(
    new Request(`${serviceOrigin}/prepare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...c3Prep.body, uri: c3Uri }),
    }),
    baseEnv,
  )).json()) as { enrollmentId: Hex };
  const e3 = await loadEnrollment(dbs.journal, c3Prepared.enrollmentId);
  const c3CtrlSig = await ctrl3.signTypedData(enrollmentTypedData(e3));
  const c3Inst = {
    enrollmentId: e3.id,
    communityId: c3Prep.config.communityId,
    installationId: c3Prep.config.installationId,
    generation: 1,
    planId: "web2-" + e3.id.slice(2),
    durableScope: "a".repeat(64),
    releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
    releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
    targetDigest: "d".repeat(64),
    hostFingerprint: randomBytes(32).toString("hex"),
  };
  const c3Commitment = {
    schema: "pirate.web2-installation-plan-commitment/1" as const,
    ...c3Inst,
    controllerSignature: await ctrl3.signTypedData(installationPlanCommitmentTypedData(e3.plan.profile, c3Inst)),
  };
  const c3SiteDb = openSqliteD1(":memory:");
  t.after(() => c3SiteDb.close());
  await c3SiteDb.exec(`
    CREATE TABLE application_identity (id INTEGER PRIMARY KEY CHECK(id = 1), community_id TEXT NOT NULL, community_origin TEXT NOT NULL);
    CREATE TABLE native_application_original (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), original_digest TEXT NOT NULL, original_json TEXT NOT NULL);
    CREATE TABLE native_binding_guards (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid = 1));
  `);
  const c3HostIssuer = makeEd25519("conflict-issuer");
  const c3SiteDep = {
    schema: "pirate.community-deployment/2" as const,
    name: "Conflict",
    origin: `https://${conflictHost}`,
    planId: e3.id.slice(2),
    postingPeriod: deploymentTemplate.postingPeriod,
    managedOrigin: publishingOrigin,
    rpcUrl: deploymentTemplate.rpcUrl,
    ipfsGateways: deploymentTemplate.ipfsGateways,
    directoryProfile: c3Prep.body.profile,
    posts: f.posts,
    freshness: deploymentTemplate.freshness,
  };
  const c3PlanBody = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId: c3Inst.planId,
    installationId: "conflict-example",
    durableScope: c3Inst.durableScope,
    generation: 1,
    draft: {
      schema: "pirate.linux-web2-draft/1" as const,
      name: "Conflict",
      origin: `https://${conflictHost}`,
      deployment: c3SiteDep,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1" as const,
        enrollmentId: e3.id,
        communityId: c3Prep.config.communityId,
        installationId: c3Prep.config.installationId,
        profile: c3Prep.body.profile,
        configurationUri: c3Uri,
        operations: [],
      },
      configuration: c3Prep.config,
      authorization: { enrollment: enrollmentDocument(e3), controllerSignature: c3CtrlSig },
    },
    releaseArtifactDigest: c3Inst.releaseArtifactDigest,
    releaseSourceDigest: c3Inst.releaseSourceDigest,
    targetDigest: c3Inst.targetDigest,
    hostFingerprint: c3Inst.hostFingerprint,
    enrollment: {
      schema: "pirate.linux-web2-installation-authorization/1" as const,
      enrollmentId: e3.id,
      controller: c3Prep.config.controller,
    },
    registrationAuthority: {
      registrar: liveStagePolicy.registrar,
      registrarRevision: liveStagePolicy.registrarRevision,
      maxSafeBlockAgeSeconds: String(liveStagePolicy.maxSafeBlockAgeSeconds),
    },
  };
  const c3Orig = nativeCanonical({
    schema: "pirate.web2-native-application-original/1" as const,
    trust: c3HostIssuer.trust,
    durableScope: c3Inst.durableScope,
    record: c3HostIssuer.sign(c3PlanBody),
    release: c3HostIssuer.sign({
      schema: "pirate.complete-linux-web2-release/1" as const,
      artifactDigest: c3Inst.releaseArtifactDigest,
      sourceDigest: c3Inst.releaseSourceDigest,
      serviceCredentialSha256: c1.credentialSha256,
      graph: {
        installationId: "conflict-example",
        durableScope: c3Inst.durableScope,
        directoryRuntimeBinding: JSON.stringify(c3SiteDep),
      },
    }),
  });
  await initializeWeb2NativeOriginal(c3SiteDb as unknown as D1Database, c3Orig);
  const c3Env = {
    DB: c3SiteDb as unknown as D1Database,
    MEDIA: {} as R2Bucket,
    JOBS: { async send() {} } as unknown as Queue<never>,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } } as unknown as Fetcher,
    COMMUNITY_NAME: "Conflict",
    PLAN_ID: e3.id.slice(2),
    APPLICATION_PROFILE_HASH: hashText("app-profile-conflict"),
    COMMUNITY_PUBLISHER_PRIVATE_KEY: pub3Key,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(c3SiteDep),
    NATIVE_APPLICATION_ORIGINAL_JSON: c3Orig,
    SERVICE_CREDENTIAL_SHA256: c1.credentialSha256,
  } as unknown as LinuxCommunityEnv;
  siteReadbacks.set(conflictHost, (url) => communityApplication.fetch(new Request(url.href), c3Env));
  const conflictRedeem = await centralDefaultWorker.fetch(
    new Request(`${serviceOrigin}/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollmentId: e3.id, controllerSignature: c3CtrlSig, installationCommitment: c3Commitment }),
    }),
    baseEnv,
  );
  assert.equal(conflictRedeem.status, 409);
  assert.equal(((await conflictRedeem.json()) as { error: string }).error, "central_registration_conflict");
  const afterRegCount = (
    await f.local.readContract({
      address: f.policy.deployment.directory,
      abi: directoryV3Abi,
      functionName: "registrarPermission",
    })
  ).totalRegistered;
  assert.equal(afterRegCount, beforeRegCount, "conflicting admission must be refused BEFORE any on-chain registration tx");

  // 8. Prove DB-backed Publishing Worker queue() and scheduled() (with retry & isolation, zero managed_service_configuration_unavailable!)
  await publishingDefaultWorker.scheduled({} as ScheduledController, pubEnv);
  const pubRetried: { id: string; delay?: number }[] = [];
  await publishingDefaultWorker.queue(
    {
      queue: networks.testnet.resources.queues.publishingJobs,
      messages: [
        {
          id: "pub-missing-admission",
          timestamp: new Date(),
          body: { admissionId: hashText("unknown-admission") },
          attempts: 1,
          ack() {},
          retry(opts?: { delaySeconds?: number }) {
            pubRetried.push({ id: "pub-missing-admission", delay: opts?.delaySeconds });
          },
        },
      ],
      ackAll() {},
      retryAll() {},
    } as unknown as MessageBatch<{ admissionId: string }>,
    pubEnv,
  );
  assert.deepEqual(pubRetried, [{ id: "pub-missing-admission", delay: 60 }]);

  // 9. Prove pool exhaustion (maxCommunities = 2) causes scheduled() to withdraw availability automatically!
  await centralDefaultWorker.scheduled({} as ScheduledController, baseEnv);
  assert.equal((await centralDefaultWorker.fetch(installReq(), baseEnv)).status, 503);

  // 9. Prove cross-community isolation on grants and publishing via default workers!
  const crossOffer = await centralDefaultWorker.fetch(
    new Request(`${serviceOrigin}/v1/publishing-grants/offer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${c1.serviceToken}`,
        "x-pirate-installation": c2.hostInstallationId,
      },
      body: JSON.stringify({ communityId: c2.config.communityId }),
    }),
    baseEnv,
  );
  assert.equal(crossOffer.status, 403);

  const crossPub = await publishingDefaultWorker.fetch(
    new Request(`${publishingOrigin}/v1/managed-publishing/reconcile`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${c1.serviceToken}`,
        "x-pirate-installation": c2.hostInstallationId,
        "x-pirate-admission": c2.registration.admissionReference,
      },
      body: canonical({ selectionDigest: selectionFor(c2.registration).selectionDigest }),
    }),
    pubEnv,
  );
  assert.equal(crossPub.status, 403);

  // 10. Prove DB-backed Recognition across request, queue, and scheduled paths for BOTH communities!
  const sendRec = async (
    signer: ReturnType<typeof privateKeyToAccount>,
    target: typeof c1,
    action: "intent_reserve" | "intent_status",
  ) => {
    const issuedAt = nowWall();
    const wire = await signRecognitionRequest(
      signer,
      {
        namespace: bytes32(recognitionProfile.namespace),
        profileSha256: bytes32(recognitionProfile.sha256),
        action,
        communityId: target.config.communityId,
        communityOrigin: target.config.app.origin,
        serviceOrigin: recognitionOrigin,
        configurationRevision: target.intent.configurationRevision,
        nonce: publicId(),
        issuedAt,
        expiresAt: issuedAt + 120,
      },
      { jobId: target.jobId },
    );
    const path = action === "intent_status" ? "/v1/reservations/status" : "/v1/reservations";
    return dynamicRecognition.fetch(
      new Request(`${recognitionOrigin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: canonical(wire),
      }),
      recEnv,
    );
  };

  const res1 = await sendRec(c1.publisher, c1, "intent_reserve");
  assert.equal(res1.status, 202, await res1.clone().text());
  const res2 = await sendRec(c2.publisher, c2, "intent_reserve");
  assert.equal(res2.status, 202, await res2.clone().text());
  assert.ok(wakes.length >= 2);

  const batchMessages = wakes.splice(0).map((body, idx) => ({
    id: `msg-${idx}`,
    timestamp: new Date(nowWall() * 1000),
    body,
    attempts: 1,
    ack() {},
    retry() {},
  }));
  await dynamicRecognition.queue(
    {
      queue: networks.testnet.resources.queues.recognitionJobs,
      messages: batchMessages,
      ackAll() {},
      retryAll() {},
    } as unknown as MessageBatch<RecognitionWake>,
    recEnv,
  );
  assert.ok(c1.getHttpsCalls() >= 2);
  assert.ok(c2.getHttpsCalls() >= 2);
  assert.ok(acrIdentifyCalls >= 2);

  await dynamicRecognition.scheduled({} as ScheduledController, recEnv);

  const crossRecRes = await sendRec(c1.publisher, c2, "intent_status");
  assert.equal(crossRecRes.status, 403);

  const ownRecRes = await sendRec(c2.publisher, c2, "intent_status");
  assert.equal(ownRecRes.status, 202, await ownRecRes.clone().text());
  const ownRecBody = (await ownRecRes.json()) as { receipt: { payload: { state: string } } };
  assert.equal(ownRecBody.receipt.payload.state, "recognition_music_match");

  // 11. Prove revocation cannot be revived and pool slots are never refunded!
  await communitiesDb
    .prepare("UPDATE publishing_grants SET state='revoked' WHERE community_id=?")
    .bind(c2.config.communityId)
    .run();
  const revokedReplay = await centralDefaultWorker.fetch(
    new Request(`${serviceOrigin}/v1/publishing-grants/offer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${c2.serviceToken}`,
        "x-pirate-installation": c2.hostInstallationId,
      },
      body: JSON.stringify({ communityId: c2.config.communityId }),
    }),
    baseEnv,
  );
  assert.equal(revokedReplay.status, 403);
  assert.equal(((await revokedReplay.json()) as { error: string }).error, "managed_admission_revoked");

  const poolRow = await communitiesDb
    .prepare("SELECT max_communities, used_communities FROM publishing_grant_pool WHERE id=1")
    .first<{ max_communities: number; used_communities: number }>();
  assert.equal(poolRow?.max_communities, 2);
  assert.equal(poolRow?.used_communities, 2);
});

test("default routes stay open across 60-second scheduled ticks with 3-second probes and close at 90s missed tick, earlier cutoff, failed probe, or intervening withdrawal", async (t) => {
  const dirFixture = await hostedFixture({}, { chainId: 6343 });
  let dirBytecode: Hex;
  try {
    dirBytecode = (await dirFixture.local.getCode({ address: dirFixture.policy.deployment.directory }))!;
  } finally {
    await dirFixture.close();
  }
  const dirCodeHash = keccak256(dirBytecode);

  const t0 = 1_800_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: t0 * 1000 });
  const nowSec = () => Math.floor(Date.now() / 1000);
  const advance = (seconds: number) => t.mock.timers.tick(seconds * 1000);

  const journalDb = openSqliteD1(":memory:");
  const communitiesDb = openSqliteD1(":memory:");
  const availabilityDb = openSqliteD1(":memory:");
  const publishingDb = openSqliteD1(":memory:");
  const recognitionDb = openSqliteD1(":memory:");
  t.after(() => {
    journalDb.close();
    communitiesDb.close();
    availabilityDb.close();
    publishingDb.close();
    recognitionDb.close();
  });

  const dbs = {
    journal: journalDb as unknown as D1Database,
    communities: communitiesDb as unknown as D1Database,
    availability: availabilityDb as unknown as D1Database,
    publishing: publishingDb as unknown as D1Database,
    recognition: recognitionDb as unknown as D1Database,
  };
  const schemaContext = await migrateSharedStack(dbs);
  await journalDb.exec("CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB );");

  const serviceIssuer = makeEd25519("clock-test-service");
  const primaryIssuer = makeEd25519("clock-test-primary");
  const registrarKeyHex = generatePrivateKey();
  const registrarAccount = privateKeyToAccount(registrarKeyHex);
  const moderationSignerKey = generatePrivateKey();
  const moderationSigner = privateKeyToAccount(moderationSignerKey);
  const recognitionSignerKey = generatePrivateKey();
  const recognitionSigner = privateKeyToAccount(recognitionSignerKey);
  const verifierRequestKey = randomBytes(32).toString("hex");
  const verifierAnswerKey = randomBytes(32).toString("hex");

  const serviceOrigin = "https://service.clock.example";
  const publishingOrigin = "https://publishing.clock.example";
  const recognitionOrigin = "https://recognition.clock.example";
  const signingOrigin = "https://signing.clock.example";
  const verifierEndpoint = "https://verifier.clock.example/v1/observe";
  const verifierId = "clock-test-verifier";
  const sourceHead = "a".repeat(40);
  const shipmentSha256 = "b".repeat(64);
  const rpcUrl = "https://rpc.clock.example/";
  const gatewayUrl = "https://ipfs.clock.example/ipfs/";
  const directoryAddress = "0x1111111111111111111111111111111111111111" as const;
  const postsAddress = "0x2222222222222222222222222222222222222222" as const;
  const postsCodeHash = keccak256("0x600260005260206000f3");
  const noticeText = "Disposable pilot: no backup or production availability guarantee";

  let onChainValidUntil = BigInt(networks.testnet.registrar.validUntil);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    assert.equal(rawUrl, rpcUrl, `unexpected external fetch: ${rawUrl}`);
    const bodyText = typeof init?.body === "string" ? init.body : await new Request(input, init).text();
    const rpc = JSON.parse(bodyText) as { id: number; method: string; params?: unknown[] };
    let result: unknown;
    if (rpc.method === "eth_chainId") {
      result = "0x18c7";
    } else if (rpc.method === "eth_getCode") {
      result = dirBytecode;
    } else if (rpc.method === "eth_call") {
      result = encodeFunctionResult({
        abi: directoryV3Abi,
        functionName: "registrarPermission",
        result: {
          account: registrarAccount.address,
          revision: BigInt(networks.testnet.registrar.revision),
          totalLimit: BigInt(networks.testnet.registrar.totalLimit),
          totalRegistered: 25n,
          validUntil: onChainValidUntil,
        },
      });
    } else {
      assert.fail(`unexpected RPC method: ${rpc.method}`);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), {
      headers: { "content-type": "application/json" },
    });
  });

  const recognitionBinding = {
    schema: "pirate.managed-recognition-binding/1" as const,
    namespace: hashText("clock-catalog"),
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "1",
    projectId: "clock-project",
    identifyHost: "identify-eu-west-1.acrcloud.com",
    accessKeySha256: hashJson({ accessKey: "clock-access-key" }),
    associationEvidenceSha256: hashText("clock-association"),
  };
  const recognitionProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: recognitionBinding.namespace,
    origin: recognitionOrigin,
    signer: lower(recognitionSigner.address),
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const recognitionProfile = { ...recognitionProfileBase, sha256: hashJson(recognitionProfileBase) };
  const pubJournal = { epoch: hashText("clock-pub-epoch"), restoreAnchorSha256: hashText("clock-pub-anchor") };
  const recJournal = { epoch: hashText("clock-rec-epoch"), restoreAnchorSha256: hashText("clock-rec-anchor") };
  const signedRecognitionPolicy = serviceIssuer.sign({
    schema: "pirate.shared-recognition-service-policy/1" as const,
    profile: recognitionProfile,
    binding: recognitionBinding,
    journal: recJournal,
    quotas: { service: 10, community: 2 },
    dailySongs: 2,
    publishingOrigin,
    publishingJournal: pubJournal,
    maxCommunities: 10,
  });

  const bootstrap = initialBootstrapSql({
    publishingOrigin,
    publishingJournal: pubJournal,
    recognitionServicePolicy: signedRecognitionPolicy,
    serviceTrust: serviceIssuer.trust,
  });
  await publishingDb.exec(bootstrap.publishingSql);
  await recognitionDb.exec(bootstrap.recognitionSql);

  const signingHtml = new TextEncoder().encode("<!doctype html><html><body>signing</body></html>");
  const signingClosure: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin: signingOrigin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [{ path: "/operator-signing", sha256: sha256(signingHtml), contentType: "text/html" }],
  };
  const signingClosureSha256 = operatorSigningClosureSha256(signingClosure);
  const signingEnv: SigningPageWorkerEnv = {
    NETWORK: "testnet",
    PUBLISHING_ORIGIN: publishingOrigin,
    OPERATOR_SIGNING_PROFILE_JSON: JSON.stringify(signingClosure),
    OPERATOR_SIGNING_CLOSURE_SHA256: signingClosureSha256,
    ASSETS: {
      fetch: async (input: string | Request) => {
        const req = input instanceof Request ? input : new Request(input);
        if (new URL(req.url).pathname === "/operator-signing") {
          return new Response(signingHtml, { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response(null, { status: 404 });
      },
    } as unknown as Fetcher,
  };
  const pubEnv: SharedPublishingWorkerEnv = {
    NETWORK: "testnet",
    DB: dbs.publishing,
    REGISTRAR_DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    MEDIA: {} as R2Bucket,
    JOBS: { async send() {} } as unknown as Queue<unknown>,
    SERVICE_ORIGIN: publishingOrigin,
    SERVICE_PROFILE_HASH: hashText("clock-pub-profile"),
    SERVICE_BUDGET_PERIOD: "local",
    SERVICE_REQUEST_CAP: "5",
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "clock-access-key",
    ACRCLOUD_ACCESS_SECRET: "clock-access-secret",
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    PRIMARY_TRUST_JSON: canonical(primaryIssuer.trust),
    PUBLISHING_JOURNAL_JSON: JSON.stringify(pubJournal),
    MODERATION_SIGNER_PRIVATE_KEY: moderationSignerKey,
    FILEBASE_IPFS_TOKEN: "clock-filebase-token",
  };
  const recAvailEnv: SharedRecognitionAvailabilityEnv = {
    NETWORK: "testnet",
    DB: dbs.recognition,
    ADMISSION_DB: dbs.publishing,
    JOBS: { async send() {} } as unknown as Queue<unknown>,
    RECOGNITION_SERVICE_POLICY_JSON: JSON.stringify(signedRecognitionPolicy),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    RECOGNITION_SIGNER_PRIVATE_KEY: recognitionSignerKey,
    ACRCLOUD_ACCESS_KEY: "clock-access-key",
    ACRCLOUD_ACCESS_SECRET: "clock-access-secret",
    ACRCLOUD_CATALOG_TOKEN: "clock-catalog-token",
  };

  const examplePolicy = (JSON.parse(readFileSync("central/prepare-v1.json", "utf8")) as { policy: Record<string, unknown> }).policy;
  const livePolicy = {
    ...examplePolicy,
    serviceOrigin,
    registrar: lower(registrarAccount.address),
    registrarRevision: String(networks.testnet.registrar.revision),
    deployment: {
      ...(examplePolicy.deployment as Record<string, unknown>),
      chainId: 6343,
      directory: directoryAddress,
      directoryCodeHash: dirCodeHash,
    },
    noticeSha256: hashText(noticeText),
    controllerInitialWei: "0",
    publisherInitialWei: "50000000000000",
    recipientCeiling: "500000000000000000",
    communityCeiling: "500000000000000000",
    globalCeiling: "1000000000000000000",
    maxSafeBlockAgeSeconds: 300,
  };
  await ensureBudgetNamespace(dbs.journal, parsePolicyDocument(livePolicy));
  const registrationConfig = {
    schema: "pirate.hosted-community-runtime/1",
    policy: livePolicy,
    rpcUrl,
    configurationGateway: gatewayUrl,
    schemaContext,
    primary: { ...primaryIssuer.trust, routes: [], shared: true },
  };
  const liveRegConfigJson = canonical(registrationConfig);
  const deploymentTemplate = {
    rpcUrl,
    managedOrigin: publishingOrigin,
    ipfsGateways: [gatewayUrl.slice(0, -"/ipfs/".length)],
    postingPeriod: "local",
    freshness: { maxSafeBlockAgeSeconds: String(livePolicy.maxSafeBlockAgeSeconds) },
    posts: { address: postsAddress, runtimeCodeHash: postsCodeHash, deploymentBlock: "1" },
  };
  const grantConfigJson = JSON.stringify({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash: hashText("clock-managed-profile"),
    deployment: deploymentTemplate,
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 5,
  });
  const hostSettingsConfigJson = JSON.stringify({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256,
    signingKeyId: serviceIssuer.trust.keyId,
    notice: noticeText,
    moderationSigner: lower(moderationSigner.address),
    publisherMinimumWei: "200000000000000",
    recognition: { profile: recognitionProfile, binding: recognitionBinding },
  });

  const siteDnsRecords = new Map<string, { addresses: string[]; txt: string }>();
  const siteChallengeBodies = new Map<string, { http: string; https: string }>();
  const verifierWorker = createInstallationVerifierWorker({
    clock: nowSec,
    web2: {
      resolverId: "clock-test-dns",
      async resolve({ hostname }) {
        const cur = nowSec();
        return { resolverId: "clock-test-dns", hostname, ipv4Addresses: [ipv4], observedAt: cur, expiresAt: cur + 60 };
      },
    },
    siteDns: {
      async resolveSiteDns({ hostname }) {
        const rec = siteDnsRecords.get(hostname);
        if (!rec) throw new Error("site_dns_missing");
        const cur = nowSec();
        return { addresses: rec.addresses, txt: rec.txt, observedAt: cur, expiresAt: cur + 180 };
      },
    },
    siteChallenge: {
      async readChallenge({ hostname, ipv4, port }) {
        const rec = siteChallengeBodies.get(hostname);
        if (!rec) throw new Error("site_challenge_missing");
        return { status: 200, body: port === 80 ? rec.http : rec.https, peerIpv4: ipv4 };
      },
    },
  });
  const verifierConfigJson = canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint });
  const verifierKeysJson = JSON.stringify({ verifierId, requestKey: verifierRequestKey, answerKey: verifierAnswerKey });

  const makeEnv = (overrides: Partial<Parameters<typeof centralDefaultWorker.fetch>[1]> = {}) => ({
    NETWORK: "testnet",
    DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    INSTALL_AVAILABILITY: dbs.availability,
    PUBLISHING_DB: dbs.publishing,
    INSTALLATION_VERIFIER: {
      fetch: (input: string | Request, init?: RequestInit) =>
        verifierWorker.fetch(input instanceof Request ? input : new Request(input, init), {
          NETWORK: "testnet",
          SERVICE_ORIGIN: serviceOrigin,
          INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
          INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
        }),
    },
    SIGNING_SERVICE: {
      fetch: (input: string | Request, init?: RequestInit) =>
        signingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), signingEnv),
    },
    PUBLISHING_SERVICE: {
      fetch: (input: string | Request, init?: RequestInit) =>
        publishingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), pubEnv),
    },
    RECOGNITION_SERVICE: {
      fetch: async () => recognitionAvailabilityResponse(recAvailEnv),
    },
    INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
    INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment" as const,
    HOSTED_COMMUNITY_CONFIGURATION_JSON: liveRegConfigJson,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(liveRegConfigJson),
    CONTRACT_REGISTRAR_VALID_UNTIL: String(networks.testnet.registrar.validUntil),
    DAILY_SETTINGS_READS: "5",
    REQUIRE_CREDENTIAL_BINDING: "true",
    HOSTED_REGISTRAR_PRIVATE_KEY: registrarKeyHex,
    HOSTED_REGISTRAR_UNTIL: String(networks.testnet.registrar.validUntil),
    HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: primaryIssuer.pkcs8.toString("base64") }),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson,
    GRANT_SERVICE_CONFIG_JSON: grantConfigJson,
    HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "clock-access-key",
    INSTALL_APPROVED_RELEASES: JSON.stringify([
      { sourceHead, files: { "service-interface.json": CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 } },
    ]),
    ...overrides,
  });

  const env = makeEnv();
  const hostname = "minute-tick.example";
  const origin = `https://${hostname}`;
  const slug = hostname.split(".").join("-");
  const ipv4 = "93.184.216.77";
  const controller = privateKeyToAccount(generatePrivateKey());
  const publisher = privateKeyToAccount(generatePrivateKey());
  const operator = privateKeyToAccount(generatePrivateKey());
  const liveFeed = privateKeyToAccount(generatePrivateKey());
  const communityKey = hashText("clock-community-key");
  const communityId = directoryInstanceId(6343, communityKey);
  const hostIssuer = makeEd25519("clock-host-issuer");

  const approveSiteNow = async (comments = false, features: string[] = []) => {
    const req: SiteRequest = {
      schema: "pirate.web2-site-request/1",
      chainId: 6343,
      audience: serviceOrigin,
      nonce: randomBytes(32).toString("hex"),
      origin,
      hostnameMode: "web2",
      installationId: randomBytes(16).toString("hex"),
      shipmentSha256,
      uid: 1000,
      service: `${serviceOrigin}/install/v1/${sourceHead}`,
      draft: { hostname, serverIpv4: ipv4, features, comments },
    };
    const issuedAt = nowSec();
    const sig = await controller.signMessage({
      message: ordinarySignInMessage(origin, controller.address, req.nonce, issuedAt * 1000),
    });
    const lRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-site-login/1",
          request: req,
          controller: lower(controller.address),
          issuedAt,
          expiresAt: issuedAt + 240,
          signature: sig,
        }),
      }),
      env,
    );
    assert.equal(lRes.status, 200, await lRes.clone().text());
    const ch = (await lRes.json()) as { dns: { value: string }; http: { value: string }; https: { value: string } };
    siteDnsRecords.set(hostname, { addresses: [ipv4], txt: ch.dns.value });
    siteChallengeBodies.set(hostname, { http: ch.http.value, https: ch.https.value });
    const eRes = await centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/site-evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      }),
      env,
    );
    assert.equal(eRes.status, 200, await eRes.clone().text());
    return canonicalDigest(req);
  };

  const getInstall = (activeEnv = env) =>
    centralDefaultWorker.fetch(new Request(`${serviceOrigin}/install/v1/${sourceHead}`), activeEnv);
  const postSettings = (activeEnv = env) =>
    centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}/v1/host-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-host-settings-request/1",
          network: "testnet",
          chainId: 6343,
          nonce: randomBytes(32).toString("hex"),
          audience: serviceOrigin,
          origin,
          hostnameMode: "web2",
          installationId: slug,
          communityKey,
          communityId,
          controller: lower(controller.address),
          addresses: {
            publisher: lower(publisher.address),
            operator: lower(operator.address),
            "live-feed": lower(liveFeed.address),
          },
          issuerDigest: canonicalPublicKeyIdentity(hostIssuer.trust),
          rewardsProgramId: hashText("clock-rewards"),
          features: [],
          discussion: false,
          shipmentSha256,
          serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
        }),
      }),
      activeEnv,
    );

  // Helper that starts a scheduled() tick whose signing probe pauses until released.
  const startSlowTick = (activeEnv = env) => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const done = centralDefaultWorker.scheduled({} as ScheduledController, {
      ...activeEnv,
      SIGNING_SERVICE: {
        fetch: async (input: string | Request, init?: RequestInit) => {
          entered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return activeEnv.SIGNING_SERVICE!.fetch(input, init);
        },
      },
    });
    return { ready, release: () => release(), done };
  };

  await approveSiteNow();
  assert.equal((await getInstall()).status, 503);
  assert.equal((await postSettings()).status, 503);

  // 1) Tick 1 at t = 0 with 3-second probe (finishes at t = 3).
  const tick1 = startSlowTick();
  await tick1.ready;
  advance(3);
  tick1.release();
  await tick1.done;
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);

  // 2) Consecutive tick 2 starts at t = 60 (60s after tick 1 start) with a 3-second probe (t = 60..63).
  // Both /install/v1/<head> and /v1/host-settings MUST stay 200 at t = 59, 60, 61, 62, 63!
  advance(56); // t = 59
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);

  advance(1); // t = 60
  const tick2 = startSlowTick();
  await tick2.ready;
  for (const offset of [0, 1, 2]) {
    if (offset > 0) advance(1); // t = 60, 61, 62
    assert.equal((await getInstall()).status, 200, `install closed during healthy tick 2 at t=${nowSec() - t0}`);
    assert.equal((await postSettings()).status, 200, `settings closed during healthy tick 2 at t=${nowSec() - t0}`);
  }
  advance(1); // t = 63
  tick2.release();
  await tick2.done;
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);

  // 3) Consecutive tick 3 starts at t = 120 (60s after tick 2 start) with a 3-second probe (t = 120..123).
  advance(57); // t = 120
  await approveSiteNow(); // refresh short-lived site evidence (unchanged short TTL)
  const tick3 = startSlowTick();
  await tick3.ready;
  for (const offset of [0, 1, 2]) {
    if (offset > 0) advance(1); // t = 120, 121, 122
    assert.equal((await getInstall()).status, 200, `install closed during healthy tick 3 at t=${nowSec() - t0}`);
    assert.equal((await postSettings()).status, 200, `settings closed during healthy tick 3 at t=${nowSec() - t0}`);
  }
  advance(1); // t = 123
  tick3.release();
  await tick3.done;
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);

  // 4) Missed tick at the 90-second boundary (tick 3 observedAt = t0 + 120, validUntil = t0 + 210):
  // open at age 89s (t = 209), closed at age 90s (t = 210)!
  advance(86); // t = 209 (age = 89s)
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);
  advance(1); // t = 210 (age = 90s)
  assert.equal((await getInstall()).status, 503);
  assert.equal((await postSettings()).status, 503);

  // 5) Earlier registrar cutoff remains authoritative even when observation age < 90s!
  await approveSiteNow();
  const shortCutoff = nowSec() + 30;
  onChainValidUntil = BigInt(shortCutoff);
  const shortEnv = makeEnv({ HOSTED_REGISTRAR_UNTIL: String(shortCutoff) });
  await centralDefaultWorker.scheduled({} as ScheduledController, shortEnv);
  advance(29); // age = 29s, 1s before cutoff
  assert.equal((await getInstall(shortEnv)).status, 200);
  assert.equal((await postSettings(shortEnv)).status, 200);
  advance(1); // age = 30s (< 90s), at registrar cutoff!
  assert.equal((await getInstall(shortEnv)).status, 503);
  assert.equal((await postSettings(shortEnv)).status, 503);

  // 6) Failed probe withdraws immediately!
  onChainValidUntil = BigInt(networks.testnet.registrar.validUntil);
  await centralDefaultWorker.scheduled({} as ScheduledController, env);
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);
  await centralDefaultWorker.scheduled({} as ScheduledController, {
    ...env,
    SIGNING_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
  });
  assert.equal((await getInstall()).status, 503);
  assert.equal((await postSettings()).status, 503);

  // 7) Intervening withdrawal during a slow 3-second healthy probe fences out the late commit!
  await centralDefaultWorker.scheduled({} as ScheduledController, env);
  assert.equal((await getInstall()).status, 200);
  const slowHealthy = startSlowTick();
  await slowHealthy.ready;
  await centralDefaultWorker.scheduled({} as ScheduledController, {
    ...env,
    SIGNING_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
  });
  assert.equal((await getInstall()).status, 503);
  assert.equal((await postSettings()).status, 503);
  advance(3);
  slowHealthy.release();
  await slowHealthy.done;
  assert.equal((await getInstall()).status, 503, "late healthy commit must not overwrite intervening withdrawal");
  assert.equal((await postSettings()).status, 503, "settings must stay closed after fenced late healthy commit");

  // Fresh healthy tick recovers cleanly.
  await centralDefaultWorker.scheduled({} as ScheduledController, env);
  assert.equal((await getInstall()).status, 200);
  assert.equal((await postSettings()).status, 200);

  await t.test("host settings find older site approvals across tied attempts and honor final logout", async () => {
    const logout = async (requestSha256: string) => {
      const issuedAt = nowSec();
      const signature = await controller.signMessage({
        message: ordinarySignInMessage(origin, controller.address, requestSha256, issuedAt * 1000),
      });
      const res = await centralDefaultWorker.fetch(
        new Request(`${serviceOrigin}/v1/site-evidence/logout`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "pirate.web2-site-logout/1",
            requestSha256,
            controller: lower(controller.address),
            issuedAt,
            signature,
          }),
        }),
        env,
      );
      assert.equal(res.status, 200, await res.clone().text());
    };
    const expectDenied = async () => {
      const res = await postSettings();
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { error: "site_not_approved" });
    };

    // The latest prior evidence expires before its login. Tie the next 33 approvals to the same second.
    advance(180);
    await centralDefaultWorker.scheduled({} as ScheduledController, env);
    await expectDenied();
    const match = await approveSiteNow();
    for (let i = 0; i < 31; i++) await approveSiteNow(true);
    assert.equal((await postSettings()).status, 200, "match at position 32");
    await approveSiteNow(false, ["live"]);
    assert.equal((await postSettings()).status, 200, "match at position 33");
    advance(1);
    for (let i = 0; i < 32; i++) await logout(await approveSiteNow());
    assert.equal((await postSettings()).status, 200, "newer signed-out approvals cannot hide the match");
    await logout(match);
    await expectDenied();
    await approveSiteNow();
    assert.equal((await postSettings()).status, 200, "fresh approval after logout");
  });
});

test("disarmed default Worker keeps /v1/site-evidence/login and /v1/site-evidence/logout closed before RPC or D1 writes", { timeout: 10_000 }, async (t) => {
  const journalDb = openSqliteD1(":memory:");
  const communitiesDb = openSqliteD1(":memory:");
  const availabilityDb = openSqliteD1(":memory:");
  const publishingDb = openSqliteD1(":memory:");
  const recognitionDb = openSqliteD1(":memory:");
  t.after(() => {
    journalDb.close();
    communitiesDb.close();
    availabilityDb.close();
    publishingDb.close();
    recognitionDb.close();
  });

  const dbs = {
    journal: journalDb as unknown as D1Database,
    communities: communitiesDb as unknown as D1Database,
    availability: availabilityDb as unknown as D1Database,
    publishing: publishingDb as unknown as D1Database,
    recognition: recognitionDb as unknown as D1Database,
  };
  const schemaContext = await migrateSharedStack(dbs);

  const serviceOrigin = "https://register.testnet.example";
  const publishingOrigin = "https://publish.testnet.example";
  const signingOrigin = "https://sign.testnet.example";
  const recognitionOrigin = "https://recognize.testnet.example";
  const verifierId = "testnet-disarmed-verifier";
  const verifierEndpoint = "https://verifier.testnet.internal/observe";
  const verifierRequestKey = randomBytes(32).toString("hex");
  const verifierAnswerKey = randomBytes(32).toString("hex");
  const rpcUrl = "https://rpc.disarmed.invalid/";
  const gatewayUrl = "https://gateway.disarmed.invalid/ipfs/";

  const serviceIssuer = makeEd25519("disarmed-service-key");
  const primaryIssuer = makeEd25519("disarmed-primary-key");
  const registrarAccount = privateKeyToAccount(generatePrivateKey());
  const moderationSigner = privateKeyToAccount(generatePrivateKey());
  const recognitionSigner = privateKeyToAccount(generatePrivateKey());
  const controller = privateKeyToAccount(generatePrivateKey());

  const sourceHead = "b".repeat(40);
  const shipmentSha256 = "c".repeat(64);
  const noticeText = "Disarmed stage regression notice";

  const examplePolicy = (
    JSON.parse(readFileSync("central/prepare-v1.json", "utf8")) as { policy: Record<string, unknown> }
  ).policy;
  const livePolicy = {
    ...examplePolicy,
    serviceOrigin,
    registrar: lower(registrarAccount.address),
    registrarRevision: String(networks.testnet.registrar.revision),
    deployment: {
      ...(examplePolicy.deployment as Record<string, unknown>),
      chainId: 6343,
    },
    noticeSha256: hashText(noticeText),
    controllerInitialWei: "0",
    publisherInitialWei: "50000000000000",
    recipientCeiling: "500000000000000000",
    communityCeiling: "500000000000000000",
    globalCeiling: "1000000000000000000",
    maxSafeBlockAgeSeconds: 300,
  };
  await ensureBudgetNamespace(dbs.journal, parsePolicyDocument(livePolicy));

  const regConfigJson = canonical({
    schema: "pirate.hosted-community-runtime/1",
    policy: livePolicy,
    rpcUrl,
    configurationGateway: gatewayUrl,
    schemaContext,
    primary: {
      keyId: primaryIssuer.trust.keyId,
      spki: primaryIssuer.trust.spki,
      routes: [],
      shared: true,
    },
  });

  const recognitionBinding = {
    schema: "pirate.recognition-provider-binding/1",
    provider: "acrcloud-file-scanning",
    identifyHost: "identify.disarmed.invalid",
    catalogEndpoint: "https://api.disarmed.invalid/v1/buckets/test/files",
    bucketName: "test-bucket",
  };
  const recognitionProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("disarmed-rec-ns"),
    origin: recognitionOrigin,
    signer: lower(recognitionSigner.address),
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const recognitionProfile = { ...recognitionProfileBase, sha256: hashJson(recognitionProfileBase) };
  const pubJournal = { epoch: hashText("disarmed-pub-epoch"), restoreAnchorSha256: hashText("disarmed-pub-anchor") };
  const grantConfigJson = canonical({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash: hashText("disarmed-pub-profile"),
    deployment: {
      freshness: "2026-01-01",
      ipfsGateways: [gatewayUrl],
      postingPeriod: "daily",
      posts: 2,
    },
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 10,
  });
  const hostSettingsConfigJson = canonical({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256: hashText("disarmed-signing-closure"),
    publisherMinimumWei: "50000000000000",
    notice: noticeText,
    signingKeyId: serviceIssuer.trust.keyId,
    moderationSigner: lower(moderationSigner.address),
    recognition: {
      profile: recognitionProfile,
      binding: recognitionBinding,
    },
  });

  const verifierConfigJson = canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint });
  const verifierKeysJson = JSON.stringify({
    verifierId,
    requestKey: verifierRequestKey,
    answerKey: verifierAnswerKey,
  });
  let rpcCalls = 0;
  let verifierBindingCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (raw === rpcUrl) {
      rpcCalls++;
      return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "rpc_forbidden" } });
    }
    assert.fail("unexpected external fetch: " + raw);
  });

  const verifierBinding = {
    async fetch() {
      verifierBindingCalls++;
      return new Response(null, { status: 503 });
    },
  };
  const noopService = {
    async fetch() {
      return new Response(null, { status: 503 });
    },
  };

  // Exact disarmed stage env shape from central/stack/alchemy.run.ts (all 13 optional secrets omitted).
  const disarmedEnv: Env = {
    NETWORK: "testnet",
    DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    INSTALL_AVAILABILITY: dbs.availability,
    PUBLISHING_DB: dbs.publishing,
    INSTALLATION_VERIFIER: verifierBinding,
    SIGNING_SERVICE: noopService,
    PUBLISHING_SERVICE: noopService,
    RECOGNITION_SERVICE: noopService,
    INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
    CONTRACT_REGISTRAR_VALID_UNTIL: String(networks.testnet.registrar.validUntil),
    DAILY_SETTINGS_READS: "60",
    REQUIRE_CREDENTIAL_BINDING: "true",
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: regConfigJson,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(regConfigJson),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    GRANT_SERVICE_CONFIG_JSON: grantConfigJson,
    HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
  };

  const armedEnv: Env = {
    ...disarmedEnv,
    INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
    CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson,
  };

  const now = Math.floor(Date.now() / 1000);
  const hostname = "disarmed-site.example";
  const origin = `https://${hostname}`;
  const siteReq: SiteRequest = {
    schema: "pirate.web2-site-request/1",
    chainId: 6343,
    audience: serviceOrigin,
    nonce: randomBytes(32).toString("hex"),
    origin,
    hostnameMode: "web2",
    installationId: randomBytes(16).toString("hex"),
    shipmentSha256,
    uid: 1000,
    service: `${serviceOrigin}/install/v1/${sourceHead}`,
    draft: { hostname, serverIpv4: "93.184.216.34", features: [], comments: false },
  };
  const requestSha256 = canonicalDigest(siteReq);
  const issuedAt = now - 5;
  const loginMsg = ordinarySignInMessage(origin, controller.address, siteReq.nonce, issuedAt * 1000);
  const loginSig = await controller.signMessage({ message: loginMsg });
  const validLoginBody = {
    schema: "pirate.web2-site-login/1",
    request: siteReq,
    controller: lower(controller.address),
    issuedAt,
    expiresAt: issuedAt + 240,
    signature: loginSig,
  };
  // Non-EOA-shaped signature would force an eth_call RPC if verifyLogin were reached.
  const smartWalletLoginBody = {
    ...validLoginBody,
    signature: ("0x" + "11".repeat(96)) as Hex,
  };
  const logoutIssuedAt = now - 2;
  const logoutMsg = ordinarySignInMessage(origin, controller.address, requestSha256, logoutIssuedAt * 1000);
  const logoutSig = await controller.signMessage({ message: logoutMsg });
  const validLogoutBody = {
    schema: "pirate.web2-site-logout/1",
    requestSha256,
    controller: lower(controller.address),
    issuedAt: logoutIssuedAt,
    signature: logoutSig,
  };

  const post = (path: string, body: unknown, env: Env) =>
    centralDefaultWorker.fetch(
      new Request(`${serviceOrigin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
    );

  const countLogins = async () =>
    (await dbs.communities.prepare("SELECT COUNT(*) AS n FROM site_evidence_logins").first<number>("n")) ?? 0;

  // 1) Fully disarmed default Worker refuses valid, smart-wallet, and malformed login/logout with 503
  //    before any verification RPC or D1 write.
  for (const [label, path, body] of [
    ["valid login", "/v1/site-evidence/login", validLoginBody],
    ["smart-wallet login", "/v1/site-evidence/login", smartWalletLoginBody],
    ["malformed login", "/v1/site-evidence/login", {}],
    ["valid logout", "/v1/site-evidence/logout", validLogoutBody],
    ["malformed logout", "/v1/site-evidence/logout", {}],
  ] as const) {
    const res = await post(path, body, disarmedEnv);
    assert.equal(res.status, 503, `${label}: expected 503, got ${res.status}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { error: "site_evidence_unavailable" }, label);
  }
  assert.equal(rpcCalls, 0, "disarmed login/logout must not invoke verification RPC");
  assert.equal(verifierBindingCalls, 0);
  assert.equal(await countLogins(), 0, "disarmed login/logout must not write to site_evidence_logins");

  // 2) All other default disarmed public POST routes also fail closed with zero D1 writes.
  for (const path of [
    "/v1/site-evidence",
    "/v1/host-settings",
    "/v1/publishing-grants/offer",
    "/v1/publishing-grants/deliver",
    "/initial-topup",
    "/prepare",
    "/redeem",
    "/status",
    "/settings",
    "/primary-recheck",
  ]) {
    const res = await post(path, {}, disarmedEnv);
    assert.equal(res.status, 503, `${path} should fail closed with 503 when disarmed`);
  }
  assert.equal(rpcCalls, 0);
  assert.equal(await countLogins(), 0);
  assert.equal(await dbs.journal.prepare("SELECT COUNT(*) AS n FROM hosted_enrollments").first<number>("n"), 0);

  // 3) Every absent, incomplete, or invalid site-proof signing/verifier prerequisite fails closed with 503.
  const brokenConfigs: Array<[string, Partial<Env>]> = [
    ["missing CENTRAL_SERVICE_SIGNING_KEY", { CENTRAL_SERVICE_SIGNING_KEY: undefined }],
    [
      "wrong keyId in CENTRAL_SERVICE_SIGNING_KEY",
      {
        CENTRAL_SERVICE_SIGNING_KEY: JSON.stringify({
          keyId: "wrong-key-id",
          pkcs8: serviceIssuer.pkcs8.toString("base64"),
        }),
      },
    ],
    [
      "invalid base64 in CENTRAL_SERVICE_SIGNING_KEY",
      {
        CENTRAL_SERVICE_SIGNING_KEY: JSON.stringify({
          keyId: serviceIssuer.trust.keyId,
          pkcs8: "not-valid-base64!!!",
        }),
      },
    ],
    [
      "malformed DER base64 in CENTRAL_SERVICE_SIGNING_KEY",
      {
        CENTRAL_SERVICE_SIGNING_KEY: JSON.stringify({
          keyId: serviceIssuer.trust.keyId,
          pkcs8: Buffer.from("not-valid-pkcs8-der").toString("base64"),
        }),
      },
    ],
    [
      "different Ed25519 issuer under expected keyId in CENTRAL_SERVICE_SIGNING_KEY",
      {
        CENTRAL_SERVICE_SIGNING_KEY: JSON.stringify({
          keyId: serviceIssuer.trust.keyId,
          pkcs8: makeEd25519(serviceIssuer.trust.keyId).pkcs8.toString("base64"),
        }),
      },
    ],
    [
      "non-Ed25519 PKCS8 key under expected keyId in CENTRAL_SERVICE_SIGNING_KEY",
      {
        CENTRAL_SERVICE_SIGNING_KEY: JSON.stringify({
          keyId: serviceIssuer.trust.keyId,
          pkcs8: (
            generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
              type: "pkcs8",
              format: "der",
            }) as Buffer
          ).toString("base64"),
        }),
      },
    ],
    ["missing INSTALLATION_VERIFIER", { INSTALLATION_VERIFIER: undefined }],
    ["missing INSTALLATION_VERIFIER_CONFIG", { INSTALLATION_VERIFIER_CONFIG: undefined }],
    [
      "wrong network in INSTALLATION_VERIFIER_CONFIG",
      {
        INSTALLATION_VERIFIER_CONFIG: canonical({
          network: "mainnet",
          verifierId,
          endpoint: verifierEndpoint,
        }),
      },
    ],
    ["missing INSTALLATION_VERIFIER_KEYS", { INSTALLATION_VERIFIER_KEYS: undefined }],
    [
      "mismatched verifierId in INSTALLATION_VERIFIER_KEYS",
      {
        INSTALLATION_VERIFIER_KEYS: JSON.stringify({
          verifierId: "wrong-verifier-id",
          requestKey: verifierRequestKey,
          answerKey: verifierAnswerKey,
        }),
      },
    ],
    [
      "invalid key length in INSTALLATION_VERIFIER_KEYS",
      {
        INSTALLATION_VERIFIER_KEYS: JSON.stringify({
          verifierId,
          requestKey: "abcd",
          answerKey: verifierAnswerKey,
        }),
      },
    ],
    ["missing SERVICE_CONFIGURATION_TRUST_JSON", { SERVICE_CONFIGURATION_TRUST_JSON: undefined }],
    ["missing HOST_SETTINGS_CONFIG_JSON", { HOST_SETTINGS_CONFIG_JSON: undefined }],
  ];
  for (const [label, override] of brokenConfigs) {
    const brokenEnv: Env = { ...armedEnv, ...override };
    for (const [path, body] of [
      ["/v1/site-evidence/login", smartWalletLoginBody],
      ["/v1/site-evidence/logout", validLogoutBody],
    ] as const) {
      const res = await post(path, body, brokenEnv);
      assert.equal(res.status, 503, `${label} on ${path}: expected 503, got ${res.status}`);
      assert.deepEqual(await res.json(), { error: "site_evidence_unavailable" }, `${label} on ${path}`);
    }
  }
  assert.equal(rpcCalls, 0);
  assert.equal(await countLogins(), 0);

  // 4) Armed default Worker preserves working login, replay refusal, refresh, and logout,
  //    while a disarmed logout refuses without revoking an existing row.
  const armedLoginRes = await post("/v1/site-evidence/login", validLoginBody, armedEnv);
  assert.equal(armedLoginRes.status, 200, await armedLoginRes.clone().text());
  assert.equal(await countLogins(), 1);

  // Replay of identical login is refused (403).
  const replayRes = await post("/v1/site-evidence/login", validLoginBody, armedEnv);
  assert.equal(replayRes.status, 403);
  assert.deepEqual(await replayRes.json(), { error: "site_login_invalid" });

  // Refresh with strictly newer issuedAt succeeds (200).
  const refreshIssuedAt = issuedAt + 1;
  const refreshSig = await controller.signMessage({
    message: ordinarySignInMessage(origin, controller.address, siteReq.nonce, refreshIssuedAt * 1000),
  });
  const refreshRes = await post(
    "/v1/site-evidence/login",
    { ...validLoginBody, issuedAt: refreshIssuedAt, expiresAt: refreshIssuedAt + 240, signature: refreshSig },
    armedEnv,
  );
  assert.equal(refreshRes.status, 200, await refreshRes.clone().text());

  // Disarmed logout fails closed with 503 and leaves the active login row unrevoked.
  const rpcCallsBeforeDisarmedLogout = rpcCalls;
  const disarmedLogoutRes = await post("/v1/site-evidence/logout", validLogoutBody, disarmedEnv);
  assert.equal(disarmedLogoutRes.status, 503);
  assert.deepEqual(await disarmedLogoutRes.json(), { error: "site_evidence_unavailable" });
  assert.equal(
    await dbs.communities
      .prepare("SELECT revoked FROM site_evidence_logins WHERE request_sha256=?")
      .bind(requestSha256)
      .first<number>("revoked"),
    0,
  );
  assert.equal(rpcCalls, rpcCallsBeforeDisarmedLogout);

  // Armed logout revokes the login row (200) and blocks post-logout replay (403).
  const armedLogoutRes = await post("/v1/site-evidence/logout", validLogoutBody, armedEnv);
  assert.equal(armedLogoutRes.status, 200, await armedLogoutRes.clone().text());
  assert.equal(
    await dbs.communities
      .prepare("SELECT revoked FROM site_evidence_logins WHERE request_sha256=?")
      .bind(requestSha256)
      .first<number>("revoked"),
    1,
  );
  const afterLogoutReplay = await post("/v1/site-evidence/login", validLoginBody, armedEnv);
  assert.equal(afterLogoutReplay.status, 403);
  assert.deepEqual(await afterLogoutReplay.json(), { error: "site_login_invalid" });
});

test("opt-in disarmed scheduled verifier probe verifies exact closed binding reply and rejects absent, mixed, wrong-reply, timeout, and ordinary mode", { timeout: 10_000 }, async (t) => {
  const journalDb = openSqliteD1(":memory:");
  const communitiesDb = openSqliteD1(":memory:");
  const availabilityDb = openSqliteD1(":memory:");
  const publishingDb = openSqliteD1(":memory:");
  const recognitionDb = openSqliteD1(":memory:");
  t.after(() => {
    journalDb.close();
    communitiesDb.close();
    availabilityDb.close();
    publishingDb.close();
    recognitionDb.close();
  });

  const dbs = {
    journal: journalDb as unknown as D1Database,
    communities: communitiesDb as unknown as D1Database,
    availability: availabilityDb as unknown as D1Database,
    publishing: publishingDb as unknown as D1Database,
    recognition: recognitionDb as unknown as D1Database,
  };
  const schemaContext = await migrateSharedStack(dbs);

  const serviceOrigin = "https://register.testnet.example";
  const publishingOrigin = "https://publish.testnet.example";
  const signingOrigin = "https://sign.testnet.example";
  const recognitionOrigin = "https://recognize.testnet.example";
  const verifierId = "testnet-disarmed-probe-verifier";
  const verifierEndpoint = "https://verifier.private-probe.internal/observe";
  const rpcUrl = "https://rpc.disarmed-probe.invalid/";
  const gatewayUrl = "https://gateway.disarmed-probe.invalid/ipfs/";

  const serviceIssuer = makeEd25519("probe-service-key");
  const primaryIssuer = makeEd25519("probe-primary-key");
  const registrarAccount = privateKeyToAccount(generatePrivateKey());
  const moderationSigner = privateKeyToAccount(generatePrivateKey());
  const recognitionSigner = privateKeyToAccount(generatePrivateKey());
  const sourceHead = "d".repeat(40);
  const shipmentSha256 = "e".repeat(64);
  const noticeText = "Disarmed probe test notice";

  const examplePolicy = (
    JSON.parse(readFileSync("central/prepare-v1.json", "utf8")) as { policy: Record<string, unknown> }
  ).policy;
  const livePolicy = {
    ...examplePolicy,
    serviceOrigin,
    registrar: lower(registrarAccount.address),
    registrarRevision: String(networks.testnet.registrar.revision),
    deployment: {
      ...(examplePolicy.deployment as Record<string, unknown>),
      chainId: 6343,
    },
    noticeSha256: hashText(noticeText),
    controllerInitialWei: "0",
    publisherInitialWei: "50000000000000",
    recipientCeiling: "500000000000000000",
    communityCeiling: "500000000000000000",
    globalCeiling: "1000000000000000000",
    maxSafeBlockAgeSeconds: 300,
  };
  await ensureBudgetNamespace(dbs.journal, parsePolicyDocument(livePolicy));

  const regConfigJson = canonical({
    schema: "pirate.hosted-community-runtime/1",
    policy: livePolicy,
    rpcUrl,
    configurationGateway: gatewayUrl,
    schemaContext,
    primary: {
      keyId: primaryIssuer.trust.keyId,
      spki: primaryIssuer.trust.spki,
      routes: [],
      shared: true,
    },
  });

  const recognitionBinding = {
    schema: "pirate.recognition-provider-binding/1",
    provider: "acrcloud-file-scanning",
    identifyHost: "identify.probe.invalid",
    catalogEndpoint: "https://api.probe.invalid/v1/buckets/test/files",
    bucketName: "test-bucket",
  };
  const recognitionProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("probe-rec-ns"),
    origin: recognitionOrigin,
    signer: lower(recognitionSigner.address),
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const recognitionProfile = { ...recognitionProfileBase, sha256: hashJson(recognitionProfileBase) };
  const pubJournal = { epoch: hashText("probe-pub-epoch"), restoreAnchorSha256: hashText("probe-pub-anchor") };
  const grantConfigJson = canonical({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash: hashText("probe-pub-profile"),
    deployment: {
      freshness: "2026-01-01",
      ipfsGateways: [gatewayUrl],
      postingPeriod: "daily",
      posts: 2,
    },
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 10,
  });
  const hostSettingsConfigJson = canonical({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256: hashText("probe-signing-closure"),
    publisherMinimumWei: "50000000000000",
    notice: noticeText,
    signingKeyId: serviceIssuer.trust.keyId,
    moderationSigner: lower(moderationSigner.address),
    recognition: {
      profile: recognitionProfile,
      binding: recognitionBinding,
    },
  });
  const verifierConfigJson = canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint });

  const probeLogs: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes('"disarmed_verifier_probe"')) probeLogs.push(line);
  });
  const takeLogs = () => probeLogs.splice(0, probeLogs.length).map((line) => ({
    raw: line,
    parsed: JSON.parse(line) as Record<string, unknown>,
  }));

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    assert.fail("disarmed probe must never use global fetch: " + raw);
  });

  const noopService = { async fetch() { return new Response(null, { status: 503 }); } };
  let bindingCalls = 0;
  let observedRequest: { url: string; method?: string; redirect?: string; cache?: string; hasSignal: boolean; hasKeyHeader: boolean } | null = null;
  let responder: (url: string | Request, init?: RequestInit) => Promise<Response> = async () =>
    new Response(null, {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "x-pirate-verifier": "central_verifier_unavailable",
        "x-pirate-verifier-state": "disarmed",
      },
    });

  const verifierBinding = {
    async fetch(url: string | Request, init?: RequestInit): Promise<Response> {
      bindingCalls++;
      const headers = new Headers(init?.headers);
      observedRequest = {
        url: typeof url === "string" ? url : url.url,
        method: init?.method,
        redirect: init?.redirect,
        cache: init?.cache,
        hasSignal: init?.signal instanceof AbortSignal,
        hasKeyHeader: headers.has("x-pirate-request"),
      };
      return responder(url, init);
    },
  };

  const baseDisarmedEnv: Env = {
    NETWORK: "testnet",
    DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    INSTALL_AVAILABILITY: dbs.availability,
    PUBLISHING_DB: dbs.publishing,
    INSTALLATION_VERIFIER: verifierBinding,
    SIGNING_SERVICE: noopService,
    PUBLISHING_SERVICE: noopService,
    RECOGNITION_SERVICE: noopService,
    INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
    CONTRACT_REGISTRAR_VALID_UNTIL: String(networks.testnet.registrar.validUntil),
    DAILY_SETTINGS_READS: "60",
    REQUIRE_CREDENTIAL_BINDING: "true",
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: regConfigJson,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(regConfigJson),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    GRANT_SERVICE_CONFIG_JSON: grantConfigJson,
    HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
  };

  // 1) Ordinary mode (default off, "", "0"): zero binding calls, zero probe logs, readiness stays closed.
  for (const flag of [undefined, "", "0"] as const) {
    await centralDefaultWorker.scheduled({} as ScheduledController, {
      ...baseDisarmedEnv,
      DISARMED_VERIFIER_PROBE: flag,
    });
  }
  assert.equal(bindingCalls, 0);
  assert.deepEqual(takeLogs(), []);
  assert.equal(
    (await centralDefaultWorker.fetch(new Request(`${serviceOrigin}/install/v1/${sourceHead}`), baseDisarmedEnv)).status,
    503,
  );

  // 2) Opt-in disarmed probe: exact fixed keyless POST, bounded signal, manual redirect, exact closed reply verified.
  const probeEnv: Env = { ...baseDisarmedEnv, DISARMED_VERIFIER_PROBE: "1" };
  await centralDefaultWorker.scheduled({} as ScheduledController, probeEnv);
  assert.equal(bindingCalls, 1);
  assert.deepEqual(observedRequest, {
    url: verifierEndpoint,
    method: "POST",
    redirect: "manual",
    cache: "no-store",
    hasSignal: true,
    hasKeyHeader: false,
  });
  const okLogs = takeLogs();
  assert.equal(okLogs.length, 1);
  assert.equal(okLogs[0]!.raw.includes(verifierEndpoint), false, "operator log must not leak endpoint URL");
  assert.equal(okLogs[0]!.raw.includes("private-probe.internal"), false, "operator log must not leak hostname");
  assert.deepEqual(okLogs[0]!.parsed, {
    event: "disarmed_verifier_probe",
    network: "testnet",
    verifierId,
    outcome: "closed_verified",
    status: 503,
    verifierHeader: "central_verifier_unavailable",
    verifierState: "disarmed",
  });
  // Probe result must NEVER grant readiness.
  assert.equal(
    (await centralDefaultWorker.fetch(new Request(`${serviceOrigin}/install/v1/${sourceHead}`), probeEnv)).status,
    503,
  );
  assert.equal(
    await dbs.availability.prepare("SELECT snapshot FROM install_state WHERE id=1").first<string | null>("snapshot"),
    null,
  );

  // 3) Invalid flag, absent binding/config, and mixed/active config are rejected with zero binding calls.
  bindingCalls = 0;
  for (const [label, env, expectedReason] of [
    ["invalid flag", { ...baseDisarmedEnv, DISARMED_VERIFIER_PROBE: "true" }, "invalid_flag"],
    ["missing binding", { ...probeEnv, INSTALLATION_VERIFIER: undefined }, "binding_or_config_invalid"],
    ["missing config", { ...probeEnv, INSTALLATION_VERIFIER_CONFIG: undefined }, "binding_or_config_invalid"],
    [
      "wrong network in config",
      {
        ...probeEnv,
        INSTALLATION_VERIFIER_CONFIG: canonical({ network: "mainnet", verifierId, endpoint: verifierEndpoint }),
      },
      "binding_or_config_invalid",
    ],
    [
      "mixed INSTALLATION_VERIFIER_KEYS",
      {
        ...probeEnv,
        INSTALLATION_VERIFIER_KEYS: JSON.stringify({
          verifierId,
          requestKey: randomBytes(32).toString("hex"),
          answerKey: randomBytes(32).toString("hex"),
        }),
      },
      "active_config_forbidden",
    ],
    [
      "mixed CENTRAL_SERVICE_SIGNING_KEY",
      { ...probeEnv, CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson },
      "active_config_forbidden",
    ],
    [
      "mixed HOSTED_REGISTRAR_PRIVATE_KEY",
      { ...probeEnv, HOSTED_REGISTRAR_PRIVATE_KEY: generatePrivateKey() },
      "active_config_forbidden",
    ],
    [
      "mixed HOSTED_PRIMARY_KEYS",
      { ...probeEnv, HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: primaryIssuer.pkcs8.toString("base64") }) },
      "active_config_forbidden",
    ],
    [
      "mixed ACRCLOUD_ACCESS_KEY",
      { ...probeEnv, ACRCLOUD_ACCESS_KEY: "active-key" },
      "active_config_forbidden",
    ],
    [
      "mixed INSTALL_APPROVED_RELEASES",
      {
        ...probeEnv,
        INSTALL_APPROVED_RELEASES: JSON.stringify([
          { sourceHead, files: { "service-interface.json": CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 } },
        ]),
      },
      "active_config_forbidden",
    ],
  ] as const) {
    await centralDefaultWorker.scheduled({} as ScheduledController, env);
    const logs = takeLogs();
    assert.equal(logs.length, 1, label);
    assert.equal(logs[0]!.parsed.outcome, "rejected", label);
    assert.equal(logs[0]!.parsed.reason, expectedReason, label);
  }
  assert.equal(bindingCalls, 0, "rejected probe configs must never invoke verifier binding");

  // 4) Wrong replies (generic 503, catch-all 503 tuple without disarmed state marker,
  //    wrong state marker, wrong header, 200, missing no-store, 302 redirect) fail with no retry.
  for (const [label, makeReply, expectedReason] of [
    ["generic 503 without verifier header", () => new Response(null, { status: 503, headers: { "cache-control": "no-store" } }), "unexpected_response"],
    [
      "catch-all listener 503 without disarmed state marker",
      () => new Response(null, { status: 503, headers: { "cache-control": "no-store", "x-pirate-verifier": "central_verifier_unavailable" } }),
      "unexpected_response",
    ],
    [
      "wrong verifier state marker",
      () =>
        new Response(null, {
          status: 503,
          headers: {
            "cache-control": "no-store",
            "x-pirate-verifier": "central_verifier_unavailable",
            "x-pirate-verifier-state": "armed",
          },
        }),
      "unexpected_response",
    ],
    [
      "wrong verifier header",
      () =>
        new Response(null, {
          status: 503,
          headers: {
            "cache-control": "no-store",
            "x-pirate-verifier": "other_reason",
            "x-pirate-verifier-state": "disarmed",
          },
        }),
      "unexpected_response",
    ],
    [
      "missing cache-control no-store",
      () =>
        new Response(null, {
          status: 503,
          headers: {
            "x-pirate-verifier": "central_verifier_unavailable",
            "x-pirate-verifier-state": "disarmed",
          },
        }),
      "unexpected_response",
    ],
    [
      "200 OK instead of 503",
      () =>
        new Response("ok", {
          status: 200,
          headers: {
            "cache-control": "no-store",
            "x-pirate-verifier": "central_verifier_unavailable",
            "x-pirate-verifier-state": "disarmed",
          },
        }),
      "unexpected_response",
    ],
    [
      "302 redirect",
      () => new Response(null, { status: 302, headers: { location: "https://attacker.invalid/" } }),
      "unexpected_redirect",
    ],
  ] as const) {
    bindingCalls = 0;
    responder = async () => makeReply();
    await centralDefaultWorker.scheduled({} as ScheduledController, probeEnv);
    assert.equal(bindingCalls, 1, `${label}: must not retry`);
    const logs = takeLogs();
    assert.equal(logs.length, 1, label);
    assert.equal(logs[0]!.parsed.outcome, "failed", label);
    assert.equal(logs[0]!.parsed.reason, expectedReason, label);
  }

  // 5) Bounded timeout aborts cleanly with no retry (both when fetch honors signal AND when fetch ignores signal),
  //    and transport errors never leak raw details.
  const fastTimeoutWorker = createCentralWorker({ disarmedProbeTimeoutMs: 25 });
  bindingCalls = 0;
  let observedSignal: AbortSignal | undefined;
  responder = async (_url, init) => {
    observedSignal = init?.signal ?? undefined;
    return await new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(init.signal.reason ?? new Error("aborted"));
        return;
      }
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
    });
  };
  const tAbortStart = Date.now();
  await fastTimeoutWorker.scheduled({} as ScheduledController, probeEnv);
  assert.ok(Date.now() - tAbortStart < 2_000, "signal-honoring timeout must return promptly");
  assert.equal(observedSignal?.aborted, true);
  assert.equal(bindingCalls, 1, "timed out probe must not retry");
  const timeoutLogs = takeLogs();
  assert.equal(timeoutLogs.length, 1);
  assert.deepEqual(timeoutLogs[0]!.parsed, {
    event: "disarmed_verifier_probe",
    network: "testnet",
    verifierId,
    outcome: "failed",
    reason: "timeout",
  });

  // Even if binding.fetch ignores init.signal and never settles, scheduled() must still return within the bound.
  bindingCalls = 0;
  let ignoredSignal: AbortSignal | undefined;
  responder = async (_url, init) => {
    ignoredSignal = init?.signal ?? undefined;
    return await new Promise<Response>(() => {});
  };
  const tIgnoreStart = Date.now();
  await fastTimeoutWorker.scheduled({} as ScheduledController, probeEnv);
  assert.ok(Date.now() - tIgnoreStart < 2_000, "signal-ignoring stalled fetch must still return within bounded timeout");
  assert.equal(ignoredSignal?.aborted, true);
  assert.equal(bindingCalls, 1, "signal-ignoring timed out probe must not retry");
  const ignoredTimeoutLogs = takeLogs();
  assert.equal(ignoredTimeoutLogs.length, 1);
  assert.deepEqual(ignoredTimeoutLogs[0]!.parsed, {
    event: "disarmed_verifier_probe",
    network: "testnet",
    verifierId,
    outcome: "failed",
    reason: "timeout",
  });

  bindingCalls = 0;
  responder = async () => {
    throw new Error("secret-internal-socket:10.0.0.9");
  };
  await fastTimeoutWorker.scheduled({} as ScheduledController, probeEnv);
  assert.equal(bindingCalls, 1);
  const errLogs = takeLogs();
  assert.equal(errLogs.length, 1);
  assert.equal(errLogs[0]!.raw.includes("secret-internal-socket"), false);
  assert.deepEqual(errLogs[0]!.parsed, {
    event: "disarmed_verifier_probe",
    network: "testnet",
    verifierId,
    outcome: "failed",
    reason: "transport_error",
  });
});
