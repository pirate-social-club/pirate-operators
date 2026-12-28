import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { requireRedirectName } from "../../../deploy/linux/shared-ingress.ts";
import { communityIdentityFrom, type CommunityIdentity } from "../../../packages/community-setup/community-images.ts";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  checkHostedOriginal,
  type HostedOriginOriginal,
  type HostedOriginPorts,
} from "./web2-hosted-origin.ts";
import type { Hex } from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  insist,
  integer,
  object,
  text,
} from "../../../packages/community/common.ts";
import {
  address,
  httpsOrigin,
} from "../../../packages/community/manifest-core.ts";
import { web2ProfileDocument } from "../../../packages/community/web2-directory.ts";
import {
  assertDeployment,
  parsePlan,
  planDocument,
  policyHash,
  signature,
  type HostedPolicy,
} from "../../../packages/community/hosted-enrollment.ts";
import {
  checkedHostedPreparation,
  type PreparedHostedEnrollment,
} from "../../../packages/community-setup/hosted-enrollment-client.ts";
import {
  hostedEnrollmentStatusFrom,
  linuxWeb2DraftFrom,
  type HostedEnrollmentStatus,
  type LinuxWeb2Draft,
  type LinuxWeb2Observation,
  type LinuxWeb2PlanSummary,
  type LinuxWeb2Reselection,
} from "../../../packages/community-setup/linux-web2-profile.ts";
import { parseInstallationPlanCommitment } from "../../../packages/community/web2-installation-commitment.ts";
import {
  isWeb2Deployment,
  validateCommunityDeploymentProfile,
  type Web2CommunityDeploymentProfile,
} from "../../../services/community-deployment-profile.ts";
export interface SelectionInput {
  name: string;
  origin: string;
  controller: Hex;
  publisher: Hex;
}
export type PrimaryChoice = { hostnameMode: "hns-primary"; hostname: string };
type SavedRequest = SelectionInput & (
  | { originOperationId?: Hex; hostnameMode?: never; hostname?: never }
  | (PrimaryChoice & { hostInstallationId: string; originOperationId?: never })
);
/** The local choice is never a request. Clearing it retains the directory ID. */
export interface PrimaryDraft extends PrimaryChoice {
  hostInstallationId: string;
  installationId: Hex;
  revision: number;
  choice: null | {
    policyHash: Hex;
    identityHash: Hex;
    custodyBindingDigest: Hex;
    memberPageHash: Hex | null;
    placementHash: Hex;
    request: SelectionInput & PrimaryChoice & { hostInstallationId: string };
    plan: ReturnType<typeof planDocument>;
    deployment: Web2CommunityDeploymentProfile;
    enrollmentId: Hex;
  };
}
export type Phase =
  | "empty"
  | "prepared"
  | "pending"
  | "unknown"
  | "registered"
  | "funded"
  | "running";
export interface Journal {
  schema: "pirate.web2-wizard-original/1";
  revision: number;
  policyHash: Hex;
  phase: Phase;
  pending: string | null;
  rejectedAuthorizations: Array<{
    controller: Hex | null;
    recipients: Array<{ recipient: Hex; signature: Hex }> | null;
  }>;
  identity?: CommunityIdentity;
  /** Null after successful preparation so Clear still knows to require fresh review. */
  primaryDraft?: PrimaryDraft | null;
  hostedOrigin?: HostedOriginOriginal;
  request: SavedRequest | null;
  plan: ReturnType<typeof planDocument> | null;
  deployment: Web2CommunityDeploymentProfile | null;
  prepared: PreparedHostedEnrollment | null;
  controllerSignature: Hex | null;
  recipientProofs: Array<{ recipient: Hex; signature: Hex }> | null;
  enrollment: HostedEnrollmentStatus | null;
  installDraft: LinuxWeb2Draft | null;
  installPlan: LinuxWeb2PlanSummary | null;
  installationCommitment: unknown | null;
  observation: LinuxWeb2Observation | null;
  installationReselection: LinuxWeb2Reselection | null;
}
/** What choosing a wallet saves before its owner signs anything. */
const UNSIGNED_SELECTION: ReadonlySet<string> = new Set([
  "schema",
  "revision",
  "policyHash",
  "phase",
  "rejectedAuthorizations",
  "identity",
  "request",
  "plan",
  "deployment",
  "prepared",
] satisfies Array<keyof Journal>);
/** The owner can choose another wallet only while nothing else is saved. A
 * field that is not listed above refuses, including one added later. A reserved
 * name refuses too: the reservation outside this server names the wallet. */
export function selectionClearable(journal: Journal): boolean {
  return (
    journal.request !== null &&
    journal.phase === "prepared" &&
    journal.rejectedAuthorizations.length === 0 &&
    Object.entries(journal).every(
      ([field, value]) => UNSIGNED_SELECTION.has(field) || value === null,
    )
  );
}
const MAX = 1_048_576;
export const web2Wire = <T>(v: T): T =>
  JSON.parse(
    JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x)),
  );

export function requireSavedWeb2Selection(journal: Journal, primaryChoice: PrimaryChoice | undefined) {
  // Check both directions before recovery can write. An ordinary request
  // never acquires a primary mode, even at the same URL.
  if (primaryChoice)
    insist(!journal.hostedOrigin, "web2_original_selection_changed", 409);
  if (journal.primaryDraft !== undefined)
    insist(primaryChoice && (!journal.primaryDraft || journal.primaryDraft.hostname === primaryChoice.hostname),
      "web2_original_selection_changed", 409);
  if (journal.request)
    insist(
      journal.request.hostnameMode === primaryChoice?.hostnameMode &&
        journal.request.hostname === primaryChoice?.hostname,
      "web2_original_selection_changed",
      409,
    );
}

export function noPrimaryEffects(journal: Journal) {
  return journal.prepared === null && !journal.hostedOrigin && journal.rejectedAuthorizations.length === 0 &&
    journal.controllerSignature === null && journal.recipientProofs === null && journal.enrollment === null &&
    journal.installDraft === null && journal.installPlan === null && journal.installationCommitment === null &&
    journal.observation === null && journal.installationReselection === null;
}

async function readOriginal(path: string): Promise<Journal> {
  const meta = await lstat(path);
  insist(
    meta.isFile() &&
      !meta.isSymbolicLink() &&
      meta.nlink === 1 &&
      meta.uid === process.getuid!() &&
      !(meta.mode & 0o077) &&
      meta.size <= MAX,
    "web2_original_unreadable",
    503,
  );
  const journal: Journal = JSON.parse(await readFile(path, "utf8"));
  object(journal);
  // Both readers must reject a partial selection before the service can repair anything.
  if (journal.plan) {
    const r = object(journal.request);
    const primary = !journal.hostedOrigin && Object.hasOwn(r, "hostnameMode");
    exact(r, [
      "name",
      "origin",
      "controller",
      "publisher",
      ...(journal.hostedOrigin ? ["originOperationId"] : []),
      ...(primary ? ["hostnameMode", "hostname", "hostInstallationId"] : []),
    ]);
  } else insist(journal.request === null, "web2_original_changed");
  if (journal.primaryDraft === null) {
    insist(journal.prepared && journal.request?.hostnameMode === "hns-primary", "web2_original_changed");
  } else if (journal.primaryDraft !== undefined) {
    const draft = journal.primaryDraft;
    exact(object(draft), ["hostnameMode", "hostname", "hostInstallationId", "installationId", "revision", "choice"]);
    integer(draft.revision, 1, journal.revision);
    insist(draft.hostnameMode === "hns-primary" && requireRedirectName(draft.hostname) === draft.hostname &&
      bytes32(draft.installationId) !== draft.hostInstallationId && journal.identity &&
      noPrimaryEffects(journal), "web2_original_changed");
    // Only a real prepare can move this choice into normal pending recovery.
    if (journal.request) {
      insist(journal.pending === "prepare" && ["pending", "unknown"].includes(journal.phase) &&
        draft.choice && canonical(journal.request) === canonical(draft.choice.request) &&
        canonical(journal.plan) === canonical(draft.choice.plan) &&
        canonical(journal.deployment) === canonical(draft.choice.deployment), "web2_original_changed");
    } else insist(journal.phase === "empty" && journal.pending === null &&
      journal.plan === null && journal.deployment === null, "web2_original_changed");
    if (draft.choice !== null) {
      const choice = draft.choice;
      const plan = parsePlan(choice.plan);
      insist(choice.policyHash === journal.policyHash && plan.config.installationId === draft.installationId &&
        choice.request.hostnameMode === draft.hostnameMode && choice.request.hostname === draft.hostname &&
        choice.request.hostInstallationId === draft.hostInstallationId && choice.request.name === journal.identity.name,
        "web2_original_changed");
    }
  }
  return journal;
}

/** Before taking the service lease, read only the selection. Opening the full
 * Wizard still validates the journal it actually uses, including hosted proofs. */
export async function checkSavedWeb2Selection(directory: string, primaryChoice: PrimaryChoice | undefined, hostInstallationId?: string) {
  let journal: Journal;
  try {
    journal = await readOriginal(join(directory, "web2-wizard-original.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CommunityError("web2_original_unreadable", 503);
  }
  requireSavedWeb2Selection(journal, primaryChoice);
  if (journal.primaryDraft)
    insist(hostInstallationId && journal.primaryDraft.hostInstallationId === hostInstallationId,
      "web2_original_selection_changed", 409);
  if (hostInstallationId !== undefined && primaryChoice && journal.request)
    insist(journal.request.hostnameMode === "hns-primary" && journal.request.hostInstallationId === hostInstallationId &&
      journal.request.origin === "https://" + primaryChoice.hostname, "web2_original_selection_changed", 409);
}

// One action at a time across independent Wizard opens in this process.
// The service lease still owns exclusion between installed processes.
const activeDraftDirectories = new Set<string>();

export async function createWeb2Journal(
  directoryInput: string,
  policy: Readonly<HostedPolicy>,
  hostInstallationId: string | undefined,
  clock: () => number,
  hostedOrigin?: HostedOriginPorts,
) {
  const directory = resolve(directoryInput);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  insist(
    (await realpath(directory)) === directory &&
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.uid === process.getuid!() &&
      !(stat.mode & 0o077),
    "private_web2_state_required",
    503,
  );
  const path = join(directory, "web2-wizard-original.json");
  const markerPath = join(directory, "web2-wizard-initialized.json");
  const markerBytes =
    JSON.stringify({
      schema: "pirate.web2-wizard-initialized/1",
      policyHash: policyHash(policy),
    }) + "\n";
  async function markerExists() {
    try {
      const meta = await lstat(markerPath);
      insist(
        meta.isFile() &&
          !meta.isSymbolicLink() &&
          meta.nlink === 1 &&
          meta.uid === process.getuid!() &&
          !(meta.mode & 0o077) &&
          meta.size < 4096,
        "web2_original_unreadable",
        503,
      );
      insist(
        (await readFile(markerPath, "utf8")) === markerBytes,
        "web2_original_unreadable",
        503,
      );
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async function ensureMarker() {
    if (await markerExists()) return;
    const handle = await open(markerPath, "wx", 0o600);
    try {
      await handle.writeFile(markerBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
  const initialized = await markerExists();
  // Keep the last durable value separate from the working journal. Opening
  // pending work changes its in-memory phase, even before the first write.
  let draftOriginal: string | undefined;
  let journal: Journal;
  try {
    journal = await readOriginal(path);
    if (journal.primaryDraft !== undefined) {
      insist(initialized, "web2_original_unreadable", 503);
      draftOriginal = canonical(journal);
    }
    const legacy = journal as unknown as Record<string, unknown>;
    if (Object.hasOwn(legacy, "inviteToken")) {
      insist(
        legacy.inviteToken === null ||
          (typeof legacy.inviteToken === "string" && /^[a-f0-9]{64}$/.test(legacy.inviteToken)),
        "web2_original_changed",
        503,
      );
      delete legacy.inviteToken;
    }
    if (Object.hasOwn(legacy, "invitationRefused")) {
      insist(typeof legacy.invitationRefused === "boolean", "web2_original_changed", 503);
      delete legacy.invitationRefused;
    }
    if (!Object.hasOwn(legacy, "installationCommitment"))
      legacy.installationCommitment = null;
    if (!Object.hasOwn(legacy, "installationReselection")) legacy.installationReselection = null;
    exact(object(journal), [
      "schema",
      "revision",
      "policyHash",
      "phase",
      "pending",
      "rejectedAuthorizations",
      ...(Object.hasOwn(journal, "identity") ? ["identity"] : []),
      ...(Object.hasOwn(journal, "primaryDraft") ? ["primaryDraft"] : []),
      "request",
      ...(journal.hostedOrigin ? ["hostedOrigin"] : []),
      "plan",
      "deployment",
      "prepared",
      "controllerSignature",
      "recipientProofs",
      "enrollment",
      "installDraft",
      "installPlan",
      "installationCommitment",
      "observation",
      "installationReselection",
    ]);
    insist(
      journal.schema === "pirate.web2-wizard-original/1" &&
        journal.policyHash === policyHash(policy) &&
        [
          "empty",
          "prepared",
          "pending",
          "unknown",
          "registered",
          "funded",
          "running",
        ].includes(journal.phase),
      "web2_original_changed",
      503,
    );
    integer(journal.revision, 0, Number.MAX_SAFE_INTEGER);
    if (Object.hasOwn(journal, "identity")) {
      journal.identity = communityIdentityFrom(journal.identity);
      insist(!journal.request || journal.request.name === journal.identity.name, "web2_original_changed");
    }
    insist(
      Array.isArray(journal.rejectedAuthorizations) &&
        journal.rejectedAuthorizations.length <= 32,
      "web2_original_changed",
    );
    for (const rejected of journal.rejectedAuthorizations) {
      exact(object(rejected), ["controller", "recipients"]);
      if (rejected.controller !== null) signature(rejected.controller);
      if (rejected.recipients !== null) {
        insist(
          Array.isArray(rejected.recipients) && rejected.recipients.length <= 2,
          "web2_original_changed",
        );
        for (const proof of rejected.recipients) {
          exact(object(proof), ["recipient", "signature"]);
          address(proof.recipient);
          signature(proof.signature);
        }
      }
    }
    insist(
      journal.pending === null ||
        [
          "prepare",
          "redeem",
          "topup",
          "reconcile",
          "installation-prepare",
          "install",
          "installation-status",
        ].includes(journal.pending),
      "web2_original_changed",
    );
    if (journal.plan) {
      const plan = parsePlan(journal.plan);
      assertDeployment(policy, plan);
      const r = journal.request!;
      if (r.hostnameMode !== undefined)
        insist(
          r.hostnameMode === "hns-primary" &&
            r.origin === "https://" + requireRedirectName(r.hostname) &&
            hostInstallationId && r.hostInstallationId === hostInstallationId,
          "web2_original_changed",
        );
      insist(
        text(r.name, 63) === plan.config.app.label &&
          httpsOrigin(r.origin) === plan.config.app.origin &&
          address(r.controller) === plan.config.controller &&
          address(r.publisher) === plan.config.publisher,
        "web2_original_changed",
      );
      const d = validateCommunityDeploymentProfile(journal.deployment);
      insist(
        isWeb2Deployment(d) &&
          canonical(d.directoryProfile) ===
            canonical(web2ProfileDocument(plan.profile)) &&
          d.name === plan.config.app.label &&
          d.origin === plan.config.app.origin &&
          d.posts.address === plan.config.postsContract,
        "web2_original_changed",
      );
    } else
      insist(
        journal.deployment === null && journal.prepared === null,
        "web2_original_changed",
      );
    checkHostedOriginal(journal, policy, hostInstallationId, hostedOrigin, clock());
    if (journal.prepared) {
      insist(journal.plan, "web2_original_changed");
      const p = journal.prepared;
      const checked = checkedHostedPreparation(
        {
          schema: p.schema,
          enrollmentId: p.enrollmentId,
          expiresAt: p.expiresAt,
          typedData: p.typedData,
        },
        parsePlan(journal.plan),
        policy,
        Math.min(clock(), p.expiresAt - 1),
      );
      insist(canonical(checked) === canonical(p), "web2_original_changed", 503);
    }
    if (journal.enrollment) {
      journal.enrollment = hostedEnrollmentStatusFrom(journal.enrollment);
      insist(
        journal.prepared &&
          journal.plan &&
          journal.enrollment.enrollmentId === journal.prepared.enrollmentId &&
          journal.enrollment.configurationUri === journal.plan.uri &&
          canonical(journal.enrollment.profile) ===
            canonical(journal.plan.profile),
        "web2_original_changed",
      );
    }
    if (journal.installDraft) {
      journal.installDraft = linuxWeb2DraftFrom(journal.installDraft);
      insist(
        journal.plan &&
          canonical(journal.installDraft.images ?? null) === canonical(journal.identity?.images ?? null) &&
          canonical(journal.installDraft.configuration) ===
            canonical(journal.plan.config) &&
          canonical(journal.installDraft.deployment) ===
            canonical(journal.deployment) &&
          journal.installDraft.enrollment.enrollmentId ===
            journal.prepared?.enrollmentId,
        "web2_original_changed",
      );
    }
    if (journal.recipientProofs) {
      insist(
        Array.isArray(journal.recipientProofs) &&
          journal.recipientProofs.length <= 2,
        "web2_original_changed",
      );
      for (const proof of journal.recipientProofs) {
        exact(object(proof), ["recipient", "signature"]);
        address(proof.recipient);
        signature(proof.signature);
      }
    }
    if (journal.controllerSignature) signature(journal.controllerSignature);
    if (journal.installationReselection !== null) checkReselection(journal.installationReselection);
    if (journal.installPlan)
      checkInstallationPlan(journal.installPlan, journal.installDraft);
    if (journal.installationCommitment !== null) {
      let commitment;
      try {
        commitment = parseInstallationPlanCommitment(
          journal.installationCommitment,
        );
      } catch {
        throw new CommunityError("web2_original_changed", 503);
      }
      insist(
        journal.prepared &&
          journal.plan &&
          journal.installPlan &&
          commitment.enrollmentId === journal.prepared.enrollmentId &&
          commitment.communityId === journal.plan.profile.communityId &&
          commitment.installationId === journal.plan.profile.installationId &&
          commitment.generation === journal.installPlan.binding.generation &&
          commitment.planId === journal.installPlan.binding.planId &&
          commitment.durableScope === journal.installPlan.binding.durableScope &&
          commitment.releaseArtifactDigest ===
            journal.installPlan.binding.releaseArtifactDigest &&
          commitment.releaseSourceDigest ===
            journal.installPlan.binding.releaseSourceDigest &&
          commitment.targetDigest === journal.installPlan.binding.targetDigest &&
          commitment.hostFingerprint ===
            journal.installPlan.binding.hostFingerprint,
        "web2_original_changed",
        503,
      );
      journal.installationCommitment = commitment;
    }
    if (journal.observation)
      checkObservation(journal.observation, journal.installPlan);
    if (journal.pending) journal.phase = "unknown";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new CommunityError("web2_original_unreadable", 503);
    if (initialized || await markerExists())
      throw new CommunityError("web2_original_missing", 503);
    journal = {
      schema: "pirate.web2-wizard-original/1",
      revision: 0,
      policyHash: policyHash(policy),
      phase: "empty",
      pending: null,
      rejectedAuthorizations: [],
      request: null,
      plan: null,
      deployment: null,
      prepared: null,
      controllerSignature: null,
      recipientProofs: null,
      enrollment: null,
      installDraft: null,
      installPlan: null,
      installationCommitment: null,
      observation: null,
      installationReselection: null,
    };
  }
  function enrollmentDraft() {
    insist(
      journal.request &&
        journal.prepared &&
        journal.deployment &&
        journal.plan &&
        journal.controllerSignature,
      "web2_controller_proof_required",
      409,
    );
    const enrollment = journal.enrollment ?? {
      schema: "pirate.hosted-enrollment-status/1" as const,
      enrollmentId: journal.prepared.enrollmentId,
      communityId: journal.plan.profile.communityId,
      installationId: journal.plan.profile.installationId,
      profile: journal.plan.profile,
      configurationUri: journal.plan.uri,
      operations: [],
    };
    return linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: journal.request.name,
      ...(journal.identity?.images ? { images: journal.identity.images } : {}),
      origin: journal.request.origin,
      deployment: journal.deployment,
      enrollment,
      configuration: journal.plan.config,
      // The host compares this with the approval it planned the install with,
      // which a later renewal does not change.
      authorization: journal.installDraft?.authorization ?? {
        enrollment: journal.prepared.enrollment,
        controllerSignature: journal.controllerSignature,
      },
    });
  }
  function checkReselection(value: LinuxWeb2Reselection) {
    exact(object(value), ["previousPlanDigest", "previousGeneration", "registrationTransaction", "policyDigest", "binding"]);
    insist(journal.prepared && journal.enrollment && /^[0-9a-f]{64}$/.test(value.previousPlanDigest) &&
      /^[0-9a-f]{64}$/.test(value.policyDigest) && Number.isSafeInteger(value.previousGeneration) &&
      value.previousGeneration > 0 && value.binding.generation > value.previousGeneration &&
      journal.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed" &&
        op.transactionHash !== null && op.transactionHash === value.registrationTransaction), "web2_original_changed", 409);
    checkBinding(value.binding, "web2-" + journal.prepared.enrollmentId.slice(2));
  }
  function checkBinding(binding: LinuxWeb2PlanSummary["binding"], planId: string) {
    exact(object(binding), [
      "generation",
      "planId",
      "durableScope",
      "releaseArtifactDigest",
      "releaseSourceDigest",
      "targetDigest",
      "hostFingerprint",
    ]);
    insist(
      Number.isSafeInteger(binding.generation) &&
        binding.generation > 0 &&
        binding.planId === planId &&
        /^[0-9a-f]{64}$/.test(binding.durableScope) &&
        /^0x[0-9a-f]{64}$/.test(binding.releaseArtifactDigest) &&
        /^0x[0-9a-f]{64}$/.test(binding.releaseSourceDigest) &&
        /^[0-9a-f]{64}$/.test(binding.targetDigest) &&
        typeof binding.hostFingerprint === "string" &&
        binding.hostFingerprint.length > 0 &&
        binding.hostFingerprint.length <= 256,
      "web2_installation_context_changed",
      503,
    );
  }
  function checkInstallationPlan(
    p: LinuxWeb2PlanSummary,
    draft: LinuxWeb2Draft | null,
  ) {
    exact(object(p), ["planId", "planDigest", "installationId", "binding", "summary"]);
    insist(
      draft &&
        /^[a-f0-9]{64}$/.test(p.planDigest) &&
        typeof p.planId === "string" &&
        p.planId.length > 0 &&
        p.planId.length <= 256 &&
        typeof p.installationId === "string" &&
        p.installationId.length > 0 &&
        p.installationId.length <= 256 &&
        (!hostInstallationId || p.installationId === hostInstallationId),
      "web2_installation_context_changed",
      503,
    );
    checkBinding(p.binding, p.planId);
    if (journal.installationReselection) {
      const fence = journal.installationReselection;
      checkReselection(fence);
      insist(canonical(p.binding) === canonical(fence.binding) && p.planDigest !== fence.previousPlanDigest &&
        p.summary.registrationTransaction === fence.registrationTransaction, "web2_installation_context_changed", 409);
    }
    exact(object(p.summary), [
      "communityId",
      "origin",
      "name",
      "controller",
      "publisher",
      "registrationTransaction",
      "verifiedListing",
      "namesEnabled",
      "learningEnabled",
      "danceEnabled",
    ]);
    const s = p.summary,
      c = draft.configuration,
      r = draft.enrollment.operations.find(
        (op) => op.kind === "registration" && op.state === "consumed",
      );
    insist(
      s.communityId === c.communityId &&
        s.origin === c.app.origin &&
        s.name === c.app.label &&
        s.controller === c.controller &&
        s.publisher === c.publisher &&
        s.registrationTransaction === (r?.transactionHash ?? null) &&
        s.verifiedListing === false &&
        s.namesEnabled === false &&
        s.learningEnabled === false &&
        s.danceEnabled === false,
      "web2_installation_context_changed",
      503,
    );
  }
  function checkObservation(
    o: LinuxWeb2Observation,
    p: LinuxWeb2PlanSummary | null,
  ) {
    exact(object(o), [
      "planId",
      "planDigest",
      "installationId",
      "state",
      ...(Object.hasOwn(o, "reason") ? ["reason"] : []),
    ]);
    insist(
      p &&
        o.planId === p.planId &&
        o.planDigest === p.planDigest &&
        o.installationId === p.installationId &&
        ["prepared", "starting", "running", "unavailable"].includes(o.state),
      "web2_installation_context_changed",
      503,
    );
  }
  // The directory was resolved and checked against realpath above. Refuse
  // overlap immediately, just as for two callers of the same setup.
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    insist(!activeDraftDirectories.has(directory), "web2_revision_changed", 409);
    activeDraftDirectories.add(directory);
    try { return await work(); }
    finally { activeDraftDirectories.delete(directory); }
  }

  // Setup's busy guard excludes other writers on this instance. A startup
  // migration or background settlement can also save outside an action.
  let inAction = false;
  function withDraftAccess<T>(work: () => Promise<T>) {
    return exclusive(async () => {
      inAction = true;
      try { return await work(); }
      finally { inAction = false; }
    });
  }

  // Null retires independent review. Keep the durable comparison. Only the
  // first local save has no preceding original or initialization marker.
  const savingDraft = (next: Journal) => next.primaryDraft !== undefined || draftOriginal !== undefined;
  function save(next: Journal = journal) {
    return savingDraft(next) && !inAction ? exclusive(() => replace(next)) : replace(next);
  }
  async function replace(next: Journal) {
    const drafting = savingDraft(next);
    if (drafting) insist(next.primaryDraft !== undefined, "web2_primary_draft_changed", 409);
    const bytes = JSON.stringify(web2Wire(next)) + "\n";
    insist(Buffer.byteLength(bytes) <= MAX, "web2_original_full", 409);
    const temporary = join(directory, `.web2-${randomUUID()}.tmp`),
      handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      if (drafting) await requireCurrentDraft();
      await rename(temporary, path);
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      // Both files are durable before effects; a missing original on the next
      // construction cannot be silently treated as first use.
      if (!drafting || draftOriginal === undefined) await ensureMarker();
      if (drafting) {
        insist(await markerExists(), "web2_primary_draft_changed", 409);
        draftOriginal = canonical(JSON.parse(bytes));
      }
    } finally {
      await unlink(temporary).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
  }

  async function requireCurrentDraft() {
    // Two fresh sessions can both have revision zero. Neither may replace
    // the other's first save, even if its marker is still being written.
    if (draftOriginal === undefined) {
      insist(!await markerExists(), "web2_primary_draft_changed", 409);
      try { await lstat(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new CommunityError("web2_original_unreadable", 503);
      }
      throw new CommunityError("web2_primary_draft_changed", 409);
    }
    const disk = await readOriginal(path).catch(() => {
      throw new CommunityError("web2_original_unreadable", 503);
    });
    insist(await markerExists() && canonical(disk) === draftOriginal, "web2_primary_draft_changed", 409);
  }
  return { journal, save, checkInstallationPlan, checkObservation, checkReselection, enrollmentDraft,
    requireCurrentDraft, savingDraft, withDraftAccess };
}
