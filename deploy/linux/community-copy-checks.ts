/** Finds the small files of a copy that are damaged, so that a return, the first
 * start after it or posting would stop at them. Each is read by the function that
 * reads it there. Nothing here refuses a copy. */
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { createWeb2ActivationJournal, web2ActivationProposal, type Web2ActivationSidecar } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { createWeb2Journal, requireSavedWeb2Selection, type PrimaryChoice } from "../../apps/community-wizard/server/web2-journal.ts";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { savedTelegramState } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { bytes32, canonical, exact, hashJson, object as recordObject } from "../../packages/community/common.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { web2PrivatePracticeActivationBody, web2PrivatePracticeActivationBodyFor, type Web2PrivatePracticeActivation } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { recordedLifetime } from "./container-lifetime.ts";
import { preservedCollector, type CompletedWeb2UpgradeReceipt, type UpgradePredecessor } from "./web2-state-preserving-upgrade.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { type Web2NativeOriginal, web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { rewardProfileAncestors } from "../../packages/rewards/rehearsal.ts";
import { rewardAmount, web2RewardProfile } from "../../packages/rewards/validation.ts";
import { APPROVED_INPUTS, NEEDED_TO_POST } from "./community-copy-files.ts";
import { CHANGED, returnedActivation, returnedHost, returnedJournal, returnedPublishing } from "./community-return-files.ts";
import { copiedEnsAdmission, type EnsAdmission } from "./community-return-names.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2HostIssuerPublic } from "./web2-host-issuer.ts";
import type { PrivatePracticeActivationAppliedReceipt } from "./web2-local-installation.ts";
import { web2PrivatePracticeRevisionBinding } from "./web2-private-practice-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { refusedApproval, type AttendedGate } from "./web2-attended-import.ts";
import { certificateFits, requireHostIdentities, requireServerCertificate, requireServiceCredential, type HostIdentities } from "./web2-host-keys.ts";

/** What the site's signed policy and its configuration say, which its files must fit. */
export interface CopiedSite {
  installationId: string; origin: string;
  /** The policy verified by the service reader before the copy started. */
  runtimePolicyDigest?: string;
  /** The enrollment policy that the Wizard starts with. */
  wizardPolicy?: unknown;
  /** Where the key service looks for the owner's approval, and whose signature it asks for. */
  approval?: AttendedGate;
  /** How the signed file of the .eth name is found. */
  ens?: EnsAdmission;
}

const WIZARD = "state/wizard/", ORIGINAL = "web2-wizard-original.json", INITIALIZED = "web2-wizard-initialized.json",
  ACTIVATION = "web2-activation-sidecar.json", SELECTION = "web2-signing-selection.json";
const SIGNING = ["web2-signing-initialized.json", "web2-signing-accepted.json", "web2-signing-sidecar.json"];
export const AUTHORITY = "state/inputs/upstream-ca.crt";
const CERTIFICATE = "state/inputs/server.crt", KEY = "state/inputs/server.key";
const CREDENTIAL = NEEDED_TO_POST[0]!;
export const IDENTITIES = "setup/public/identities.json", ISSUER_PUBLIC = "keys/issuer/issuer-public.json";
const PHONE_KEY = "state/phone/address-ed25519.pkcs8.der";
export const BACKEND = "state/service/service-secrets/backend.json";
const PRACTICE_SIGNED = "state/admission/web2-private-practice-activation.json";
const PRACTICE_APPLIED = "state/plans/web2-private-practice-activation-applied.json";
export const PRACTICE_RESTART = "state/plans/web2-private-practice-activation-restart.json";
const PUBLISHING_SIGNED = "state/admission/web2-publishing-activation.json";
const PUBLISHING_APPLIED = "state/plans/web2-publishing-activation-applied.json";
export const COMPLETED = "state/plans/web2-upgrade-completed.json";
export const PRACTICE_FILES = new Set([WIZARD + ACTIVATION, PRACTICE_SIGNED, PRACTICE_APPLIED, PUBLISHING_SIGNED, PUBLISHING_APPLIED, COMPLETED]);
/** The files that are read together. */
export const TOGETHER = new Set([...PRACTICE_FILES, PRACTICE_RESTART, ...[ORIGINAL, INITIALIZED, SELECTION, ...SIGNING].map(name => WIZARD + name),
  AUTHORITY, CERTIFICATE, KEY, IDENTITIES, PHONE_KEY, APPROVED_INPUTS, ...NEEDED_TO_POST]);

/** The signed file of the .eth name. It holds no key. */
export const ENS_ADMISSION = /^(state\/wizard\/web2-ens-mirror-admission|keys\/ens\/([^/]+\/)?admission)\.json$/;

const json = (body: Buffer) => JSON.parse(body.toString("utf8")) as unknown;
export const reads = (use: () => unknown) => { try { use(); return true; } catch { return false; } };

export interface CopiedInstallation {
  database: string;
  files: ReadonlyMap<string | undefined, Buffer>;
  issuer: Web2HostIssuerPublic | undefined;
  currentDigest?: string;
}

type ActiveUpgrade = Awaited<ReturnType<typeof web2NativeUpgrade>>;
const sha256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function checkContainers(rows: unknown) {
  assert(Array.isArray(rows) && recordedLifetime(rows, rows) === "same");
  const ids = new Set<string>(), keys = new Set<string>();
  for (const row of rows) {
    exact(recordObject(row), ["key", "id", "startedAt"]);
    assert(typeof row.key === "string" && row.key.length && !keys.has(row.key) && sha256(row.id) && !ids.has(row.id));
    ids.add(row.id);
    keys.add(row.key);
  }
}

const predecessorFile = (digest: string) => "state/plans/web2-upgrade-predecessor-" + digest + ".json";

// Select just the immediate predecessor from the completion bytes archived.
// Only the installation check below can establish that the link is valid.
export function copiedPredecessor(completion: Buffer | undefined) {
  if (!completion) return;
  try {
    const digest = recordObject(json(completion)).predecessorDigest;
    if (sha256(digest)) return predecessorFile(digest);
  } catch { /* Report the malformed completion with the installation. */ }
}

type PublishingReceipt = {
  schema: string; planId: string; planDigest: string; activationDigest: string; privatePracticeActivationDigest?: string;
  containers: PrivatePracticeActivationAppliedReceipt["containers"];
};

// Completion is unsigned. Only compare its pin after checking the copied
// signed policy and the exact original and successor verified in the snapshot.
async function completedPractice(row: CompletedWeb2UpgradeReceipt, active: ActiveUpgrade | undefined,
  bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>, files: CopiedInstallation["files"],
  applied?: PrivatePracticeActivationAppliedReceipt, published?: PublishingReceipt) {
  assert(active);
  const { original, originalDigest, upgrade, upgradeDigest } = active;
  const plan = upgrade.record.body;
  const optional = ["serviceConfigurationFile", "serviceSpeechDigest", "schemaMigrationMode", "appendProfileId",
    "appendedMigrations", "backupManifestPath", "backupManifestSha256", "predecessorDigest", "predecessorBaseline", "activationPin"];
  exact(recordObject(row), ["schema", "installationId", "durableScope", "originalDigest", "originalPlanDigest", "upgradeDigest",
    "previousGeneration", "generation", "previousReleaseSha256", "releaseSha256", "targetDigest", "priorPolicyDigest",
    "successorPolicyDigest", "successorBootstrapDigest", "controllerApprovalDigest", ...optional.filter(key => Object.hasOwn(row, key))]);
  assert(row.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
    row.installationId === plan.installationId && row.durableScope === original.durableScope &&
    row.originalDigest === originalDigest && row.originalPlanDigest === canonicalDigest(original.record.body) &&
    row.previousGeneration === upgrade.previousGeneration && row.previousReleaseSha256 === upgrade.previousReleaseSha256 &&
    row.generation === plan.generation && row.generation === bindingPolicy.body.generation &&
    row.releaseSha256 === upgrade.releaseSha256 && row.upgradeDigest === upgradeDigest &&
    row.targetDigest === plan.targetDigest && row.successorPolicyDigest === canonicalDigest(bindingPolicy) &&
    sha256(row.priorPolicyDigest) && sha256(row.controllerApprovalDigest) && sha256(row.successorBootstrapDigest));
  // Match verifyCompletedPredecessor using only the copied snapshot and files.
  if (upgrade.previousGeneration === original.record.body.generation) {
    assert(row.predecessorDigest === undefined);
  } else {
    assert(sha256(row.predecessorDigest));
    const saved = json(files.get(predecessorFile(row.predecessorDigest))!) as UpgradePredecessor;
    assert(canonicalDigest(saved) === row.predecessorDigest && saved.successorPolicyDigest === row.successorPolicyDigest &&
      saved.receipt.successorPolicyDigest === row.priorPolicyDigest);
    const prior = await web2NativeUpgrade(nativeCanonical(saved.upgrade), nativeCanonical(original));
    assert(prior.upgradeDigest === saved.receipt.upgradeDigest && prior.upgradeDigest === upgrade.previousUpgradeDigest &&
      prior.upgrade.record.body.generation === upgrade.previousGeneration &&
      nativeDigest(prior.upgrade.record.body) === upgrade.previousPlanDigest &&
      prior.upgrade.releaseSha256 === upgrade.previousReleaseSha256);
  }

  const pin = row.activationPin;
  if (pin === undefined) return;
  const paired = pin.privatePracticeActivationDigest;
  exact(recordObject(pin), ["publishingActivationDigest", "priorPublishingReceiptSha256", "priorContainers", "successorContainers",
    ...(paired === undefined ? [] : ["privatePracticeActivationDigest", "priorPrivatePracticeReceiptSha256", "restartElapsedMs"])]);
  assert(sha256(pin.publishingActivationDigest) && sha256(pin.priorPublishingReceiptSha256));
  checkContainers(pin.priorContainers);
  checkContainers(pin.successorContainers);
  // Recovery rewrites the publishing receipt even when practice was dormant.
  // A rotation can attest a later start and pick up a new practice link.
  const successor = pin.successorContainers;
  if (published) {
    if (published.activationDigest === pin.publishingActivationDigest) {
      assert(published.privatePracticeActivationDigest === paired && canonical(published.containers) === canonical(successor));
    } else {
      assert(recordedLifetime(successor, published.containers) !== null);
      if (paired !== undefined) assert(published.privatePracticeActivationDigest === paired);
    }
  }
  if (paired === undefined) {
    // Practice can start later on these same containers, even if its receipt
    // is now the only surviving record of their IDs.
    if (applied) assert(recordedLifetime(successor, applied.containers) !== null);
    return;
  }
  assert(sha256(paired) && sha256(pin.priorPrivatePracticeReceiptSha256) &&
    typeof pin.restartElapsedMs === "number" && Number.isSafeInteger(pin.restartElapsedMs) && pin.restartElapsedMs >= 0);
  if (applied) assert(applied.publishingActivationDigest === pin.publishingActivationDigest &&
    applied.restartElapsedMs === pin.restartElapsedMs && canonical(applied.containers) === canonical(successor));
  return { digest: paired, restartElapsedMs: pin.restartElapsedMs };
}

// Renewal compares the persisted line, including its final newline.
const savedLine = (bytes: Buffer, value: unknown) => bytes.equals(Buffer.from(canonical(value) + "\n"));

/** A return keeps the Wizard approval, while the host signs again for the new
 * plan. A restart can leave just the signed record or the paired publishing
 * receipt. A template, a restart intent or publishing alone proves no activation. */
async function practiceProblems(original: Web2NativeOriginal, active: ActiveUpgrade | undefined,
  bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>, { files, database }: CopiedInstallation) {
  const problems: { object: string; reason: string }[] = [];
  const plan = original.record.body;
  let signed: Web2PrivatePracticeActivation | undefined, applied: PrivatePracticeActivationAppliedReceipt | undefined;
  const template = bindingPolicy.body.privatePracticeTemplate, admission = files.get(PRACTICE_SIGNED);
  const object = WIZARD + ACTIVATION, saved = files.get(object);
  let sidecar: Web2ActivationSidecar | undefined;
  if (saved) {
    try { sidecar = json(saved) as Web2ActivationSidecar; }
    catch { /* Report the unreadable approval with the proposal check below. */ }
  }
  // The Wizard may still be confirming or about to record a finished restart.
  // A lone receipt can also be all that survives for a return.
  const pending = sidecar?.live === false && sidecar.activationPending === true;
  const bothReceipts = files.has(PRACTICE_APPLIED) && files.has(PUBLISHING_APPLIED);
  const settled = bothReceipts && !pending;
  const checkReceipt = (row: { planId: string; planDigest: string; activationDigest: string; containers: unknown }) => {
    assert(row.planId === plan.planId && row.planDigest === canonicalDigest(plan) && sha256(row.activationDigest));
    checkContainers(row.containers);
  };
  // The restart pins both signed inputs before either receipt exists.
  // Removing it does not release the pair while the Wizard is confirming.
  const restart = files.get(PRACTICE_RESTART), publishingBytes = files.get(PUBLISHING_APPLIED);
  const activation = files.get(PUBLISHING_SIGNED);
  let intent: Record<string, unknown> | undefined;
  if (restart) {
    try {
      assert(restart.length <= 2 ** 20);
      intent = recordObject(json(restart));
    } catch {
      problems.push({ object: PRACTICE_RESTART, reason: "the practice restart intent is unreadable" });
    }
  }
  const pairedRestart = restart !== undefined &&
    (intent?.publishingActivationDigest !== undefined || !!activation?.length || publishingBytes !== undefined);
  // Retry keeps the practice envelope and publishing receipt byte for byte.
  // It can rewrite the practice receipt and finish the Wizard.
  const requireAdmissions = bothReceipts || pairedRestart;
  // Setup can reserve a zero-byte slot before the first activation.
  if (requireAdmissions || admission?.length) {
    try {
      assert(template && admission?.length && admission.length <= 2 ** 20);
      const record = json(admission) as SignedRecord<unknown>;
      if (requireAdmissions) {
        exact(recordObject(record), ["schema", "keyId", "body", "signature"]);
        assert(savedLine(admission, record));
      }
      signed = web2PrivatePracticeActivationBody(verifyRecord(record, original.trust), plan, template);
    } catch {
      problems.push({ object: PRACTICE_SIGNED, reason: "the signed practice activation cannot be verified for this installation" });
    }
  }
  if (files.has(PRACTICE_APPLIED)) {
    try {
      const bytes = files.get(PRACTICE_APPLIED)!;
      const row = json(bytes) as PrivatePracticeActivationAppliedReceipt;
      if (settled) assert(savedLine(bytes, row));
      checkReceipt(row);
      exact(recordObject(row), ["schema", "planId", "planDigest", "activationDigest", "configurationRevision",
        "activationTransactionHash", "learningRecords", "restartElapsedMs", "containers",
        ...(row.danceVerdicts === undefined ? [] : ["danceVerdicts", "danceOwnerContextExpiresAtSeconds"]),
        ...(row.publishingActivationDigest === undefined ? [] : ["publishingActivationDigest"])]);
      assert(row.schema === "pirate.web2-private-practice-activation-applied/1" && row.configurationRevision === 2 &&
        (row.publishingActivationDigest === undefined || sha256(row.publishingActivationDigest)) &&
        Number.isSafeInteger(row.restartElapsedMs) && row.restartElapsedMs >= 0);
      bytes32(row.activationTransactionHash);
      address(row.learningRecords);
      if (row.danceVerdicts !== undefined) {
        address(row.danceVerdicts);
        assert(Number.isSafeInteger(row.danceOwnerContextExpiresAtSeconds));
      } else assert(row.danceOwnerContextExpiresAtSeconds === undefined);
      if (signed) assert(row.activationDigest === canonicalDigest(signed) &&
        row.activationTransactionHash === signed.activationTransactionHash && row.learningRecords === signed.learningRecords &&
        row.danceVerdicts === signed.danceVerdicts && row.danceOwnerContextExpiresAtSeconds === signed.danceOwnerContextExpiresAtSeconds);
      applied = row;
    } catch {
      problems.push({ object: PRACTICE_APPLIED, reason: "the practice receipt is unreadable or disagrees with the installation or signed activation" });
    }
  }
  let digest = signed ? canonicalDigest(signed) : applied?.activationDigest;
  // Publishing is written first. Its own signed digest must match even
  // before practice has a receipt. The signed publishing reader parses JSON.
  let publishingDigest: string | undefined;
  let publishing: ReturnType<typeof web2PublishingActivationBody> | undefined;
  const policy = bindingPolicy.body;
  const selected = policy.ingress?.tls?.kind === "hns-primary" && catalogOwner(plan.draft.configuration.policies.admission);
  if (selected || requireAdmissions || activation?.length) {
    try {
      assert(activation?.length && activation.length <= 2 ** 20);
      const record = json(activation) as SignedRecord<unknown>;
      publishing = web2PublishingActivationBody(verifyRecord(record, original.trust), plan);
      publishingDigest = canonicalDigest(publishing);
    } catch {
      problems.push({ object: PUBLISHING_SIGNED, reason: "the signed publishing activation cannot be verified for this installation" });
    }
  }
  if (selected) {
    try {
      const { managedInputsTrust } = json(files.get(BACKEND)!) as { managedInputsTrust: TrustAnchor };
      const installed = authenticateInstalledWeb2ManagedServiceInputs(
        JSON.parse(files.get(APPROVED_INPUTS)!.toString("utf8")), managedInputsTrust, policy.installationId);
      const practice = policy.privatePractice ?? template;
      const check = preservedCollector(plan.draft.configuration, policy, installed, publishing,
        practice ? web2PrivatePracticeRevisionBinding(practice).learningContract : undefined);
      for (const evidence of [plan.enrollment, active?.upgrade.record.body.enrollment])
        if (evidence?.schema === "pirate.linux-web2-enrollment-evidence/1") check?.(evidence);
    } catch {
      problems.push({ object: APPROVED_INPUTS, reason: "the installed collector cannot be verified against the copied publishing activation and registration" });
    }
  }
  let published: PublishingReceipt | undefined;
  if (publishingBytes) {
    try {
      const row = recordObject(json(publishingBytes)) as PublishingReceipt;
      checkReceipt(row);
      const paired = row.privatePracticeActivationDigest;
      // A publishing-only upgrade also compares the rendered receipt.
      if (requireAdmissions || (publishingDigest && !admission?.length && !files.has(PRACTICE_APPLIED) && paired === undefined))
        assert(savedLine(publishingBytes, row));
      exact(recordObject(row), ["schema", "planId", "planDigest", "activationDigest", "containers",
        ...(paired === undefined ? [] : ["privatePracticeActivationDigest"])]);
      assert(row.schema === "pirate.web2-publishing-activation-applied/1");
      if (publishingDigest !== undefined) assert(row.activationDigest === publishingDigest);
      if (paired !== undefined) {
        assert(sha256(paired) && (digest === undefined || digest === paired));
        digest = paired;
      }
      published = row;
      if (applied) {
        // A copy cannot tell which process is current. Check the historical
        // branch of readPracticeEvidence for the next ordinary restart.
        const order = recordedLifetime(row.containers, applied.containers);
        const reverse = recordedLifetime(applied.containers, row.containers);
        if (order === null && reverse === null) {
          problems.push({ object: PUBLISHING_APPLIED,
            reason: "the container identities or start times do not establish a restart order with practice" });
        } else {
          if (order !== "earlier" && paired !== applied.activationDigest)
            problems.push({ object: PUBLISHING_APPLIED,
              reason: "the publishing receipt needs the practice digest to verify both activations after restart" });
          if (reverse !== "earlier" && applied.publishingActivationDigest !== row.activationDigest)
            problems.push({ object: PRACTICE_APPLIED,
              reason: "the practice receipt needs the publishing digest to verify both activations after restart" });
        }
      }
    } catch {
      problems.push({ object: PUBLISHING_APPLIED, reason: "the publishing receipt is unreadable or disagrees with the installation or activation" });
    }
  }
  if (pairedRestart && intent) {
    try {
      const before = intent.containers;
      assert(intent.schema === "pirate.web2-private-practice-activation-restart/1" &&
        intent.planId === plan.planId && intent.planDigest === canonicalDigest(plan) &&
        sha256(intent.activationDigest) && sha256(intent.publishingActivationDigest) &&
        (digest === undefined || intent.activationDigest === digest) &&
        (publishingDigest === undefined || intent.publishingActivationDigest === publishingDigest));
      assert(Array.isArray(before) && before.length && before.every(prior =>
        typeof prior?.key === "string" && typeof prior.id === "string" &&
        typeof prior.running === "boolean" && typeof prior.startedAt === "string"));
      if (published) {
        assert(intent.publishingActivationDigest === published.activationDigest &&
          before.length === published.containers.length);
        // Resume matches by key and ID. An older publishing-only receipt
        // can survive the restart. A first write follows every prior start.
        let advanced = true;
        for (const row of published.containers) {
          const prior = before.find(item => item.key === row.key);
          assert(prior && prior.id === row.id);
          if (prior.startedAt !== "" && recordedLifetime([prior], [row]) !== "earlier") advanced = false;
        }
        if (!applied && signed && publishingDigest && advanced &&
            published.privatePracticeActivationDigest !== intent.activationDigest)
          problems.push({ object: PUBLISHING_APPLIED,
            reason: "the first publishing receipt after restart needs the practice digest" });
      }
    } catch {
      problems.push({ object: PRACTICE_RESTART, reason: "the practice restart intent disagrees with the installation or activations" });
    }
  }
  let pinnedRestart: number | undefined;
  if (files.has(COMPLETED)) {
    try {
      const pinned = await completedPractice(json(files.get(COMPLETED)!) as CompletedWeb2UpgradeReceipt,
        active, bindingPolicy, files, applied, published);
      if (pinned !== undefined) {
        assert(digest === undefined || digest === pinned.digest);
        digest = pinned.digest;
        pinnedRestart = pinned.restartElapsedMs;
      }
    } catch {
      problems.push({ object: COMPLETED, reason: "the completed upgrade cannot be checked against this installation and practice activation" });
    }
  }
  // The original survives upgrades. A return can also start with revision
  // two, before the new host signs again. Neither case requires a receipt.
  const configurations = new Set<string>();
  if (template) for (const evidence of [plan.enrollment, active?.upgrade.record.body.enrollment]) {
    if (evidence?.schema !== "pirate.linux-web2-enrollment-evidence/1") continue;
    if (evidence.configurationRevision === 2 && sha256(evidence.configurationSha256))
      configurations.add("0x" + evidence.configurationSha256);
    else if (evidence.configurationRevision !== 1 || !sha256(evidence.configurationSha256))
      problems.push({ object: database, reason: "the signed enrollment cannot establish the practice configuration" });
  }
  if (!saved) {
    if (digest || configurations.size)
      problems.push({ object, reason: "the Wizard approval for the existing practice activation is missing from the copy" });
    return problems;
  }
  if (!digest && !template) return problems;

  try {
    // A restart can write its receipt before the Wizard records it as live.
    // A completed pair also pins the elapsed time across publishing rotations.
    assert(template?.dance);
    const { source } = template.dance, { communityId, directory } = plan.draft.configuration;
    const { learningContract: learningRecords, configurationRevision } = web2PrivatePracticeRevisionBinding(template);
    const danceVerdicts = address(source.domain.verifier.toLowerCase());
    assert((configurationRevision === undefined || configurationRevision === 2) &&
      source.domain.communityId.toLowerCase() === communityId && source.pin.directory.toLowerCase() === directory &&
      source.pin.learningRecords.toLowerCase() === learningRecords);
    assert(sidecar);
    const { transactionHash, confirmedOnChain, activationPending, live, restartElapsedMs } = sidecar;
    const { sidecar: expected } = await web2ActivationProposal(plan.draft,
      { communityId, directoryAddress: directory, learningRecords, danceVerdicts }, sidecar.validFromSeconds);
    if (settled) {
      assert(savedLine(saved, { ...expected, transactionHash: signed?.activationTransactionHash ?? transactionHash,
        confirmedOnChain: true, live: true, restartElapsedMs }));
    } else {
      assert(canonical(sidecar) === canonical({ ...expected, transactionHash, confirmedOnChain, activationPending, live, restartElapsedMs }));
    }
    if (pinnedRestart !== undefined) assert(restartElapsedMs === pinnedRestart);
    if (live && applied) assert(restartElapsedMs === applied.restartElapsedMs);
    for (const hash of configurations) assert(sidecar.configurationSha256 === hash);

    // A pending proposal can lack a reported transaction. A host activation
    // digest, even one carried only by publishing, binds the exact transaction.
    if (digest) {
      const body = web2PrivatePracticeActivationBodyFor({
        plan, privatePractice: template, activationTransactionHash: bytes32(transactionHash),
        configurationRevision: sidecar.configurationRevision, configurationUri: sidecar.configurationUri,
        configurationSha256: sidecar.configurationSha256, danceOwnerContextExpiresAtSeconds: sidecar.expiresAtSeconds,
      });
      assert(canonicalDigest(body) === digest);
      if (applied) assert(applied.activationTransactionHash === body.activationTransactionHash &&
        applied.learningRecords === body.learningRecords && applied.danceVerdicts === body.danceVerdicts &&
        applied.danceOwnerContextExpiresAtSeconds === body.danceOwnerContextExpiresAtSeconds);
    }
  } catch {
    problems.push({ object, reason: "the Wizard approval is unreadable or does not match the existing practice activation" });
  }
  return problems;
}

/** Compare the signed installation with the bytes sent to the archive. Setup's
 * identities may have changed since the first read used to check the keys. */
export async function installationProblems(db: DatabaseSync, original: Web2NativeOriginal,
  copy: CopiedInstallation, active?: ActiveUpgrade) {
  const { database, files, issuer, currentDigest } = copy;
  const problems: { object: string; reason: string }[] = [];
  let identities: HostIdentities | undefined;
  try { identities = json(files.get(IDENTITIES)!) as HostIdentities; } catch { /* Missing scope below. */ }
  if (identities?.durableScope !== original.durableScope)
    problems.push({ object: IDENTITIES, reason: "the copied durable scope is missing or differs from the signed installation" });

  if (!issuer) return problems; // The writer already reports the unreadable issuer.
  if (issuer.issuerDigest !== canonicalPublicKeyIdentity(original.trust)) {
    problems.push({ object: ISSUER_PUBLIC, reason: "the issuer differs from the signed installation" });
    return problems;
  }

  let policy: Web2RuntimeBindingPolicy, bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  try {
    bindingPolicy = (json(files.get(BACKEND)!) as { bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> }).bindingPolicy;
    policy = verifyRecord(bindingPolicy, issuer.trust);
    assert(policy.installationId === original.record.body.installationId);
    assert(!policy.privatePractice || !policy.privatePracticeTemplate);
    if (currentDigest !== undefined) assert(canonicalDigest(policy) === currentDigest);
  } catch {
    problems.push({ object: BACKEND, reason: "the current runtime policy is missing or cannot be verified with the copied issuer" });
    return problems;
  }

  problems.push(...await practiceProblems(original, active, bindingPolicy, copy));

  // Compare only the copied bytes with the public identity in the verified policy.
  const ingress = policy.ingress;
  if (ingress?.tls?.kind === "hns-primary" && "phone" in ingress && !reads(() => {
    const body = files.get(PHONE_KEY);
    assert(body && body.length <= 128);
    const key = createPrivateKey({ key: body, format: "der", type: "pkcs8" });
    assert(key.asymmetricKeyType === "ed25519");
    const phone = ingress.phone as { publicKey: string };
    assert(createPublicKey(key).export({ format: "jwk" }).x === phone.publicKey);
  })) problems.push({ object: PHONE_KEY, reason: "the copied phone key is missing or differs from the configured phone identity" });

  const rewards = (policy.privatePractice ?? policy.privatePracticeTemplate)?.rewards;
  if (rewards === undefined) return problems;
  let profile: ReturnType<typeof web2RewardProfile>;
  try { profile = web2RewardProfile(JSON.stringify(rewards.profile)); } catch {
    problems.push({ object: BACKEND, reason: "the signed rewards program ID or profile is missing or invalid" });
    return problems;
  }
  if (identities?.rewardsProgramId !== profile.programId)
    problems.push({ object: IDENTITIES, reason: "the copied rewards program ID differs from the signed runtime policy" });
  // RewardStore.init creates the only row on first use and retains its hash across rollovers.
  try {
    const [row, extra] = db.prepare("SELECT program_id, profile_hash FROM reward_programs LIMIT 2").all();
    if (!row) return problems;
    assert(!extra && row.program_id === profile.programId);
    assert([profile, ...rewardProfileAncestors(profile)].some(candidate => hashJson(candidate) === row.profile_hash));
  } catch {
    problems.push({ object: database, reason: "the rewards program ID or profile is unreadable or differs from the signed runtime policy" });
    return problems;
  }
  // Initialization can recreate an empty inventory. Check the snapshot before
  // that happens. Quicknet records funding_high at deposit and audit_high only at audit.
  try {
    if (!db.prepare("SELECT 1 FROM reward_funding WHERE program_id=? LIMIT 1").get(profile.programId)) return problems;
    const inventory = db.prepare("SELECT * FROM reward_inventory WHERE program_id=?").get(profile.programId);
    assert(inventory);
    if (profile.mode === "quicknet-6343" && !reads(() => rewardAmount(inventory.funding_high)))
      problems.push({ object: database, reason: "the Quicknet rewards program funding height is missing or invalid" });
  } catch {
    problems.push({ object: database, reason: "the rewards program funding or inventory is missing or unreadable" });
  }
  return problems;
}

export const authorityWhole = (body: Buffer, { upstreamCaSha256 }: HostIdentities) => createHash("sha256").update(body).digest("hex") === upstreamCaSha256;

/** Each by itself, and how a return, setup or the first start reads it. */
export const READ_ALONE: [name: RegExp, read: (body: Buffer) => unknown][] = [
  [/^state\/wizard\/web2-signing-sidecar\.json$/, body => returnedPublishing(body.toString("utf8"))],
  [/^state\/wizard\/web2-activation-sidecar\.json$/, body => returnedActivation(body.toString("utf8"))],
  [/^state\/wizard\/ens-mirror\/web2-ens-mirror-original\.json$/, body => savedEnsMirror(json(body))],
  [/^state\/wizard\/telegram-bot\/state\.json$/, body => savedTelegramState(body.toString("utf8"))],
  [/^setup\/public\/host-[a-f0-9]{16}\/provision\.json$/, body => returnedHost(body.toString("utf8"))],
  [/^keys\/roles\/service-auth\.txt$/, body => requireServiceCredential(body)],
];

/** Lays files in a private folder and lets the site's own reader open it there. A full disk or a
 * passing error looks like a refusal to some readers, so a refusal counts only twice, and only
 * while the folder can be written and read. Undefined if nothing can be said. */
async function opens<T>(work: string, files: [name: string, body: string | Buffer][], open: (directory: string) => Promise<T>) {
  for (let refused = 0, attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) await pause(250);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(work, "read-"));
      for (const [name, body] of files) {
        await mkdir(dirname(join(directory, name)), { recursive: true, mode: 0o700 });
        await writeFile(join(directory, name), body, { mode: 0o600, flag: "wx" });
      }
      const answer = await open(directory).then(value => ({ value }), () => undefined);
      if (answer) return answer;
      await writeFile(join(directory, "probe"), "probe", { mode: 0o600 });
      for (const [name] of files) await readFile(join(directory, name));
      if (++refused === 2) return { refused: true as const };
    } catch { /* Tried again. */ } finally {
      // The copy removes its whole work folder in the end.
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  return undefined;
}

/** The damaged ones among the files that are read together, and those that could not be
 * checked. `files` holds their bytes as they went into the copy. `work` is a private folder of this copy: the
 * Wizard's own readers take a folder, so its records are laid there. No key is. */
export async function damagedTogether(files: ReadonlyMap<string | undefined, Buffer>, work: string,
  identities: HostIdentities | undefined, site: CopiedSite | undefined, renewed: boolean, primaryChoice?: PrimaryChoice) {
  const damaged = new Set<string>(), unchecked = new Set<string>();
  /** The signed file of the .eth name, if a return would not find it whole. */
  let nameless: string | undefined;
  const certificate = files.get(CERTIFICATE), key = files.get(KEY), authority = files.get(AUTHORITY);
  // A damaged authority is named above, and says nothing about the certificate.
  if (certificate && authority && identities && authorityWhole(authority, identities) && !reads(() => requireServerCertificate(certificate, authority, identities.hostname))) damaged.add(CERTIFICATE);
  else if (certificate && key && !certificateFits(key, certificate)) damaged.add(KEY);
  if (site && (!identities || !reads(() => requireHostIdentities(identities, new URL(site.origin).hostname)))) damaged.add(IDENTITIES);

  /** As the first start finds them: the return has changed some. */
  async function starts(names: string[], open: (directory: string) => Promise<unknown>) {
    const laid: [string, string | Buffer][] = [];
    for (const name of names) {
      const body = files.get(WIZARD + name), change = CHANGED["wizard/" + name];
      try { if (body) laid.push([name, change ? JSON.stringify(change(body.toString("utf8"))) : body]); } catch { return false; }
    }
    const answer = await opens(work, laid, open);
    if (!answer) unchecked.add(WIZARD + names.at(-1)!);
    return !answer || !("refused" in answer);
  }
  const there = (name: string) => files.has(WIZARD + name);
  const original = files.get(WIZARD + ORIGINAL);
  let hosted = false;
  if (original && !reads(() => {
    const journal = returnedJournal(original.toString("utf8"));
    requireSavedWeb2Selection(journal, primaryChoice);
    hosted = Boolean(journal.hostedOrigin);
  })) damaged.add(WIZARD + ORIGINAL);
  // Hosted addresses need the issuer's keys for the full read, but still have to fit the host mode.
  else if (site?.wizardPolicy !== undefined && original && !hosted) {
    const open = async (directory: string) => createWeb2Journal(directory, parsePolicyDocument(site.wizardPolicy),
      site.installationId, () => Math.floor(Date.now() / 1000));
    if (!await starts([ORIGINAL], open)) damaged.add(WIZARD + ORIGINAL);
    else if (there(INITIALIZED) && !await starts([ORIGINAL, INITIALIZED], open)) damaged.add(WIZARD + INITIALIZED);
  }
  if (there(ACTIVATION) && !await starts([ACTIVATION], createWeb2ActivationJournal)) damaged.add(WIZARD + ACTIVATION);
  // Each of the others must fit the owner's choice, and none is read without it.
  const signing = SIGNING.filter(there);
  if (there(SELECTION) || signing.length) {
    if (!there(SELECTION) || !await starts([SELECTION], createWeb2SigningJournal)) damaged.add(WIZARD + SELECTION);
    else {
      const unfit: string[] = [];
      for (const name of signing) if (!await starts([SELECTION, name], createWeb2SigningJournal)) unfit.push(name);
      // Two that repeat the whole choice do not both differ from it by chance.
      for (const name of unfit.length > 1 ? [SELECTION] : unfit) damaged.add(WIZARD + name);
    }
  }

  // A renewal gives these another form, and such a site cannot come back yet.
  const [credential, request, proof] = NEEDED_TO_POST.map(name => files.get(name)), record = files.get(APPROVED_INPUTS);
  if (site?.approval && !renewed && credential && request && proof && record) {
    const names = { credential: CREDENTIAL, request: NEEDED_TO_POST[1]!, proof: NEEDED_TO_POST[2]!, record: APPROVED_INPUTS };
    // verifyAttendedRole reads the proof with readPrivateJSON's default bound.
    if (proof.length > 2 ** 20) damaged.add(names.proof);
    for (const part of refusedApproval(site.approval, site.installationId, { credential, request, proof, record })) damaged.add(names[part]);
  } else if (site?.approval && !renewed && credential && record && !request && !proof) {
    // Manual delivery binds its credential directly to the installed registration.
    try {
      const { r } = authenticateInstalledWeb2ManagedServiceInputs(JSON.parse(record.toString()), site.approval.inputsTrust, site.installationId);
      if (r.credential.sha256 !== "0x" + createHash("sha256").update(credential).digest("hex")) damaged.add(CREDENTIAL);
    } catch { damaged.add(APPROVED_INPUTS); }
  }

  // The .eth name itself is in another file, but the label of its key is only in the signed one.
  if (site?.ens) {
    const { ens } = site, own = [...files].filter((row): row is [string, Buffer] => ENS_ADMISSION.test(row[0] ?? ""));
    const answer = await opens(work, own, directory => copiedEnsAdmission(directory, ens));
    const page = ens.configured?.match(/\/ens\/([^/]+\/)?admission\.json$/)?.[0];
    const file = page ? "keys" + page : ens.configured?.endsWith("/wizard/web2-ens-mirror-admission.json") === false ? ens.configured
      : WIZARD + "web2-ens-mirror-admission.json";
    if (!answer) unchecked.add(file);
    else if ("refused" in answer || answer.value && !answer.value.ensConfig) nameless = file;
  }
  return { damaged, unchecked, nameless };
}
