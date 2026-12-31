import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import { checkRegisteredInstallApproval } from "./web2-installation-reselection.ts";
import { finishCommunityReturn, hasCommunityReturn, recheckCommunityReturn } from "./community-return-finish.ts";
import { returnPermitted, type ReturnMigrationPlan } from "./community-return-plan.ts";
import { dirname, join } from "node:path";
import { open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {needsRegistrationWitness} from "./web2-plan-signing.ts";
import type { Hex } from "viem";
import { canonical, CommunityError, hashJson, insist } from "../../packages/community/common.ts";
import {
  retainWeb2Record as retain,
  optionalWeb2Record as optionalRecord,
  web2TargetDigest,
} from "./web2-runtime-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
  type LinuxWeb2Installation,
  type LinuxWeb2Observation,
  type LinuxWeb2PlanSelection,
  type LinuxWeb2PlanSummary,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyInstalledRelease,
  installedExecutionPaths,
  type FullRelease,
  type InstalledArtifactVerificationScope,
} from "./installed-release.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  privateDirectory,
  processIdentity,
  sameProcess,
  syncDirectory,
  type OperationLease,
} from "./backend-state.ts";
import {
  CONTAINER_START_BUDGET_MS,
  CONTAINER_STOP_BUDGET_MS,
  createLocalController,
  type InstalledTarget,
} from "./local-target-controller.ts";
import {
  approvalAcceptedAt,
  authenticateWeb2InstallEnrollment,
  ownWeb2ChainAuthority,
  pendingWeb2Setup,
  pendingWeb2Activation,
  registrationRecordedOnInclusion,
  readWeb2HostAdmission,
  type Web2ChainAuthority,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  INSTALLATION_INGRESS_WAIT_MS,
  IngressStartupFailure,
  PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
  REGISTERED_INDEX_CATCHUP_WAIT_MS,
  ingressAttemptClass,
  inspectCommunityIngress,
  primaryReadback,
  publicIngressFrom,
  retainPublicIngress,
  startPublicIngress,
  waitForCommunityIngress,
  waitForFirstPublicAddress,
  waitForPublishingCapabilities,
  type CommunityIngressWaitObservation,
  type PublicIngress,
} from "./public-ingress.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../../packages/community/native-business-binding.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import {
  web2PublishingActivationBody,
  type Web2PublishingActivation,
} from "../../packages/community/web2-publishing-activation.ts";
import {
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import { appFailureReason, createAppRounds, createWeb2AppWatch, logAppEvent, startTicks } from "./web2-app-watch.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "./web2-pending-private-practice.ts";
import { checkPrimaryIngress } from "./shared-ingress.ts";
import { primaryAdmission, primaryAdmissionBytes } from "./primary-admission.ts";
import {
  CollectorClosed, collectorInstallationBytes, readCollectorInstallation, type CollectorApplication, type CollectorInstallationReading,
} from "./web2-collector-installation.ts";
import { waitForPrivatePracticeCapabilities } from "./public-ingress.ts";
import {
  assertNoInProgressWeb2Upgrade,
  removeUnfinishedUpgradeRecords,
  type CompletedWeb2UpgradeReceipt,
  type VerifiedCompletedWeb2Upgrade,
} from "./web2-state-preserving-upgrade.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";

export const PUBLISHING_ACTIVATION_SAFETY_MARGIN_MS = 30_000;
/** How long an operation waits for the service's own watcher. */
const APP_WATCH_WAIT_MS = 10_000;

/** Minimum host-admission time remaining (ms) required before starting a
 * previously stopped container to activate publishing and verify capabilities. */
export function publishingActivationStartAdmissionBufferMs(
  hasInstallationProbe: boolean,
  containerCount = 1,
) {
  const count = Math.max(1, containerCount);
  const readinessMs = hasInstallationProbe
    ? INSTALLATION_INGRESS_WAIT_MS
    : REGISTERED_INDEX_CATCHUP_WAIT_MS;
  return (
    CONTAINER_START_BUDGET_MS * count +
    readinessMs +
    PUBLISHING_CAPABILITY_PROBE_BUDGET_MS +
    PUBLISHING_ACTIVATION_SAFETY_MARGIN_MS
  );
}

/** Minimum host-admission time remaining (ms) required before stopping a
 * running community container to apply a newly written publishing activation. */
export function publishingActivationAdmissionBufferMs(
  hasInstallationProbe: boolean,
  containerCount = 1,
) {
  const count = Math.max(1, containerCount);
  return (
    CONTAINER_STOP_BUDGET_MS * count +
    publishingActivationStartAdmissionBufferMs(hasInstallationProbe, count)
  );
}

interface PublishingActivationRestartIntent {
  schema: "pirate.web2-publishing-activation-restart/1";
  planId: string;
  planDigest: string;
  activationDigest: string;
  privatePracticeActivationDigest?: string;
  containers: Array<{
    key: string;
    id: string;
    running: boolean;
    startedAt: string;
  }>;
}

interface PublishingActivationAppliedReceipt {
  schema: "pirate.web2-publishing-activation-applied/1";
  planId: string;
  planDigest: string;
  activationDigest: string;
  privatePracticeActivationDigest?: string;
  containers: Array<{
    key: string;
    id: string;
    startedAt: string;
  }>;
}

interface PrivatePracticeActivationRestartIntent {
  schema: "pirate.web2-private-practice-activation-restart/1";
  planId: string;
  planDigest: string;
  activationDigest: string;
  publishingActivationDigest?: string;
  containers: Array<{
    key: string;
    id: string;
    running: boolean;
    startedAt: string;
  }>;
}

export interface PrivatePracticeActivationAppliedReceipt {
  schema: "pirate.web2-private-practice-activation-applied/1";
  planId: string;
  planDigest: string;
  activationDigest: string;
  configurationRevision: number;
  activationTransactionHash: Hex;
  learningRecords: string;
  danceVerdicts?: string;
  danceOwnerContextExpiresAtSeconds?: number;
  restartElapsedMs: number;
  publishingActivationDigest?: string;
  containers: Array<{
    key: string;
    id: string;
    startedAt: string;
  }>;
}

async function writeAtomicPrivateJson(path: string, value: unknown) {
  const temporary = path + ".tmp-" + randomBytes(12).toString("hex");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(canonical(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Installed host-only inputs. No request can replace these with browser fields. */
export interface Web2InstallationHostInputs {
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  trust: TrustAnchor;
  lease: OperationLease;
  target: InstalledTarget;
  ingress: PublicIngress;
  chain: Web2ChainAuthority;
  currentAdmissionFile: string;
  minimumGeneration: number;
  planDirectory: string;
  /** Optional private Wizard directory used to verify a confirmed pending
   * Approval 4 sidecar when web2-private-practice-activation.json is absent. */
  wizardDirectory?: string;
  hostFingerprint: string;
  nativeRuntimeDirectory: string;
  /** Optional signed private-practice template activated after rev-1 publishing
   * attach via web2-private-practice-activation.json and an automatic restart. */
  privatePracticeTemplate?: Web2PrivatePracticePolicySelection;
  now: () => number;
  /** Present only after a verified completed state-preserving upgrade (generation N+1).
   * Immutable gen-1 web2-original.json and web2-original-native.json stay intact. */
  activeUpgrade?: {
    upgrade: Web2NativeUpgrade;
    upgradeDigest: string;
    originalNativeDigest: string;
  };
  /** The check behind `activeUpgrade`, on the records as they are now. */
  completedUpgrade?(): Promise<VerifiedCompletedWeb2Upgrade | null>;
  checkVacancy?(plan: Web2InstallPlan, created: boolean): Promise<void>;
  signProfile(
    body: Web2InstallPlan,
    generation: number,
    registrationWitness?: Hex,
  ): Promise<SignedRecord<Web2InstallPlan>>;
}
export interface Web2InstalledService extends LinuxWeb2Installation {
  /** Reads only, for the collector's source. Refused while members are shut out. */
  collector: {
    /** The lease and the open gate. Nothing about these is ever reused. */
    live(): Promise<void>;
    /** Every file behind `read`, in one turn. Throws if one is missing. */
    bytes(): Buffer[];
    read(): Promise<CollectorInstallationReading>;
    inspect(signal: AbortSignal): Promise<CollectorApplication>;
    /** Whether exactly this start of the application's container is over. */
    ended(application: ContainerInstance, signal: AbortSignal): Promise<boolean>;
  };
  checkRegisteredApproval?(
    selection: LinuxWeb2PlanSelection,
    commitment: Parameters<
      NonNullable<LinuxWeb2Installation["checkRegisteredApproval"]>
    >[1],
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<void>;
  prepare(
    value: unknown,
    reselection?: Parameters<LinuxWeb2Installation["prepare"]>[1],
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2PlanSummary>;
  /** Start only the public ingress of a prepared first installation, so that its
   * certificate is requested while the owner reads the approval. Containers and
   * the start intent stay untouched. False means that `apply` starts it as before. */
  openPublicAddress(
    selection: LinuxWeb2PlanSelection,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<boolean>;
  apply(
    selection: LinuxWeb2PlanSelection,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2Observation>;
  checkPublishingActivation?(
    selection: LinuxWeb2PlanSelection,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<void>;
  activatePublishing?(
    selection: LinuxWeb2PlanSelection,
    activationDigest: string,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2Observation>;
  checkPrivatePracticeActivation?(
    selection: LinuxWeb2PlanSelection,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<void>;
  activatePrivatePractice?(
    selection: LinuxWeb2PlanSelection,
    activationDigest: string,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2Observation & { restartElapsedMs?: number }>;
  status(
    selection: LinuxWeb2PlanSelection,
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2Observation>;
  resumeOriginal(
    verificationScope?: InstalledArtifactVerificationScope,
  ): Promise<LinuxWeb2Observation | null>;
  shutdownService(): Promise<void>;
}
export async function createWeb2Installation(
  input: Web2InstallationHostInputs,
  signal?: AbortSignal,
  verificationScope?: InstalledArtifactVerificationScope,
  /** Ends what the collector was admitted on. Called without waiting. */
  revoke?: (reason: string) => void,
): Promise<Web2InstalledService> {
  const { lease, signProfile, now, checkVacancy } = input;
  const selected = structuredClone({
    release: input.release,
    applicationRelease: input.applicationRelease,
    trust: input.trust,
    target: input.target,
    currentAdmissionFile: input.currentAdmissionFile,
    minimumGeneration: input.minimumGeneration,
    planDirectory: input.planDirectory,
    ...(input.wizardDirectory ? { wizardDirectory: input.wizardDirectory } : {}),
    hostFingerprint: input.hostFingerprint,
    nativeRuntimeDirectory: input.nativeRuntimeDirectory,
    ...(input.privatePracticeTemplate
      ? { privatePracticeTemplate: input.privatePracticeTemplate }
      : {}),
    activeUpgrade: input.activeUpgrade,
  });
  const chain = ownWeb2ChainAuthority(input.chain),
    ingress = publicIngressFrom(input.ingress);
  const primary = ingress.tls.kind === "hns-primary";
  if (ingress.tls.kind === "hns-primary") {
    await checkPrimaryIngress(ingress);
    assert(ingress.tls.placement?.hostFingerprint === selected.hostFingerprint, "hns_primary_binding_changed");
  }
  const release = await verifyInstalledRelease(
    selected.release,
    selected.trust,
    verificationScope,
  );
  assert(
    release.schema === "pirate.complete-linux-web2-release/1",
    "explicit_web2_release_required",
  );
  assert(
    canonicalDigest(
      verifyRecord(selected.applicationRelease, selected.trust),
    ) === canonicalDigest(web2ApplicationReleaseBody(release)),
    "application_release_identity_changed",
  );
  assert(
    lease.installationId === release.graph.installationId &&
      selected.target.installationId === lease.installationId,
  );
  assert(
    Number.isSafeInteger(selected.minimumGeneration) &&
      selected.minimumGeneration > 0 &&
      typeof now === "function",
  );
  assert(
    selected.planDirectory === release.graph.stateRoots.configuration,
    "owned_install_configuration_root_required",
  );
  assert(
    selected.target.containers.every((c) =>
      c.ports.every((p) => p.ip === "127.0.0.1"),
    ),
    "private_application_ports_required",
  );
  assert(
    selected.target.containers.some(
      (c) =>
        c.imageId === release.imageId &&
        c.ports.some((p) => p.host === Number(new URL(ingress.upstream).port)),
    ),
    "actual_private_application_upstream_required",
  );
  await privateDirectory(selected.nativeRuntimeDirectory);
  assert(
    selected.target.allowedWritableRoots.some(
      (root) =>
        selected.nativeRuntimeDirectory === root ||
        selected.nativeRuntimeDirectory.startsWith(root + "/"),
    ),
    "owned_native_runtime_directory_required",
  );
  const nativeLaunchFile = join(selected.planDirectory, "web2-launch.json"),
    execution = installedExecutionPaths(release);
  assert(
    selected.target.containers.some(
      (c) =>
        c.imageId === release.imageId &&
        canonicalDigest(c.argv) ===
          canonicalDigest([
            execution.node,
            join(release.root, "full-launch.mjs"),
            nativeLaunchFile,
          ]),
    ),
    "exact_web2_native_launch_required",
  );
  const targetDigest = web2TargetDigest(
      selected.target,
      ingress,
      selected.nativeRuntimeDirectory,
    ),
    originalPath = join(selected.planDirectory, "web2-original.json"),
    originalNativePath = join(selected.planDirectory, "web2-original-native.json"),
    upgradePath = join(selected.planDirectory, "web2-upgrade.json"),
    completedUpgradePath = join(selected.planDirectory, "web2-upgrade-completed.json"),
    activationFile = join(
      dirname(selected.currentAdmissionFile),
      "web2-publishing-activation.json",
    ),
    restartIntentPath = join(
      selected.planDirectory,
      "web2-publishing-activation-restart.json",
    ),
    appliedReceiptPath = join(
      selected.planDirectory,
      "web2-publishing-activation-applied.json",
    ),
    privatePracticeActivationFile = join(
      dirname(selected.currentAdmissionFile),
      "web2-private-practice-activation.json",
    ),
    privatePracticeRestartIntentPath = join(
      selected.planDirectory,
      "web2-private-practice-activation-restart.json",
    ),
    privatePracticeAppliedReceiptPath = join(
      selected.planDirectory,
      "web2-private-practice-activation-applied.json",
    );
  async function readSignedPrivatePracticeActivation(
    body: Web2InstallPlan,
  ): Promise<{ digest: string; body: Web2PrivatePracticeActivation } | null> {
    if (!selected.privatePracticeTemplate) return null;
    let raw: string;
    try {
      raw = await readPrivateText(privatePracticeActivationFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (raw.length === 0) return null;
    try {
      const verified = web2PrivatePracticeActivationBody(
        verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, selected.trust),
        body,
        selected.privatePracticeTemplate,
      );
      return { digest: canonicalDigest(verified), body: verified };
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("web2_private_practice_activation_changed", 409);
    }
  }
  async function readStrictPrivatePracticeRestartIntent(
    body: Web2InstallPlan,
  ): Promise<PrivatePracticeActivationRestartIntent | null> {
    let raw: string;
    try {
      raw = await readPrivateText(privatePracticeRestartIntentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CommunityError(
        "web2_private_practice_activation_state_ambiguous",
        409,
      );
    }
    const row =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const planDigest = canonicalDigest(body);
    insist(
      row !== null &&
        row.schema === "pirate.web2-private-practice-activation-restart/1" &&
        row.planId === body.planId &&
        row.planDigest === planDigest &&
        typeof row.activationDigest === "string" &&
        row.activationDigest.length > 0 &&
        row.activationDigest.length <= 256 &&
        Array.isArray(row.containers) &&
        row.containers.length > 0 &&
        row.containers.every(
          (c) =>
            c !== null &&
            typeof c === "object" &&
            !Array.isArray(c) &&
            typeof (c as Record<string, unknown>).key === "string" &&
            typeof (c as Record<string, unknown>).id === "string" &&
            typeof (c as Record<string, unknown>).running === "boolean" &&
            typeof (c as Record<string, unknown>).startedAt === "string",
        ),
      "web2_private_practice_activation_state_ambiguous",
      409,
    );
    return parsed as PrivatePracticeActivationRestartIntent;
  }
  async function readSignedPublishingActivation(
    body: Web2InstallPlan,
  ): Promise<{ digest: string; body: Web2PublishingActivation } | null> {
    let raw: string;
    try {
      raw = await readPrivateText(activationFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (raw.length === 0) return null;
    try {
      const verified = web2PublishingActivationBody(
        verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, selected.trust),
        body,
      );
      return { digest: canonicalDigest(verified), body: verified };
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("web2_publishing_activation_changed", 409);
    }
  }
  async function readStrictRestartIntent(
    body: Web2InstallPlan,
  ): Promise<PublishingActivationRestartIntent | null> {
    let raw: string;
    try {
      raw = await readPrivateText(restartIntentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CommunityError("web2_publishing_activation_state_ambiguous", 409);
    }
    const row =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const planDigest = canonicalDigest(body);
    insist(
      row !== null &&
        row.schema === "pirate.web2-publishing-activation-restart/1" &&
        row.planId === body.planId &&
        row.planDigest === planDigest &&
        typeof row.activationDigest === "string" &&
        row.activationDigest.length > 0 &&
        row.activationDigest.length <= 256 &&
        Array.isArray(row.containers) &&
        row.containers.length > 0 &&
        row.containers.every(
          (c) =>
            c !== null &&
            typeof c === "object" &&
            !Array.isArray(c) &&
            typeof (c as Record<string, unknown>).key === "string" &&
            typeof (c as Record<string, unknown>).id === "string" &&
            typeof (c as Record<string, unknown>).running === "boolean" &&
            typeof (c as Record<string, unknown>).startedAt === "string",
        ),
      "web2_publishing_activation_state_ambiguous",
      409,
    );
    return parsed as PublishingActivationRestartIntent;
  }
  let controller = await createLocalController(selected.target, lease);
  // Each Docker command has its own limit. A clock over several of them would
  // also count the evidence saved in between and fail a start on a slow disk.
  const serviceStop = signal ?? new AbortController().signal;
  // Creating or restarting containers has no clock of its own either: each
  // Docker command in it has a limit. A service stop does not cut it short,
  // because a half-created container is refused at the next start.
  const unhurried = new AbortController().signal;
  // A restart changes StartedAt for both features. An unchanged companion
  // must already have been applied on these instances, or be covered by the
  // exact restart intent being resumed. Never certify a staged file on sight.
  type Applied =
    | PublishingActivationAppliedReceipt
    | PrivatePracticeActivationAppliedReceipt;
  type Before = Awaited<ReturnType<typeof controller.inspect>>;
  async function companionApplied(
    kind: "publishing" | "practice",
    plan: Web2InstallPlan,
    before: Before,
    primary: Applied | null | undefined,
    intent:
      | PublishingActivationRestartIntent
      | PrivatePracticeActivationRestartIntent
      | null,
    activationDigest: string,
    companion: string | undefined,
  ) {
    const publishing = kind === "publishing";
    type Pair = {
      privatePracticeActivationDigest?: string;
      publishingActivationDigest?: string;
    };
    const field: keyof Pair = publishing
      ? "privatePracticeActivationDigest"
      : "publishingActivationDigest";
    const otherField: keyof Pair = publishing
      ? "publishingActivationDigest"
      : "privatePracticeActivationDigest";
    const pin = (record: Pair | null | undefined, key: keyof Pair) =>
      record?.[key];
    const changed = "web2_activation_companion_changed";
    if (intent) insist(pin(intent, field) === companion, changed, 409);
    if (!selected.privatePracticeTemplate) {
      insist(!companion && pin(primary, field) === undefined, changed, 409);
      return false;
    }
    const opposite = publishing
      ? await readStrictPrivatePracticeRestartIntent(plan)
      : await readStrictRestartIntent(plan);
    insist(opposite === null, changed, 409);
    if (!companion) {
      // A missing activation cannot supersede an existing applied receipt.
      // Even JSON null or a dangling link is evidence of a partial state.
      const oppositeReceipt = publishing
        ? "web2-private-practice-activation-applied.json"
        : "web2-publishing-activation-applied.json";
      insist(
        pin(primary, field) === undefined &&
          !(await readdir(selected.planDirectory)).includes(oppositeReceipt),
        changed,
        409,
      );
      return false;
    }
    // The first setup attaches publishing without a restart, and the restart of
    // the practice activation loads both. The caller then writes both receipts.
    // Any earlier receipt, even an unreadable one, means that this is not it.
    if (!publishing && plan.generation === 1 && !selected.activeUpgrade) {
      const saved = await readdir(selected.planDirectory);
      if (!saved.includes("web2-publishing-activation-applied.json") &&
          !saved.includes("web2-private-practice-activation-applied.json")) return false;
    }
    const other = await optionalRecord<Applied>(
      publishing ? privatePracticeAppliedReceiptPath : appliedReceiptPath,
    );
    const expected = publishing
      ? "pirate.web2-private-practice-activation-applied/1"
      : "pirate.web2-publishing-activation-applied/1";
    const planDigest = canonicalDigest(plan);
    const containers = before.resources.map(({ spec, actual }) => ({
      key: spec.key,
      id: actual!.Id,
      startedAt: actual!.State.StartedAt,
    }));
    const running = (receipt: Applied) =>
      before.resources.every(
        ({ actual }) =>
          actual!.State.Running &&
          typeof actual!.State.StartedAt === "string" &&
          actual!.State.StartedAt.length > 0,
      ) && canonical(receipt.containers) === canonical(containers);
    insist(
      other &&
        other.schema === expected &&
        other.planId === plan.planId &&
        other.planDigest === planDigest &&
        other.activationDigest === companion &&
        Array.isArray(other.containers) &&
        other.containers.length === containers.length &&
        other.containers.every(
          (row, i) =>
            row?.key === containers[i].key && row.id === containers[i].id,
        ),
      changed,
      409,
    );
    const current = running(other);
    const saved =
      primary &&
      primary.schema ===
        (publishing
          ? "pirate.web2-publishing-activation-applied/1"
          : "pirate.web2-private-practice-activation-applied/1") &&
      primary.planId === plan.planId &&
      primary.planDigest === planDigest &&
      Array.isArray(primary.containers);
    // After an ordinary stop, start or restart neither receipt names the
    // present lifetime. The companion was still applied to these containers,
    // so the installer's own restart may attest both again. Nothing is
    // certified here: the caller sees an activation that is not yet covered.
    const restartedSince =
      !intent &&
      !(saved && running(primary)) &&
      recordedLifetime(other.containers, containers) !== null;
    insist(
      current ||
        (saved && running(primary) && pin(primary, field) === companion) ||
        (intent && intent.activationDigest === activationDigest) ||
        restartedSince,
      changed,
      409,
    );
    return (
      !intent &&
      saved &&
      primary.activationDigest === activationDigest &&
      current &&
      pin(other, otherField) === activationDigest
    );
  }
  let closed = false,
    busy = false,
    watcherWorks = false,
    edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  let ingressFailure: IngressStartupFailure | undefined;
  async function stopPrimary() {
    if (!primary || !edge) return;
    // Keep custody until the original child is proven absent.
    await edge.stop();
    edge = undefined;
  }
  let inFlightActivation:
    | { key: string; promise: Promise<LinuxWeb2Observation> }
    | undefined;
  let inFlightPrivatePracticeActivation:
    | {
        key: string;
        promise: Promise<LinuxWeb2Observation & { restartElapsedMs?: number }>;
      }
    | undefined;
  let idle = Promise.resolve(),
    finish: () => void = () => {};
  const open = async () => {
    assert(!closed && !signal?.aborted, "web2_installer_closed_or_cancelled");
    await lease.assertHeld();
  };
  /** One operation at a time; a second one is refused. The service's own watcher
   * is waited for, because nobody asked for its work and it mostly ends within
   * a second. Only the first operation that waited goes on. */
  const exclusive = async <T>(action: () => Promise<T>, byWatcher = false) => {
    if (watcherWorks && !byWatcher)
      await untilStopped(Promise.race([idle, delay(APP_WATCH_WAIT_MS, undefined, { ref: false })]));
    assert(!busy, "web2_installation_operation_in_progress");
    busy = true;
    watcherWorks = byWatcher;
    idle = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      return await action();
    } finally {
      busy = false;
      watcherWorks = false;
      finish();
    }
  };
  /** Reads of the release files and of the chain cannot be cancelled, and a
   * stalled chain can take minutes. They change nothing, so a service stop does
   * not wait for them: systemd would kill it before it gives its lease back. */
  const untilStopped = async <T>(read: Promise<T>): Promise<T> => {
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(new Error("web2_installer_closed_or_cancelled"));
    });
    if (serviceStop.aborted) stop();
    serviceStop.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([read, stopped]);
    } finally {
      serviceStop.removeEventListener("abort", stop);
    }
  };
  let openStop: string | undefined,
    restarts = 0;
  const rounds = createAppRounds(lease);
  /** The stop is over, by a start of this service or by somebody else's. */
  const appRuns = async (byService: boolean, evidence = lease) => {
    if (openStop === undefined) return;
    openStop = undefined;
    if (byService) restarts++;
    logAppEvent("web2-app-started", { byService, restarts });
    await evidence.record("web2-app-started", { byService, restarts });
  };
  const appWatch = createWeb2AppWatch({
    busy: () => busy || closed || signal?.aborted === true,
    ingressMissing: () => !edge || edge.exited(),
    ended: () => revoke?.("application_ended"),
    repair: () => exclusive(repairStoppedApp, true),
    answers: () => new Promise<boolean>((resolve) => {
      const { hostname, port } = new URL(ingress.upstream);
      const socket = connect({ host: hostname, port: Number(port), timeout: 2_000 });
      const end = (answer: boolean) => { socket.destroy(); resolve(answer); };
      socket.once("connect", () => end(true)).once("timeout", () => end(false)).once("error", () => end(false));
    }),
  });
  /** Every start of this service is watched from then on, whether it started
   * the application or found it running. */
  async function startApp(...input: Parameters<typeof controller.start>) {
    const state = await controller.start(...input);
    appWatch.watch(state.resources);
    await appRuns(true);
    return state;
  }
  /** The application stopped while this service runs. Start the same container
   * again with the authority checks of a service start. An upgrade, a backup or
   * a restore cannot be under way: each needs the lease that this service holds.
   * Its journal and its maintenance guard would still refuse here. */
  async function repairStoppedApp() {
    assert(!ingressFailure, "original_ingress_custody_unresolved");
    if (primary) await checkPrimaryIngress(ingress, stopPrimary);
    await open();
    await assertNoInProgressWeb2Upgrade(selected.planDirectory);
    const activating = (await optionalRecord(restartIntentPath)) !== null ||
      (await optionalRecord(privatePracticeRestartIntentPath)) !== null;
    if (activating && edge && !edge.exited()) return "activation_unfinished" as const;
    const round = await rounds.begin();
    try {
      return await startStoppedApp(round, activating);
    } catch (error) {
      await round.record("web2-app-restart-failed", { reason: appFailureReason(error), restarts }).catch(() => {});
      throw error;
    }
  }
  async function startStoppedApp(round: OperationLease, activating: boolean) {
    // Docker can come back with a new socket. Accept it as a service start would.
    if (!(await controller.socketUnchanged()))
      controller = await createLocalController(selected.target, lease);
    const own = await createLocalController(selected.target, round);
    const state = await own.inspect(serviceStop);
    const stopped = state.resources.filter((row) => row.actual && !row.actual.State.Running);
    const running = !stopped.length && state.resources.every((row) => row.actual);
    // Only activation may start a stopped container while its intent exists.
    // A running one can still recover its listener.
    if (activating && !running) return "activation_unfinished" as const;
    if (running && edge && !edge.exited()) {
      appWatch.watch(state.resources);
      await appRuns(false, round);
      return "running" as const;
    }
    for (const { spec, actual } of stopped) {
      const byHand = await own.stoppedByHand(actual, serviceStop);
      const startedAt = String(actual.State.StartedAt ?? "");
      const facts = {
        key: spec.key, byHand, exitCode: Number(actual.State.ExitCode),
        outOfMemory: actual.State.OOMKilled === true,
      };
      if (openStop !== startedAt + byHand) logAppEvent("web2-app-stopped", facts);
      openStop = startedAt + byHand;
      // Every round says it, because the records of earlier rounds are removed.
      await round.record("web2-app-stopped", { ...facts, id: String(actual.Id), startedAt, restarts });
      if (byHand) return "stopped_by_hand" as const;
    }
    const scope = createInstalledArtifactVerificationScope();
    const { body, originalBody } = selected.activeUpgrade
      ? await loadActiveUpgrade()
      : await load(selectionFor(verifyRecord(
          await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath), selected.trust)));
    if (!selected.activeUpgrade)
      assert(canonicalDigest(await readStartIntent()) === canonicalDigest(startIntent(body)), "original_start_intent_changed");
    const current = async () => {
      const { host } = await authorize(body.draft, body.planId, body.generation, false, scope, own);
      if (running) assert(host.resources.every(r => r.actual?.State.Running), "original_resources_not_running");
      return host;
    };
    // start checks maintenance and container state even when no start is
    // needed. The check above refuses a stop that raced this listener repair.
    const after = await own.start(serviceStop, current);
    if (primary || !edge || edge.exited()) {
      await waitForUpstreamReadiness(body, originalBody, current);
      await ensurePublicIngress(body, current);
    }
    appWatch.watch(after.resources);
    await appRuns(!running, round);
    return running ? "running" as const : "started" as const;
  }
  const admissionReader = (draft: LinuxWeb2Draft, planId?: string, retainedGeneration = selected.minimumGeneration) =>
    () =>
      readWeb2HostAdmission({
        path: selected.currentAdmissionFile,
        trust: selected.trust,
        now,
        installationId: lease.installationId,
        draft,
        releaseArtifactDigest: release.artifactDigest,
        targetDigest,
        hostFingerprint: selected.hostFingerprint,
        minimumGeneration: Math.max(
          selected.minimumGeneration,
          retainedGeneration,
        ),
        ...(planId ? { planId } : {}),
      });
  async function authorize(
    draft: LinuxWeb2Draft,
    planId?: string,
    retainedGeneration = selected.minimumGeneration,
    expectTemplateRevision = false,
    verificationScope?: InstalledArtifactVerificationScope,
    using = controller,
  ) {
    await open();
    assert(
      draft.origin === ingress.origin &&
        canonicalDigest(draft.deployment) ===
          canonicalDigest(JSON.parse(release.graph.directoryRuntimeBinding)),
      "installed_web2_deployment_changed",
    );
    await untilStopped(verifyInstalledRelease(
      selected.release,
      selected.trust,
      verificationScope,
    ));
    const host = admissionReader(draft, planId, retainedGeneration);
    await host();
    let effectiveChain = chain;
    const originalRecord =
      await optionalRecord<SignedRecord<Web2InstallPlan>>(originalPath);
    const originalPlan =
      originalRecord && verifyRecord(originalRecord, selected.trust);
    const first = !selected.activeUpgrade && selected.minimumGeneration === 1 &&
      retainedGeneration === 1 && (!originalPlan || originalPlan.generation === 1);
    const initialSetup = chain.initialSetup === true && first &&
      await untilStopped(pendingWeb2Setup(chain.client, originalPlan ?? null));
    if (selected.privatePracticeTemplate) {
      if (originalPlan || await returnPermitted(selected.planDirectory, selected.trust, {
        installationId: release.graph.installationId, durableScope: release.graph.durableScope,
        communityId: draft.enrollment.communityId, hostFingerprint: selected.hostFingerprint,
      })) {
        const signedPrivatePractice = originalPlan &&
          await readSignedPrivatePracticeActivation(originalPlan);
        if (signedPrivatePractice) {
          effectiveChain = ownWeb2ChainAuthority({
            ...chain,
            ...(first && signedPrivatePractice.body.configurationRevision === 2
              ? { activationTransaction: signedPrivatePractice.body.activationTransactionHash } : {}),
            privatePracticeRevision: web2PrivatePracticeRevisionBinding(
              signedPrivatePractice.body.privatePractice,
            ),
          });
        } else if (expectTemplateRevision && !selected.wizardDirectory) {
          effectiveChain = ownWeb2ChainAuthority({
            ...chain,
            privatePracticeRevision: web2PrivatePracticeRevisionBinding(
              selected.privatePracticeTemplate,
            ),
          });
        } else if (selected.wizardDirectory) {
          const pending = await untilStopped(readConfirmedPendingPrivatePracticeActivation({
            wizardDirectory: selected.wizardDirectory,
            privatePracticeActivationFile,
            privatePracticeTemplate: selected.privatePracticeTemplate,
            draft,
            chain: { ...chain, initialSetup },
            firstActivation: first,
          }));
          if (pending) {
            effectiveChain = ownWeb2ChainAuthority({
              ...chain,
              ...(first ? { activationTransaction: pending.activationTransactionHash } : {}),
              privatePracticeRevision: pending.revisionBinding,
            });
          }
        }
      }
    }
    let registrationWitness: Hex | undefined;
    // The registration and the host do not depend on each other. Both have ended
    // before either refusal is reported.
    const [chainRead, hostRead] = await Promise.allSettled([untilStopped(authenticateWeb2InstallEnrollment(
      { ...effectiveChain, initialSetup,
        registrationMayMove: registrationRecordedOnInclusion(originalPlan) },
      draft,
      (raw) => {
        if (needsRegistrationWitness(draft)) registrationWitness = raw;
      },
      originalPlan && canonicalDigest(originalPlan.draft) === canonicalDigest(draft)
        ? approvalAcceptedAt(originalPlan)
        : undefined,
    )), using.inspectHost(serviceStop)]);
    if (chainRead.status === "rejected") throw chainRead.reason;
    if (hostRead.status === "rejected") throw hostRead.reason;
    const evidence = chainRead.value,
      actual = hostRead.value;
    checkInstalledHost(actual);
    const admission = await host();
    await open();
    return { evidence, admission, registrationWitness, host: actual };
  }
  function checkInstalledHost(actual: Awaited<ReturnType<typeof controller.inspectHost>>) {
    assert(
      actual.supported && actual.fingerprint === selected.hostFingerprint,
      "web2_installed_host_changed",
    );
  }
  /** Everything of `authorize` that this server decides: the lease, the
   * admission, the release and the actual containers. It leaves out the chain,
   * so use it only between two full checks of the same operation. */
  async function authorizeHost(
    body: Web2InstallPlan,
    verificationScope: InstalledArtifactVerificationScope,
  ) {
    await open();
    await untilStopped(verifyInstalledRelease(selected.release, selected.trust, verificationScope));
    const admitted = admissionReader(body.draft, body.planId, body.generation);
    await admitted();
    const host = await controller.inspectHost(serviceStop);
    checkInstalledHost(host);
    const admission = await admitted();
    await open();
    return { admission, host };
  }
  /** The host as one authority check found it. Pass it on only to a step that
   * follows at once. */
  type HostCheck = Awaited<ReturnType<typeof authorize>>["host"];
  async function loadActiveUpgrade(): Promise<{
    record: SignedRecord<Web2InstallPlan>;
    body: Web2InstallPlan;
    originalBody: Web2InstallPlan;
    upgradeDigest: string;
  }> {
    assert(selected.activeUpgrade, "web2_active_upgrade_missing");
    await assertNoInProgressWeb2Upgrade(selected.planDirectory);
    const originalRecord =
        await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath),
      originalBody = verifyRecord(originalRecord, selected.trust);
    const originalNative = await readPrivateJSON<Web2NativeOriginal>(
      originalNativePath,
      16 * 1024 ** 2,
    );
    await web2NativeOriginal(nativeCanonical(originalNative));
    assert.equal(
      nativeDigest(originalNative),
      selected.activeUpgrade.originalNativeDigest,
      "original_web2_native_changed",
    );
    const committedUpgrade = await readPrivateJSON<Web2NativeUpgrade>(
      upgradePath,
      16 * 1024 ** 2,
    );
    const verifiedUpgrade = await web2NativeUpgrade(
      nativeCanonical(committedUpgrade),
      nativeCanonical(originalNative),
    );
    assert.equal(
      verifiedUpgrade.upgradeDigest,
      selected.activeUpgrade.upgradeDigest,
      "active_web2_upgrade_changed",
    );
    const completed = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
      completedUpgradePath,
    );
    assert(
      completed.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
        completed.installationId === lease.installationId &&
        completed.durableScope === release.graph.durableScope &&
        completed.originalDigest === selected.activeUpgrade.originalNativeDigest &&
        completed.upgradeDigest === selected.activeUpgrade.upgradeDigest &&
        completed.targetDigest === targetDigest &&
        completed.generation === verifiedUpgrade.upgrade.record.body.generation,
      "active_web2_upgrade_receipt_mismatch",
    );
    const body = verifiedUpgrade.upgrade.record.body;
    assert(
      body.schema === "pirate.linux-web2-install-plan/1" &&
        body.planId === originalBody.planId &&
        body.installationId === lease.installationId &&
        body.durableScope === release.graph.durableScope &&
        body.releaseArtifactDigest === release.artifactDigest &&
        body.releaseSourceDigest === release.sourceDigest &&
        body.publishingAttachmentDigest ===
          selected.applicationRelease.body.publishingAttachmentDigest &&
        body.targetDigest === targetDigest &&
        body.hostFingerprint === selected.hostFingerprint &&
        Number.isSafeInteger(body.generation) &&
        body.generation >= selected.minimumGeneration,
      "active_web2_upgrade_changed",
    );
    assert(
      canonicalDigest(linuxWeb2DraftFrom(body.draft)) ===
        canonicalDigest(body.draft) &&
        canonicalDigest(originalBody.draft) === canonicalDigest(body.draft),
      "original_web2_draft_changed",
    );
    return {
      record: verifiedUpgrade.upgrade.record,
      body,
      originalBody,
      upgradeDigest: verifiedUpgrade.upgradeDigest,
    };
  }
  async function load(selection: LinuxWeb2PlanSelection) {
    await open();
    assert(Object.keys(selection).sort().join(",") === "planDigest,planId");
    if (selected.activeUpgrade) {
      const active = await loadActiveUpgrade();
      assert(
        active.body.planId === selection.planId &&
          (canonicalDigest(active.body) === selection.planDigest ||
            canonicalDigest(active.originalBody) === selection.planDigest),
        "original_web2_installation_changed",
      );
      return {
        record: active.record,
        body: active.body,
        originalBody: active.originalBody,
        // A Wizard journal keeps naming the plan its owner reviewed, which an
        // in-place upgrade supersedes without rewriting. Its selection selects
        // the upgraded installation, but retains its own plan and approval.
        selectedBody:
          canonicalDigest(active.body) === selection.planDigest
            ? active.body
            : active.originalBody,
      };
    }
    const record =
        await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath),
      body = verifyRecord(record, selected.trust);
    assert.deepEqual(Object.keys(body).sort(), ["schema","planId","installationId","durableScope","generation","draft","releaseArtifactDigest","releaseSourceDigest","targetDigest","hostFingerprint","enrollment","registrationAuthority",...(Object.hasOwn(body,"publishingAttachmentDigest") ? ["publishingAttachmentDigest"] : [])].sort(),"original_web2_installation_fields_changed");
    assert(
      body.schema === "pirate.linux-web2-install-plan/1" &&
        body.planId === selection.planId &&
        canonicalDigest(body) === selection.planDigest &&
        body.installationId === lease.installationId &&
        body.durableScope === release.graph.durableScope &&
        body.releaseArtifactDigest === release.artifactDigest &&
        body.releaseSourceDigest === release.sourceDigest &&
        body.publishingAttachmentDigest === selected.applicationRelease.body.publishingAttachmentDigest &&
        body.targetDigest === targetDigest &&
        body.hostFingerprint === selected.hostFingerprint,
      "original_web2_installation_changed",
    );
    assert(
      Number.isSafeInteger(body.generation) &&
        body.generation >= selected.minimumGeneration,
      "original_web2_generation_invalid",
    );
    assert(
      canonicalDigest(linuxWeb2DraftFrom(body.draft)) ===
        canonicalDigest(body.draft),
    );
    return { record, body, originalBody: body, selectedBody: body };
  }
  const selectionFor = (p: Web2InstallPlan) => ({
    planId: p.planId,
    planDigest: canonicalDigest(p),
  });
  function summary(p: Web2InstallPlan): LinuxWeb2PlanSummary {
    return {
      ...selectionFor(p),
      installationId: p.installationId,
      binding: {
        generation: p.generation,
        planId: p.planId,
        durableScope: p.durableScope,
        releaseArtifactDigest: p.releaseArtifactDigest as Hex,
        releaseSourceDigest: p.releaseSourceDigest as Hex,
        targetDigest: p.targetDigest,
        hostFingerprint: p.hostFingerprint,
      },
      summary: {
        name: p.draft.name,
        origin: p.draft.origin,
        communityId: p.draft.enrollment.communityId,
        controller: p.draft.configuration.controller,
        publisher: p.draft.configuration.publisher,
        registrationTransaction:
          p.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
            ? p.enrollment.transactionHash
            : null,
        verifiedListing: false,
        namesEnabled: false,
        learningEnabled: false,
        danceEnabled: false,
      },
    };
  }
  function activationReadback(
    body: Web2InstallPlan,
    publishing: Web2PublishingActivation | undefined,
    practice?: Web2PrivatePracticeActivation,
  ) {
    if (!publishing || body.generation !== 1 || selected.minimumGeneration !== 1 ||
        selected.activeUpgrade || (practice && practice.configurationRevision !== 2)) return;
    return {
      draftDigest: hashJson(body.draft),
      attachment: publishing.attachment.digest,
      configurationSha256: practice?.configurationSha256 ?? hashJson(body.draft.configuration),
      activationTransactionHash: practice?.activationTransactionHash ?? null,
      study: Boolean(practice?.privatePractice.learning?.study),
      karaoke: Boolean(practice?.privatePractice.learning?.karaoke),
      dance: Boolean(practice?.privatePractice.dance),
    };
  }
  /** The signed activation binds the original plan, which an upgrade supersedes
   * without replacing. Everything else here describes the active plan. */
  async function installationProbe(body: Web2InstallPlan, originalBody: Web2InstallPlan) {
    const signedPrivatePractice =
      await readSignedPrivatePracticeActivation(originalBody);
    const first = body.generation === 1 && selected.minimumGeneration === 1 && !selected.activeUpgrade;
    const initialSetup = first && chain.initialSetup === true && await pendingWeb2Setup(chain.client, body);
    const confirming = initialSetup || Boolean(first && signedPrivatePractice &&
      await pendingWeb2Activation(chain.client, signedPrivatePractice.body.activationTransactionHash));
    if (body.enrollment.schema !== "pirate.linux-web2-installation-authorization/1" && !confirming)
      return undefined;
    const pendingPrivatePractice =
      !signedPrivatePractice &&
      selected.privatePracticeTemplate &&
      selected.wizardDirectory
        ? await readConfirmedPendingPrivatePracticeActivation({
            wizardDirectory: selected.wizardDirectory,
            privatePracticeActivationFile,
            privatePracticeTemplate: selected.privatePracticeTemplate,
            firstActivation: first,
            draft: originalBody.draft,
            chain: { ...chain, initialSetup },
          })
        : null;
    const configuration = signedPrivatePractice
      ? {
          ...body.draft.configuration,
          configurationRevision:
            signedPrivatePractice.body.configurationRevision,
          learningRecords: signedPrivatePractice.body.learningRecords,
        }
      : pendingPrivatePractice
        ? {
            ...body.draft.configuration,
            configurationRevision: pendingPrivatePractice.configurationRevision,
            learningRecords: pendingPrivatePractice.learningRecords,
          }
        : body.draft.configuration;
    if (signedPrivatePractice) {
      assert(
        hashJson(configuration) ===
          signedPrivatePractice.body.configurationSha256,
        "web2_private_practice_activation_config_mismatch",
      );
    } else if (pendingPrivatePractice) {
      assert(
        hashJson(configuration) === pendingPrivatePractice.configurationSha256,
        "web2_private_practice_activation_config_mismatch",
      );
    }
    return {
      enrollmentId: body.draft.enrollment.enrollmentId,
      configuration,
      confirming,
      // The running application was started without this approval. It answers
      // with the configuration before it until the safe block has it.
      unsigned: Boolean(pendingPrivatePractice &&
        await pendingWeb2Activation(chain.client, pendingPrivatePractice.activationTransactionHash)),
      generation: body.generation,
      planId: body.planId,
      durableScope: body.durableScope,
      releaseArtifactDigest: body.releaseArtifactDigest as Hex,
      releaseSourceDigest: body.releaseSourceDigest as Hex,
      targetDigest: body.targetDigest,
      hostFingerprint: body.hostFingerprint,
    };
  }
  async function observation(
    selection: LinuxWeb2PlanSelection,
    verificationScope = createInstalledArtifactVerificationScope(),
    checked?: HostCheck,
    finalActivation = false,
  ): Promise<LinuxWeb2Observation> {
    const started = performance.now();
    let step = "host";
    const report = (code: string, httpStatus: number | null) =>
      console.warn({ step, elapsedMs: Math.round(performance.now() - started), httpStatus, code });
    const { body, originalBody, selectedBody } = await load(structuredClone(selection));
    const base = { ...selectionFor(selectedBody), installationId: body.installationId };
    try {
      if (primary) await checkPrimaryIngress(ingress, stopPrimary);
      const { host: state, evidence } = checked && !primary
        ? { host: checked, evidence: undefined }
        : await authorize(body.draft, body.planId, body.generation, false, verificationScope);
      if (!selected.activeUpgrade) {
        const intent = await optionalRecord(
          join(selected.planDirectory, "web2-start-intent.json"),
        );
        if (!intent) {
          assert(
            state.resources.every((r) => r.actual === null),
            "unrecorded_installation_effect",
          );
          return { ...base, state: "prepared" };
        }
      }
      if (!state.resources.every((r) => r.actual?.State.Running)) {
        if (finalActivation) report("original_resources_not_running", null);
        return {
          ...base,
          state: "unavailable",
          reason: "original_resources_not_running",
        };
      }
      assert(
        edge &&
          sameProcess(
            edge.identity,
            await processIdentity(edge.identity.hostPid),
          ),
        "original_ingress_not_running",
      );
      step = "expectation";
      const probe = await installationProbe(body, originalBody);
      const communityId = body.draft.enrollment.communityId;
      const proof = primary ? primaryReadback(ingress, communityId, evidence, probe) : undefined;
      const openToMembers = !proof || await edge.recheckPrimary(communityId, proof);
      step = "proof";
      // The pinned installation challenge already verified this exact proof.
      // Registered sites still need the ordinary readback as well as the client.
      for (let pass = 0; openToMembers && proof?.kind !== "installation"; pass++) {
        const attempt = { tlsEstablished: false, httpStatus: null, socketTimeoutObserved: false, emptyBootResponse: false };
        try {
          await inspectCommunityIngress(ingress, body.draft.enrollment.communityId, true, undefined, probe, attempt);
          break;
        } catch (error) {
          if (!finalActivation) throw error;
          const code = ingressAttemptClass(error, attempt);
          const transient = attempt.emptyBootResponse || (attempt.httpStatus === null &&
            (attempt.socketTimeoutObserved || ["connection_refused", "connection_reset", "pipe"].includes(code)));
          report(transient ? code : "proof_refused", attempt.httpStatus);
          if (!transient || !probe) throw error;
          if (pass > 0) throw new CommunityError("web2_activation_readback_pending", 503);
        }
      }
      step = "authority";
      const after = await authorize(body.draft, body.planId, body.generation, false, verificationScope);
      if (primary) assert(after.evidence.schema === evidence?.schema, "hns_primary_registration_changed");
      step = "ingress";
      assert(
        sameProcess(
          edge.identity,
          await processIdentity(edge.identity.hostPid),
        ),
        "original_ingress_not_running",
      );
      return { ...base, state: "running" };
    } catch (error) {
      if (finalActivation) {
        if (step === "proof" && error instanceof CommunityError && error.code === "web2_activation_readback_pending")
          throw error;
        if (step !== "proof") report("check_refused", null);
        throw new CommunityError("web2_activation_readback_refused", 409);
      }
      return {
        ...base,
        state: "unavailable",
        reason: "installation_authority_or_readback_unavailable",
      };
    }
  }
  /** Checks the authority right before a start and once more after it. A caller
   * whose ingress already runs gets one check. `justMade` is the full check that
   * the caller made with nothing in between. It serves as the one before the
   * first start, and never after it or for a second try. Returns the last one. */
  async function ensurePublicIngress(
    body: Web2InstallPlan,
    current: () => Promise<HostCheck>,
    whileRunning = current,
    justMade?: HostCheck,
  ) {
    const communityId = body.draft.enrollment.communityId;
    if (primary) {
      await checkPrimaryIngress(ingress, stopPrimary);
      justMade = undefined;
    }
    let last: HostCheck | undefined;
    const check = async () => {
      last = justMade ?? await current();
      justMade = undefined;
    };
    try {
      if (edge) {
        justMade = undefined;
        last = await whileRunning();
        const actual = await processIdentity(edge.identity.hostPid);
        if (actual === null) edge = undefined;
        else assert(sameProcess(edge.identity, actual), "original_ingress_identity_unavailable");
      }
      const currentProof = async () => {
        const { evidence } = await authorize(body.draft, body.planId, body.generation);
        // Only the original installation can precede registration.
        const probe = !selected.activeUpgrade && evidence.schema === "pirate.linux-web2-installation-authorization/1"
          ? await installationProbe(body, body) : undefined;
        const proof = primaryReadback(ingress, communityId, evidence, probe);
        if (proof.kind === "client") proof.identity = { communityId,
          installationId: body.draft.configuration.installationId, enrollmentId: body.draft.enrollment.enrollmentId };
        return proof;
      };
      const proof = primary ? await currentProof() : undefined;
      if (edge && proof) await edge.recheckPrimary(communityId, proof);
      if (!edge) edge = await startPublicIngress(ingress, lease, check, communityId, proof, primary ? currentProof : undefined,
        () => revoke?.("member_gate_closed"));
    } catch (error) {
      if (error instanceof IngressStartupFailure) ingressFailure = error;
      throw error;
    }
    return last;
  }
  async function waitForUpstreamReadiness(
    body: Web2InstallPlan,
    originalBody: Web2InstallPlan,
    current: (answered: boolean) => Promise<unknown>,
  ) {
    let ingressWait: CommunityIngressWaitObservation | undefined;
    try {
      const probe = await installationProbe(body, originalBody);
      await waitForCommunityIngress(
        ingress,
        body.draft.enrollment.communityId,
        current,
        probe,
        { observe: (obs) => { ingressWait = obs; } },
      );
      return probe;
    } finally {
      if (ingressWait)
        await writeFile(
          join(selected.planDirectory, "web2-ingress-wait-observation.json"),
          JSON.stringify(ingressWait, null, 2) + "\n",
          { mode: 0o600 },
        ).catch(() => {});
    }
  }
  let approved: { planDigest: string; again(): Promise<void> } | undefined;
  const returning = () => hasCommunityReturn(selected.planDirectory, selected.target.maintenanceDirectory);
  const startIntent = (body: Web2InstallPlan) => ({ ...selectionFor(body), targetDigest, installationId: body.installationId });
  const startFile = join(selected.planDirectory, "web2-start-intent.json");
  async function readStartIntent() {
    if (!(await readdir(selected.planDirectory)).includes("web2-start-intent.json")) return null;
    const prior = await readPrivateJSON(startFile);
    assert(prior, "original_start_intent_changed");
    return prior;
  }
  function startedBefore({ resources }: Pick<HostCheck, "resources">) {
    return resources.length > 0 && resources.every(({ actual }) => {
      const state = actual?.State;
      return state?.Running === true && state.Status === "running" ||
        state?.Status === "exited" && typeof state.StartedAt === "string" && Date.parse(state.StartedAt) > 0;
    });
  }
  function requireCreated({ resources }: Pick<HostCheck, "resources">) {
    assert(resources.length && resources.every(({ actual }) => {
      const state = actual?.State;
      return state?.Status === "created" && state.Running === false && state.Pid === 0 &&
        state.Paused === false && state.Restarting === false && state.Dead === false &&
        (state.StartedAt === "" || state.StartedAt === "0001-01-01T00:00:00Z");
    }), "community_return_server_in_use");
  }
  async function finishReturn(record: SignedRecord<Web2InstallPlan>, body: Web2InstallPlan, current: () => Promise<HostCheck>,
    created?: HostCheck) {
    const bound = (name: string) => release.graph.applicationBindings.find((row) => row.name === name)?.text;
    const paidOwner = bound("LIVE_PAID_OWNER"), hostWallet = bound("LIVE_HOST_WALLET");
    const input: Parameters<typeof finishCommunityReturn>[0] = {
      ...(ingress.tls.kind === "hns-primary" && { look: { primaryPins: ingress.tls.entrance.allowedSpkiSha256 } }),
      ...(paidOwner && hostWallet ? { live: { paidOwner, hostWallet, ...(release.graph.privatePlayback && { private: true as const }) } } : {}),
      maintenance: selected.target.maintenanceDirectory, plans: selected.planDirectory, hostFingerprint: selected.hostFingerprint,
      stores: { database: release.graph.stateRoots.database!, objects: release.graph.stateRoots.objects, telegram: release.graph.stateRoots.telegram,
        // The signed release names no store of a practice that is switched on later.
        operator: release.graph.stateRoots.operator ?? selected.privatePracticeTemplate?.learning?.karaokeOperator?.stateRoot },
      plan: nativeCanonical({ schema: "pirate.web2-native-application-original/1", record,
        release: selected.applicationRelease, trust: selected.trust, durableScope: release.graph.durableScope }),
      // verifyInstalledRelease compared this file with the signed release.
      migrationPlan: async () => JSON.parse(await readFile(release.graph.migrationPlanFile, "utf8")) as ReturnMigrationPlan,
      sourceHead: release.sourceHead,
      transactions: async (address) => chain.client.getTransactionCount({ address: address as Hex }),
      async assertStopped() {
        await lease.assertHeld();
        const host = await current();
        if (!created) {
          assert(host.resources.every((r) => r.actual === null), "community_return_server_in_use");
          assert(await readStartIntent() === null, "original_start_intent_changed");
          return;
        }
        requireCreated(host);
        assert(host.resources.every(({ actual }, i) => actual.Id === created.resources[i]?.actual.Id),
          "original_resource_binding_changed");
        assert(canonicalDigest(await readPrivateJSON(startFile)) === canonicalDigest(startIntent(body)),
          "original_start_intent_changed");
      },
      async assertApproved(plan) {
        assert(approved?.planDigest === canonicalDigest(body) && canonicalDigest(plan.record.body) === approved.planDigest,
          "community_return_not_approved");
        await approved.again();
      },
      now,
    };
    const finished = created ? null : await finishCommunityReturn(input);
    if (!finished) {
      if (!await returning()) return;
      if (created) requireCreated(created);
      assert(!await readStrictRestartIntent(body) && !await readStrictPrivatePracticeRestartIntent(body),
        "community_return_server_in_use");
      assert(approved?.planDigest === canonicalDigest(body), "community_return_not_approved");
      return recheckCommunityReturn(input);
    }
    if (finished.releaseWarning) {
      process.stderr.write(JSON.stringify({ warning: "return_release_unknown", ...finished.releaseWarning }) + "\n");
    }
    await lease.record("community-return-finished", finished);
  }
  // Each inspection leaves files behind. Only the latest rounds are kept.
  const collectorRounds = createAppRounds(lease);
  function requireMembers() {
    if (!primary) throw new CollectorClosed("primary_name_required");
    if (ingressFailure || !edge?.membersOpen()) throw new CollectorClosed("member_gate_closed");
  }
  let compared: string | undefined;
  /** The launch file is only a copy of what this service itself has verified. */
  function requireOwnRelease({ bytes, launch }: CollectorInstallationReading) {
    if (compared === bytes) return;
    if (canonicalDigest([launch.release, launch.applicationRelease]) !== canonicalDigest([selected.release, selected.applicationRelease]))
      throw new CollectorClosed("launch_release_changed");
    compared = bytes;
  }
  const collectorFiles = { planDirectory: selected.planDirectory, wizardDirectory: selected.wizardDirectory,
    maintenanceDirectory: selected.target.maintenanceDirectory,
    currentAdmissionFile: selected.currentAdmissionFile, trust: selected.trust,
    ...(selected.activeUpgrade && input.completedUpgrade ? { completedUpgrade: input.completedUpgrade } : {}) };
  const collector: Web2InstalledService["collector"] = {
    async live() {
      await open();
      requireMembers();
    },
    bytes: () => [...collectorInstallationBytes(collectorFiles), ...primaryAdmissionBytes(ingress)],
    async read() {
      await collector.live();
      const reading = await readCollectorInstallation(collectorFiles);
      // This service serves the update that it started with, or none.
      if (reading.upgrade?.active.upgradeDigest !== selected.activeUpgrade?.upgradeDigest)
        throw new CollectorClosed("installation_upgraded");
      requireOwnRelease(reading);
      const plan = verifyRecord(reading.record, selected.trust);
      await load(selectionFor(plan));
      const { configuration, enrollment } = plan.draft;
      if (await primaryAdmission(ingress, { communityId: enrollment.communityId,
        installationId: configuration.installationId, enrollmentId: enrollment.enrollmentId }, true))
        throw new CollectorClosed("primary_approval_refused");
      await collector.live();
      return reading;
    },
    async inspect(stop) {
      const own = await createLocalController(selected.target, await collectorRounds.begin());
      try {
        const { resources } = await own.inspect(AbortSignal.any([serviceStop, stop]));
        const processes = resources.map(({ actual }) => {
          const state = actual?.State, pid = Number(state?.Pid);
          if (state?.Running !== true || state.Paused || state.Restarting) throw new CollectorClosed("application_not_running");
          const ticks = startTicks(pid);
          if (ticks === null) throw new CollectorClosed("application_process_not_visible");
          return { pid, ticks };
        });
        return {
          running: resources.map(({ spec, actual }) => ({ key: spec.key, id: String(actual.Id), startedAt: String(actual.State.StartedAt) })),
          alive: () => processes.every(({ pid, ticks }) => startTicks(pid) === ticks),
        };
      } finally { await own.dispose(); }
    },
    async ended(application, stop) {
      const own = await createLocalController(selected.target, await collectorRounds.begin());
      try {
        return await own.startEnded(application, AbortSignal.any([serviceStop, stop]));
      } finally { await own.dispose(); }
    },
  };
  const service: Web2InstalledService = {
    collector,
    handshakeRedirectServed: () => edge?.servesRedirect(),
    checkRegisteredApproval: (selection, commitment, verificationScope) =>
      exclusive(async () => {
        const { body, selectedBody } = await load(structuredClone(selection));
        const check = async (scope?: InstalledArtifactVerificationScope) => {
          const { evidence } = await authorize(body.draft, body.planId, body.generation, false, scope);
          assert(evidence.schema === "pirate.linux-web2-enrollment-evidence/1", "registration_not_confirmed");
          await checkRegisteredInstallApproval(chain, body.draft, summary(selectedBody), commitment, evidence);
        };
        approved = undefined;
        await check(verificationScope);
        approved = { planDigest: canonicalDigest(selectedBody), again: () => check() };
      }),
    prepare: (value, _reselection, verificationScope) =>
      exclusive(async () => {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        const draft = linuxWeb2DraftFrom(value),
          planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
        const current = await authorize(
          draft,
          planId,
          selected.minimumGeneration,
          false,
          scope,
        );
        const old =
          await optionalRecord<SignedRecord<Web2InstallPlan>>(originalPath);
        if (old) {
          const prior = verifyRecord(old, selected.trust);
          assert(
            canonicalDigest(prior.draft) === canonicalDigest(draft),
            "original_web2_draft_changed",
          );
          await load(selectionFor(prior));
          await authorize(draft, prior.planId, prior.generation, false, scope);
          await retain(selected.planDirectory, "web2-original", old);
          return summary(prior);
        }
        const plan: Web2InstallPlan = {
          schema: "pirate.linux-web2-install-plan/1",
          planId,
          installationId: lease.installationId,
          durableScope: release.graph.durableScope,
          generation: current.admission.generation,
          draft,
          releaseArtifactDigest: release.artifactDigest,
          releaseSourceDigest: release.sourceDigest,
          ...(selected.applicationRelease.body.publishingAttachmentDigest ? {publishingAttachmentDigest:selected.applicationRelease.body.publishingAttachmentDigest} : {}),
          targetDigest,
          hostFingerprint: selected.hostFingerprint,
          enrollment: current.evidence,
          registrationAuthority: {
            registrar: chain.registrar,
            registrarRevision: String(chain.registrarRevision),
            maxSafeBlockAgeSeconds: String(chain.maxSafeBlockAgeSeconds),
          },
        };
        const signed = await signProfile(
          structuredClone(plan),
          plan.generation,
          current.registrationWitness,
        );
        assert(
          canonicalDigest(verifyRecord(signed, selected.trust)) ===
            canonicalDigest(plan),
          "web2_profile_signer_changed_body",
        );
        await authorize(draft, planId, plan.generation, false, scope);
        await retain(selected.planDirectory, "web2-original", signed);
        await lease.record("web2-original-profile-retained", summary(plan));
        return summary(plan);
      }),
    openPublicAddress: (selection, verificationScope) =>
      exclusive(async () => {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        const { body } = await load(structuredClone(selection));
        if (primary || selected.activeUpgrade || checkVacancy || ingressFailure ||
            (await readdir(selected.planDirectory)).includes("web2-start-intent.json")) return false;
        try {
          await ensurePublicIngress(body, async () =>
            (await authorize(body.draft, body.planId, body.generation, false, scope)).host);
          return true;
        } catch (error) {
          // The approval does not depend on this. An ingress that may still run
          // is kept in ingressFailure, and apply refuses it.
          process.stderr.write(JSON.stringify({ event: "early-public-ingress-unavailable",
            reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }) + "\n");
          return false;
        }
      }),
    apply: (selection, verificationScope) =>
      exclusive(async () => {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        const owned = structuredClone(selection),
          { record, body, originalBody } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        const current = async () =>
          (await authorize(body.draft, body.planId, body.generation, false, scope)).host;
        const here = async () => (await authorizeHost(body, scope)).host;
        let checked: HostCheck | undefined = await current();
        let neverStarted = false;
        if (selected.activeUpgrade) {
          await assertNoInProgressWeb2Upgrade(selected.planDirectory);
          const expectedLaunch: Web2LaunchConfiguration = {
            schema: "pirate.linux-web2-launch/1",
            release: selected.release,
            applicationRelease: selected.applicationRelease,
            trust: selected.trust,
            currentAdmissionFile: selected.currentAdmissionFile,
            minimumGeneration: body.generation,
            privateRuntimeDirectory: selected.nativeRuntimeDirectory,
            maintenanceDirectory: selected.target.maintenanceDirectory,
            upgradeDigest: selected.activeUpgrade.upgradeDigest,
          };
          const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
            nativeLaunchFile,
            16 * 1024 ** 2,
          );
          assert(
            canonicalDigest(existingLaunch) === canonicalDigest(expectedLaunch),
            "original_install_record_changed",
          );
          // A completed upgrade must already have its successor container(s) on
          // the host; control-service restart never silently recreates missing resources.
          const state = checked;
          assert(
            state.resources.every((r) => r.actual !== null),
            "original_start_effect_uncertain",
          );
          neverStarted = state.resources.every(
            (r) => r.actual.State.Status === "created",
          );
        } else {
          const intent = startIntent(body);
          const prior = await readStartIntent();
          if (prior !== null) {
            assert(canonicalDigest(prior) === canonicalDigest(intent), "original_start_intent_changed");
            // A lost create reply does not authorize creating/adopting missing resources.
            assert(checked.resources.every((r) => r.actual !== null), "original_start_effect_uncertain");
            neverStarted = checked.resources.every((r) => r.actual.State.Status === "created");
            if (!startedBefore(checked)) await finishReturn(record, body, current, checked);
          } else {
            await checkVacancy?.(body, false);
            await finishReturn(record, body, current);
            neverStarted = true;
          }
          await retain(selected.planDirectory, "web2-launch", {
            schema: "pirate.linux-web2-launch/1",
            release: selected.release,
            applicationRelease: selected.applicationRelease,
            trust: selected.trust,
            currentAdmissionFile: selected.currentAdmissionFile,
            minimumGeneration: body.generation,
            privateRuntimeDirectory: selected.nativeRuntimeDirectory,
            maintenanceDirectory: selected.target.maintenanceDirectory,
          });
          if (prior === null) {
            await retain(selected.planDirectory, "web2-start-intent", intent);
            await controller.create(unhurried, current);
            checked = undefined;
          }
        }
        if (primary) await checkPrimaryIngress(ingress, stopPrimary);
        await retainPublicIngress(ingress, lease);
        if (neverStarted) {
          await checkVacancy?.(body, true);
          checked = undefined;
        }
        // Containers that already run are only confirmed here. Starting one
        // makes a new check first.
        const running = await startApp(serviceStop, current, checked);
        // If nothing had to be started, that check is also the one before the
        // first question to the application.
        let justChecked = checked !== undefined && running === checked;
        // The wait ends with a full check, right after the application's answer.
        let atAnswer: HostCheck | undefined;
        const probe = await waitForUpstreamReadiness(body, originalBody, async (answered) => {
          atAnswer = undefined;
          if (justChecked) justChecked = false;
          else if (answered) atAnswer = await current();
          else await here();
        });
        checked = await ensurePublicIngress(body, current, current, atAnswer);
        // A running reply lets the Wizard register in this same request.
        // An address that stays unavailable gets the ordinary observation.
        if (!primary && neverStarted && !selected.activeUpgrade) {
          await waitForFirstPublicAddress(ingress, body.draft.enrollment.communityId, probe);
          checked = undefined;
        }
        return observation(owned, scope, checked);
      }),
    checkPublishingActivation: (selection, verificationScope) =>
      exclusive(async () => {
        const owned = structuredClone(selection),
          { body, originalBody } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        if (!selected.activeUpgrade) {
          const startIntent = await optionalRecord(
            join(selected.planDirectory, "web2-start-intent.json"),
          );
          if (!startIntent) return;
        }
        const probe = await installationProbe(body, originalBody);
        const { admission, host: before } = await authorize(
          body.draft,
          body.planId,
          body.generation,
          false,
          verificationScope,
        );
        for (const row of before.resources) {
          insist(
            row.actual !== null &&
              !row.actual.State.Paused &&
              !row.actual.State.Restarting &&
              !row.actual.State.Dead,
            "web2_publishing_activation_state_ambiguous",
            409,
          );
        }
        const containerCount = Math.max(1, before.resources.length);
        const allStopped = before.resources.every(
          (r) => !r.actual!.State.Running,
        );
        const requiredBufferMs = allStopped
          ? publishingActivationStartAdmissionBufferMs(
              Boolean(probe),
              containerCount,
            )
          : publishingActivationAdmissionBufferMs(Boolean(probe), containerCount);
        insist(
          admission.expiresAt - now() >= requiredBufferMs,
          "web2_host_admission_buffer_insufficient",
          409,
        );
      }),
    activatePublishing(selection, activationDigest, verificationScope) {
      assert(
        typeof activationDigest === "string" &&
          activationDigest.length > 0 &&
          activationDigest.length <= 256,
        "web2_publishing_activation_digest_invalid",
      );
      const owned = structuredClone(selection);
      const key = `${owned.planId}:${owned.planDigest}:${activationDigest}`;
      if (inFlightActivation && inFlightActivation.key === key)
        return inFlightActivation.promise;
      const run = exclusive(async () => {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        const { body, originalBody } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        if (!selected.activeUpgrade) {
          const startIntent = await optionalRecord(
            join(selected.planDirectory, "web2-start-intent.json"),
          );
          if (!startIntent) return observation(owned, scope);
        }
        const signedActivation =
          await readSignedPublishingActivation(originalBody);
        insist(
          signedActivation !== null &&
            signedActivation.digest === activationDigest,
          "web2_publishing_activation_changed",
          409,
        );
        const companion = selected.privatePracticeTemplate
          ? await readSignedPrivatePracticeActivation(originalBody)
          : null;
        const pair = companion
          ? { privatePracticeActivationDigest: companion.digest }
          : {};
        const probe = await installationProbe(body, originalBody);
        const checkCurrent = () =>
          authorize(
            body.draft,
            body.planId,
            body.generation,
            false,
            scope,
          );
        const current = async () => (await checkCurrent()).host;
        const here = async () => (await authorizeHost(body, scope)).host;
        const { admission, host: before } = await checkCurrent();
        for (const row of before.resources) {
          insist(
            row.actual !== null &&
              !row.actual.State.Paused &&
              !row.actual.State.Restarting &&
              !row.actual.State.Dead,
            "web2_publishing_activation_state_ambiguous",
            409,
          );
        }
        const planDigest = canonicalDigest(originalBody);
        const rawIntent = await readStrictRestartIntent(originalBody);
        const rawApplied =
          await optionalRecord<PublishingActivationAppliedReceipt>(
            appliedReceiptPath,
          );
        if (rawIntent) {
          insist(
            rawIntent.containers.length === before.resources.length &&
              before.resources.every((r) => {
                const recorded = rawIntent.containers.find(
                  (c) => c.key === r.spec.key,
                );
                return recorded !== undefined && recorded.id === r.actual!.Id;
              }),
            "web2_publishing_activation_state_ambiguous",
            409,
          );
        }
        const matchingIntent =
          rawIntent && rawIntent.activationDigest === activationDigest
            ? rawIntent
            : null;
        // Only an exact verified receipt for this activationDigest and these
        // exact running container instances (id + StartedAt) proves the running
        // service already loaded this activation without needing a restart.
        const covered = await companionApplied(
          "publishing",
          originalBody,
          before,
          rawApplied,
          rawIntent,
          activationDigest,
          companion?.digest,
        );
        const matchingApplied = covered
          ? rawApplied
          : rawApplied &&
              rawApplied.schema ===
                "pirate.web2-publishing-activation-applied/1" &&
              rawApplied.planId === body.planId &&
              rawApplied.planDigest === planDigest &&
              rawApplied.activationDigest === activationDigest &&
              rawApplied.privatePracticeActivationDigest ===
                companion?.digest &&
              (!rawIntent || rawIntent.activationDigest === activationDigest) &&
              Array.isArray(rawApplied.containers) &&
              rawApplied.containers.length === before.resources.length &&
              before.resources.every((r) => {
                const recorded = rawApplied.containers.find(
                  (c) => c.key === r.spec.key,
                );
                return (
                  recorded !== undefined &&
                  recorded.id === r.actual!.Id &&
                  r.actual!.State.Running &&
                  typeof r.actual!.State.StartedAt === "string" &&
                  r.actual!.State.StartedAt.length > 0 &&
                  r.actual!.State.StartedAt === recorded.startedAt
                );
              })
            ? rawApplied
            : null;
        const containerCount = Math.max(1, before.resources.length);
        const fullBufferMs = publishingActivationAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const startBufferMs = publishingActivationStartAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const assertStopBuffer = async () => {
          const latest = await authorizeHost(body, scope);
          insist(
            latest.admission.expiresAt - now() >= fullBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          return latest.host;
        };
        const assertStartBuffer = async () => {
          const latest = await authorizeHost(body, scope);
          insist(
            latest.admission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          return latest.host;
        };
        const allStopped = before.resources.every(
          (r) => !r.actual!.State.Running,
        );
        const alreadyRestarted =
          matchingIntent !== null &&
          before.resources.every((r) => {
            const recorded = matchingIntent.containers.find(
              (c) => c.key === r.spec.key,
            )!;
            return (
              r.actual!.State.Running &&
              typeof r.actual!.State.StartedAt === "string" &&
              r.actual!.State.StartedAt.length > 0 &&
              r.actual!.State.StartedAt !== recorded.startedAt
            );
          });
        let expectedPriorStartedAt: Map<string, string> | null = null;
        if (matchingApplied) {
          // Proven already-applied exact activation on this exact running
          // container instance; skip stop/start and re-verify readiness.
        } else if (alreadyRestarted) {
          // Container already advanced past the pre-restart StartedAt; observe
          // readiness and verify capabilities without issuing a second stop.
          expectedPriorStartedAt = new Map(
            matchingIntent!.containers.map((c) => [c.key, c.startedAt]),
          );
        } else if (matchingIntent !== null && allStopped) {
          expectedPriorStartedAt = new Map(
            matchingIntent.containers.map((c) => [c.key, c.startedAt]),
          );
          insist(
            admission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          await startApp(
            unhurried,
            assertStartBuffer,
          );
        } else {
          if (matchingIntent !== null) {
            const allOriginalRunning = before.resources.every((r) => {
              const recorded = matchingIntent.containers.find(
                (c) => c.key === r.spec.key,
              )!;
              return (
                r.actual!.State.Running &&
                String(r.actual!.State.StartedAt ?? "") === recorded.startedAt
              );
            });
            insist(
              allOriginalRunning,
              "web2_publishing_activation_state_ambiguous",
              409,
            );
          }
          const requiredBufferMs = allStopped ? startBufferMs : fullBufferMs;
          insist(
            admission.expiresAt - now() >= requiredBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          const intentContainers = before.resources.map((r) => ({
            key: r.spec.key,
            id: String(r.actual!.Id),
            running: Boolean(r.actual!.State.Running),
            startedAt: String(r.actual!.State.StartedAt ?? ""),
          }));
          expectedPriorStartedAt = new Map(
            intentContainers.map((c) => [c.key, c.startedAt]),
          );
          if (!matchingIntent) {
            const restartIntent: PublishingActivationRestartIntent = {
              schema: "pirate.web2-publishing-activation-restart/1",
              planId: body.planId,
              planDigest,
              activationDigest,
              ...pair,
              containers: intentContainers,
            };
            await writeAtomicPrivateJson(restartIntentPath, restartIntent);
            await lease.record(
              "web2-publishing-activation-restart-intent",
              restartIntent,
            );
          }
          if (!allStopped) {
            await controller.stopForRestart(
              unhurried,
              assertStopBuffer,
            );
          }
          await startApp(
            unhurried,
            assertStartBuffer,
          );
        }
        await waitForUpstreamReadiness(body, originalBody, (answered) => answered ? current() : here());
        await ensurePublicIngress(body, current, here);
        if (companion) {
          const practice = companion.body.privatePractice;
          await waitForPrivatePracticeCapabilities(
            ingress,
            here,
            {
              activation: probe?.confirming ? activationReadback(body, signedActivation.body, companion.body) : undefined,
              study: Boolean(practice.learning?.study),
              karaoke: Boolean(practice.learning?.karaoke),
              dance: Boolean(practice.dance),
              danceOwnerContextExpiresAtSeconds:
                companion.body.danceOwnerContextExpiresAtSeconds,
            },
            PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
          );
        } else
          await waitForPublishingCapabilities(
            ingress,
            here,
            PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
            undefined,
            probe?.confirming ? activationReadback(body, signedActivation.body) : undefined,
          );
        const postSigned = await readSignedPublishingActivation(originalBody);
        insist(
          postSigned !== null && postSigned.digest === activationDigest,
          "web2_publishing_activation_changed",
          409,
        );
        if (selected.privatePracticeTemplate)
          insist(
            (await readSignedPrivatePracticeActivation(originalBody))
              ?.digest === companion?.digest,
            "web2_activation_companion_changed",
            409,
          );
        const after = await current();
        for (const row of after.resources) {
          insist(
            row.actual !== null &&
              row.actual.State.Running &&
              typeof row.actual.State.StartedAt === "string" &&
              row.actual.State.StartedAt.length > 0,
            "web2_publishing_activation_state_ambiguous",
            409,
          );
          if (expectedPriorStartedAt) {
            const priorStartedAt = expectedPriorStartedAt.get(row.spec.key);
            insist(
              priorStartedAt !== undefined &&
                row.actual.State.StartedAt !== priorStartedAt,
              "web2_publishing_activation_state_ambiguous",
              409,
            );
          }
        }
        const result = await observation(owned, scope, after);
        insist(
          result.state === "running",
          "web2_publishing_capabilities_inactive",
          503,
        );
        const appliedReceipt: PublishingActivationAppliedReceipt = {
          schema: "pirate.web2-publishing-activation-applied/1",
          planId: body.planId,
          planDigest,
          activationDigest: postSigned.digest,
          ...pair,
          containers: after.resources.map((r) => ({
            key: r.spec.key,
            id: String(r.actual!.Id),
            startedAt: String(r.actual!.State.StartedAt ?? ""),
          })),
        };
        await writeAtomicPrivateJson(appliedReceiptPath, appliedReceipt);
        await rm(restartIntentPath, { force: true });
        await syncDirectory(selected.planDirectory);
        await lease.record("web2-publishing-activation-verified", {
          planId: body.planId,
          planDigest,
          activationDigest: postSigned.digest,
          containers: appliedReceipt.containers,
        });
        return result;
      }).finally(() => {
        if (inFlightActivation?.key === key) inFlightActivation = undefined;
      });
      inFlightActivation = { key, promise: run };
      return run;
    },
    checkPrivatePracticeActivation: (selection, verificationScope) =>
      exclusive(async () => {
        insist(
          selected.privatePracticeTemplate,
          "web2_private_practice_template_unavailable",
          409,
        );
        const owned = structuredClone(selection),
          { body, originalBody } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        if (!selected.activeUpgrade) {
          const startIntent = await optionalRecord(
            join(selected.planDirectory, "web2-start-intent.json"),
          );
          if (!startIntent) return;
        }
        const probe = await installationProbe(body, originalBody);
        const { admission, host: before } = await authorize(
          body.draft,
          body.planId,
          body.generation,
          true,
          verificationScope,
        );
        for (const row of before.resources) {
          insist(
            row.actual !== null &&
              !row.actual.State.Paused &&
              !row.actual.State.Restarting &&
              !row.actual.State.Dead,
            "web2_private_practice_activation_state_ambiguous",
            409,
          );
        }
        const containerCount = Math.max(1, before.resources.length);
        const allStopped = before.resources.every(
          (r) => !r.actual!.State.Running,
        );
        const requiredBufferMs = allStopped
          ? publishingActivationStartAdmissionBufferMs(
              Boolean(probe),
              containerCount,
            )
          : publishingActivationAdmissionBufferMs(Boolean(probe), containerCount);
        insist(
          admission.expiresAt - now() >= requiredBufferMs,
          "web2_host_admission_buffer_insufficient",
          409,
        );
      }),
    activatePrivatePractice(selection, activationDigest, verificationScope) {
      insist(
        typeof activationDigest === "string" &&
          activationDigest.length > 0 &&
          activationDigest.length <= 256,
        "web2_private_practice_activation_digest_invalid",
        409,
      );
      const owned = structuredClone(selection);
      const key = `${owned.planId}:${owned.planDigest}:${activationDigest}`;
      if (
        inFlightPrivatePracticeActivation &&
        inFlightPrivatePracticeActivation.key === key
      )
        return inFlightPrivatePracticeActivation.promise;
      const run = exclusive(async () => {
        const scope =
          verificationScope ?? createInstalledArtifactVerificationScope();
        insist(
          selected.privatePracticeTemplate,
          "web2_private_practice_template_unavailable",
          409,
        );
        const { body, originalBody } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        if (!selected.activeUpgrade) {
          const startIntent = await optionalRecord(
            join(selected.planDirectory, "web2-start-intent.json"),
          );
          if (!startIntent) return observation(owned, scope);
        }
        const signedActivation =
          await readSignedPrivatePracticeActivation(originalBody);
        insist(
          signedActivation !== null &&
            signedActivation.digest === activationDigest,
          "web2_private_practice_activation_changed",
          409,
        );
        const companion = selected.privatePracticeTemplate
          ? await readSignedPublishingActivation(originalBody)
          : null;
        const pair = companion
          ? { publishingActivationDigest: companion.digest }
          : {};
        const probe = await installationProbe(body, originalBody);
        const checkCurrent = () =>
          authorize(
            body.draft,
            body.planId,
            body.generation,
            false,
            scope,
          );
        const current = async () => (await checkCurrent()).host;
        const here = async () => (await authorizeHost(body, scope)).host;
        const { admission, host: before } = await checkCurrent();
        for (const row of before.resources) {
          insist(
            row.actual !== null &&
              !row.actual.State.Paused &&
              !row.actual.State.Restarting &&
              !row.actual.State.Dead,
            "web2_private_practice_activation_state_ambiguous",
            409,
          );
        }
        const planDigest = canonicalDigest(originalBody);
        const rawIntent =
          await readStrictPrivatePracticeRestartIntent(originalBody);
        const rawApplied =
          await optionalRecord<PrivatePracticeActivationAppliedReceipt>(
            privatePracticeAppliedReceiptPath,
          );
        if (rawIntent) {
          insist(
            rawIntent.containers.length === before.resources.length &&
              before.resources.every((r) => {
                const recorded = rawIntent.containers.find(
                  (c) => c.key === r.spec.key,
                );
                return recorded !== undefined && recorded.id === r.actual!.Id;
              }),
            "web2_private_practice_activation_state_ambiguous",
            409,
          );
        }
        const matchingIntent =
          rawIntent && rawIntent.activationDigest === activationDigest
            ? rawIntent
            : null;
        const covered = await companionApplied(
          "practice",
          originalBody,
          before,
          rawApplied,
          rawIntent,
          activationDigest,
          companion?.digest,
        );
        const matchingApplied = covered
          ? rawApplied
          : rawApplied &&
              rawApplied.schema ===
                "pirate.web2-private-practice-activation-applied/1" &&
              rawApplied.planId === body.planId &&
              rawApplied.planDigest === planDigest &&
              rawApplied.activationDigest === activationDigest &&
              rawApplied.publishingActivationDigest === companion?.digest &&
              (!rawIntent || rawIntent.activationDigest === activationDigest) &&
              Array.isArray(rawApplied.containers) &&
              rawApplied.containers.length === before.resources.length &&
              before.resources.every((r) => {
                const recorded = rawApplied.containers.find(
                  (c) => c.key === r.spec.key,
                );
                return (
                  recorded !== undefined &&
                  recorded.id === r.actual!.Id &&
                  r.actual!.State.Running &&
                  typeof r.actual!.State.StartedAt === "string" &&
                  r.actual!.State.StartedAt.length > 0 &&
                  r.actual!.State.StartedAt === recorded.startedAt
                );
              })
            ? rawApplied
            : null;
        const containerCount = Math.max(1, before.resources.length);
        const fullBufferMs = publishingActivationAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const startBufferMs = publishingActivationStartAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const assertStopBuffer = async () => {
          const latest = await authorizeHost(body, scope);
          insist(
            latest.admission.expiresAt - now() >= fullBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          return latest.host;
        };
        const assertStartBuffer = async () => {
          const latest = await authorizeHost(body, scope);
          insist(
            latest.admission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          return latest.host;
        };
        const allStopped = before.resources.every(
          (r) => !r.actual!.State.Running,
        );
        const alreadyRestarted =
          matchingIntent !== null &&
          before.resources.every((r) => {
            const recorded = matchingIntent.containers.find(
              (c) => c.key === r.spec.key,
            )!;
            return (
              r.actual!.State.Running &&
              typeof r.actual!.State.StartedAt === "string" &&
              r.actual!.State.StartedAt.length > 0 &&
              r.actual!.State.StartedAt !== recorded.startedAt
            );
          });
        let expectedPriorStartedAt: Map<string, string> | null = null;
        const restartStartedAt = Date.now();
        if (matchingApplied) {
          // Already applied exact activation on this container instance.
        } else if (alreadyRestarted) {
          expectedPriorStartedAt = new Map(
            matchingIntent!.containers.map((c) => [c.key, c.startedAt]),
          );
        } else if (matchingIntent !== null && allStopped) {
          expectedPriorStartedAt = new Map(
            matchingIntent.containers.map((c) => [c.key, c.startedAt]),
          );
          insist(
            admission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          await startApp(
            unhurried,
            assertStartBuffer,
          );
        } else {
          if (matchingIntent !== null) {
            const allOriginalRunning = before.resources.every((r) => {
              const recorded = matchingIntent.containers.find(
                (c) => c.key === r.spec.key,
              )!;
              return (
                r.actual!.State.Running &&
                String(r.actual!.State.StartedAt ?? "") === recorded.startedAt
              );
            });
            insist(
              allOriginalRunning,
              "web2_private_practice_activation_state_ambiguous",
              409,
            );
          }
          const requiredBufferMs = allStopped ? startBufferMs : fullBufferMs;
          insist(
            admission.expiresAt - now() >= requiredBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          const intentContainers = before.resources.map((r) => ({
            key: r.spec.key,
            id: String(r.actual!.Id),
            running: Boolean(r.actual!.State.Running),
            startedAt: String(r.actual!.State.StartedAt ?? ""),
          }));
          expectedPriorStartedAt = new Map(
            intentContainers.map((c) => [c.key, c.startedAt]),
          );
          if (!matchingIntent) {
            const restartIntent: PrivatePracticeActivationRestartIntent = {
              schema: "pirate.web2-private-practice-activation-restart/1",
              planId: body.planId,
              planDigest,
              activationDigest,
              ...pair,
              containers: intentContainers,
            };
            await writeAtomicPrivateJson(
              privatePracticeRestartIntentPath,
              restartIntent,
            );
            await lease.record(
              "web2-private-practice-activation-restart-intent",
              restartIntent,
            );
          }
          if (!allStopped) {
            await controller.stopForRestart(
              unhurried,
              assertStopBuffer,
            );
          }
          await startApp(
            unhurried,
            assertStartBuffer,
          );
        }
        let atAnswer: HostCheck | undefined;
        await waitForUpstreamReadiness(body, originalBody, async (answered) => {
          atAnswer = undefined;
          if (answered) atAnswer = await current();
          else await here();
        });
        await ensurePublicIngress(body, current, here, atAnswer);
        const pp = signedActivation.body.privatePractice;
        await waitForPrivatePracticeCapabilities(
          ingress,
          here,
          {
            activation: probe?.confirming ? activationReadback(body, companion?.body, signedActivation.body) : undefined,
            study: Boolean(pp.learning?.study),
            karaoke: Boolean(pp.learning?.karaoke),
            dance: Boolean(pp.dance),
            danceOwnerContextExpiresAtSeconds:
              signedActivation.body.danceOwnerContextExpiresAtSeconds,
          },
          PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
        );
        const restartElapsedMs = matchingApplied
          ? matchingApplied.restartElapsedMs
          : Date.now() - restartStartedAt;
        const postSigned =
          await readSignedPrivatePracticeActivation(originalBody);
        insist(
          postSigned !== null && postSigned.digest === activationDigest,
          "web2_private_practice_activation_changed",
          409,
        );
        if (selected.privatePracticeTemplate)
          insist(
            (await readSignedPublishingActivation(originalBody))?.digest ===
              companion?.digest,
            "web2_activation_companion_changed",
            409,
          );
        // The host only: observation() below makes the full check once more
        // before anything is recorded.
        const after = await here();
        for (const row of after.resources) {
          insist(
            row.actual !== null &&
              row.actual.State.Running &&
              typeof row.actual.State.StartedAt === "string" &&
              row.actual.State.StartedAt.length > 0,
            "web2_private_practice_activation_state_ambiguous",
            409,
          );
          if (expectedPriorStartedAt) {
            const priorStartedAt = expectedPriorStartedAt.get(row.spec.key);
            insist(
              priorStartedAt !== undefined &&
                row.actual.State.StartedAt !== priorStartedAt,
              "web2_private_practice_activation_state_ambiguous",
              409,
            );
          }
        }
        const result = await observation(owned, scope, after, true);
        insist(result.state === "running", "web2_activation_readback_refused", 409);
        const appliedReceipt: PrivatePracticeActivationAppliedReceipt = {
          schema: "pirate.web2-private-practice-activation-applied/1",
          planId: body.planId,
          planDigest,
          activationDigest: postSigned.digest,
          ...pair,
          configurationRevision: postSigned.body.configurationRevision,
          activationTransactionHash: postSigned.body.activationTransactionHash,
          learningRecords: postSigned.body.learningRecords,
          ...(postSigned.body.danceVerdicts
            ? { danceVerdicts: postSigned.body.danceVerdicts }
            : {}),
          ...(postSigned.body.danceOwnerContextExpiresAtSeconds !== undefined
            ? {
                danceOwnerContextExpiresAtSeconds:
                  postSigned.body.danceOwnerContextExpiresAtSeconds,
              }
            : {}),
          restartElapsedMs,
          containers: after.resources.map((r) => ({
            key: r.spec.key,
            id: String(r.actual!.Id),
            startedAt: String(r.actual!.State.StartedAt ?? ""),
          })),
        };
        // Publishing first: with that receipt alone, a retry still finds the
        // restart intent and completes the pair.
        if (companion && !(await readdir(selected.planDirectory))
          .includes("web2-publishing-activation-applied.json")) {
          const publishingReceipt: PublishingActivationAppliedReceipt = {
            schema: "pirate.web2-publishing-activation-applied/1",
            planId: body.planId,
            planDigest,
            activationDigest: companion.digest,
            privatePracticeActivationDigest: postSigned.digest,
            containers: appliedReceipt.containers,
          };
          await writeAtomicPrivateJson(appliedReceiptPath, publishingReceipt);
          await lease.record("web2-publishing-activation-verified", {
            planId: body.planId,
            planDigest,
            activationDigest: companion.digest,
            containers: appliedReceipt.containers,
          });
        }
        await writeAtomicPrivateJson(
          privatePracticeAppliedReceiptPath,
          appliedReceipt,
        );
        await rm(privatePracticeRestartIntentPath, { force: true });
        await syncDirectory(selected.planDirectory);
        await lease.record(
          "web2-private-practice-activation-verified",
          appliedReceipt,
        );
        return { ...result, restartElapsedMs };
      }).finally(() => {
        if (inFlightPrivatePracticeActivation?.key === key)
          inFlightPrivatePracticeActivation = undefined;
      });
      inFlightPrivatePracticeActivation = { key, promise: run };
      return run;
    },
    status: (selection, verificationScope) => {
      const read = () => observation(structuredClone(selection), verificationScope);
      return primary ? exclusive(read) : read();
    },
    async resumeOriginal(verificationScope?: InstalledArtifactVerificationScope) {
      if (primary) await checkPrimaryIngress(ingress, stopPrimary);
      await open();
      await removeUnfinishedUpgradeRecords(
        selected.planDirectory, selected.target.maintenanceDirectory,
      );
      await assertNoInProgressWeb2Upgrade(selected.planDirectory);
      const retained =
        await optionalRecord<SignedRecord<Web2InstallPlan>>(originalPath);
      if (!retained) {
        assert(!selected.activeUpgrade, "original_web2_installation_changed");
        return null;
      }
      // Restart records belong to the generation that wrote them; signed
      // activations bind the immutable original plan across every upgrade.
      const { body: active, originalBody: original } = selected.activeUpgrade
          ? await loadActiveUpgrade()
          : await load(selectionFor(verifyRecord(retained, selected.trust))),
        selection = selectionFor(active);
      if (!selected.activeUpgrade) {
        const prior = await readStartIntent();
        // Retaining a prepared plan alone is not approval to start installation.
        if (prior === null) return observation(selection, verificationScope);
        if (await returning()) {
          const state = await controller.inspect(serviceStop);
          if (!startedBefore(state)) {
            assert(canonicalDigest(prior) === canonicalDigest(startIntent(active)), "original_start_intent_changed");
            assert(state.resources.every((r) => r.actual !== null), "original_start_effect_uncertain");
            requireCreated(state);
            // Resume runs before the Wizard listens. Let it recheck the saved
            // approval, without entering any of the activation restart paths.
            if (!approved) return observation(selection, verificationScope);
            return service.apply(selection, verificationScope);
          }
        }
      }
      // A present malformed or wrong-plan restart intent must fail closed
      // rather than falling through to generic apply().
      const restartIntent = await readStrictRestartIntent(original);
      if (restartIntent) {
        const signedActivation = await readSignedPublishingActivation(original);
        insist(
          signedActivation !== null,
          "web2_publishing_activation_changed",
          409,
        );
        if (signedActivation.digest === restartIntent.activationDigest) {
          return service.activatePublishing!(
            selection,
            signedActivation.digest,
            verificationScope,
          );
        }
        // Signed activation on disk superseded the pending restart intent (e.g.,
        // crash after writing successor B before replacing A's intent). Never
        // mutate containers or write a receipt justified by stale A, and never
        // strand the operator out of the Wizard: preserve running ingress if
        // already up and let explicit reconciliation apply verified B.
        return exclusive(async () => {
          const scope =
            verificationScope ?? createInstalledArtifactVerificationScope();
          const current = async () =>
            (
              await authorize(
                active.draft,
                active.planId,
                active.generation,
                false,
                scope,
              )
            ).host;
          const state = await current();
          if (state.resources.every((r) => r.actual?.State.Running)) {
            appWatch.watch(state.resources);
            await ensurePublicIngress(active, current);
          }
          await lease.record("web2-publishing-activation-intent-superseded", {
            planId: active.planId,
            planDigest: canonicalDigest(active),
            staleActivationDigest: restartIntent.activationDigest,
            currentActivationDigest: signedActivation.digest,
          });
          return observation(selection, scope);
        });
      }
      const ppRestartIntent =
        await readStrictPrivatePracticeRestartIntent(original);
      if (ppRestartIntent) {
        const signedPrivatePractice =
          await readSignedPrivatePracticeActivation(original);
        insist(
          signedPrivatePractice !== null,
          "web2_private_practice_activation_changed",
          409,
        );
        if (signedPrivatePractice.digest === ppRestartIntent.activationDigest) {
          return service.activatePrivatePractice!(
            selection,
            signedPrivatePractice.digest,
            verificationScope,
          );
        }
        return exclusive(async () => {
          const scope =
            verificationScope ?? createInstalledArtifactVerificationScope();
          const current = async () =>
            (
              await authorize(
                active.draft,
                active.planId,
                active.generation,
                false,
                scope,
              )
            ).host;
          const state = await current();
          if (state.resources.every((r) => r.actual?.State.Running)) {
            appWatch.watch(state.resources);
            await ensurePublicIngress(active, current);
          }
          await lease.record(
            "web2-private-practice-activation-intent-superseded",
            {
              planId: active.planId,
              planDigest: canonicalDigest(active),
              staleActivationDigest: ppRestartIntent.activationDigest,
              currentActivationDigest: signedPrivatePractice.digest,
            },
          );
          return observation(selection, scope);
        });
      }
      if (!selected.activeUpgrade && selected.privatePracticeTemplate) {
        // The service stopped after the owner's approval was signed here and
        // before the restart record. The application still runs without it and
        // cannot answer for it, so finish the approved restart.
        const practice = await readSignedPrivatePracticeActivation(original);
        if (practice) {
          const saved = await readdir(selected.planDirectory);
          if (!saved.includes("web2-private-practice-activation-applied.json"))
            return service.activatePrivatePractice!(selection, practice.digest, verificationScope);
        } else if (selected.wizardDirectory &&
            (await readdir(selected.wizardDirectory)).includes("web2-activation-sidecar.json") &&
            (await installationProbe(active, original))?.unsigned) {
          // It stopped even before that signature, which only the Wizard makes.
          // Start what is installed and let the Wizard open and finish.
          return exclusive(async () => {
            const scope = verificationScope ?? createInstalledArtifactVerificationScope();
            const current = async () =>
              (await authorize(active.draft, active.planId, active.generation, false, scope)).host;
            const state = await current();
            assert(state.resources.every((r) => r.actual !== null), "original_start_effect_uncertain");
            await startApp(serviceStop, current, state);
            await ensurePublicIngress(active, current);
            return observation(selection, scope);
          });
        }
      }
      return service.apply(selection, verificationScope);
    },
    async close() {
      assert(!busy, "installation_operation_not_quiescent");
      closed = true;
      appWatch.stop();
      // Setup lifetime ends; the explicit installed host service still owns
      // Caddy and keeps the community running. No resource or lease is released.
    },
    async shutdownService() {
      closed = true;
      appWatch.stop();
      await Promise.race([
        idle,
        delay(200000, undefined, { ref: false }).then(() => {
          throw Error("web2_service_operation_not_quiescent");
        }),
      ]);
      if (ingressFailure) {
        const terminal = await ingressFailure.custody.stop(),
          pid = ingressFailure.custody.pid;
        assert(
          !pid || (await processIdentity(pid)) === null,
          "ingress_failure_lifetime_remains",
        );
        if (terminal.code !== 0 || terminal.signal !== null)
          process.exitCode = 1;
        ingressFailure = undefined;
      }
      const terminal = await edge?.stop();
      if (terminal && (terminal.code !== 0 || terminal.signal !== null))
        process.exitCode = 1;
      edge = undefined;
      await controller.dispose();
    },
  };
  return service;
}
