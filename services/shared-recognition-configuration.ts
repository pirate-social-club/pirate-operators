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
  communities: SignedRecord<ManagedPublishingRegistration>[];
}
export interface SharedRecognitionEnv {
  DB: D1Database;
  ADMISSION_DB: D1Database;
  MANAGED_PUBLISHING_CONFIGURATION_JSON: string;
  JOBS: Queue<RecognitionWake>;
  RECOGNITION_CONFIGURATION_JSON: string;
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
    ...["dailySongs", "collector"].filter(key => Object.hasOwn(c, key))]);
  if (!Object.hasOwn(c, "collector")) return;
  const slots = c.collector;
  insist(slots && Array.isArray(c.communities) && c.communities.length === 1, "collector_selection_required", 409);
  exact(object(slots), Object.hasOwn(slots, "practice") ? ["original", "practice"] : ["original"]);
  const { scope, configurationSha256, registrationOriginal } = c.communities[0]!.body;
  insist(canonical(parsePlan(registrationOriginal.plan).config.policies.recognition) === canonical(c.profile),
    "recognition_profile_changed", 403);
  for (const [slot, record] of Object.entries(slots)) {
    exact(object(record), ["schema", "keyId", "body", "signature"]);
    const body = verifyRecord<CollectorSelection>(record, trust);
    const digest = managedDigest(body.configurationSha256);
    insist((slot === "original") === (digest === configurationSha256) && canonical(body) === canonical({
      schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
      configurationSha256: digest, publisher: scope.publisher, siteOrigin: scope.origin,
      serviceOrigin: c.profile.origin, signer: c.profile.signer,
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
  const trust: TrustAnchor = JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON),
    record: SignedRecord<SharedRecognitionConfiguration> = JSON.parse(env.RECOGNITION_CONFIGURATION_JSON),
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
  if (!managed) insist(!c.collector, "collector_selection_unexpected", 409);
  // Status may read retained evidence. Every actual question still needs a
  // fresh installation, active grant and attached registration in effect mode.
  const current = (id: string) => (purpose === "effect" ? runtime :
    configuredRecognitionRuntime(env, "effect", managed)).collectorConfiguration(id);
  let collect: ((request: Request) => Promise<Response>) | undefined;
  for (const signed of c.communities) {
    requireDedicatedManagedSigner(bytes32(env.RECOGNITION_SIGNER_PRIVATE_KEY), signed.body.deployment.rpcUrl);
    const r = authenticatedManagedRegistration(signed, trust), d = r.deployment;
    const selected = publishing.registrations.find(value => value.body.admissionReference === r.admissionReference);
    if (selected) insist(canonical(selected) === canonical(signed), "recognition_admission_changed", 503);
    if (purpose === "effect") insist(selected, "recognition_admission_changed", 503);
    const admitted = async () => {
      await admissions.registration(r, purpose === "effect");
      insist((await admissions.observation(r, selectionFor(r).selectionDigest)).state === "attached", "recognition_admission_unattached", 503);
      if (purpose === "effect") requireOwnerGrantTime(r.grant);
    };
    const currentConfiguration = async () => {
      insist(env.RECOGNITION_CONFIGURATION_JSON === canonical(record) || canonical(JSON.parse(env.RECOGNITION_CONFIGURATION_JSON)) === canonical(record),
        "recognition_configuration_changed", 409);
      await admitted();
      const config = await readPinnedManagedCommunity(r, {
        expectedLearningRecords: managedPrivatePracticeTarget(publishing, r.scope.communityId),
      });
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
      insist(c.collector && managed.mailbox, "collector_selection_required", 409);
      const route = recognitionRevisionRoute({ selected: true, registration: signed, trust, collector: c.collector,
        expectedLearningRecords: managedPrivatePracticeTarget(publishing, r.scope.communityId) });
      const send = (request: Request) => route.fetch(request, managed.mailbox, current);
      collect = send;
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
  return collect ? { ...runtime, collect } : runtime;
}
