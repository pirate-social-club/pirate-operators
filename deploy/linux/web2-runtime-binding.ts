import type { Hex } from "viem";
import { bytes32, canonical, hashJson, insist } from "../../packages/community/common.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { returnPermitted } from "./community-return-plan.ts";
import { checkSavedWeb2RecoverySelection, requiresWeb2RecoveryOriginal } from "./web2-recovery-journal.ts";
import { authenticateReselection, checkWeb2CutoverHost } from "./web2-installation-reselection.ts";
import type { LinuxWeb2PlanSummary, LinuxWeb2Reselection } from "../../packages/community-setup/linux-web2-profile.ts";
import type { Web2InstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { ownerOnly } from "../../packages/community/owner-policy.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import { publishingAttachment } from "./web2-publishing-attachment.ts";
import type { ManagedOwnerGrantPort, PublisherProofSigner, Web2PublishingAttachment } from "./web2-operator-inputs.ts";
/** One-time host binding AFTER the Wizard retains its genuine enrollment.
 * Bootstrap bytes carry no community ID. No request chooses paths or issuers. */
import assert from "node:assert/strict";
import { requireFreshLivePaidLedger, requirePaidLivePlan } from "./web2-live-paid-ledger.ts";
import { policyDockerBinary, type Web2DockerBinaryTransition } from "./web2-docker-transition.ts";
import { policyMaintenance, policySpeechUnits, speechRaiseKeys, type Web2MaintenanceTransition } from "./web2-maintenance-transition.ts";
import { validateBeeSelection, type Web2BeeSelection } from "./web2-bee-pack.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyInstalledRelease,
  verifyWeb2BootstrapRelease,
  type FullRelease,
  type InstalledArtifactVerificationScope,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
export {
  createInstalledArtifactVerificationScope,
  type InstalledArtifactVerificationScope,
} from "./installed-release.ts";
import {
  privateDirectory,
  privateFile,
  syncDirectory,
  writePrivateFileOnce,
  type OperationLease,
} from "./backend-state.ts";
import {
  createLocalController,
  type InstalledTarget,
} from "./local-target-controller.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { publicIngressFrom, type PublicIngress } from "./public-ingress.ts";
import { hasManualEntrance, policyPrimary, reportRedirectDisabled, requireCanonicalTrust, verifySharedBinding } from "./shared-ingress.ts";
import {
  readVerifiedCompletedWeb2Upgrade,
  type VerifiedCompletedWeb2Upgrade,
} from "./web2-state-preserving-upgrade.ts";
import {
  authenticateWeb2InstallEnrollment,
  ownWeb2ChainAuthority,
  pendingWeb2Setup,
  registrationRecordedOnInclusion,
  readWeb2HostAdmission,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import type { NativeGraph } from "./full-native-config.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  assertNoDirectQuicknetAuthority,
  buildWeb2PrivatePracticeFromPolicy,
  web2PrivatePracticeActorModules,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "./web2-pending-private-practice.ts";
import {
  applyWeb2TelegramToGraph,
  assertNoDirectTelegramGraphBindings,
  validateWeb2TelegramPolicy,
  type Web2TelegramPolicySelection,
} from "./web2-telegram-release.ts";
import {
  applyWeb2LiveToGraph,
  validateLiveTarget,
  assertNoDirectLiveGraphBindings,
  requirePrivateWriter,
  selectsPaidLive,
  validateWeb2LivePolicy,
  validateLiveMigrations,
  type Web2LivePolicySelection,
} from "./web2-live-release.ts";
import { parseWeb2GiveUpLiveTransition, type Web2GiveUpLiveTransition } from "./web2-live-paid-state.ts";
import {
  applyWeb2PirateNamesToGraph,
  assertDurablePirateNamesSigningKeyStorage,
  assertNoDirectPirateNamesGraphBindings,
  ensureWeb2PirateNamesSigningKey,
  validateWeb2PirateNamesPolicy,
  type Web2PirateNamesPolicySelection,
} from "./web2-pirate-names-release.ts";
import type { Web2InstallationHostInputs } from "./web2-local-installation.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
} from "../../packages/community/web2-native-business-binding.ts";

export interface Web2RuntimeBindingPolicy {
  schema: "pirate.web2-runtime-binding-policy/1";
  bootstrapArtifactDigest: string;
  bootstrapSourceDigest: string;
  installationId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  origin: string;
  hostFingerprint: string;
  graph: Omit<NativeGraph, "directoryRuntimeBinding">;
  target: InstalledTarget & {
    maintenanceTransition?: Web2MaintenanceTransition;
    livePolicyDigest?: string;
    dockerBinaryTransition?: Web2DockerBinaryTransition;
    ensPageChange?: import("./web2-upgrade-names.ts").EnsPageChange;
    giveUpLive?: Web2GiveUpLiveTransition;
  };
  ingress: PublicIngress;
  /** Public, non-secret publisher custody selection fixed at signing time. The
   * managed registration may appear only after the original registration
   * transaction exists inside the Wizard, so the pre-enrollment publisher
   * proof binding lives here rather than in a separate signing service. */
  publisherCustody?: { keyReference: string; generation: number; publisher: string };
  currentAdmissionFile: string;
  bindingDirectory: string;
  /** Host-selected, issuer-signed predecessor policy retained during retirement. */
  retiredBindingPolicyFile?: string;
  retiredBindingPolicyDigest?: string;
  /** Optional CSPRNG pre-assigned community key carried in the signed host
   * policy so per-community contracts can deploy before rev-1 registration. */
  preassignedCommunityKey?: Hex;
  /** Optional opt-in private Study, Karaoke, and Dance activity graph policy. */
  privatePractice?: Web2PrivatePracticePolicySelection;
  /** Optional signed private-practice template activated after rev-1 publishing
   * attach via web2-private-practice-activation.json and an automatic restart. */
  privatePracticeTemplate?: Web2PrivatePracticePolicySelection;
  /** Optional. The day's speech units for the whole community, never fewer than
   * `speechAdmission.dailyUnits`. That one names saved lessons and the ledger,
   * so it stays as first signed and an upgrade raises the total here. */
  speechDailyUnits?: number;
  /** Optional. The same for one member and for all Telegram guests together,
   * never more than the day's total allows. */
  speechMemberDailyUnits?: number;
  speechGuestDailyUnits?: number;
  /** Optional opt-in signup-free Telegram runtime policy. */
  telegram?: Web2TelegramPolicySelection;
  /** Optional opt-in Live broadcast and Swarm storage runtime policy. */
  live?: Web2LivePolicySelection;
  /** Optional signed staging only. Never derives LIVE_ graph bindings. */
  liveClient?: Web2BeeSelection;
  /** Optional opt-in same-origin `.pirate` names claim proxy policy. */
  pirateNames?: Web2PirateNamesPolicySelection;
  /** Optional SHA-256 of the exact ENS mirror admission file. A file with other
   * bytes is refused by provisioning and switches the mirror off at a start. */
  ensMirrorAdmissionSha256?: string;
  nativeRuntimeDirectory: string;
}
export interface Web2RuntimeBindingInputs {
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  lease: OperationLease;
  chain: Web2ChainAuthority;
  /** Unix epoch milliseconds for the host binding policy and its validity window. */
  now: () => number;
  /** Private sidecar belongs to the paired Wizard. No request supplies its path. */
  publishing?: {
    directory: string; grants: ManagedOwnerGrantPort; publisher: PublisherProofSigner;
    /** The production grant reader independently authenticates the retained original. */
    settledGrants?: ManagedOwnerGrantPort;
  };
  signRelease(body: FullRelease): Promise<SignedRecord<FullRelease>>;
  signApplicationRelease(
    body: Web2NativeOriginal["release"]["body"],
  ): Promise<Web2NativeOriginal["release"]>;
  signAdmission(
    body: Web2HostAdmission,
  ): Promise<SignedRecord<Web2HostAdmission>>;
  signProfile(
    body: Web2InstallPlan,
    generation: number,
    registrationWitness?: Hex,
  ): Promise<SignedRecord<Web2InstallPlan>>;
}
interface BindingIntent {
  schema: "pirate.web2-runtime-binding-intent/1";
  bootstrapDigest: string;
  policyDigest: string;
  draft: LinuxWeb2Draft;
  publishingAttachment?: Web2PublishingAttachment;
  release: FullRelease;
  admission: Web2HostAdmission;
}
interface BoundRuntime {
  schema: "pirate.web2-bound-runtime/1";
  intent: BindingIntent;
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  admission: SignedRecord<Web2HostAdmission>;
}

/** Existing output means compare and re-sync the exact original, never success
 * from EEXIST alone. A failed directory sync prevents subsequent effects. */
export async function retainWeb2Record(
  directory: string,
  name: string,
  value: unknown,
) {
  await privateDirectory(directory);
  assert(/^[a-z0-9-]{1,120}(?![\s\S])/.test(name));
  const path = join(directory, name + ".json"),
    bytes = Buffer.from(JSON.stringify(value) + "\n");
  insist(bytes.length <= 16 * 1024 ** 2, "web2_control_record_too_large", 409);
  try {
    await writePrivateFileOnce(path, bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await privateFile(path, 16 * 1024 ** 2);
    try {
      insist(
        (await existing.readFile()).equals(bytes),
        "original_install_record_changed",
        409,
      );
      await existing.sync();
    } finally {
      await existing.close();
    }
    await syncDirectory(directory);
  }
}
export async function optionalWeb2Record<T>(
  path: string,
  maxBytes = 16 * 1024 ** 2,
): Promise<T | null> {
  try {
    return await readPrivateJSON<T>(path, maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** The journal and the receipt of a restore list every object stored since the
 * upgrade, so their size has no limit. */
export const optionalWeb2RestoreRecord = <T>(path: string) =>
  optionalWeb2Record<T>(path, Number.POSITIVE_INFINITY);
/** Paid mode never substitutes an ordinary ledger or a fixed stamp. */
export async function verifyPaidLiveRelease(
  policy: Parameters<typeof validateLiveTarget>[0],
  bootstrap: Web2BootstrapRelease,
  archivePlan?: Buffer,
) {
  if (!policy.live?.enabled || !Object.hasOwn(policy.live, "paidOwner")) return;
  validateLiveTarget(policy);
  const bytes = archivePlan ?? await readFile(join(bootstrap.root, "migration-plan.json"));
  // validateLiveTarget admits a later generation only with its commitment.
  if (policy.generation === 1) requireFreshLivePaidLedger(policy.generation, bootstrap.files, bytes);
  else requirePaidLivePlan(bootstrap.files, bytes);
  await requireLiveLedger(bootstrap, bytes);
}

/** The inventory may include SQL files that this release does not apply. */
export async function requireLiveLedger(bootstrap: Web2BootstrapRelease, archivePlan?: Buffer) {
  const refusal = "web2_live_migration_plan_invalid";
  validateLiveMigrations(bootstrap.files);
  const bytes = archivePlan ?? await readFile(join(bootstrap.root, "migration-plan.json"));
  assert(createHash("sha256").update(bytes).digest("hex") === bootstrap.files["migration-plan.json"], refusal);
  const plan = JSON.parse(bytes.toString("utf8"));
  assert(plan?.schema === "pirate.linux-migration-plan/1" && Array.isArray(plan.migrations), refusal);
  const applied: Record<string, string> = Object.create(null);
  for (const row of plan.migrations) {
    assert(typeof row?.name === "string" && typeof row.sql === "string", refusal);
    const path = "sql/" + row.name;
    assert(!Object.hasOwn(applied, path) && bootstrap.files[path] === row.sha256 &&
      createHash("sha256").update(row.sql).digest("hex") === row.sha256, refusal);
    applied[path] = row.sha256;
  }
  validateLiveMigrations(applied);
}

// A generation-one template can be dormant until Approval 4. Check its schema
// against the verified release before binding even the first-song graph.
async function requireFreshRewardMigration(
  bootstrap: Web2BootstrapRelease, name: string, pin: string, refusal: string, archivePlan?: Buffer,
) {
  assert(bootstrap.files["sql/" + name] === pin, refusal);
  const bytes = archivePlan ?? await readFile(join(bootstrap.root, "migration-plan.json"));
  assert(createHash("sha256").update(bytes).digest("hex") === bootstrap.files["migration-plan.json"], refusal);
  const plan = JSON.parse(bytes.toString("utf8"));
  assert(plan?.schema === "pirate.linux-migration-plan/1" && Array.isArray(plan.migrations), refusal);
  const matches = plan.migrations.filter((row: { name?: unknown }) => row?.name === name);
  const row = matches[0];
  assert(matches.length === 1 && row.sha256 === pin && typeof row.sql === "string" &&
    createHash("sha256").update(row.sql).digest("hex") === pin &&
    Array.isArray(row.statements) && row.statements.every((part: unknown) => typeof part === "string") &&
    row.statements.join("") === row.sql, refusal);
}

/** Check a declared publisher before provisioning creates signing requests.
 * Older installations can resolve custody from the managed registration. */
export function requireQuicknetPublisher(
  policy: Pick<Web2RuntimeBindingPolicy, "publisherCustody" | "privatePracticeTemplate" | "privatePractice">,
) {
  if (!policy.publisherCustody) return;
  const { publisher } = policy.publisherCustody;
  const validAddress = (value: unknown): value is string =>
    typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value);
  for (const selection of [policy.privatePracticeTemplate, policy.privatePractice]) {
    if (!selection?.rewards) continue;
    const mode = selection.rewards.profile?.mode;
    assert(typeof mode === "string", "web2_rewards_mode_unsupported");
    if (mode !== "quicknet-6343") continue;
    const operator = selection.learning?.karaokeOperator;
    const issuer = operator?.issuerAddress;
    assert(validAddress(issuer) && validAddress(publisher) && validAddress(operator?.address) &&
      issuer.toLowerCase() === publisher.toLowerCase() && operator.address.toLowerCase() !== issuer.toLowerCase(),
      "web2_quicknet_publication_authority_conflict");
  }
}

/** Refuse a signed host policy whose opt-in features this release cannot run.
 * An in-place upgrade checks this before stopping the running generation, so
 * its control service cannot refuse the same policy afterwards. Only a start of
 * an installed policy passes "restart", because a faulty redirect leaf must
 * not stop the site then. */
export async function validateWeb2PolicyFeatures(
  policy: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  archivePlan?: Buffer,
  redirectLeaf: "required" | "restart" = "required",
): Promise<string | undefined> {
  collectorForPolicy(policy);
  let redirectFault: string | undefined;
  if (policy.ingress && hasManualEntrance(policy.ingress)) {
    redirectFault = await verifySharedBinding(publicIngressFrom(policy.ingress), policy, undefined, [], redirectLeaf);
  }
  policyMaintenance(policy);
  validateLiveTarget(policy);
  // Both for every generation: a successor cannot use what its ledger never created.
  if ([policy.privatePracticeTemplate, policy.privatePractice]
    .some(selection => selection?.rewards?.profile?.mode === "quicknet-6343")) {
    await requireFreshRewardMigration(bootstrap, "0030_quicknet.sql",
      "6e9a13bd6c7e98ceccf58b3e72428b22dde74903c83a397d08a93cbd3b030627", "web2_quicknet_migration_required", archivePlan);
  }
  if ([policy.privatePracticeTemplate, policy.privatePractice]
    .some(selection => selection?.rewards?.profile?.drawingWallet !== undefined)) {
    await requireFreshRewardMigration(bootstrap, "0032_drawing_sender.sql",
      "f92af483254919e72f6c7814fe9d2a551fbd1afcb92a3f27fc600ba3ee96fc07", "web2_drawing_migration_required", archivePlan);
  }
  requireQuicknetPublisher(policy);
  policySpeechUnits(policy);
  assertNoDirectQuicknetAuthority(policy.graph);
  assertNoDirectTelegramGraphBindings(policy.graph);
  if (policy.telegram) validateWeb2TelegramPolicy(policy.telegram);
  assert(!Object.hasOwn(policy.graph, "privatePlayback"), "private_live_direct_selection");
  if (policy.ingress?.tls?.kind === "hns-primary" && policy.live?.enabled) {
    assert(!policy.ingress.writer && selectsPaidLive(policy.live) && policy.ingress.tls.placement, "hns_primary_live_refused");
    requirePrivateWriter(policy.live.privateWriter, policy.ingress.tls.placement.ipv4);
  } else if (policy.live?.enabled) {
    assert(!Object.hasOwn(policy.live, "privateWriter"), "private_live_requires_primary");
  }
  validateBeeSelection(policy);
  assertNoDirectLiveGraphBindings(policy.graph);
  if (policy.live) {
    validateWeb2LivePolicy(policy.live);
    if (policy.live.enabled) {
      if (policy.live.paidOwner !== undefined) await verifyPaidLiveRelease(policy, bootstrap, archivePlan);
      else await requireLiveLedger(bootstrap, archivePlan);
    }
  }
  assertNoDirectPirateNamesGraphBindings(policy.graph);
  if (policy.pirateNames) {
    validateWeb2PirateNamesPolicy(policy.pirateNames, policy.origin);
    if (policy.pirateNames.enabled && !policy.graph.fixtureTransport) {
      await assertDurablePirateNamesSigningKeyStorage(
        policy.pirateNames.signingKeyFile,
      );
    }
  }
  if (policy.preassignedCommunityKey !== undefined) {
    assert(
      /^0x[0-9a-f]{64}$/.test(policy.preassignedCommunityKey) &&
        !/^0x0+$/.test(policy.preassignedCommunityKey),
      "web2_preassigned_community_key_invalid",
    );
  }
  if (policy.privatePractice) {
    assert(
      policy.privatePractice.schema === "pirate.web2-private-practice-policy/1",
      "web2_private_practice_policy_invalid",
    );
    for (const mod of web2PrivatePracticeActorModules({
      study: Boolean(policy.privatePractice.learning?.study),
      karaoke: Boolean(policy.privatePractice.learning?.karaoke),
      dance: Boolean(policy.privatePractice.dance),
    })) {
      assert(
        Object.hasOwn(bootstrap.files, mod.output),
        `web2_private_practice_module_missing:${mod.output}`,
      );
    }
  }
  if (policy.privatePracticeTemplate) {
    assert(!policy.privatePractice, "web2_private_practice_template_conflict");
    assert(
      policy.preassignedCommunityKey !== undefined,
      "web2_private_practice_template_requires_community_key",
    );
    web2PrivatePracticeRevisionBinding(policy.privatePracticeTemplate);
    for (const mod of web2PrivatePracticeActorModules({
      study: Boolean(policy.privatePracticeTemplate.learning?.study),
      karaoke: Boolean(policy.privatePracticeTemplate.learning?.karaoke),
      dance: Boolean(policy.privatePracticeTemplate.dance),
    })) {
      assert(
        Object.hasOwn(bootstrap.files, mod.output),
        `web2_private_practice_module_missing:${mod.output}`,
      );
    }
    const expectedCommunityId = directoryInstanceId(
      6343,
      bytes32(policy.preassignedCommunityKey),
    );
    if (policy.privatePracticeTemplate.dance) {
      assert(
        policy.privatePracticeTemplate.dance.source.domain.communityId.toLowerCase() ===
          expectedCommunityId.toLowerCase(),
        "web2_private_practice_template_community_mismatch",
      );
    }
    for (const root of [
      policy.privatePracticeTemplate.learning?.karaokeOperator.stateRoot,
      policy.privatePracticeTemplate.dance?.rendererStateRoot,
    ]) {
      if (root !== undefined) {
        assert(
          policy.target.allowedWritableRoots.some(
            (allowed) => root === allowed || root.startsWith(allowed + "/"),
          ),
          "web2_private_practice_template_state_root_unwritable",
        );
      }
    }
  }
  return redirectFault;
}

/** An upgrade keeps the redirect that the installed policy already names, so a
 * faulty leaf switches off only that name, as at a restart. A redirect that the
 * upgrade adds or changes is a new selection and still needs a sound leaf. */
export async function validateWeb2SuccessorFeatures(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  archivePlan?: Buffer,
) {
  if (prior.ingress?.tls?.kind === "hns-primary")
    assert(successor.ingress?.tls?.kind === "hns-primary", "hns_primary_downgrade_refused");
  // The target commits the complete entrance, including both paths and
  // the ordered rollover pins. An update may neither add nor replace it.
  if (successor.ingress?.tls?.kind === "hns-primary")
    assert(prior.ingress?.tls?.kind === "hns-primary" && prior.origin === successor.origin &&
      prior.installationId === successor.installationId && canonical(prior.ingress) === canonical(successor.ingress),
      "hns_primary_binding_changed");
  const redirect = successor.ingress?.hnsRedirect;
  const kept = redirect !== undefined && prior.ingress?.hnsRedirect !== undefined &&
    canonical(redirect) === canonical(prior.ingress.hnsRedirect);
  const reason = await validateWeb2PolicyFeatures(successor, bootstrap, archivePlan, kept ? "restart" : "required");
  if (redirect && reason) reportRedirectDisabled(redirect.hnsHostname, reason);
}

// Signed full-release metadata only. A template pins a possible second
// configuration. It never proves that the installation has activated it.
export interface Web2CollectorGraph extends NativeGraph {
  recognitionCollector?: {
    generation: number;
    targetDigest: string;
    expectedLearningRecords?: import("viem").Address;
    privatePracticeDigest?: Hex;
  };
}

export function collectorForPolicy(policy: Web2RuntimeBindingPolicy): Web2CollectorGraph["recognitionCollector"] {
  assert(!Object.hasOwn(policy, "recognitionCollector") &&
    !Object.hasOwn(policy.graph, "recognitionCollector"), "web2_collector_direct_selection");
  if (!policyPrimary(policy)) return;
  const ingress = publicIngressFrom(policy.ingress);
  assert(requireCanonicalTrust(ingress)?.hostFingerprint === policy.hostFingerprint &&
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
    policy.installationId === policy.graph.installationId && policy.target.installationId === policy.installationId &&
    Number.isSafeInteger(policy.generation) && policy.generation > 0, "web2_collector_primary_changed");
  const selected = {
    generation: policy.generation,
    targetDigest: web2TargetDigest(policy.target, ingress, policy.nativeRuntimeDirectory),
  };
  // Static practice can admit later revisions without an activation. It
  // cannot authorize the two-slot collector used by this installation.
  assert(!Object.hasOwn(policy, "privatePractice"), "web2_collector_static_practice");
  if (!Object.hasOwn(policy, "privatePracticeTemplate")) return selected;
  const template = policy.privatePracticeTemplate;
  assert(template && policy.preassignedCommunityKey, "web2_collector_template_required");
  const community = directoryInstanceId(6343, bytes32(policy.preassignedCommunityKey));
  const revision = web2PrivatePracticeRevisionBinding(template);
  assert((!Object.hasOwn(template, "dance") || template.dance) &&
    (!Object.hasOwn(template, "learning") || template.learning), "web2_collector_practice_changed");
  if (template.dance)
    assert(revision.configurationRevision === 2 &&
      template.dance.source.domain.communityId.toLowerCase() === community &&
      template.dance.source.pin.learningRecords.toLowerCase() === revision.learningContract,
      "web2_collector_practice_changed");
  if (template.learning)
    assert(template.learning.contract.toLowerCase() === revision.learningContract, "web2_collector_practice_changed");
  return { ...selected, expectedLearningRecords: revision.learningContract, privatePracticeDigest: hashJson(template) };
}

// Compare separately against the verified file and the policy held at open.
// The target digest alone does not cover the practice template.
export function requireWeb2CollectorSelection(policy: Web2RuntimeBindingPolicy | undefined, graph: NativeGraph) {
  const expected = policy && collectorForPolicy(policy);
  if (!expected) {
    assert(!Object.hasOwn(graph, "recognitionCollector"), "web2_collector_policy_required");
    return;
  }
  assert(Object.hasOwn(graph, "recognitionCollector"), "web2_collector_policy_changed");
  assert.deepEqual((graph as Web2CollectorGraph).recognitionCollector, expected, "web2_collector_selection_changed");
  return expected;
}

export function requireWeb2CollectorGraph(
  policy: Web2RuntimeBindingPolicy | undefined,
  graph: NativeGraph,
  plan: Pick<Web2InstallPlan, "generation" | "hostFingerprint" | "durableScope" | "targetDigest"> | undefined,
  bootstrap: Pick<Web2BootstrapRelease, "artifactDigest" | "sourceDigest">,
) {
  const expected = requireWeb2CollectorSelection(policy, graph);
  if (!expected) return;
  assert(policy && plan && policy.generation === plan.generation && policy.hostFingerprint === plan.hostFingerprint &&
    policy.graph.durableScope === plan.durableScope && graph.durableScope === plan.durableScope &&
    policy.installationId === graph.installationId && expected.targetDigest === plan.targetDigest &&
    policy.bootstrapArtifactDigest === bootstrap.artifactDigest && policy.bootstrapSourceDigest === bootstrap.sourceDigest,
    "web2_collector_policy_changed");
}

/** Apply every opt-in feature the signed policy selects. A fresh binding, an
 * in-place upgrade and the completed-upgrade check share this, so none of them
 * can silently omit a selected feature. */
export function applyWeb2PolicyFeatures(
  baseGraph: NativeGraph,
  policy: Web2RuntimeBindingPolicy,
  draft: LinuxWeb2Draft,
): Web2CollectorGraph {
  assert(!Object.hasOwn(baseGraph, "recognitionCollector"), "web2_collector_direct_selection");
  const recognitionCollector = collectorForPolicy(policy);
  if (recognitionCollector) {
    assert(baseGraph.installationId === policy.installationId && baseGraph.durableScope === policy.graph.durableScope &&
      draft.origin === policy.origin && draft.configuration.configurationRevision === 1 &&
      draft.configuration.learningRecords === "0x0000000000000000000000000000000000000000",
      "web2_collector_original_changed");
    if (recognitionCollector.expectedLearningRecords)
      assert(draft.enrollment.profile.communityKey === policy.preassignedCommunityKey &&
        draft.enrollment.communityId === directoryInstanceId(6343, bytes32(policy.preassignedCommunityKey)) &&
        draft.configuration.communityId === draft.enrollment.communityId, "web2_collector_community_changed");
  }
  const clock = policyMaintenance(policy);
  validateLiveTarget(policy);
  assert(!Object.hasOwn(baseGraph, "maintenancePredecessorConfiguration"), "web2_maintenance_direct_binding");
  assert(!speechRaiseKeys.some((key) => Object.hasOwn(baseGraph, key)), "web2_speech_units_direct_binding");
  let graph: NativeGraph = {
    ...baseGraph,
    ...(clock ? { maintenancePredecessorConfiguration: clock.prior } : {}),
    ...policySpeechUnits(policy),
  };
  if (policy.privatePractice)
    graph = applyWeb2PrivatePracticeToGraph(
      graph,
      buildWeb2PrivatePracticeFromPolicy(
        draft.deployment,
        graph.durableScope,
        policy.privatePractice,
      ),
    ).graph;
  if (policy.telegram)
    graph = applyWeb2TelegramToGraph(graph, policy.telegram).graph;
  if (policy.live) graph = applyWeb2LiveToGraph(graph, policy.live).graph;
  if (policy.pirateNames)
    graph = applyWeb2PirateNamesToGraph(
      graph,
      policy.pirateNames,
      draft.enrollment.communityId,
      draft.origin,
    ).graph;
  return recognitionCollector ? { ...graph, recognitionCollector } : graph;
}
export const web2TargetDigest = (
  target: InstalledTarget,
  ingress: PublicIngress,
  nativeRuntimeDirectory: string,
) => canonicalDigest({ target, ingress, nativeRuntimeDirectory });

export async function createWeb2RuntimeBinder(
  input: Web2RuntimeBindingInputs,
  wizardDirectory: string,
  verificationScope?: InstalledArtifactVerificationScope,
  signal?: AbortSignal,
) {
  const {
    lease,
    now,
    signRelease,
    signApplicationRelease,
    signAdmission,
    signProfile,
  } = input;
  const captured = structuredClone({
    bootstrap: input.bootstrap,
    trust: input.trust,
    policy: input.policy,
  });
  const policy = verifyRecord(captured.policy, captured.trust);
  policyMaintenance(policy);
  policyDockerBinary(policy);
  validateLiveTarget(policy);
  if (Object.hasOwn(policy.target, "giveUpLive")) parseWeb2GiveUpLiveTransition(policy.target.giveUpLive);
  const chain = ownWeb2ChainAuthority({
    ...input.chain,
    initialSetup: policy.generation === 1 && input.chain.initialSetup === true,
    ...(policy.privatePractice
      ? {
          privatePracticeRevision: web2PrivatePracticeRevisionBinding(
            policy.privatePractice,
          ),
        }
      : {}),
  });
  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.bootstrap,
    captured.trust,
    verificationScope,
  );
  assert(
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
      policy.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      policy.bootstrapSourceDigest === bootstrap.sourceDigest &&
      policy.installationId === lease.installationId &&
      policy.target.installationId === lease.installationId &&
      policy.graph.installationId === lease.installationId &&
      policy.graph.releaseRoot === bootstrap.root &&
      policy.graph.stateRoots.configuration === policy.bindingDirectory,
    "web2_binding_policy_changed",
  );
  const publishingActivationFile = join(
    dirname(policy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  const privatePracticeActivationFile = join(
    dirname(policy.currentAdmissionFile),
    "web2-private-practice-activation.json",
  );
  const settledChain = ownWeb2ChainAuthority({ ...chain, initialSetup: false });
  let settled = !chain.initialSetup;
  async function originalPlan() {
    const original = await optionalWeb2Record<SignedRecord<Web2InstallPlan>>(
      join(policy.bindingDirectory, "web2-original.json"),
    );
    return original && verifyRecord(original, captured.trust);
  }
  async function currentChain() {
    if (settled) return settledChain;
    if (await pendingWeb2Setup(chain.client, await originalPlan())) return chain;
    settled = true;
    return settledChain;
  }
  const pendingActivationScope = new AsyncLocalStorage<{
    draft: LinuxWeb2Draft;
    allowPendingActivation: boolean;
  }>();
  const resolvePrivatePracticeRevision = async (
    draft?: LinuxWeb2Draft,
    allowPendingActivation = false,
    authority?: Web2ChainAuthority,
    firstActivation = false,
  ) => {
    if (policy.privatePractice) {
      return web2PrivatePracticeRevisionBinding(policy.privatePractice);
    }
    if (!policy.privatePracticeTemplate) return undefined;
    let raw: string;
    try {
      raw = await readPrivateText(privatePracticeActivationFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") raw = "";
      else throw error;
    }
    if (!raw.length) {
      const scoped = pendingActivationScope.getStore();
      const targetDraft = draft ?? scoped?.draft;
      if (!targetDraft) return undefined;
      // Everywhere else the first plan comes before the activation.
      const allowPending = allowPendingActivation || Boolean(scoped?.allowPendingActivation) ||
        await returnPermitted(policy.bindingDirectory, captured.trust, {
          installationId: policy.installationId, durableScope: policy.graph.durableScope,
          communityId: targetDraft.enrollment.communityId, hostFingerprint: policy.hostFingerprint,
        });
      if (!allowPending) return undefined;
      const pending = await readConfirmedPendingPrivatePracticeActivation({
        wizardDirectory,
        privatePracticeActivationFile,
        privatePracticeTemplate: policy.privatePracticeTemplate,
        draft: targetDraft,
        chain: authority ?? await currentChain(),
        firstActivation,
      });
      return pending && firstActivation
        ? { ...pending.revisionBinding, activationTransaction: pending.activationTransactionHash }
        : pending?.revisionBinding;
    }
    const planRecord = await optionalWeb2Record<SignedRecord<Web2InstallPlan>>(
      join(policy.bindingDirectory, "web2-original.json"),
    );
    insist(planRecord, "web2_private_practice_activation_plan_missing", 409);
    const plan = verifyRecord(planRecord, captured.trust);
    const verified = web2PrivatePracticeActivationBody(
      verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, captured.trust),
      plan,
      policy.privatePracticeTemplate,
    );
    return {
      ...web2PrivatePracticeRevisionBinding(verified.privatePractice),
      ...(firstActivation && plan.generation === 1 && verified.configurationRevision === 2
        ? { activationTransaction: verified.activationTransactionHash } : {}),
    };
  };
  const publishing = input.publishing;
  // Decide again for each read, including signing after a long Wizard session.
  // A completed upgrade retains the first-generation original only as history.
  const readAttachment = async (draft: LinuxWeb2Draft, upgraded = false) => {
    insist(publishing, "web2_publishing_authority_unavailable", 503);
    const authority = upgraded ? settledChain : await currentChain();
    const reader = await createWeb2PublishingSetup(publishing.directory, {
      hostInstallationId: policy.installationId,
      publisher: publishing.publisher,
      publishing: {
        chain: authority,
        grants: authority.initialSetup ? publishing.grants : publishing.settledGrants ?? publishing.grants,
        registrationMayMove: async () => registrationRecordedOnInclusion(await originalPlan()),
        resolvePrivatePracticeRevision: () => resolvePrivatePracticeRevision(draft, false, authority),
      },
      now: () => Math.floor(now() / 1000),
    });
    return reader.attachment(draft);
  };
  const ingress = publicIngressFrom(policy.ingress);
  assert(
    ingress.origin === policy.origin &&
      !Object.hasOwn(policy.graph, "directoryRuntimeBinding"),
    "bootstrap_prebinding_refused",
  );
  const ownerBindingNames=["OWNER_GRANT_JSON","OWNER_AUTHORIZATION_JSON","WEB2_PUBLISHING_ATTACHMENT_SHA256","WEB2_PUBLISHING_ATTACHMENT_JSON","WEB2_PUBLISHING_SELECTION_SHA256","OWNER_GRANT_ADMISSION_REFERENCE"];
  assert(
    !policy.graph.applicationBindings.some((x) =>
      ["COMMUNITY_NAME", "PLAN_ID", ...ownerBindingNames].includes(x.name),
    ),
    "bootstrap_application_identity_refused",
  );
  assert(
    Number.isSafeInteger(policy.generation) &&
      policy.generation > 0 &&
      Number.isSafeInteger(policy.issuedAt) &&
      Number.isSafeInteger(policy.expiresAt) &&
      policy.issuedAt < policy.expiresAt,
    "finite_binding_policy_required",
  );
  assert(!policy.graph.secretBindings.some(x=>ownerBindingNames.includes(x.name)) &&
    !policy.graph.actors.some(actor=>actor.bindings.some(x=>ownerBindingNames.includes(x.name))),"bootstrap_owner_binding_refused");
  await validateWeb2PolicyFeatures(policy, bootstrap, undefined, "restart");
  await privateDirectory(policy.bindingDirectory);
  const intentPath = join(policy.bindingDirectory, "web2-binding-intent.json"),
    boundPath = join(policy.bindingDirectory, "web2-bound-runtime.json");
  const targetDigest = web2TargetDigest(
    policy.target,
    ingress,
    policy.nativeRuntimeDirectory,
  );
  const policyDigest = canonicalDigest(captured.policy),
    bootstrapDigest = canonicalDigest(captured.bootstrap);
  const successorFor = (draft: LinuxWeb2Draft) => ({
    policyDigest,
    binding: {
      generation: policy.generation, planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
      durableScope: policy.graph.durableScope, releaseArtifactDigest: bootstrap.artifactDigest as `0x${string}`,
      releaseSourceDigest: bootstrap.sourceDigest as `0x${string}`, targetDigest, hostFingerprint: policy.hostFingerprint,
    },
  });
  function checkSuccessor(draft: LinuxWeb2Draft, reselection?: LinuxWeb2Reselection | null) {
    if (!reselection) return;
    const {policyDigest, binding} = reselection;
    insist(binding.generation > reselection.previousGeneration &&
      canonical({policyDigest, binding}) === canonical(successorFor(draft)) &&
      draft.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed" &&
        op.transactionHash === reselection.registrationTransaction), "web2_installation_context_changed", 409);
  }
  function live() {
    insist(
      Number.isSafeInteger(now()) &&
        policy.issuedAt <= now() &&
        now() < policy.expiresAt,
      "web2_binding_policy_expired",
      409,
    );
  }
  async function authenticate(
    draft: LinuxWeb2Draft,
    expectTemplateRevision = false,
    allowPendingActivation = false,
    acceptedAt?: bigint,
    verificationScope?: InstalledArtifactVerificationScope,
    upgraded = false,
  ) {
    live();
    await lease.assertHeld();
    await verifyWeb2BootstrapRelease(
      captured.bootstrap,
      captured.trust,
      verificationScope,
    );
    insist(draft.origin === policy.origin, "web2_binding_origin_changed", 409);
    if (policy.preassignedCommunityKey !== undefined) {
      const expectedCommunityId = directoryInstanceId(
        6343,
        bytes32(policy.preassignedCommunityKey),
      );
      insist(
        draft.enrollment.profile.communityKey === policy.preassignedCommunityKey &&
          draft.enrollment.communityId === expectedCommunityId,
        "web2_binding_preassigned_community_changed",
        409,
      );
    }
    const authority = upgraded ? settledChain : await currentChain();
    const activePpRev =
      (await resolvePrivatePracticeRevision(draft, allowPendingActivation, authority,
        policy.generation === 1 && !upgraded)) ??
      (expectTemplateRevision && policy.privatePracticeTemplate
        ? web2PrivatePracticeRevisionBinding(policy.privatePracticeTemplate)
        : undefined);
    const effectiveChain = activePpRev
      ? ownWeb2ChainAuthority({ ...authority, privatePracticeRevision: activePpRev,
          ...("activationTransaction" in activePpRev && typeof activePpRev.activationTransaction === "string"
            ? { activationTransaction: bytes32(activePpRev.activationTransaction) } : {}) })
      : authority;
    const registrationMayMove = registrationRecordedOnInclusion(await originalPlan());
    const controller = await createLocalController(policy.target, lease);
    let enrollment: Awaited<ReturnType<typeof authenticateWeb2InstallEnrollment>>;
    try {
      // The registration and the host do not depend on each other. Both have ended
      // before either refusal is reported. Each Docker command has its own limit;
      // see createLocalController.
      const [chainRead, hostRead] = await Promise.allSettled([
        authenticateWeb2InstallEnrollment({ ...effectiveChain, registrationMayMove }, draft, undefined, acceptedAt),
        controller.inspectHost(signal ?? new AbortController().signal),
      ]);
      if (chainRead.status === "rejected") throw chainRead.reason;
      if (hostRead.status === "rejected") throw hostRead.reason;
      enrollment = chainRead.value;
      const host = hostRead.value;
      insist(
        host.supported && host.fingerprint === policy.hostFingerprint,
        "web2_binding_host_changed",
        409,
      );
    } finally {
      await controller.dispose();
    }
    live();
    await lease.assertHeld();
    return enrollment;
  }
  function validateIntent(intent: BindingIntent, draft?: LinuxWeb2Draft) {
    insist(
      intent.schema === "pirate.web2-runtime-binding-intent/1" &&
        intent.policyDigest === policyDigest &&
        intent.bootstrapDigest === bootstrapDigest,
      "original_runtime_binding_changed",
      409,
    );
    const owned = linuxWeb2DraftFrom(intent.draft);
    if (draft)
      insist(
        canonicalDigest(owned) === canonicalDigest(draft),
        "original_web2_draft_changed",
        409,
      );
    const graph = graphFor(owned, intent.publishingAttachment);
    insist(
      canonicalDigest(intent.release) ===
        canonicalDigest({
          ...bootstrap,
          schema: "pirate.complete-linux-web2-release/1",
          graph,
          requiredRoles: graph.requiredRoles,
        }),
      "bound_runtime_graph_or_artifacts_changed",
      409,
    );
    insist(
      Number.isSafeInteger(intent.admission.issuedAt) &&
        policy.issuedAt <= intent.admission.issuedAt &&
        intent.admission.issuedAt <= now(),
      "bound_runtime_admission_time_changed",
      409,
    );
    insist(
      canonicalDigest(intent.admission) ===
        canonicalDigest(admissionFor(owned, intent.admission.issuedAt)),
      "bound_runtime_admission_changed",
      409,
    );
    return owned;
  }
  function graphFor(draft: LinuxWeb2Draft, attachment?: Web2PublishingAttachment): NativeGraph {
    if (attachment) {
      const a = publishingAttachment(attachment), scope = a.selection.scope, c = draft.configuration;
      insist(scope.enrollmentId === draft.enrollment.enrollmentId && scope.hostInstallationId === policy.installationId &&
        scope.installationId === c.installationId && scope.communityId === c.communityId && scope.origin === draft.origin &&
        scope.controller === c.controller && scope.publisher === c.publisher && scope.postsContract === c.postsContract &&
        scope.deploymentDigest === hashJson(draft.deployment),"web2_publishing_attachment_scope_changed",409);
    }
    const baseGraph: NativeGraph = {
      ...structuredClone(policy.graph),
      directoryRuntimeBinding: JSON.stringify(draft.deployment),
      applicationBindings: [
        ...structuredClone(policy.graph.applicationBindings),
        { name: "COMMUNITY_NAME", text: draft.name },
        { name: "PLAN_ID", text: draft.deployment.planId },
        ...(ownerOnly(draft.configuration.policies.admission) && publishing ? [
          {name:"WEB2_PUBLISHING_ACTIVATION_JSON",file:publishingActivationFile},
        ] : []),
        ...(attachment ? [
          {name:"OWNER_GRANT_JSON",text:JSON.stringify(attachment.selection.grant)},
          {name:"OWNER_AUTHORIZATION_JSON",text:JSON.stringify(attachment.authorization)},
          {name:"WEB2_PUBLISHING_ATTACHMENT_SHA256",text:attachment.digest},
          {name:"WEB2_PUBLISHING_ATTACHMENT_JSON",text:JSON.stringify(attachment)},
          {name:"WEB2_PUBLISHING_SELECTION_SHA256",text:attachment.selection.selectionDigest},
          {name:"OWNER_GRANT_ADMISSION_REFERENCE",text:attachment.selection.admissionReference},
        ] : []),
      ],
    };
    return applyWeb2PolicyFeatures(baseGraph, policy, draft);
  }
  function admissionFor(
    draft: LinuxWeb2Draft,
    issuedAt: number,
  ): Web2HostAdmission {
    return {
      schema: "pirate.linux-web2-host-admission/1",
      installationId: policy.installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: policy.generation,
      issuedAt,
      expiresAt: policy.expiresAt,
      hostFingerprint: policy.hostFingerprint,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    };
  }
  async function ensurePublishingActivationFile() {
    if (!publishing) return;
    await privateDirectory(dirname(publishingActivationFile));
    try {
      const file = await open(
        publishingActivationFile,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await file.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await syncDirectory(dirname(publishingActivationFile));
  }
  async function ensurePirateNamesSigningKey() {
    if (!policy.pirateNames?.enabled) return;
    await ensureWeb2PirateNamesSigningKey({
      signingKeyFile: policy.pirateNames.signingKeyFile,
      publicKeyFile: policy.pirateNames.publicKeyFile,
      ...(policy.graph.fixtureTransport ? { allowVolatileForTest: true } : {}),
    });
  }
  async function checkCutover(prior: LinuxWeb2PlanSummary | number, files = new Set<string>(), created = false) {
    live();
    await lease.assertHeld();
    const controller = await createLocalController(policy.target, lease);
    try {
      await checkWeb2CutoverHost(controller, policy, prior, captured.trust, files, created);
    } finally {
      await controller.dispose();
    }
    live();
    await lease.assertHeld();
  }

  async function checkActivation(plan?: Web2InstallPlan) {
    try {
      const bytes = await readPrivateText(publishingActivationFile);
      if (bytes.length) {
        insist(plan, "web2_installation_retirement_required", 409);
        web2PublishingActivationBody(verifyRecord(JSON.parse(bytes), captured.trust), plan);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async function hostInputs(
    bound: BoundRuntime,
    reselection?: LinuxWeb2Reselection | null,
    expectTemplateRevision = false,
    allowPendingActivation = false,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<Web2InstallationHostInputs> {
    insist(bound.schema === "pirate.web2-bound-runtime/1", "original_runtime_binding_changed", 409);
    const draft = validateIntent(bound.intent);
    insist(
      canonicalDigest(verifyRecord(bound.release, captured.trust)) ===
        canonicalDigest(bound.intent.release) &&
        canonicalDigest(verifyRecord(bound.admission, captured.trust)) ===
          canonicalDigest(bound.intent.admission),
      "runtime_issuer_changed_body",
      503,
    );
    await verifyInstalledRelease(bound.release, captured.trust, verificationScope);
    insist(
      canonicalDigest(
        verifyRecord(bound.applicationRelease, captured.trust),
      ) === canonicalDigest(web2ApplicationReleaseBody(bound.intent.release)),
      "application_release_identity_changed",
      409,
    );
    // The signed admission records when this host accepted the approval.
    await authenticate(
      draft,
      expectTemplateRevision,
      allowPendingActivation,
      BigInt(Math.floor(bound.intent.admission.issuedAt / 1000)),
      verificationScope,
    );
    if (bound.intent.publishingAttachment) {
      insist(publishing,"web2_publishing_authority_unavailable",503);
      const currentAttachment = await pendingActivationScope.run(
        { draft, allowPendingActivation },
        () => readAttachment(draft),
      );
      insist(canonical(currentAttachment) === canonical(bound.intent.publishingAttachment),"web2_publishing_attachment_changed",409);
    }
    await retainWeb2Record(
      policy.bindingDirectory,
      "web2-binding-intent",
      bound.intent,
    );
    await retainWeb2Record(
      policy.bindingDirectory,
      "web2-bound-runtime",
      bound,
    );
    // A crash between the combined result and admission persistence completes
    // the same bytes. A newer valid admission is never overwritten on restart.
    const admission =
      (await optionalWeb2Record<SignedRecord<Web2HostAdmission>>(
        policy.currentAdmissionFile,
      )) ?? bound.admission;
    insist(
      basename(policy.currentAdmissionFile) === "web2-host-admission.json",
      "owned_admission_filename_required",
      409,
    );
    // Re-sync the exact current envelope, including a newer signed refresh.
    // Never replace it with the earlier admission embedded in the bound result.
    await retainWeb2Record(
      dirname(policy.currentAdmissionFile),
      "web2-host-admission",
      admission,
    );
    await readWeb2HostAdmission({
      path: policy.currentAdmissionFile,
      trust: captured.trust,
      now,
      installationId: policy.installationId,
      draft,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      hostFingerprint: policy.hostFingerprint,
      minimumGeneration: policy.generation,
    });
    await ensurePublishingActivationFile();
    await ensurePirateNamesSigningKey();
    return {
      release: bound.release,
      applicationRelease: bound.applicationRelease,
      trust: captured.trust,
      lease,
      target: structuredClone(policy.target),
      ingress,
      chain: await currentChain(),
      currentAdmissionFile: policy.currentAdmissionFile,
      minimumGeneration: policy.generation,
      planDirectory: policy.bindingDirectory,
      wizardDirectory,
      hostFingerprint: policy.hostFingerprint,
      nativeRuntimeDirectory: policy.nativeRuntimeDirectory,
      ...(policy.privatePracticeTemplate
        ? { privatePracticeTemplate: structuredClone(policy.privatePracticeTemplate) }
        : {}),
      now,
      ...(reselection ? {
        async checkVacancy(plan: Web2InstallPlan, created: boolean) {
          // The signed records above and the loaded plan bind these successor
          // files. apply compares any retained launch bytes before Docker acts.
          const files = new Set([intentPath, boundPath, policy.currentAdmissionFile,
            join(policy.bindingDirectory, "web2-original.json"), join(policy.bindingDirectory, "web2-launch.json")]);
          if (created) files.add(join(policy.bindingDirectory, "web2-start-intent.json"));
          if (publishing) {
            await checkActivation(plan);
            files.add(publishingActivationFile);
          }
          await checkCutover(reselection.previousGeneration, files, created);
        },
      } : {}),
      signProfile: async (body,generation,registrationWitness) => {
        if (bound.intent.publishingAttachment) {
          insist(publishing,"web2_publishing_authority_unavailable",503);
          insist(canonical(await readAttachment(draft)) === canonical(bound.intent.publishingAttachment),"web2_publishing_attachment_changed",409);
        }
        return signProfile(body,generation,registrationWitness);
      },
    };
  }
  /** The Wizard's reselection fence selected the generation that retired the
   * predecessor. An in-place upgrade supersedes that generation without
   * rewriting the fence, so hold it to the immutable original plan and the
   * retained binding that plan was prepared from. */
  async function checkUpgradedSuccessor(
    upgraded: VerifiedCompletedWeb2Upgrade,
    draft: LinuxWeb2Draft,
    reselection?: LinuxWeb2Reselection | null,
  ) {
    const intent = await optionalWeb2Record<BindingIntent>(intentPath);
    if (intent)
      insist(
        intent.schema === "pirate.web2-runtime-binding-intent/1" &&
          canonicalDigest(linuxWeb2DraftFrom(intent.draft)) ===
            canonicalDigest(draft) &&
          intent.publishingAttachment?.digest ===
            upgraded.originalPlan.publishingAttachmentDigest,
        "original_runtime_binding_changed",
        409,
      );
    if (!reselection) return intent;
    const plan = upgraded.originalPlan;
    insist(
      intent &&
        intent.policyDigest === reselection.policyDigest &&
        (upgraded.completed.previousGeneration !== plan.generation ||
          upgraded.completed.priorPolicyDigest === reselection.policyDigest) &&
        reselection.binding.generation > reselection.previousGeneration &&
        canonical(reselection.binding) ===
          canonical({
            generation: plan.generation,
            planId: plan.planId,
            durableScope: plan.durableScope,
            releaseArtifactDigest: plan.releaseArtifactDigest,
            releaseSourceDigest: plan.releaseSourceDigest,
            targetDigest: plan.targetDigest,
            hostFingerprint: plan.hostFingerprint,
          }) &&
        draft.enrollment.operations.some(
          (op) =>
            op.kind === "registration" &&
            op.state === "consumed" &&
            op.transactionHash === reselection.registrationTransaction,
        ),
      "web2_installation_context_changed",
      409,
    );
    return intent;
  }
  async function hostInputsFromCompletedUpgrade(
    upgraded: VerifiedCompletedWeb2Upgrade,
    reselection?: LinuxWeb2Reselection | null,
    expectTemplateRevision = false,
    allowPendingActivation = false,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<Web2InstallationHostInputs> {
    const draft = linuxWeb2DraftFrom(upgraded.originalPlan.draft);
    const originalIntent = await checkUpgradedSuccessor(upgraded, draft, reselection);
    await authenticate(
      draft,
      expectTemplateRevision,
      allowPendingActivation,
      undefined,
      verificationScope,
      true,
    );
    // The release embeds the attachment the original binding was prepared with.
    // A later change to the retained attachment needs a new reviewed release.
    if (originalIntent?.publishingAttachment) {
      insist(publishing, "web2_publishing_authority_unavailable", 503);
      const currentAttachment = await pendingActivationScope.run(
        { draft, allowPendingActivation },
        () => readAttachment(draft, true),
      );
      insist(
        canonical(currentAttachment) ===
          canonical(originalIntent.publishingAttachment),
        "web2_publishing_attachment_changed",
        409,
      );
    }
    insist(
      basename(policy.currentAdmissionFile) === "web2-host-admission.json",
      "owned_admission_filename_required",
      409,
    );
    await readWeb2HostAdmission({
      path: policy.currentAdmissionFile,
      trust: captured.trust,
      now,
      installationId: policy.installationId,
      draft,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      hostFingerprint: policy.hostFingerprint,
      minimumGeneration: policy.generation,
      planId: upgraded.upgradePlan.planId,
    });
    await checkActivation(upgraded.originalPlan);
    await ensurePublishingActivationFile();
    await ensurePirateNamesSigningKey();
    return {
      release: upgraded.launch.release,
      applicationRelease: upgraded.launch.applicationRelease,
      trust: captured.trust,
      lease,
      target: structuredClone(policy.target),
      ingress,
      chain: settledChain,
      currentAdmissionFile: policy.currentAdmissionFile,
      minimumGeneration: policy.generation,
      planDirectory: policy.bindingDirectory,
      wizardDirectory,
      hostFingerprint: policy.hostFingerprint,
      nativeRuntimeDirectory: policy.nativeRuntimeDirectory,
      ...(policy.privatePracticeTemplate
        ? { privatePracticeTemplate: structuredClone(policy.privatePracticeTemplate) }
        : {}),
      now,
      activeUpgrade: {
        upgrade: upgraded.upgrade,
        upgradeDigest: upgraded.upgradeDigest,
        originalNativeDigest: upgraded.originalNativeDigest,
      },
      completedUpgrade: () => readVerifiedCompletedWeb2Upgrade({
        policy: captured.policy, bootstrap: captured.bootstrap, trust: captured.trust, verificationScope }),
      signProfile,
    };
  }
  let busy = false;
  return {
    bootstrap: captured.bootstrap,
    trust: captured.trust,
    lease,
    async stateWriterConflicts() {
      live();
      await lease.assertHeld();
      const controller = await createLocalController(policy.target, lease);
      try {
        // Shorter than the browser's own limit for the check before approval.
        return await controller.inspectStateWriterConflicts(AbortSignal.timeout(15_000));
      } finally {
        await controller.dispose();
      }
    },
    async checkReselection(
      draft: LinuxWeb2Draft,
      prior: LinuxWeb2PlanSummary,
      commitment: Web2InstallationPlanCommitment,
      verificationScope?: InstalledArtifactVerificationScope,
    ) {
      live();
      await lease.assertHeld();
      await verifyWeb2BootstrapRelease(
        captured.bootstrap,
        captured.trust,
        verificationScope,
      );
      insist(draft.origin === policy.origin && prior.planId === "web2-" + draft.enrollment.enrollmentId.slice(2),
        "web2_original_installation_changed", 409);
      const activePpRev = await resolvePrivatePracticeRevision(draft, true, settledChain);
      const effectiveChain = activePpRev
        ? ownWeb2ChainAuthority({ ...settledChain, privatePracticeRevision: activePpRev })
        : settledChain;
      await authenticateReselection({ ...effectiveChain,
        registrationMayMove: registrationRecordedOnInclusion(await originalPlan()) }, draft, commitment);
      await checkCutover(prior);
      return successorFor(draft);
    },
    async retained(
      reselection?: LinuxWeb2Reselection | null,
      options?: { expectTemplateRevision?: boolean; allowPendingActivation?: boolean },
      verificationScope?: InstalledArtifactVerificationScope,
    ) {
      const scope =
        verificationScope ?? createInstalledArtifactVerificationScope();
      const upgraded = await readVerifiedCompletedWeb2Upgrade({
        policy: captured.policy,
        bootstrap: captured.bootstrap,
        trust: captured.trust,
        verificationScope: scope,
      });
      if (upgraded)
        return hostInputsFromCompletedUpgrade(
          upgraded,
          reselection,
          Boolean(options?.expectTemplateRevision),
          Boolean(options?.allowPendingActivation),
          scope,
        );
      const bound = await optionalWeb2Record<BoundRuntime>(boundPath);
      if (bound) checkSuccessor(bound.intent.draft, reselection);
      return bound
        ? hostInputs(
            bound,
            reselection,
            Boolean(options?.expectTemplateRevision),
            Boolean(options?.allowPendingActivation),
            scope,
          )
        : null;
    },
    async bind(
      value: unknown,
      reselection?: LinuxWeb2Reselection,
      verificationScope?: InstalledArtifactVerificationScope,
    ) {
      insist(!busy, "web2_binding_in_progress", 409);
      busy = true;
      try {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        const draft = linuxWeb2DraftFrom(value);
        const upgraded = await readVerifiedCompletedWeb2Upgrade({
          policy: captured.policy,
          bootstrap: captured.bootstrap,
          trust: captured.trust,
          verificationScope: scope,
        });
        if (upgraded) {
          insist(
            canonicalDigest(linuxWeb2DraftFrom(upgraded.originalPlan.draft)) ===
              canonicalDigest(draft),
            "original_web2_draft_changed",
            409,
          );
          return hostInputsFromCompletedUpgrade(
            upgraded,
            reselection,
            false,
            false,
            scope,
          );
        }
        if (requiresWeb2RecoveryOriginal(policy)) await checkSavedWeb2RecoverySelection(wizardDirectory, draft, reselection);
        checkSuccessor(draft, reselection);
        const bound = await optionalWeb2Record<BoundRuntime>(boundPath);
        if (bound) {
          validateIntent(bound.intent, draft);
          return hostInputs(bound, reselection, false, false, scope);
        }
        const enrollment = await authenticate(
          draft,
          false,
          false,
          undefined,
          scope,
        );
        let intent = await optionalWeb2Record<BindingIntent>(intentPath);
        if (intent) validateIntent(intent, draft);
        const hadIntent = intent !== null;
        if (!intent) {
          let attachment: Web2PublishingAttachment | undefined;
          if (
            ownerOnly(draft.configuration.policies.admission) &&
            publishing &&
            enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
          )
            attachment = await readAttachment(draft);
          const graph = graphFor(draft, attachment);
          intent = {
            schema: "pirate.web2-runtime-binding-intent/1",
            bootstrapDigest,
            policyDigest,
            draft,
            ...(attachment ? {publishingAttachment:attachment} : {}),
            release: {
              ...structuredClone(bootstrap),
              schema: "pirate.complete-linux-web2-release/1",
              graph,
              requiredRoles: graph.requiredRoles,
            },
            admission: admissionFor(draft, now()),
          };
        }
        if (reselection) {
          const files = new Set<string>();
          if (hadIntent) {
            files.add(intentPath);
            if (publishing) {
              await checkActivation();
              files.add(publishingActivationFile);
            }
          }
          await checkCutover(reselection.previousGeneration, files);
        }
        await retainWeb2Record(
          policy.bindingDirectory,
          "web2-binding-intent",
          intent,
        );
        await ensurePublishingActivationFile();
        await ensurePirateNamesSigningKey();
        await authenticate(draft, false, false, undefined, scope);
        const release = await signRelease(structuredClone(intent.release)),
          applicationRelease = await signApplicationRelease(
            web2ApplicationReleaseBody(intent.release),
          ),
          admission = await signAdmission(structuredClone(intent.admission));
        insist(
          canonicalDigest(verifyRecord(release, captured.trust)) ===
            canonicalDigest(intent.release) &&
            canonicalDigest(verifyRecord(admission, captured.trust)) ===
              canonicalDigest(intent.admission) &&
            canonicalDigest(
              verifyRecord(applicationRelease, captured.trust),
            ) === canonicalDigest(web2ApplicationReleaseBody(intent.release)),
          "runtime_issuer_changed_body",
          503,
        );
        await authenticate(draft, false, false, undefined, scope);
        await verifyInstalledRelease(release, captured.trust, scope);
        const result: BoundRuntime = {
          schema: "pirate.web2-bound-runtime/1",
          intent,
          release,
          applicationRelease,
          admission,
        };
        await retainWeb2Record(
          policy.bindingDirectory,
          "web2-bound-runtime",
          result,
        );
        return hostInputs(result, reselection, false, false, scope);
      } finally {
        busy = false;
      }
    },
  };
}
