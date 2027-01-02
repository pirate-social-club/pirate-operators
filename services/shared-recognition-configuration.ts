import { requireOwnerGrantTime, type ActiveGrantWindow } from "../packages/release/owner-grant.ts";
import { hexToBytes, keccak256, zeroAddress, type Address, type Hex } from "viem";
import { bytes32, canonical, exact, hashJson, insist, integer, object, text } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { memoryWeb2HistoryCheckpoints } from "../packages/community/web2-directory-checkpoint.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { bindWeb2RegistrationTransaction, observeWeb2Registration, parseWeb2RegistrationTransaction } from "../packages/community/web2-registration-chain.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { learningResultsV5Abi, learningResultsV5Build, learningResultsV5RuntimeTemplate } from "../packages/protocol/generated/learning-results-v5.ts";
import { communityIpfsTransport } from "./community-deployment-profile.ts";
import { memoryIpfsCache } from "../packages/community/ipfs.ts";
import { authenticatedManagedRegistration, managedDigest, managedPrivatePracticeTarget, managedPublishingConfiguration, ManagedPublishingJournal, selectionFor, requireDedicatedManagedSigner, type ManagedPublishingConfiguration, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/record-verification.ts";
import { RECOGNITION_QUOTA_MAXIMUM } from "../packages/recognition/effect-budget.ts";
import { recognitionProfile, type RecognitionProfile } from "../packages/recognition/intent.ts";
import { validateProviderBinding, type ManagedCatalogBinding } from "../packages/recognition/provider-binding.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";
import type { CollectorRevisions } from "../packages/recognition/collector-selection.ts";
import { recognitionRevisionRoute } from "./recognition-revision-route.ts";
import type { Mailbox } from "./recognition-mailbox.ts";
import { canonicalCommunityClient, type CanonicalClientInputs } from "../packages/recognition/canonical-transport.ts";
import { sharedRecognitionRuntime } from "./shared-recognition-runtime.ts";
import type { RecognitionWake } from "../packages/recognition/wake.ts";
import type { CanonicalCommunity } from "../packages/recognition/canonical-community.ts";

// This client's publication independently verifies both the signed posting
// and the live intent, including on its attempt-scoped client.
export function recognitionCommunityClient(inputs: CanonicalClientInputs): CanonicalCommunity {
  return { ...canonicalCommunityClient(inputs), publicationVerifiesPosting: true };
}

/** Verified public configuration documents for this warm isolate only. */
const configurationBytes = memoryIpfsCache({ entries: 64, bytes: 1024 * 1024 });
/** Where this warm isolate last finished an authenticated Directory read. */
const directoryCheckpoints = memoryWeb2HistoryCheckpoints();

function maskLearningV5Immutables(code: Hex): Uint8Array {
  const bytes = hexToBytes(code);
  insist(bytes.length === learningResultsV5Build.runtimeBytes, "managed_canonical_scope_changed", 409);
  for (const ranges of Object.values(learningResultsV5Build.immutableReferences)) {
    for (const range of ranges) {
      insist(range.start >= 0 && range.length > 0 && range.start + range.length <= bytes.length,
        "managed_canonical_scope_changed", 409);
      bytes.fill(0, range.start, range.start + range.length);
    }
  }
  return bytes;
}
function matchesLearningResultsV5Template(code: Hex): boolean {
  if (code.length !== learningResultsV5RuntimeTemplate.length) return false;
  const actual = maskLearningV5Immutables(code);
  const template = maskLearningV5Immutables(learningResultsV5RuntimeTemplate as Hex);
  if (actual.length !== template.length || keccak256(actual) !== learningResultsV5Build.runtimeTemplateHash) return false;
  for (let i = 0; i < actual.length; i++) if (actual[i] !== template[i]) return false;
  return true;
}

/** Reads genuine original registration, current canonical config and pinned Posts
 * code. Accepts either the pinned revision-1 configuration or its exact
 * authenticated private-practice revision-2 successor when pinned in the sealed
 * managed configuration. An admission hash alone is never independent evidence. */
export async function readPinnedManagedCommunity(
  input: ManagedPublishingRegistration,
  options?: { expectedLearningRecords?: Address; initialSetup?: boolean },
) {
  const r = structuredClone(input), d = r.deployment, p = parseWeb2ProfileDocument(d.directoryProfile),
    plan = parsePlan(r.registrationOriginal.plan), tx = parseWeb2RegistrationTransaction(r.registrationOriginal.rawTransaction),
    client = megaethReadClient(undefined, d.rpcUrl);
  insist(plan.profile.chainId === 6343 && canonical({ ...plan.profile, deploymentBlock: String(plan.profile.deploymentBlock) }) === canonical(d.directoryProfile) &&
    hashJson(plan.config) === r.configurationSha256 && tx.type === "eip1559" && tx.nonce !== undefined && tx.gas !== undefined &&
    tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined, "managed_registration_original_changed", 409);
  const original = await bindWeb2RegistrationTransaction(plan, r.registrationOriginal.rawTransaction, {
    nonce: tx.nonce, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
  insist(original.transactionHash === r.registrationOriginal.transactionHash, "managed_registration_original_changed", 409);
  const policy = { now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: BigInt(d.freshness.maxSafeBlockAgeSeconds) };
  // Only initial setup can use inclusion, and only while the safe head is
  // known to be behind this receipt. Once it covers the receipt, use the
  // normal verified history, which refuses a stale safe head. A failed or
  // empty safe read says nothing about the registration, so it never selects
  // the current head.
  const initial = options?.initialSetup === true ? await Promise.all([
    observeWeb2Registration(client, original, "latest"),
    client.getBlock({ blockTag: "safe" }),
  ]) : null;
  let provisional = false;
  let initialRegistration:
    | { transactionHash: Hex; blockNumber: bigint; blockHash: Hex }
    | undefined;
  if (initial) {
    const [included, safe] = initial;
    insist(included.status === "consumed" && safe.number !== null, "managed_registration_not_safe", 503);
    provisional = safe.number < included.receipt.blockNumber;
    if (provisional) {
      initialRegistration = {
        transactionHash: included.receipt.transactionHash,
        blockNumber: included.receipt.blockNumber,
        blockHash: included.receipt.blockHash,
      };
    }
  }
  const [observedResult, readResult] = await Promise.allSettled([
    initial?.[0] ?? observeWeb2Registration(client, original),
    readWeb2Community(client, p, policy, communityIpfsTransport(d), configurationBytes,
      provisional ? undefined : directoryCheckpoints, provisional ? "latest" : "safe", initialRegistration),
  ]);
  if (observedResult.status === "rejected") throw observedResult.reason;
  insist(observedResult.value.status === "consumed", "managed_registration_not_safe", 503);
  if (readResult.status === "rejected") throw readResult.reason;
  const read = readResult.value;
  insist(read.eligibility.status === "available", "managed_canonical_unavailable", 503);
  const c = read.config, s = r.scope;
  insist(c.chainId === 6343 && c.installationId === s.installationId && c.communityId === s.communityId &&
    c.controller === s.controller && c.publisher === s.publisher && c.app.origin === s.origin &&
    c.postsContract === s.postsContract && canonical(c.policies.admission) === canonical(s.policy),
    "managed_canonical_scope_changed", 409);
  if (c.configurationRevision === 1) {
    insist(hashJson(c) === r.configurationSha256, "managed_canonical_scope_changed", 409);
  } else if (c.configurationRevision === 2) {
    const pinnedTarget = options?.expectedLearningRecords ? address(options.expectedLearningRecords) : undefined;
    insist(pinnedTarget, "managed_canonical_scope_changed", 409);
    const rev1 = read.history[0];
    insist(read.history.length === 2 && rev1 !== undefined && rev1.configurationRevision === 1 &&
      rev1.learningRecords === zeroAddress && hashJson(rev1) === r.configurationSha256 &&
      canonical(rev1) === canonical(plan.config), "managed_canonical_scope_changed", 409);
    const expectedSuccessor = { ...structuredClone(plan.config), configurationRevision: 2, learningRecords: pinnedTarget };
    insist(c.learningRecords.toLowerCase() === pinnedTarget && canonical(c) === canonical(expectedSuccessor) &&
      hashJson(c) === hashJson(expectedSuccessor), "managed_canonical_scope_changed", 409);
    const learningCode = await client.getCode({ address: pinnedTarget, blockNumber: read.blockNumber });
    insist(learningCode && learningCode !== "0x" && matchesLearningResultsV5Template(learningCode),
      "managed_canonical_scope_changed", 409);
    const [version, dir, dirHash, cid, admitted] = await Promise.all([
      client.readContract({ address: pinnedTarget, abi: learningResultsV5Abi, functionName: "VERSION", blockNumber: read.blockNumber }),
      client.readContract({ address: pinnedTarget, abi: learningResultsV5Abi, functionName: "directory", blockNumber: read.blockNumber }),
      client.readContract({ address: pinnedTarget, abi: learningResultsV5Abi, functionName: "directoryRuntimeHash", blockNumber: read.blockNumber }),
      client.readContract({ address: pinnedTarget, abi: learningResultsV5Abi, functionName: "communityId", blockNumber: read.blockNumber }),
      client.readContract({ address: pinnedTarget, abi: learningResultsV5Abi, functionName: "isAdmitted", blockNumber: read.blockNumber }),
    ]);
    insist(Number(version) === 5 && (dir as Address).toLowerCase() === p.directory &&
      (dirHash as Hex).toLowerCase() === p.directoryCodeHash && (cid as Hex).toLowerCase() === p.communityId &&
      admitted === true, "managed_canonical_scope_changed", 409);
  } else {
    insist(false, "managed_canonical_scope_changed", 409);
  }
  const [code, head, inclusion] = await Promise.all([
    client.getCode({ address: d.posts.address, blockNumber: read.blockNumber }),
    client.getBlock({ blockNumber: read.blockNumber }),
    options?.initialSetup ? client.getBlock({ blockNumber: observedResult.value.receipt.blockNumber }) : null,
  ]);
  if (options?.initialSetup) insist(inclusion && inclusion.hash === observedResult.value.receipt.blockHash &&
    inclusion.number <= read.blockNumber, "managed_original_conflict", 409);
  insist(code && keccak256(code) === d.posts.runtimeCodeHash && read.blockNumber >= BigInt(d.posts.deploymentBlock) &&
    head.hash === read.blockHash && head.timestamp <= BigInt(Math.floor(Date.now() / 1000)) &&
    BigInt(Math.floor(Date.now() / 1000)) - head.timestamp <= BigInt(d.freshness.maxSafeBlockAgeSeconds), "managed_pinned_deployment_unavailable", 503);
  return c;
}
export interface SharedRecognitionConfiguration {
  schema: "pirate.shared-recognition-service/1";
  profile: RecognitionProfile;
  binding: ManagedCatalogBinding;
  journal: { epoch: Hex; restoreAnchorSha256: Hex };
  quotas: { service: number; community: number };
  /** New songs each community may have looked up in 24 hours. Without it 300.
   * It is not saved anywhere, so the next deployment can change it. */
  dailySongs?: number;
  collector?: CollectorRevisions;
  /** Shared service only. Each community has one authenticated installation. */
  collectors?: Record<Hex, CollectorRevisions>;
  communities: SignedRecord<ManagedPublishingRegistration>[];
}
export interface SharedRecognitionServicePolicy {
  schema: "pirate.shared-recognition-service-policy/1";
  profile: RecognitionProfile;
  binding: ManagedCatalogBinding;
  journal: { epoch: Hex; restoreAnchorSha256: Hex };
  quotas: { service: number; community: number };
  dailySongs?: number;
  publishingOrigin: string;
  publishingJournal: { epoch: Hex; restoreAnchorSha256: Hex };
  maxCommunities?: number;
}
export interface SharedRecognitionEnv {
  DB: D1Database;
  ADMISSION_DB: D1Database;
  MANAGED_PUBLISHING_CONFIGURATION_JSON?: string;
  JOBS: Queue<RecognitionWake>;
  RECOGNITION_CONFIGURATION_JSON?: string;
  RECOGNITION_SERVICE_POLICY_JSON?: string;
  SERVICE_CONFIGURATION_TRUST_JSON: string;
  RECOGNITION_SIGNER_PRIVATE_KEY: string;
  ACRCLOUD_HOST: string;
  ACRCLOUD_ACCESS_KEY: string;
  ACRCLOUD_ACCESS_SECRET: string;
  ACRCLOUD_CATALOG_TOKEN: string;
}
// Check the signed envelopes against the original registration before signing
// or loading the service record. Only the publishing configuration can pin
// the successor digest, so the route verifies both slots again at dispatch.
export function checkRecognitionRecords(c: SharedRecognitionConfiguration, trust: TrustAnchor) {
  exact(object(c), ["schema", "profile", "binding", "journal", "quotas", "communities",
    ...["dailySongs", "collector", "collectors"].filter(key => Object.hasOwn(c, key))]);
  const single = Object.hasOwn(c, "collector"), shared = Object.hasOwn(c, "collectors");
  if (!single && !shared) return;
  insist(single !== shared && Array.isArray(c.communities) && c.communities.length > 0 &&
    c.communities.length <= (single ? 1 : 100), "collector_selection_required", 409);
  if (shared) exact(object(c.collectors), c.communities.map(r => r.body.scope.communityId));
  for (const { body } of c.communities) {
    const slots = single ? c.collector : c.collectors![body.scope.communityId];
    insist(slots, "collector_selection_required", 409);
    checkCollectorRecords(slots, body, c.profile, trust);
  }
}
function checkCollectorRecords(slots: CollectorRevisions, registration: ManagedPublishingRegistration,
  profile: RecognitionProfile, trust: TrustAnchor) {
  exact(object(slots), Object.hasOwn(slots, "practice") ? ["original", "practice"] : ["original"]);
  const { scope, configurationSha256, registrationOriginal } = registration;
  insist(canonical(parsePlan(registrationOriginal.plan).config.policies.recognition) === canonical(profile),
    "recognition_profile_changed", 403);
  for (const [slot, record] of Object.entries(slots)) {
    exact(object(record), ["schema", "keyId", "body", "signature"]);
    const body = verifyRecord<CollectorSelection>(record, trust);
    const digest = managedDigest(body.configurationSha256);
    insist((slot === "original") === (digest === configurationSha256) && canonical(body) === canonical({
      schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
      configurationSha256: digest, publisher: scope.publisher, siteOrigin: scope.origin,
      serviceOrigin: profile.origin, signer: profile.signer,
    }), "collector_installation_changed", 409);
  }
}
export function trustedRecognitionConfiguration(record: SignedRecord<SharedRecognitionConfiguration>, trust: TrustAnchor) {
  exact(object(record), ["schema", "keyId", "body", "signature"]);
  const c = structuredClone(verifyRecord(record, trust));
  checkRecognitionRecords(c, trust);
  exact(object(c.journal), ["epoch", "restoreAnchorSha256"]); exact(object(c.quotas), ["service", "community"]);
  insist(c.schema === "pirate.shared-recognition-service/1" && Array.isArray(c.communities) && c.communities.length > 0 &&
    c.communities.length <= 100, "recognition_configuration_unavailable", 503);
  const profile = recognitionProfile(c.profile); managedDigest(c.journal.epoch); managedDigest(c.journal.restoreAnchorSha256);
  integer(c.quotas.service, 1, RECOGNITION_QUOTA_MAXIMUM); integer(c.quotas.community, 1, c.quotas.service);
  if (c.dailySongs !== undefined) integer(c.dailySongs, 1, 1000000);
  const communities = c.communities.map(r => authenticatedManagedRegistration(r, trust));
  insist(new Set(communities.map(r => r.scope.communityId)).size === communities.length && canonical(profile) === canonical(c.profile),
    "recognition_community_configuration_changed", 503);
  return c;
}
/** Explicit provisioning only; request handlers never recreate an installation. */
export async function provisionSharedRecognitionInputs(db: D1Database, record: SignedRecord<SharedRecognitionConfiguration>, trust: TrustAnchor) {
  const c = trustedRecognitionConfiguration(record, trust);
  await db.prepare("INSERT INTO shared_recognition_installation(namespace,profile_sha256,journal_epoch,restore_anchor_sha256) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
    .bind(c.profile.namespace, c.profile.sha256, c.journal.epoch, c.journal.restoreAnchorSha256).run();
  const row = await db.withSession("first-primary").prepare("SELECT * FROM shared_recognition_installation WHERE namespace=?").bind(c.profile.namespace)
    .first<{ profile_sha256: string; journal_epoch: string; restore_anchor_sha256: string }>();
  insist(row?.profile_sha256 === c.profile.sha256 && row.journal_epoch === c.journal.epoch && row.restore_anchor_sha256 === c.journal.restoreAnchorSha256,
    "recognition_restore_or_installation_unqualified", 503);
}
/** Every event captures its own registry and credentials. No shared authority Map. */
export function configuredRecognitionRuntime(env: SharedRecognitionEnv, purpose: "read" | "effect" = "effect",
  transports?: import("./shared-recognition-collector.ts").CollectorTransports | { mailbox: DurableObjectNamespace<Mailbox> },
): ReturnType<typeof sharedRecognitionRuntime> & { collect?(request: Request): Promise<Response> } {
  insist(typeof env.RECOGNITION_CONFIGURATION_JSON === "string" && env.RECOGNITION_CONFIGURATION_JSON.length <= 1024 * 1024 &&
    typeof env.SERVICE_CONFIGURATION_TRUST_JSON === "string" && env.SERVICE_CONFIGURATION_TRUST_JSON.length <= 8192,
    "recognition_configuration_unavailable", 503);
  const rawConfig = env.RECOGNITION_CONFIGURATION_JSON;
  const trust: TrustAnchor = JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON),
    record: SignedRecord<SharedRecognitionConfiguration> = JSON.parse(rawConfig),
    c = trustedRecognitionConfiguration(record, trust), signer = requireDedicatedManagedSigner(bytes32(env.RECOGNITION_SIGNER_PRIVATE_KEY), c.communities[0]!.body.deployment.rpcUrl),
    credentials = { host: text(env.ACRCLOUD_HOST, 256), accessKey: text(env.ACRCLOUD_ACCESS_KEY, 1024), accessSecret: text(env.ACRCLOUD_ACCESS_SECRET, 8192) },
    catalogToken = text(env.ACRCLOUD_CATALOG_TOKEN, 8192);
  insist(signer.address.toLowerCase() === c.profile.signer && credentials.accessKey.length > 0 && credentials.accessSecret.length > 0 && catalogToken.length > 0,
    "recognition_credentials_unavailable", 503);
  validateProviderBinding(c.binding, c.profile, credentials);
  insist(env.DB && typeof env.DB.withSession === "function" && env.ADMISSION_DB && typeof env.ADMISSION_DB.withSession === "function" &&
    env.JOBS && typeof env.JOBS.send === "function" && typeof env.MANAGED_PUBLISHING_CONFIGURATION_JSON === "string" &&
    env.MANAGED_PUBLISHING_CONFIGURATION_JSON.length <= 1024 * 1024, "recognition_installation_inputs_unavailable", 503);
  const publishing: ManagedPublishingConfiguration = managedPublishingConfiguration(JSON.parse(env.MANAGED_PUBLISHING_CONFIGURATION_JSON), trust),
    admissions = new ManagedPublishingJournal(env.ADMISSION_DB, publishing), communities = new Map<string, CanonicalCommunity>(),
    grants = new Map<string, ActiveGrantWindow>();
  const transportFor = typeof transports === "function" ? transports(trust) : undefined;
  const managed = typeof transports === "object" ? transports : undefined;
  if (!managed) insist(!c.collector && !c.collectors, "collector_selection_unexpected", 409);
  // Status may read retained evidence. Every actual question still needs a
  // fresh installation, active grant and attached registration in effect mode.
  const current = (id: string) => (purpose === "effect" ? runtime :
    configuredRecognitionRuntime(env, "effect", managed)).collectorConfiguration(id);
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  for (const signed of c.communities) {
    requireDedicatedManagedSigner(bytes32(env.RECOGNITION_SIGNER_PRIVATE_KEY), signed.body.deployment.rpcUrl);
    const r = authenticatedManagedRegistration(signed, trust), d = r.deployment;
    const selected = publishing.registrations.find(value => value.body.admissionReference === r.admissionReference);
    if (selected) insist(canonical(selected) === canonical(signed), "recognition_admission_changed", 503);
    if (purpose === "effect") insist(selected, "recognition_admission_changed", 503);
    const expectedLearningRecords = managedPrivatePracticeTarget(publishing, r.scope.communityId);
    const admitted = async () => {
      await admissions.registration(r, purpose === "effect");
      insist((await admissions.observation(r, selectionFor(r).selectionDigest)).state === "attached", "recognition_admission_unattached", 503);
      if (purpose === "effect") requireOwnerGrantTime(r.grant);
    };
    const currentConfiguration = async () => {
      insist(env.RECOGNITION_CONFIGURATION_JSON === canonical(record) || canonical(JSON.parse(env.RECOGNITION_CONFIGURATION_JSON ?? "")) === canonical(record),
        "recognition_configuration_changed", 409);
      await admitted();
      const config = await readPinnedManagedCommunity(r, { expectedLearningRecords });
      await admitted();
      insist(canonical(config.policies.recognition) === canonical(c.profile), "recognition_profile_changed", 403);
      return config;
    };
    grants.set(r.scope.communityId, {
      validFrom: r.grant.validFrom,
      expiresAt: r.grant.expiresAt,
      ...(r.grant.earlySupersession
        ? {
            earlySupersedes: {
              validFrom: r.grant.earlySupersession.priorValidFrom,
              expiresAt: r.grant.earlySupersession.priorExpiresAt,
            },
          }
        : {}),
    });
    const client = megaethReadClient(undefined, d.rpcUrl);
    let transport = transportFor?.(r.scope, signer, c.profile);
    if (managed) {
      const collector = c.collector ?? c.collectors?.[r.scope.communityId];
      insist(collector && managed.mailbox, "collector_selection_required", 409);
      const route = recognitionRevisionRoute({ selected: true, registration: signed, trust, collector, expectedLearningRecords });
      const send = (request: Request) => route.fetch(request, managed.mailbox, current);
      routes.set(r.scope.communityId, send);
      transport = async request => {
        request.signal.throwIfAborted();
        const config = await current(r.scope.communityId);
        request.signal.throwIfAborted();
        return route.transport(config, signer, send)(request);
      };
    }
    communities.set(r.scope.communityId, recognitionCommunityClient({ signer, currentConfiguration, transport,
      chain: { client, ownerVerification: { client, currentConfiguration, now: () => Math.floor(Date.now() / 1000),
        maxSafeBlockAgeSeconds: BigInt(d.freshness.maxSafeBlockAgeSeconds) },
        posts: { ...d.posts, deploymentBlock: BigInt(d.posts.deploymentBlock) }, ipfs: communityIpfsTransport(d) } }));
  }
  const runtime = sharedRecognitionRuntime({ db: env.DB, queue: env.JOBS, profile: c.profile, signer, credentials, binding: c.binding,
    catalogToken, communities, grants, quotas: c.quotas, dailySongs: c.dailySongs, journal: c.journal,
    async withdrawal() { throw new Error("recognition_withdrawal_not_supported"); },
  });
  if (!managed) return runtime;
  // The path is only a lookup hint. The installation route checks the signed
  // slot, full URL, challenge, proof and fresh configuration before delivery.
  return { ...runtime, async collect(request: Request) {
    const send = routes.get(new URL(request.url).pathname.split("/")[3]);
    return send ? send(request) : new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  } };
}

export function trustedRecognitionServicePolicy(
  record: SignedRecord<SharedRecognitionServicePolicy>,
  trust: TrustAnchor,
): SharedRecognitionServicePolicy {
  exact(object(record), ["schema", "keyId", "body", "signature"]);
  const p = structuredClone(verifyRecord(record, trust));
  exact(object(p), [
    "schema", "profile", "binding", "journal", "quotas", "publishingOrigin", "publishingJournal",
    ...["dailySongs", "maxCommunities"].filter((key) => Object.hasOwn(p, key)),
  ]);
  exact(object(p.journal), ["epoch", "restoreAnchorSha256"]);
  exact(object(p.publishingJournal), ["epoch", "restoreAnchorSha256"]);
  exact(object(p.quotas), ["service", "community"]);
  insist(p.schema === "pirate.shared-recognition-service-policy/1", "recognition_configuration_unavailable", 503);
  const profile = recognitionProfile(p.profile);
  managedDigest(p.journal.epoch);
  managedDigest(p.journal.restoreAnchorSha256);
  managedDigest(p.publishingJournal.epoch);
  managedDigest(p.publishingJournal.restoreAnchorSha256);
  integer(p.quotas.service, 1, RECOGNITION_QUOTA_MAXIMUM);
  integer(p.quotas.community, 1, p.quotas.service);
  if (p.dailySongs !== undefined) integer(p.dailySongs, 1, 1_000_000);
  if (p.maxCommunities !== undefined) integer(p.maxCommunities, 1, 10_000);
  const originUrl = new URL(p.publishingOrigin);
  insist(originUrl.protocol === "https:" && originUrl.origin === p.publishingOrigin, "recognition_configuration_unavailable", 503);
  insist(canonical(profile) === canonical(p.profile), "recognition_community_configuration_changed", 503);
  return p;
}

/** Explicit provisioning for the signed shared recognition service policy. */
export async function provisionSharedRecognitionPolicy(
  db: D1Database,
  record: SignedRecord<SharedRecognitionServicePolicy>,
  trust: TrustAnchor,
) {
  const p = trustedRecognitionServicePolicy(record, trust);
  await db
    .prepare("INSERT INTO shared_recognition_installation(namespace,profile_sha256,journal_epoch,restore_anchor_sha256) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
    .bind(p.profile.namespace, p.profile.sha256, p.journal.epoch, p.journal.restoreAnchorSha256)
    .run();
  const row = await db
    .withSession("first-primary")
    .prepare("SELECT * FROM shared_recognition_installation WHERE namespace=?")
    .bind(p.profile.namespace)
    .first<{ profile_sha256: string; journal_epoch: string; restore_anchor_sha256: string }>();
  insist(
    row?.profile_sha256 === p.profile.sha256 &&
      row.journal_epoch === p.journal.epoch &&
      row.restore_anchor_sha256 === p.journal.restoreAnchorSha256,
    "recognition_restore_or_installation_unqualified",
    503,
  );
}

export interface DynamicRecognitionOptions {
  /** Optional custom HTTPS transport (e.g. for offline proofs). */
  httpsTransport?: import("./shared-recognition-collector.ts").CollectorTransports;
  /** Optional Mailbox DO binding for communities that carry a signed collector record. */
  mailbox?: DurableObjectNamespace<Mailbox>;
  /** Optional per-community signed collector lookup (returns undefined for ordinary HTTPS sites). */
  collectorFor?: (communityId: Hex) => Promise<CollectorRevisions | undefined>;
  /** Optional ACRCloud / catalog runtime overrides for offline proofs. */
  runtimeOverrides?: Partial<Pick<Parameters<typeof sharedRecognitionRuntime>[0], "providerTransport" | "providerTimer" | "now">>;
}

/** Dynamic DB-backed shared recognition runtime.
 * Keeps one signed service policy in RECOGNITION_SERVICE_POLICY_JSON and reads
 * individually signed ManagedPublishingRegistration records from ADMISSION_DB
 * on request, queue, and scheduled paths. Ordinary HTTPS communities run direct
 * HTTPS collectors with no Mailbox; communities with signed collector records
 * use Mailbox and fail closed if the binding is absent. */
export async function configuredDynamicRecognitionRuntime(
  env: SharedRecognitionEnv,
  purpose: "read" | "effect" = "effect",
  options?: DynamicRecognitionOptions,
): Promise<ReturnType<typeof sharedRecognitionRuntime> & { collect?(request: Request): Promise<Response> }> {
  insist(
    typeof env.RECOGNITION_SERVICE_POLICY_JSON === "string" &&
      env.RECOGNITION_SERVICE_POLICY_JSON.length <= 128 * 1024 &&
      typeof env.SERVICE_CONFIGURATION_TRUST_JSON === "string" &&
      env.SERVICE_CONFIGURATION_TRUST_JSON.length <= 8192,
    "recognition_configuration_unavailable",
    503,
  );
  const trust: TrustAnchor = JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON);
  const policyRecord: SignedRecord<SharedRecognitionServicePolicy> = JSON.parse(env.RECOGNITION_SERVICE_POLICY_JSON);
  const policy = trustedRecognitionServicePolicy(policyRecord, trust);
  const credentials = {
    host: text(env.ACRCLOUD_HOST, 256),
    accessKey: text(env.ACRCLOUD_ACCESS_KEY, 1024),
    accessSecret: text(env.ACRCLOUD_ACCESS_SECRET, 8192),
  };
  const catalogToken = text(env.ACRCLOUD_CATALOG_TOKEN, 8192);
  insist(
    credentials.accessKey.length > 0 && credentials.accessSecret.length > 0 && catalogToken.length > 0,
    "recognition_credentials_unavailable",
    503,
  );
  validateProviderBinding(policy.binding, policy.profile, credentials);
  insist(
    env.DB && typeof env.DB.withSession === "function" &&
      env.ADMISSION_DB && typeof env.ADMISSION_DB.withSession === "function" &&
      env.JOBS && typeof env.JOBS.send === "function",
    "recognition_installation_inputs_unavailable",
    503,
  );

  // Verify the publishing DB installation identity before trusting any row.
  const pubInst = await env.ADMISSION_DB.withSession("first-primary")
    .prepare("SELECT epoch, restore_anchor_sha256 FROM managed_publishing_installation WHERE origin=?")
    .bind(policy.publishingOrigin)
    .first<{ epoch: string; restore_anchor_sha256: string }>();
  insist(
    pubInst?.epoch === policy.publishingJournal.epoch &&
      pubInst.restore_anchor_sha256 === policy.publishingJournal.restoreAnchorSha256,
    "managed_installation_unqualified",
    503,
  );

  // Read verified community registrations directly from ADMISSION_DB.
  const limit = policy.maxCommunities ?? 1000;
  const priority = { active: 0, superseded: 1, revoked: 2 };
  type Row = { admission_reference: string; record_json: string; state: keyof typeof priority };
  type Registration = { signed: SignedRecord<ManagedPublishingRegistration>; r: ManagedPublishingRegistration; state: Row["state"] };
  const selected = new Map<string, Registration>();
  const compare = (a: Registration, b: Registration) => priority[a.state] - priority[b.state] ||
    (a.r.admissionReference < b.r.admissionReference ? -1 : a.r.admissionReference > b.r.admissionReference ? 1 : 0);
  function consider(row: Row) {
    const signed: SignedRecord<ManagedPublishingRegistration> = JSON.parse(row.record_json);
    const r = authenticatedManagedRegistration(signed, trust);
    insist(
      row.admission_reference === r.admissionReference && r.serviceOrigin === policy.publishingOrigin,
      "recognition_admission_changed",
      503,
    );
    const previous = selected.get(r.scope.communityId);
    const candidate = { signed, r, state: row.state };
    if (previous) {
      insist(purpose === "read", "recognition_community_configuration_changed", 503);
      if (compare(previous, candidate) <= 0) return;
    } else {
      insist(selected.size < limit, "recognition_configuration_unavailable", 503);
    }
    selected.set(r.scope.communityId, candidate);
  }

  const session = env.ADMISSION_DB.withSession("first-primary");
  if (purpose === "effect") {
    const rows = await session.prepare(
      "SELECT admission_reference, record_json, state FROM managed_publishing_registrations WHERE state='active' ORDER BY admission_reference LIMIT ?",
    ).bind(limit + 1).all<Row>();
    insist(rows.success && rows.results.length <= limit, "recognition_configuration_unavailable", 503);
    for (const row of rows.results) consider(row);
  } else {
    // Walk backwards so new appends cannot extend this read. Only a page and
    // one verified winner per community are retained. Every duplicate must
    // authenticate before its community ID can be used for selection.
    const pageSize = 64;
    let before: number | undefined;
    for (;;) {
      const query = session.prepare(`SELECT rowid, admission_reference, record_json, state
        FROM managed_publishing_registrations WHERE state IN ('active','superseded','revoked')
        ${before === undefined ? "" : "AND rowid < ?"} ORDER BY rowid DESC LIMIT ?`);
      const rows = await (before === undefined ? query.bind(pageSize) : query.bind(before, pageSize))
        .all<Row & { rowid: number }>();
      insist(rows.success, "recognition_configuration_unavailable", 503);
      for (const row of rows.results) consider(row);
      if (rows.results.length < pageSize) break;
      const last = rows.results[pageSize - 1].rowid;
      insist(Number.isSafeInteger(last) && (before === undefined || last < before), "recognition_configuration_unavailable", 503);
      before = last;
    }
  }
  const registrations = [...selected.values()].sort(compare);

  // Validate signer key against the first community RPC if any exist, or non-local default otherwise.
  const firstRpc = registrations[0]?.r.deployment.rpcUrl ?? "https://carrot.megaeth.com/rpc";
  const signer = requireDedicatedManagedSigner(bytes32(env.RECOGNITION_SIGNER_PRIVATE_KEY), firstRpc);
  insist(signer.address.toLowerCase() === policy.profile.signer, "recognition_credentials_unavailable", 503);
  for (const { r } of registrations) {
    requireDedicatedManagedSigner(bytes32(env.RECOGNITION_SIGNER_PRIVATE_KEY), r.deployment.rpcUrl);
  }

  const transportFor = options?.httpsTransport?.(trust);
  const mailbox = options?.mailbox;
  const communities = new Map<string, CanonicalCommunity>();
  const grants = new Map<string, ActiveGrantWindow>();
  const routes = new Map<string, (request: Request) => Promise<Response>>();

  const current = async (id: string) => {
    const target = purpose === "effect"
      ? runtime
      : await configuredDynamicRecognitionRuntime(env, "effect", options);
    return target.collectorConfiguration(id);
  };

  for (const { signed, r } of registrations) {
    const d = r.deployment;
    const publishingConfig: ManagedPublishingConfiguration = {
      schema: "pirate.managed-publishing-service/1",
      origin: policy.publishingOrigin,
      journal: policy.publishingJournal,
      registrations: [signed],
      disabledAdmissionReferences: [],
    };
    const admissions = new ManagedPublishingJournal(env.ADMISSION_DB, publishingConfig);
    const admitted = async () => {
      await admissions.registration(r, purpose === "effect");
      insist(
        (await admissions.observation(r, selectionFor(r).selectionDigest)).state === "attached",
        "recognition_admission_unattached",
        503,
      );
      if (purpose === "effect") requireOwnerGrantTime(r.grant, options?.runtimeOverrides?.now ? Math.floor(options.runtimeOverrides.now() / 1000) : undefined);
    };
    const currentConfiguration = async () => {
      insist(
        env.RECOGNITION_SERVICE_POLICY_JSON === canonical(policyRecord) ||
          canonical(JSON.parse(env.RECOGNITION_SERVICE_POLICY_JSON!)) === canonical(policyRecord),
        "recognition_configuration_changed",
        409,
      );
      await admitted();
      const config = await readPinnedManagedCommunity(r);
      await admitted();
      insist(canonical(config.policies.recognition) === canonical(policy.profile), "recognition_profile_changed", 403);
      return config;
    };
    grants.set(r.scope.communityId, {
      validFrom: r.grant.validFrom,
      expiresAt: r.grant.expiresAt,
      ...(r.grant.earlySupersession
        ? {
            earlySupersedes: {
              validFrom: r.grant.earlySupersession.priorValidFrom,
              expiresAt: r.grant.earlySupersession.priorExpiresAt,
            },
          }
        : {}),
    });

    const collector = options?.collectorFor ? await options.collectorFor(r.scope.communityId) : undefined;
    let transport = transportFor?.(r.scope, signer, policy.profile);
    if (collector) {
      checkCollectorRecords(collector, r, policy.profile, trust);
      insist(mailbox, "collector_selection_required", 409);
      const route = recognitionRevisionRoute({ selected: true, registration: signed, trust, collector });
      const send = (request: Request) => route.fetch(request, mailbox, current);
      routes.set(r.scope.communityId, send);
      transport = async (request) => {
        request.signal.throwIfAborted();
        const config = await current(r.scope.communityId);
        request.signal.throwIfAborted();
        return route.transport(config, signer, send)(request);
      };
    }
    const client = megaethReadClient(undefined, d.rpcUrl);
    communities.set(
      r.scope.communityId,
      recognitionCommunityClient({
        signer,
        currentConfiguration,
        transport,
        chain: {
          client,
          ownerVerification: {
            client,
            currentConfiguration,
            now: () => (options?.runtimeOverrides?.now ? Math.floor(options.runtimeOverrides.now() / 1000) : Math.floor(Date.now() / 1000)),
            maxSafeBlockAgeSeconds: BigInt(d.freshness.maxSafeBlockAgeSeconds),
          },
          posts: { ...d.posts, deploymentBlock: BigInt(d.posts.deploymentBlock) },
          ipfs: communityIpfsTransport(d),
        },
      }),
    );
  }

  const runtime = sharedRecognitionRuntime({
    db: env.DB,
    queue: env.JOBS,
    profile: policy.profile,
    signer,
    credentials,
    binding: policy.binding,
    catalogToken,
    communities,
    grants,
    quotas: policy.quotas,
    dailySongs: policy.dailySongs,
    journal: policy.journal,
    async withdrawal() {
      throw new Error("recognition_withdrawal_not_supported");
    },
    ...options?.runtimeOverrides,
  });

  if (routes.size === 0) return runtime;
  return {
    ...runtime,
    async collect(request: Request) {
      const send = routes.get(new URL(request.url).pathname.split("/")[3]);
      return send ? send(request) : new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
    },
  };
}
