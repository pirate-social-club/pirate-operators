/** Offline same-installation Linux Web2 state-preserving upgrade (generation N -> N+1).
 * Preserves immutable web2-original.json, native_application_original(singleton=1),
 * durable data roots, publishing activation, account/session, profile, post and media
 * across interrupted upgrades, lost Docker replies, retries, rollback, and cold restarts. */
import { inspectPinJournal, type PinJournalStatus } from "./web2-pin-status.ts";
import assert from "node:assert/strict";
import {
  deriveMaintenanceTransition, requireMaintenanceContinuity, requireMaintenanceGraph, type SpeechRaises,
} from "./web2-maintenance-transition.ts";
import {
  deriveDockerBinaryTransition, policyDockerBinary, requireDockerBinaryContinuity,
  requireInstalledDockerBinary, withDockerBinary,
} from "./web2-docker-transition.ts";
import { verifyBeeSuccessor } from "./web2-bee-shipment.ts";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, CommunityError, insist } from "../../packages/community/common.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBody, type Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import { collectorSelector } from "../../packages/recognition/collector-selection.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import {
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import {
  assertNoInProgressRenewalOrActivationRestart,
  extractRunningContainerInstances,
  hasAppliedActivationReceipts,
  reattestAppliedActivationReceipts,
  verifyCompletedActivationReattestation,
  verifyInternalActivationCapabilities,
  verifyPreStopActivationState,
  pinAppliedReceipts,
  pinInterruptedActivation,
  type Web2UpgradeActivationPin,
} from "./web2-renewal-upgrade.ts";
import type { LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  hash,
  privateDirectory,
  privateFile,
  syncDirectory,
  type OperationLease,
  type ProcessIdentity,
} from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import { pinOriginalFence } from "./final-fence-unlink.ts";
import { discussionRequest, requireDiscussionContinuity, type NativeGraph } from "./full-native-config.ts";
import {
  RESTORE_COMPLETED,
  discussionBlockingRecovery,
  discussionPolicy,
  discussionRenewalFiles,
  verifyUnopenedRestoreReceipt,
} from "../../services/linux-discussion-policy.ts";
import {
  canonicalDigest,
  readPrivateBytes,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  verifyInstalledRelease,
  verifyWeb2BootstrapRelease,
  type InstalledArtifactVerificationScope,
  type FullRelease,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import {
  CONTAINER_START_BUDGET_MS,
  CONTAINER_STOP_BUDGET_MS,
  createLocalController,
  type InstalledContainer,
} from "./local-target-controller.ts";
import {
  authenticateInstalledWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "./web2-managed-service-inputs.ts";
import type { HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { checkEnsPagePromotion, requireFirstEnsPublishContinuity } from "./web2-upgrade-names.ts";
import { readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { validateProductionWeb2BootstrapConfiguration } from "./web2-production-bootstrap.ts";
import {
  liveUpgradeOrigins, requireLiveContinuity, requireLiveGraph, selectsPaidLive,
  verifyWeb2LiveSecretCustody, type Web2LiveOptIn,
} from "./web2-live-release.ts";
import {
  inspectFreeLiveState,
  inspectPaidLiveState,
  matchesGiveUpLiveDetail,
  parseWeb2GiveUpLiveTransition,
  type Web2GiveUpLiveTransition,
} from "./web2-live-paid-state.ts";
import { requireNoOldRewardPayment } from "./web2-reward-payment-state.ts";
import { knownBackendConfigurationKeys } from "./web2-backend-configuration.ts";
import {
  ensureWeb2PirateNamesSigningKey,
  verifyWeb2PirateNamesSecretCustody,
} from "./web2-pirate-names-release.ts";
import {
  drawingSenderContinues,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import { verifyWeb2DrawingKeySelection } from "./web2-drawing-key.ts";
import {
  ensureAddedTelegramStateRoot,
  telegramUpgradeSelection,
  validateWeb2TelegramPolicy,
  verifyWeb2TelegramSecretCustody,
  type Web2TelegramOptIn,
} from "./web2-telegram-release.ts";
import { assertStartAllowed, createMaintenanceGuard } from "./maintenance-guard.ts";
import { assertProcessAbsent } from "./web2-service-takeover.ts";
import {
  inspectCommunityIngress,
  publicIngressFrom,
  renderPublicIngress,
  type PublicIngress,
} from "./public-ingress.ts";
import {
  selectWeb2PrivateDance,
  validateWeb2SchemaPlan,
} from "./web2-initialization.ts";
import {
  SONG_ENGAGEMENT_MIGRATION, validateAppendOnlyMigrationTransition,
} from "./web2-append-only-migrations.ts";
import {
  cleanupStaleBackupStagingDirectories,
  createAndVerifyPreMigrationBackup,
  inspectQueueStateForRestore,
  inspectRestoreSwapEvidence,
  preserveSuccessorStateForRestore,
  readQueueStateSummary,
  swapDatabaseDirectoryAtomically,
  verifyAppendOnlySchemaEquivalence,
  verifyPreMigrationBackupArchive,
  type MigrationPlanDocument,
  type ObjectInventoryRecord,
  type PreservedControlFileRecord,
  type PreservedSuccessorManifest,
  type Web2PreMigrationBackupManifest,
} from "./web2-append-only-backup.ts";
import { checkRegisteredInstallApproval } from "./web2-installation-reselection.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import { needsRegistrationWitness } from "./web2-plan-signing.ts";
import {
  authenticateWeb2InstallEnrollment,
  registrationRecordedOnInclusion,
  ownWeb2ChainAuthority,
  waitForSafeBlock,
  type Web2ChainAuthority,
  type Web2EnrollmentEvidence,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  applyWeb2PolicyFeatures,
  optionalWeb2Record,
  optionalWeb2RestoreRecord,
  retainWeb2Record,
  requireLiveLedger,
  requireWeb2CollectorGraph,
  validateWeb2SuccessorFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import {
  web2UpgradeDanceRendererCustody,
  type OpenWeb2UpgradeDanceRenderer,
  type Web2UpgradeDanceRendererCustody,
  usesHostDanceRenderer,
} from "./web2-upgrade-dance-renderer.ts";
import { INITIALIZE_ANSWER_MS } from "./web2-initialize.ts";
import {
  dockerFolders,
  requireUpgradeSpace,
  type ReadFilesystemSpace,
} from "./web2-upgrade-space.ts";

/** A started generation may need more than a minute before it serves. */
const READBACK_TIMEOUT_MS = 120_000;
/** The new generation opens its database twice before it serves, and each may
 * take that long on a slow disk. Its predecessor keeps the limits it was built with. */
const SUCCESSOR_READBACK_TIMEOUT_MS = READBACK_TIMEOUT_MS + 2 * INITIALIZE_ANSWER_MS;
/** How often a waiting readback checks that the container still runs. */
const READBACK_CONTAINER_CHECK_MS = 10_000;

export type Web2UpgradePhase =
  /** A Docker update stopped the predecessor, and the upgrade may be starting it. */
  | "starting_predecessor"
  | "prepared"
  | "staged"
  | "stopping"
  | "stopped"
  | "backing_up"
  | "backed_up"
  | "rolling_back"
  | "retiring_prior"
  | "retired_prior"
  | "committed"
  | "creating"
  | "created"
  | "starting"
  | "completed";

export interface Web2UpgradePredecessorBaseline {
  schema: "pirate.web2-upgrade-baseline/1";
  communityId: string;
  canonicalOrigin: string;
  emptyFeed: boolean;
  samplePost?: {
    postId: Hex;
    proofSha256: string;
    audioRange: string;
    audioByteLength: number;
    audioRangeSha256: string;
  };
}

export interface Web2ServiceSpeechKeyReference {
  keyRef: string;
  keyGeneration: number;
}

export interface Web2UpgradeJournal {
  schema: "pirate.web2-state-preserving-upgrade-journal/1";
  phase: Web2UpgradePhase;
  installationId: string;
  durableScope: string;
  originalPlanDigest: string;
  originalNativeDigest: string;
  previousGeneration: number;
  targetGeneration: number;
  previousReleaseSha256: string;
  targetReleaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  successorBootstrapDigest: string;
  controllerApprovalDigest: string;
  targetDigest: string;
  serviceConfigurationFile?: string;
  serviceSpeechDigest?: string;
  schemaMigrationMode?: "append_only";
  appendProfileId?: string;
  appendedMigrations?: Array<{ name: string; sha256: string }>;
  backupManifestPath?: string;
  backupManifestSha256?: string;
  predecessorDigest?: string;
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  activationPin?: Web2UpgradeActivationPin;
  upgradeDigest?: string;
  /** Exact SHA-256 of verified prior web2-restore-completed.json at preflight, or null if absent. */
  priorRestoreReceiptSha256?: string | null;
  rollbackContainers?: ContainerInstance[];
  rollbackFromPhase?: Web2UpgradePhase;
  /** False while rollback has only recorded intent and not yet mutated any container,
   * host control file, or maintenance guard; true once any rollback effect may have begun. */
  rollbackEffectsApplied?: boolean;
}

export interface CompletedWeb2UpgradeReceipt {
  schema: "pirate.web2-state-preserving-upgrade-completed/1";
  installationId: string;
  durableScope: string;
  originalPlanDigest: string;
  originalDigest: string;
  previousGeneration: number;
  generation: number;
  previousReleaseSha256: string;
  releaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  successorBootstrapDigest: string;
  controllerApprovalDigest: string;
  targetDigest: string;
  serviceConfigurationFile?: string;
  serviceSpeechDigest?: string;
  schemaMigrationMode?: "append_only";
  appendProfileId?: string;
  appendedMigrations?: Array<{ name: string; sha256: string }>;
  backupManifestPath?: string;
  backupManifestSha256?: string;
  predecessorDigest?: string;
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  activationPin?: Web2UpgradeActivationPin;
  upgradeDigest: string;
}

interface StagedWeb2UpgradeArtifacts {
  schema: "pirate.web2-staged-upgrade-artifacts/1";
  originalNative: Web2NativeOriginal;
  upgrade: Web2NativeUpgrade;
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  admission: SignedRecord<Web2HostAdmission>;
  plan: SignedRecord<Web2InstallPlan>;
}

type MigrationPlanFile = MigrationPlanDocument;

export interface Web2UpgradeReadbackExpectation {
  /** Expected published post ID verified visible on /api/feed, /proof, and Range /audio after start. */
  expectedPostId?: Hex;
  /** Optional HTTP Range header for /api/public/posts/<id>/audio (default "bytes=0-1023"). */
  expectedPostAudioRange?: string;
  /** Expected lowercase 64-hex SHA-256 of the verified audio byte range. */
  expectedPostAudioRangeSha256?: string;
  /** Optional mode-0600 local file containing a Cookie header for runtime-only private
   * /api/session and /api/profile/owner continuity checks against the internal upstream.
   * Never persisted to receipts, journals, or outcomes. */
  sessionCookieFile?: string;
  /** Expected authenticated authorId (0x-prefixed hex) on /api/session when sessionCookieFile is supplied. */
  expectedSessionAuthorId?: Hex;
  /** Expected owner profile displayName on /api/profile/owner when sessionCookieFile is supplied. */
  expectedProfileDisplayName?: string;
  /** Maximum time to wait for the newly started internal upstream TLS server to become ready (ms). */
  timeoutMs?: number;
}

export interface Web2StatePreservingUpgradeInputs {
  lease: OperationLease;
  trust: TrustAnchor;
  chain: Web2ChainAuthority;
  now: () => number;
  /** Until when a safe block that is too old is waited for. Absent: not at all. */
  waitForChainUntil?: number;
  /** Explicit opt-in from community-upgrade: start the verified existing
   * predecessor container if a reboot left it stopped (--restart=no) before
   * capturing the predecessor baseline. Never creates a container. */
  startStoppedPredecessor?: boolean;
  /** Explicit opt-in from community-upgrade when the site was already down
   * before the update began: skip prize drawing refusals while still enforcing
   * old in-flight reward payment refusals. */
  allowDrawingInterruption?: boolean;
  /** Explicit opt-in from community-upgrade when the site was proven down
   * before the update began: keep waiting paid orders and open quotes intact
   * for the repaired release instead of refusing them. */
  siteDownLive?: boolean;
  /** Explicit opt-in from community-upgrade (only with siteDownLive): give up
   * this exact blocking Live broadcast id without modifying the database. */
  giveUpLiveId?: string;
  /** Fresh per-attempt approval nonce matching successorPolicy.target.giveUpLive. */
  giveUpLiveNonce?: string;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap: SignedRecord<Web2BootstrapRelease>;
  successorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  controllerApproval: Web2InstallationPlanCommitment;
  /** Optional persisted private operator boot entry (web2-local-installation.json)
   * whose sibling web2-runtime-profile.json and service-secrets/backend.json are
   * validated pre-stop and atomically promoted to the verified successor after
   * durable upgrade completion, with crash/retry reconciliation. */
  serviceConfigurationFile?: string;
  /** Optional successor-only host speech-vault master-key reference written into
   * the promoted service-secrets/backend.json (required when upgrading from a
   * 17-key generation-1 config without `speech` onto the 18-key successor
   * bootstrap contract). Never carries a provider API key and must be distinct
   * from `media.keyRef`, publisher custody, and managed bearer references. */
  serviceSpeech?: Web2ServiceSpeechKeyReference;
  /** The admission file of a new ENS page, whose digest the successor policy
   * names. It is checked before the stop and written into backend.json. */
  ensMirrorAdmissionFile?: string;
  /** Optional pre-stop custody probe (invoked at Stage 0 before stopping
   * generation 1) verifying the managed key agent holds the planned speech
   * master-key reference and that its key material is 32 bytes. */
  verifyServiceSpeechKey?: (ref: Web2ServiceSpeechKeyReference) => Promise<void>;
  /** Optional pre-authentication repair ensuring reconstructed rev-1/rev-2
   * configuration files are pinned in the active storage bucket before
   * authenticateWeb2InstallEnrollment reads them from public IPFS. */
  repairConfigurationPins?: (input: {
    wizardDirectory: string;
    media?: Web2ServiceSpeechKeyReference;
    originalPlan: Web2InstallPlan;
    activePrivatePractice?: Web2PrivatePracticeActivation;
    privatePracticePolicy?: Web2PrivatePracticePolicySelection;
  }) => Promise<void>;
  /** Explicit opt-in ONLY for legitimate headless deployments that do not
   * install web2-local-installation.json. On the web2-first-song/1 profile,
   * omitting serviceConfigurationFile without this flag fails closed pre-stop
   * so an upgrade cannot leave the persisted service boot entry unpromoted. */
  allowHeadlessWithoutServiceBoot?: boolean;
  /** Optional private Wizard directory used to verify web2-activation-sidecar.json
   * when upgrading an installation with an active privatePracticeTemplate. */
  wizardDirectory?: string;
  readback?: Web2UpgradeReadbackExpectation;
  /** Opens the host Dance renderer that the stopped control service normally
   * owns. Omitted only where a healthy renderer already runs on its own. */
  openDanceRenderer?: OpenWeb2UpgradeDanceRenderer;
  /** Optional programmatic test hook invoked after persisting a journal phase
   * transition (never exposed in CLI configuration). */
  onPhasePersisted?: (
    phase: Web2UpgradePhase,
    journal: Web2UpgradeJournal,
  ) => Promise<void> | void;
  /** Optional programmatic test hook that stands in for the host's filesystems
   * (never exposed in CLI configuration). */
  readSpace?: ReadFilesystemSpace;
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

export interface Web2StatePreservingUpgradeOutcome {
  installationId: string;
  previousGeneration: number;
  generation: number;
  originalDigest: string;
  upgradeDigest: string;
  previousReleaseSha256: string;
  releaseSha256: string;
  schemaMigrationMode?: "append_only";
  appendedMigrations?: Array<{ name: string; sha256: string }>;
  backupManifestPath?: string;
  backupManifestSha256?: string;
}

const PHASE_ORDER: Record<Web2UpgradePhase, number> = {
  starting_predecessor: -1,
  prepared: 0,
  staged: 1,
  stopping: 2,
  stopped: 3,
  rolling_back: 3,
  backing_up: 4,
  backed_up: 5,
  retiring_prior: 6,
  retired_prior: 7,
  committed: 8,
  creating: 9,
  created: 10,
  starting: 11,
  completed: 12,
};

async function writeAtomicPrivateBytes(path: string, bytes: Buffer) {
  await privateDirectory(dirname(path));
  const temporary = path + ".tmp-" + randomBytes(12).toString("hex");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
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

const UNFINISHED_RECORD =
  /^(?:web2-(?:upgrade|restore)[a-z-]*\.(?:json|caddyfile)|maintenance-guard\.json)\.tmp-[a-f0-9]{24}$/;

/** A power cut can leave the file that `writeAtomicPrivateBytes` was writing.
 * Renewal takes it for unfinished work and refuses. The caller holds the lease of
 * the installation, so nobody is writing one now. Only a private file of this
 * account under such a name is removed; anything else stays and is refused. */
export async function removeUnfinishedUpgradeRecords(...directories: string[]) {
  for (const directory of new Set(directories)) {
    let removed = false;
    const names = await readdir(directory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const name of names) {
      if (!UNFINISHED_RECORD.test(name)) continue;
      const path = join(directory, name), info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() ||
        (info.mode & 0o777) !== 0o600) continue;
      await rm(path);
      removed = true;
    }
    if (removed) await syncDirectory(directory);
  }
}

async function optionalPrivateBytes(
  path: string,
  maxBytes = 256 * 1024,
): Promise<Buffer | null> {
  try {
    const handle = await privateFile(path, maxBytes);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

/** The manifest has a record for each stored object, so its size has no limit.
 * The journal pins its digest. */
const backupManifestBytes = (path: string) =>
  optionalPrivateBytes(path, Number.POSITIVE_INFINITY);

async function writeAtomicPrivateJson(path: string, value: unknown) {
  await writeAtomicPrivateBytes(path, Buffer.from(JSON.stringify(value) + "\n"));
}

const UPGRADE_HEX64 = /^[a-f0-9]{64}$/;

interface Web2UpgradeOpenedRecord {
  schema: "pirate.web2-upgrade-opened/1";
  installationId: string;
  durableScope: string;
  originalDigest: string;
  previousGeneration: number;
  generation: number;
  upgradeDigest: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  openedAt: string;
}

type Web2RestorePinRecord =
  | {
      schema: "pirate.web2-restore-pin/1";
      installationId: string;
      durableScope: string;
      originalDigest: string;
      state: "active";
      restoreId: string;
      restoredGeneration: number;
      targetGeneration: number;
      upgradeDigest: string;
      backupManifestPath: string;
      backupManifestSha256: string;
      preservedSuccessorDir: string;
      preservedSuccessorManifestSha256: string;
      restoredLaunchDigest: string;
      receiptSha256: string;
      predecessorDigest?: string;
      restoredReceiptDigest?: string;
      successorNeverOpened?: true;
    }
  | {
      schema: "pirate.web2-restore-pin/1";
      installationId: string;
      durableScope: string;
      originalDigest: string;
      state: "cleared";
      clearedAtGeneration: number;
      clearedByUpgradeDigest: string;
      previousRestoreId?: string;
      previousReceiptSha256?: string;
    };

async function requirePrivateSubpath(
  rootDir: string,
  targetPath: string,
  expectDirectory: boolean,
  errorCode: string,
) {
  insist(
    typeof rootDir === "string" && rootDir.startsWith("/") &&
      typeof targetPath === "string" && targetPath.startsWith("/"),
    errorCode,
    409,
  );
  const resolvedRoot = await realpath(rootDir);
  await privateDirectory(resolvedRoot);
  const entry = await lstat(targetPath);
  insist(
    !entry.isSymbolicLink() && (expectDirectory ? entry.isDirectory() : entry.isFile()),
    errorCode,
    409,
  );
  const resolvedTarget = await realpath(targetPath);
  insist(
    resolvedTarget === targetPath && resolvedTarget.startsWith(resolvedRoot + "/"),
    errorCode,
    409,
  );
  if (expectDirectory) {
    await privateDirectory(resolvedTarget);
  } else {
    await privateDirectory(dirname(resolvedTarget));
  }
}

function upgradeOpenedMarkerPath(backupsRoot: string, upgradeDigest: string) {
  return join(backupsRoot, "upgrade-opened", `web2-upgrade-opened-${upgradeDigest}.json`);
}

async function hasUpgradeOpenedMarker(
  backupsRoot: string,
  upgradeDigest: string | undefined,
): Promise<boolean> {
  if (!upgradeDigest || !UPGRADE_HEX64.test(upgradeDigest)) return false;
  const markerPath = upgradeOpenedMarkerPath(backupsRoot, upgradeDigest);
  try {
    await lstat(markerPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}

async function recordUpgradeOpenedBoundary(
  backupsRoot: string,
  record: Omit<Web2UpgradeOpenedRecord, "schema" | "openedAt">,
) {
  insist(UPGRADE_HEX64.test(record.upgradeDigest), "web2_upgrade_completed_digest_mismatch", 409);
  await mkdir(backupsRoot, { recursive: true, mode: 0o700 });
  await privateDirectory(backupsRoot);
  const dir = join(backupsRoot, "upgrade-opened");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privateDirectory(dir);
  const path = upgradeOpenedMarkerPath(backupsRoot, record.upgradeDigest);
  const existing = await optionalWeb2Record<Web2UpgradeOpenedRecord>(path);
  if (existing) {
    insist(
      existing.schema === "pirate.web2-upgrade-opened/1" &&
        existing.installationId === record.installationId &&
        existing.durableScope === record.durableScope &&
        existing.originalDigest === record.originalDigest &&
        existing.previousGeneration === record.previousGeneration &&
        existing.generation === record.generation &&
        existing.upgradeDigest === record.upgradeDigest &&
        existing.priorPolicyDigest === record.priorPolicyDigest &&
        existing.successorPolicyDigest === record.successorPolicyDigest,
      "web2_upgrade_completed_conflict",
      409,
    );
    return;
  }
  const full: Web2UpgradeOpenedRecord = {
    schema: "pirate.web2-upgrade-opened/1",
    ...record,
    openedAt: new Date().toISOString(),
  };
  await writeAtomicPrivateJson(path, full);
  await syncDirectory(dir);
}

function restorePinPath(backupsRoot: string) {
  return join(backupsRoot, "restore-pin", "web2-restore-current.json");
}

async function readRestorePin(backupsRoot: string): Promise<Web2RestorePinRecord | null> {
  return optionalWeb2Record<Web2RestorePinRecord>(restorePinPath(backupsRoot));
}

async function writeRestorePin(backupsRoot: string, pin: Web2RestorePinRecord) {
  await mkdir(backupsRoot, { recursive: true, mode: 0o700 });
  await privateDirectory(backupsRoot);
  const dir = join(backupsRoot, "restore-pin");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privateDirectory(dir);
  const path = restorePinPath(backupsRoot);
  await writeAtomicPrivateJson(path, pin);
  const verified = await readPrivateJSON<Web2RestorePinRecord>(path);
  insist(canonicalDigest(verified) === canonicalDigest(pin), "web2_restore_completed_conflict", 409);
}

async function archiveRestoreCompletedReceipt(
  backupsRoot: string,
  restoreCompletedPath: string,
): Promise<{ archivePath: string; sha256: string } | null> {
  const raw = await optionalPrivateBytes(restoreCompletedPath, Number.POSITIVE_INFINITY);
  if (raw === null) return null;
  const sha256 = hash(raw);
  await mkdir(backupsRoot, { recursive: true, mode: 0o700 });
  await privateDirectory(backupsRoot);
  const archiveDir = join(backupsRoot, "restore-receipts");
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  await privateDirectory(archiveDir);
  const archivePath = join(archiveDir, `web2-restore-completed-${sha256}.json`);
  const existing = await optionalPrivateBytes(archivePath, Number.POSITIVE_INFINITY);
  if (existing !== null) {
    insist(existing.equals(raw), "web2_restore_receipt_archive_mismatch", 409);
  } else {
    await writeAtomicPrivateBytes(archivePath, raw);
    const verified = await readPrivateBytes(archivePath, Number.POSITIVE_INFINITY);
    insist(hash(verified) === sha256, "web2_restore_receipt_archive_mismatch", 409);
  }
  return { archivePath, sha256 };
}

async function archiveAndClearPriorRestoreReceipt(options: {
  backupsRoot: string;
  planDirectory: string;
  completedGeneration: number;
  upgradeDigest: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  activeDiscussion: boolean;
  journal: Web2UpgradeJournal | null;
}) {
  const {
    backupsRoot, planDirectory, completedGeneration, upgradeDigest,
    installationId, durableScope, originalDigest, activeDiscussion, journal,
  } = options;
  const restoreCompletedPath = join(planDirectory, RESTORE_COMPLETED);
  const raw = await optionalPrivateBytes(restoreCompletedPath, Number.POSITIVE_INFINITY);
  const pinnedSha = journal?.priorRestoreReceiptSha256;

  if (journal === null) {
    if (raw === null) return;
    // A finished restore removes the upgrade journal and keeps its own receipt.
    // Repeating the upgrade that made the restored generation leaves that receipt
    // and its pin in place. Any other receipt without a journal is refused.
    const restored = JSON.parse(raw.toString("utf8")) as Web2RestoreCompletedReceipt;
    const completed = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
      join(planDirectory, "web2-upgrade-completed.json"),
    );
    const currentPin = await readRestorePin(backupsRoot);
    insist(
      restored.schema === "pirate.web2-pre-migration-restore-completed/1" &&
        restored.installationId === installationId &&
        restored.durableScope === durableScope &&
        restored.originalDigest === originalDigest &&
        restored.restoredGeneration === completedGeneration &&
        restored.priorPolicyDigest === completed.successorPolicyDigest &&
        restored.restoredReceiptDigest === canonicalDigest(completed) &&
        (currentPin
          ? currentPin.state === "active" &&
            currentPin.receiptSha256 === hash(raw) &&
            currentPin.restoreId === restored.restoreId
          : !activeDiscussion),
      "web2_restore_completed_conflict",
      409,
    );
    return;
  }

  if (pinnedSha === null) {
    insist(raw === null, "web2_restore_completed_conflict", 409);
    return;
  }

  if (typeof pinnedSha === "string") {
    insist(UPGRADE_HEX64.test(pinnedSha), "web2_restore_completed_conflict", 409);
    const currentPin = await readRestorePin(backupsRoot);
    if (raw !== null) {
      insist(hash(raw) === pinnedSha, "web2_restore_completed_conflict", 409);
      const parsed = JSON.parse(raw.toString("utf8")) as Web2RestoreCompletedReceipt;
      insist(
        parsed.restoredGeneration < completedGeneration,
        "web2_restore_completed_conflict",
        409,
      );
      if (currentPin) {
        insist(
          (currentPin.state === "active" &&
            currentPin.receiptSha256 === pinnedSha &&
            currentPin.restoreId === parsed.restoreId) ||
            (currentPin.state === "cleared" &&
              currentPin.clearedAtGeneration === completedGeneration &&
              currentPin.clearedByUpgradeDigest === upgradeDigest &&
              currentPin.previousReceiptSha256 === pinnedSha),
          "web2_restore_completed_conflict",
          409,
        );
      } else {
        insist(!activeDiscussion, "web2_restore_completed_conflict", 409);
      }
      await archiveRestoreCompletedReceipt(backupsRoot, restoreCompletedPath);
      await writeRestorePin(backupsRoot, {
        schema: "pirate.web2-restore-pin/1",
        installationId,
        durableScope,
        originalDigest,
        state: "cleared",
        clearedAtGeneration: completedGeneration,
        clearedByUpgradeDigest: upgradeDigest,
        ...(typeof parsed.restoreId === "string" && parsed.restoreId.length > 0
          ? { previousRestoreId: parsed.restoreId }
          : {}),
        previousReceiptSha256: pinnedSha,
      });
      await rm(restoreCompletedPath, { force: true });
      await syncDirectory(planDirectory);
      return;
    }
    // Crash retry after unlinking restoreCompletedPath: verify archived copy and cleared pin.
    const archivePath = join(
      backupsRoot,
      "restore-receipts",
      `web2-restore-completed-${pinnedSha}.json`,
    );
    const archived = await optionalPrivateBytes(archivePath, Number.POSITIVE_INFINITY);
    insist(archived !== null && hash(archived) === pinnedSha, "web2_restore_completed_conflict", 409);
    if (currentPin) {
      insist(
        (currentPin.state === "cleared" &&
          currentPin.clearedAtGeneration === completedGeneration &&
          currentPin.clearedByUpgradeDigest === upgradeDigest &&
          currentPin.previousReceiptSha256 === pinnedSha) ||
          (currentPin.state === "active" && currentPin.receiptSha256 === pinnedSha),
        "web2_restore_completed_conflict",
        409,
      );
    }
    if (!currentPin || currentPin.state !== "cleared") {
      const parsed = JSON.parse(archived.toString("utf8")) as Web2RestoreCompletedReceipt;
      await writeRestorePin(backupsRoot, {
        schema: "pirate.web2-restore-pin/1",
        installationId,
        durableScope,
        originalDigest,
        state: "cleared",
        clearedAtGeneration: completedGeneration,
        clearedByUpgradeDigest: upgradeDigest,
        ...(typeof parsed.restoreId === "string" && parsed.restoreId.length > 0
          ? { previousRestoreId: parsed.restoreId }
          : {}),
        previousReceiptSha256: pinnedSha,
      });
    }
    return;
  }

  // Legacy journal lacking priorRestoreReceiptSha256: refuse on active-discussion sites.
  if (raw === null) return;
  insist(!activeDiscussion, "web2_restore_completed_conflict", 409);
  const existing = JSON.parse(raw.toString("utf8")) as Web2RestoreCompletedReceipt;
  if (
    typeof existing.restoredGeneration === "number" &&
    existing.restoredGeneration >= completedGeneration
  ) {
    return;
  }
  await archiveRestoreCompletedReceipt(backupsRoot, restoreCompletedPath);
  await rm(restoreCompletedPath, { force: true });
  await syncDirectory(planDirectory);
}

export async function verifyHostRestoreEvidenceOnHost(options: {
  maintenanceDirectory: string;
  planDirectory: string;
  verified: {
    restoreId: string;
    installationId: string;
    durableScope: string;
    originalDigest: string;
    restoredGeneration: number;
    targetGeneration: number;
    priorPolicyDigest: string;
    successorPolicyDigest: string;
    upgradeDigest: string;
    restoredLaunchDigest: string;
    backupManifestPath: string;
    backupManifestSha256: string;
    preservedSuccessorDir: string;
    preservedSuccessorManifestSha256: string;
    preUpgradeObjectsVerified: number;
    postUpgradeAddedObjects: unknown[];
    failedUpgrade: Web2NativeUpgrade;
    predecessorDigest?: string;
    restoredReceiptDigest?: string;
  };
  rawReceiptBytes: Buffer;
  errorCode: string;
}) {
  const { maintenanceDirectory, planDirectory, verified, rawReceiptBytes, errorCode } = options;
  const backupsRoot = join(maintenanceDirectory, "backups");
  const preservedRoot = join(maintenanceDirectory, "restore-preserved");

  insist(
    !(await hasUpgradeOpenedMarker(backupsRoot, verified.upgradeDigest)),
    errorCode,
    409,
  );

  // 1. Backup manifest strictly inside <maintenanceDirectory>/backups.
  await requirePrivateSubpath(backupsRoot, verified.backupManifestPath, false, errorCode);
  const backupDir = dirname(verified.backupManifestPath);
  const manifestBytes = await backupManifestBytes(verified.backupManifestPath);
  insist(
    manifestBytes !== null && hash(manifestBytes) === verified.backupManifestSha256,
    errorCode,
    409,
  );
  const manifest = JSON.parse(
    manifestBytes.toString("utf8"),
  ) as Web2PreMigrationBackupManifest;
  insist(
    manifest.schema === "pirate.web2-pre-migration-backup/1" &&
      manifest.installationId === verified.installationId &&
      manifest.durableScope === verified.durableScope &&
      manifest.originalDigest === verified.originalDigest &&
      manifest.previousGeneration === verified.restoredGeneration &&
      manifest.priorPolicyDigest === verified.priorPolicyDigest &&
      manifest.targetGeneration === verified.targetGeneration &&
      manifest.successorPolicyDigest === verified.successorPolicyDigest &&
      manifest.upgradeDigest === verified.upgradeDigest &&
      manifest.previousReleaseSha256 === verified.failedUpgrade.previousReleaseSha256 &&
      manifest.targetReleaseSha256 === verified.failedUpgrade.releaseSha256,
    errorCode,
    409,
  );
  const launchPath = join(planDirectory, "web2-launch.json");
  const backupLaunchCtrl = manifest.preservedControlFiles.find(
    (ctrl) => ctrl.key === "web2Launch",
  );
  insist(
    backupLaunchCtrl !== undefined &&
      backupLaunchCtrl.originalPath === launchPath &&
      backupLaunchCtrl.backupRelPath === "control-files/web2Launch.json",
    errorCode,
    409,
  );
  const backupLaunchPath = join(backupDir, backupLaunchCtrl.backupRelPath);
  await requirePrivateSubpath(backupDir, backupLaunchPath, false, errorCode);
  const backupLaunchBytes = await readPrivateBytes(backupLaunchPath, 16 * 1024 ** 2);
  insist(
    backupLaunchBytes.byteLength === backupLaunchCtrl.size &&
      hash(backupLaunchBytes) === backupLaunchCtrl.sha256 &&
      canonicalDigest(JSON.parse(backupLaunchBytes.toString("utf8"))) ===
        verified.restoredLaunchDigest,
    errorCode,
    409,
  );
  if (verified.restoredGeneration > 1) {
    verifyHopArchive(manifest, verified.predecessorDigest!, verified.upgradeDigest);
  }

  // 2. Preserved successor manifest strictly inside <maintenanceDirectory>/restore-preserved.
  await requirePrivateSubpath(preservedRoot, verified.preservedSuccessorDir, true, errorCode);
  const preservedManifestPath = join(
    verified.preservedSuccessorDir,
    "web2-preserved-successor.json",
  );
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedManifestPath, false, errorCode);
  const preservedBytes = await readPrivateBytes(preservedManifestPath, Number.POSITIVE_INFINITY);
  insist(
    hash(preservedBytes) === verified.preservedSuccessorManifestSha256,
    errorCode,
    409,
  );
  const preserved = JSON.parse(
    preservedBytes.toString("utf8"),
  ) as PreservedSuccessorManifest;
  insist(
    preserved.schema === "pirate.web2-restore-preserved-successor/1" &&
      preserved.restoreId === verified.restoreId &&
      preserved.installationId === verified.installationId &&
      preserved.backupManifestSha256 === verified.backupManifestSha256 &&
      preserved.objectStorageAccounting.preUpgradeObjectsVerified ===
        verified.preUpgradeObjectsVerified &&
      preserved.objectStorageAccounting.postUpgradeObjectsRetainedOnDisk === true &&
      canonicalDigest(preserved.objectStorageAccounting.postUpgradeAddedObjects) ===
        canonicalDigest(verified.postUpgradeAddedObjects),
    errorCode,
    409,
  );
  const upgradeCtrl = preserved.controlFiles.find((c) => c.label === "web2-upgrade");
  insist(
    upgradeCtrl !== undefined && upgradeCtrl.backupRelPath === "control-files/web2-upgrade.json",
    errorCode,
    409,
  );
  const preservedUpgradePath = join(verified.preservedSuccessorDir, upgradeCtrl.backupRelPath);
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedUpgradePath, false, errorCode);
  const preservedUpgradeBytes = await readPrivateBytes(preservedUpgradePath, 16 * 1024 ** 2);
  insist(
    preservedUpgradeBytes.byteLength === upgradeCtrl.size &&
      hash(preservedUpgradeBytes) === upgradeCtrl.sha256 &&
      nativeDigest(JSON.parse(preservedUpgradeBytes.toString("utf8"))) === verified.upgradeDigest,
    errorCode,
    409,
  );
  const journalCtrl = preserved.controlFiles.find((c) => c.label === "web2-upgrade-journal");
  insist(
    journalCtrl !== undefined &&
      journalCtrl.backupRelPath === "control-files/web2-upgrade-journal.json",
    errorCode,
    409,
  );
  const preservedJournalPath = join(verified.preservedSuccessorDir, journalCtrl.backupRelPath);
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedJournalPath, false, errorCode);
  const preservedJournalBytes = await readPrivateBytes(preservedJournalPath, 16 * 1024 ** 2);
  insist(
    preservedJournalBytes.byteLength === journalCtrl.size &&
      hash(preservedJournalBytes) === journalCtrl.sha256,
    errorCode,
    409,
  );
  const preservedJournal = JSON.parse(
    preservedJournalBytes.toString("utf8"),
  ) as Web2UpgradeJournal;
  insist(
    preservedJournal.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
      (preservedJournal.phase === "starting" || preservedJournal.phase === "completed") &&
      preservedJournal.installationId === verified.installationId &&
      preservedJournal.durableScope === verified.durableScope &&
      preservedJournal.originalNativeDigest === verified.originalDigest &&
      preservedJournal.previousGeneration === verified.restoredGeneration &&
      preservedJournal.targetGeneration === verified.targetGeneration &&
      preservedJournal.priorPolicyDigest === verified.priorPolicyDigest &&
      preservedJournal.successorPolicyDigest === verified.successorPolicyDigest &&
      preservedJournal.upgradeDigest === verified.upgradeDigest &&
      preservedJournal.backupManifestPath === verified.backupManifestPath &&
      preservedJournal.backupManifestSha256 === verified.backupManifestSha256 &&
      !Object.hasOwn(preservedJournal, "rollbackFromPhase") &&
      !Object.hasOwn(preservedJournal, "rollbackEffectsApplied") &&
      !Object.hasOwn(preservedJournal, "rollbackContainers"),
    errorCode,
    409,
  );

  // 3. Independent active restore pin (blocks archived receipt replay).
  const pin = await readRestorePin(backupsRoot);
  insist(
    pin !== null &&
      pin.schema === "pirate.web2-restore-pin/1" &&
      pin.state === "active" &&
      pin.installationId === verified.installationId &&
      pin.durableScope === verified.durableScope &&
      pin.originalDigest === verified.originalDigest &&
      pin.restoreId === verified.restoreId &&
      pin.restoredGeneration === verified.restoredGeneration &&
      pin.targetGeneration === verified.targetGeneration &&
      pin.upgradeDigest === verified.upgradeDigest &&
      pin.backupManifestPath === verified.backupManifestPath &&
      pin.backupManifestSha256 === verified.backupManifestSha256 &&
      pin.preservedSuccessorDir === verified.preservedSuccessorDir &&
      pin.preservedSuccessorManifestSha256 === verified.preservedSuccessorManifestSha256 &&
      pin.restoredLaunchDigest === verified.restoredLaunchDigest &&
      pin.successorNeverOpened === true &&
      pin.predecessorDigest === verified.predecessorDigest &&
      pin.restoredReceiptDigest === verified.restoredReceiptDigest &&
      pin.receiptSha256 === hash(rawReceiptBytes),
    errorCode,
    409,
  );
}

/** Compare independently verified records. The reduced application release
 * intentionally has no collector field and cannot stand in for the full one. */
export function requireUpgradeCollectorSelection(
  policy: Web2RuntimeBindingPolicy,
  plan: Web2InstallPlan,
  release: FullRelease,
  generation: number,
) {
  requireWeb2CollectorGraph(policy, release.graph, plan, release);
  if (policy.ingress?.tls?.kind !== "hns-primary") return;
  insist(
    generation === policy.generation &&
      plan.schema === "pirate.linux-web2-install-plan/1" &&
      plan.installationId === policy.installationId && plan.draft.origin === policy.origin &&
      plan.releaseArtifactDigest === release.artifactDigest &&
      plan.releaseSourceDigest === release.sourceDigest &&
      release.schema === "pirate.complete-linux-web2-release/1" &&
      release.root === policy.graph.releaseRoot && release.graph.releaseRoot === release.root,
    "web2_upgrade_collector_release_changed", 409,
  );
}

function upgradeAdmission(plan: Web2InstallPlan, policy: Web2RuntimeBindingPolicy, issuedAt: number): Web2HostAdmission {
  return {
    schema: "pirate.linux-web2-host-admission/1",
    installationId: plan.installationId,
    directoryInstallationId: plan.draft.enrollment.installationId,
    communityId: plan.draft.enrollment.communityId,
    generation: policy.generation,
    issuedAt,
    expiresAt: policy.expiresAt,
    hostFingerprint: plan.hostFingerprint,
    releaseArtifactDigest: plan.releaseArtifactDigest,
    targetDigest: plan.targetDigest,
    draftDigest: canonicalDigest(plan.draft),
    revokedPlanIds: [],
  };
}

interface StagedAdmissionInputs {
  policy: Web2RuntimeBindingPolicy;
  plan: Web2InstallPlan;
  admission: Web2HostAdmission | undefined;
  now: () => number;
}

interface UpgradeStopInputs extends StagedAdmissionInputs {
  phase: Web2UpgradePhase;
  advance: (phase: "stopping" | "stopped") => Promise<void>;
  reclaim: () => Promise<void>;
  stop: () => Promise<void>;
}

// A new policy can authorize the same target. The native upgrade digest does
// not cover the separate admission. Require exactly what we would issue now,
// allowing only the original issuance time within this policy's window.
function requireStagedAdmission({ policy, plan, admission, now }: StagedAdmissionInputs) {
  if (policy.ingress.tls.kind !== "hns-primary") return;
  const at = now();
  insist(admission && Number.isSafeInteger(at) && Number.isSafeInteger(policy.issuedAt) &&
    Number.isSafeInteger(admission.issuedAt) && Number.isSafeInteger(admission.expiresAt) &&
    policy.issuedAt <= admission.issuedAt && admission.issuedAt <= at && at < admission.expiresAt &&
    Number.isSafeInteger(plan.generation) && plan.generation > 0 && plan.generation === policy.generation &&
    canonicalDigest(admission) === canonicalDigest(upgradeAdmission(plan, policy, admission.issuedAt)),
    "web2_upgrade_collector_admission_changed", 409);
}

export async function stopForStagedUpgrade(input: UpgradeStopInputs) {
  if (PHASE_ORDER[input.phase] >= PHASE_ORDER.stopped) return;
  // Preflight may have taken time. Recheck before changing even the journal.
  requireStagedAdmission(input);
  if (input.phase === "stopping") await input.reclaim();
  else await input.advance("stopping");
  await input.stop();
  await input.advance("stopped");
}

export function requireCollectorLaunch(
  policy: Web2RuntimeBindingPolicy,
  launch: Web2LaunchConfiguration,
  original: Web2InstallPlan | undefined,
  upgrade: Web2NativeUpgrade | null | undefined,
  trust: TrustAnchor,
  release = verifyRecord(launch.release, trust),
) {
  if (policy.ingress?.tls?.kind !== "hns-primary") {
    requireWeb2CollectorGraph(policy, release.graph, undefined, release);
    return;
  }
  let plan: Web2InstallPlan;
  if (!original || policy.generation !== original.generation) {
    insist(upgrade && launch.upgradeDigest === nativeDigest(upgrade) &&
      canonicalDigest(upgrade.release) === canonicalDigest(launch.applicationRelease),
      "web2_upgrade_collector_launch_changed", 409);
    plan = verifyRecord(upgrade.record, trust);
  } else {
    insist(!Object.hasOwn(launch, "upgradeDigest"), "web2_upgrade_collector_launch_changed", 409);
    plan = original;
  }
  requireUpgradeCollectorSelection(policy, plan, release, launch.minimumGeneration);
  insist(canonicalDigest(launch.trust) === canonicalDigest(trust) &&
    canonicalDigest(verifyRecord(launch.applicationRelease, trust)) ===
      canonicalDigest(web2ApplicationReleaseBody(release)),
    "web2_upgrade_collector_launch_changed", 409);
}

function verifyPriorLaunchConfigurationForRestore(options: {
  launch: Web2LaunchConfiguration;
  priorPolicy: Web2RuntimeBindingPolicy;
  originalNative: Web2NativeOriginal;
  trust: TrustAnchor;
  errorCode: string;
}) {
  const { launch, priorPolicy, originalNative, trust, errorCode } = options;
  const expectedKeys = [
    "applicationRelease",
    "currentAdmissionFile",
    "maintenanceDirectory",
    "minimumGeneration",
    "privateRuntimeDirectory",
    "release",
    "schema",
    "trust",
    ...(priorPolicy.generation > 1 ? ["upgradeDigest"] : []),
  ];
  const actualKeys = Object.keys(launch).sort();
  insist(
    actualKeys.length === expectedKeys.length &&
      actualKeys.every((key, i) => key === expectedKeys[i]),
    errorCode,
    409,
  );
  insist(
    launch.schema === "pirate.linux-web2-launch/1" &&
      launch.minimumGeneration === priorPolicy.generation &&
      canonicalDigest(launch.trust) === canonicalDigest(trust) &&
      launch.currentAdmissionFile === priorPolicy.currentAdmissionFile &&
      launch.privateRuntimeDirectory === priorPolicy.nativeRuntimeDirectory &&
      launch.maintenanceDirectory === priorPolicy.target.maintenanceDirectory,
    errorCode,
    409,
  );
  const verifiedRelease = verifyRecord(launch.release, trust);
  insist(verifiedRelease.schema === "pirate.complete-linux-web2-release/1", errorCode, 409);
  verifyRecord(launch.applicationRelease, trust);
  insist(
    canonicalDigest(web2ApplicationReleaseBody(verifiedRelease)) ===
      canonicalDigest(launch.applicationRelease.body),
    errorCode,
    409,
  );
  requireMaintenanceGraph(priorPolicy, verifiedRelease.graph);
  requireLiveGraph(priorPolicy, verifiedRelease.graph);
  requireDiscussionContinuity(priorPolicy.graph, verifiedRelease.graph);
  if (priorPolicy.generation === 1) {
    requireUpgradeCollectorSelection(priorPolicy, verifyRecord(originalNative.record, trust),
      verifiedRelease, launch.minimumGeneration);
    insist(
      !Object.hasOwn(launch, "upgradeDigest") &&
        canonicalDigest(launch.applicationRelease) === canonicalDigest(originalNative.release),
      errorCode,
      409,
    );
  } else {
    insist(
      typeof launch.upgradeDigest === "string" && UPGRADE_HEX64.test(launch.upgradeDigest),
      errorCode,
      409,
    );
  }
}

async function verifyRestoredDiscussionReadback(input: {
  ingress: PublicIngress;
  expectedOrigin: string;
  samplePostId: Hex;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}) {
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_restore_upstream_ca_digest_changed",
  );
  const deadline = Date.now() + input.timeoutMs;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    await input.checkLive();
    try {
      const res = await fetchUpstreamHttps(
        input.ingress,
        ca,
        `/api/public/posts/${input.samplePostId}/engagement`,
        { origin: input.expectedOrigin },
      );
      insist(res.status === 200, "web2_restore_discussion_unavailable", 503);
      const parsed = JSON.parse(res.body.toString("utf8")) as {
        participation?: unknown;
      };
      insist(parsed.participation === true, "web2_restore_discussion_unavailable", 503);
      return;
    } catch (err) {
      lastError = err;
      if (Date.now() + 250 > deadline) break;
      await delay(250);
    }
  }
  if (lastError instanceof CommunityError && lastError.code === "web2_restore_discussion_unavailable") {
    throw lastError;
  }
  throw new CommunityError("web2_restore_discussion_unavailable", 503);
}

export function extractConfiguredMirrors(
  graph: Omit<NativeGraph, "directoryRuntimeBinding">,
): string[] {
  const mirrorBindings = graph.applicationBindings.filter(
    (b) => b.name === "COMMUNITY_MIRRORS_JSON",
  );
  if (!mirrorBindings.length) return [];
  insist(
    mirrorBindings.length === 1 && typeof mirrorBindings[0]!.text === "string",
    "invalid_community_mirrors",
    400,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(mirrorBindings[0]!.text);
  } catch {
    throw new CommunityError("invalid_community_mirrors", 400);
  }
  if (!Array.isArray(parsed) || parsed.length > 16)
    throw new CommunityError("invalid_community_mirrors", 400);
  const cids = parsed.map((entry) => {
    if (typeof entry !== "string" || !entry || entry.startsWith("ipfs://"))
      throw new CommunityError("invalid_community_mirrors", 400);
    try {
      return ipfsUri("ipfs://" + entry).slice(7);
    } catch {
      throw new CommunityError("invalid_community_mirrors", 400);
    }
  });
  if (new Set(cids).size !== cids.length)
    throw new CommunityError("invalid_community_mirrors", 400);
  return cids;
}

async function readVerifiedMigrationPlan(
  path: string,
  expectedSha256?: string,
): Promise<MigrationPlanFile> {
  assert(
    (await realpath(path)) === path,
    "web2_upgrade_migration_plan_symlink_refused",
  );
  const bytes = await readFile(path);
  assert(
    bytes.length <= 16 * 1024 ** 2,
    "web2_upgrade_migration_plan_too_large",
  );
  if (expectedSha256 !== undefined)
    assert.equal(
      hash(bytes),
      expectedSha256,
      "web2_upgrade_migration_plan_digest_changed",
    );
  const plan = JSON.parse(bytes.toString("utf8")) as MigrationPlanFile;
  insist(
    plan?.schema === "pirate.linux-migration-plan/1" &&
      plan.qualificationOnly === true &&
      typeof plan.releaseSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(plan.releaseSha256) &&
      Array.isArray(plan.migrations) &&
      plan.migrations.length > 0 &&
      plan.web2Schema?.schema === "pirate.linux-web2-schema/1",
    "web2_upgrade_migration_plan_invalid",
    409,
  );
  return plan;
}

async function releaseMaintenanceGuard(
  maintenanceDirectory: string,
  signal: AbortSignal,
) {
  const guardPath = join(maintenanceDirectory, "maintenance-guard.json");
  let fence: Awaited<ReturnType<typeof pinOriginalFence>>;
  try {
    fence = await pinOriginalFence(guardPath, 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    await fence.issueUnlink(signal);
    await fence.syncParent();
  } finally {
    await fence.close();
  }
}

function validatePrivatePracticeContinuity(
  priorSelection: Web2PrivatePracticePolicySelection | undefined,
  successorSelection: Web2PrivatePracticePolicySelection | undefined,
) {
  const learning = priorSelection?.learning,
    nextLearning = successorSelection?.learning;
  if (learning) {
    // Saved lessons name the profile hash these fields determine.
    const profile = (selected: typeof learning) =>
      canonical({
        contract: selected.contract,
        releaseHash: selected.releaseHash,
        speechAdmission: selected.speechAdmission,
      });
    insist(
      nextLearning &&
        (!learning.study || nextLearning.study) &&
        (!learning.karaoke || nextLearning.karaoke) &&
        profile(nextLearning) === profile(learning),
      "web2_upgrade_study_profile_changed",
      409,
    );
    const operatorState = ({ karaokeOperator: o, speechBudget }: typeof learning) =>
      canonical({
        service: o.service,
        role: o.role ?? o.service,
        stateRoot: o.stateRoot ?? null,
        speechBudget,
      });
    insist(
      operatorState(nextLearning) === operatorState(learning),
      "web2_upgrade_state_root_changed",
      409,
    );
    // Saved Study and Karaoke results are believed only from the same signer.
    const resultSigner = ({ karaokeOperator: o }: typeof learning) =>
      canonical({
        address: o.address.toLowerCase(),
        signatureChainId: o.signatureChainId,
      });
    insist(
      resultSigner(nextLearning) === resultSigner(learning),
      "web2_upgrade_karaoke_operator_changed",
      409,
    );
  }
  const dance = priorSelection?.dance,
    nextDance = successorSelection?.dance;
  if (dance) {
    // D1 keeps the exact policy from first use; captures name the source.
    insist(
      nextDance &&
        canonical(nextDance.policy) === canonical(dance.policy) &&
        canonical(nextDance.source) === canonical(dance.source),
      "web2_upgrade_dance_policy_changed",
      409,
    );
    insist(
      nextDance.rendererStateRoot === dance.rendererStateRoot,
      "web2_upgrade_state_root_changed",
      409,
    );
  }
}

/** Member records written by the running generation name these settings, and
 * the application refuses any other value. Dropping or changing one would
 * silently strand saved activity or switch a feature off. */
export function validateFeatureContinuity(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
) {
  insist(
    !(prior.privatePractice && prior.privatePracticeTemplate) &&
      !(successor.privatePractice && successor.privatePracticeTemplate),
    "web2_private_practice_template_conflict",
    409,
  );
  insist(
    drawingSenderContinues(
      prior.privatePractice ?? prior.privatePracticeTemplate,
      successor.privatePractice ?? successor.privatePracticeTemplate,
    ),
    "web2_upgrade_drawing_sender_changed",
    409,
  );
  validatePrivatePracticeContinuity(prior.privatePractice, successor.privatePractice);
  if (prior.privatePracticeTemplate) {
    insist(
      Boolean(successor.privatePracticeTemplate) &&
        canonical(successor.privatePracticeTemplate) ===
          canonical(prior.privatePracticeTemplate),
      "web2_upgrade_private_practice_template_changed",
      409,
    );
    validatePrivatePracticeContinuity(
      prior.privatePracticeTemplate,
      successor.privatePracticeTemplate,
    );
  }
  if (prior.telegram?.enabled)
    insist(
      successor.telegram?.enabled &&
        successor.telegram.stateRoot === prior.telegram.stateRoot,
      "web2_upgrade_telegram_changed",
      409,
    );
  if (prior.live?.enabled)
    insist(successor.live?.enabled, "web2_upgrade_live_changed", 409);
  if (prior.pirateNames?.enabled) {
    const registered = ({
      tokenLifetimeSeconds: _lifetime,
      timeoutMs: _timeout,
      ...identity
    }: typeof prior.pirateNames) => canonical(identity);
    insist(
      successor.pirateNames?.enabled &&
        registered(successor.pirateNames) === registered(prior.pirateNames),
      "web2_upgrade_pirate_names_changed",
      409,
    );
  }
}

/** The declared address says who saved results must be signed by; the key file
 * decides who signs the next ones. The operator worker is given the file's
 * exact text, so read it the same way, and never repeat any of it. */
export async function verifyOperatorSigner(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
) {
  const operator = (
    successor.privatePractice ?? successor.privatePracticeTemplate
  )?.learning?.karaokeOperator;
  if (!operator) return;
  let signer: string | undefined;
  if (operator.operatorKeyFile) {
    const file = await privateFile(operator.operatorKeyFile, 1024);
    let bytes: Buffer;
    try {
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
    try {
      signer = privateKeyToAccount(bytes.toString("utf8") as Hex).address;
    } catch {
      // Not a usable key, so it signs for nobody.
    } finally {
      bytes.fill(0);
    }
  } else if (
    !(prior.privatePractice ?? prior.privatePracticeTemplate)?.learning
      ?.karaokeOperator.operatorKeyFile
  )
    return;
  insist(
    signer?.toLowerCase() === operator.address.toLowerCase(),
    "web2_upgrade_operator_signer_mismatch",
    409,
  );
}

/** A site with comments keeps them only if both signed policies, the installed
 * launch and the new release still carry them. Preparation and the update ask
 * the same, so that a refusal comes before the stop. */
export async function requireDiscussionUpgrade(input: {
  planFiles: readonly string[];
  priorPolicy: Web2RuntimeBindingPolicy;
  successorPolicy: Web2RuntimeBindingPolicy;
  bootstrap: Web2BootstrapRelease;
  originalPlan: Web2InstallPlan;
  launch: Web2LaunchConfiguration;
  launchGraph: NativeGraph;
}) {
  const { planFiles, priorPolicy, successorPolicy, bootstrap, originalPlan, launch } = input;
  const requested = requireDiscussionContinuity(priorPolicy.graph, successorPolicy.graph);
  requireDiscussionContinuity(priorPolicy.graph, input.launchGraph);
  if (!requested) return;
  const failure = "web2_upgrade_discussion_continuity_required";
  insist(![...discussionBlockingRecovery, ...discussionRenewalFiles].some(name => planFiles.includes(name)) &&
    originalPlan.generation === 1 && successorPolicy.generation === priorPolicy.generation + 1 &&
    [priorPolicy.generation, successorPolicy.generation].includes(launch.minimumGeneration) &&
    (launch.minimumGeneration === 1 ? !Object.hasOwn(launch, "upgradeDigest") :
      typeof launch.upgradeDigest === "string" && /^[a-f0-9]{64}$/.test(launch.upgradeDigest)) &&
    Object.hasOwn(bootstrap.sourceHashes, "services/linux-discussion-policy.ts") &&
    Object.hasOwn(bootstrap.sourceHashes, "services/linux-song-engagement.ts"), failure, 409);
  const intent = await readPrivateJSON(join(successorPolicy.bindingDirectory, "web2-start-intent.json"));
  insist(canonicalDigest(intent) === canonicalDigest({ planId: originalPlan.planId,
    planDigest: canonicalDigest(originalPlan), installationId: originalPlan.installationId,
    targetDigest: originalPlan.targetDigest }), failure, 409);
  for (const p of [priorPolicy, successorPolicy]) {
    const prize = (p.privatePractice ?? p.privatePracticeTemplate)?.rewards?.profile;
    insist(discussionPolicy(requested, prize && JSON.stringify(prize)).communityId ===
      originalPlan.draft.enrollment.communityId, failure, 409);
  }
  return requested;
}

export function requireDiscussionMigration(
  bootstrap: Web2BootstrapRelease,
  migrations: readonly { name: string; sha256: string }[],
) {
  const { name, sha256 } = SONG_ENGAGEMENT_MIGRATION;
  insist(bootstrap.files["sql/" + name] === sha256 && migrations.some(m => m.name === name && m.sha256 === sha256),
    "web2_upgrade_discussion_migration_required", 409);
}

/** A policy signed by the same issuer may still be another installation's. */
export function insistPolicyInstallation(
  policy: Web2RuntimeBindingPolicy,
  installationId: string,
) {
  insist(
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
      policy.installationId === installationId &&
      policy.target.installationId === installationId &&
      policy.graph.installationId === installationId,
    "web2_upgrade_policy_invalid",
    409,
  );
}

async function validatePolicyContinuity(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  installationId: string,
) {
  insistPolicyInstallation(prior, installationId);
  insistPolicyInstallation(successor, installationId);
  insist(
    successor.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      successor.bootstrapSourceDigest === bootstrap.sourceDigest &&
      successor.graph.releaseRoot === bootstrap.root &&
      successor.graph.stateRoots.configuration === successor.bindingDirectory,
    "web2_upgrade_policy_invalid",
    409,
  );
  insist(
    Number.isSafeInteger(prior.generation) &&
      prior.generation > 0 &&
      Number.isSafeInteger(successor.generation) &&
      successor.generation > prior.generation,
    "web2_upgrade_generation_not_increasing",
    409,
  );
  insist(
    successor.origin === prior.origin &&
      (successor.ingress.tls.kind === "hns-primary") === (prior.ingress.tls.kind === "hns-primary") &&
      successor.hostFingerprint === prior.hostFingerprint &&
      successor.graph.durableScope === prior.graph.durableScope &&
      successor.bindingDirectory === prior.bindingDirectory &&
      successor.currentAdmissionFile === prior.currentAdmissionFile &&
      successor.nativeRuntimeDirectory === prior.nativeRuntimeDirectory &&
      successor.target.daemonId === prior.target.daemonId &&
      successor.target.stateRoot === prior.target.stateRoot &&
      successor.target.maintenanceDirectory ===
        prior.target.maintenanceDirectory &&
      successor.target.resourceDirectory === prior.target.resourceDirectory,
    "web2_upgrade_installation_identity_changed",
    409,
  );
  // All persistent state roots MUST remain identical (in-place state preservation).
  for (const role of [
    "configuration",
    "database",
    "objects",
    "jobs",
    "scheduler",
    "readiness",
  ]) {
    insist(
      typeof prior.graph.stateRoots[role] === "string" &&
        successor.graph.stateRoots[role] === prior.graph.stateRoots[role],
      "web2_upgrade_state_root_changed",
      409,
    );
  }
  for (const [role, path] of Object.entries(prior.graph.stateRoots))
    insist(
      successor.graph.stateRoots[role] === path,
      "web2_upgrade_state_root_changed",
      409,
    );
  insist(
    successor.preassignedCommunityKey === prior.preassignedCommunityKey &&
      successor.retiredBindingPolicyFile === prior.retiredBindingPolicyFile &&
      successor.retiredBindingPolicyDigest === prior.retiredBindingPolicyDigest,
    "web2_upgrade_installation_identity_changed",
    409,
  );
  requireMaintenanceContinuity(prior, successor);
  requireDockerBinaryContinuity(prior, successor);
  requireLiveContinuity(prior, successor);
  if (prior.target.giveUpLive !== undefined) {
    parseWeb2GiveUpLiveTransition(prior.target.giveUpLive);
  }
  if (successor.target.giveUpLive !== undefined) {
    const giveUp = parseWeb2GiveUpLiveTransition(successor.target.giveUpLive);
    insist(
      Boolean(prior.live?.enabled) && giveUp.paid === selectsPaidLive(prior.live),
      "web2_live_give_up_invalid",
      409,
    );
    insist(
      giveUp.approvalNonce !== prior.target.giveUpLive?.approvalNonce,
      "web2_live_give_up_nonce_reused",
      409,
    );
  }
  await verifyBeeSuccessor(prior, successor, bootstrap);
  validateFeatureContinuity(prior, successor);
  // Validate opt-in privatePractice / telegram policies pre-stop and compute
  // the strictly bounded set of additional container roles they authorize.
  const allowedAddedRoles = new Set<string>();
  const nextPractice =
    successor.privatePractice ?? successor.privatePracticeTemplate;
  if (nextPractice) {
    web2PrivatePracticeRevisionBinding(nextPractice);
    if (nextPractice.learning?.study || nextPractice.learning?.karaoke) {
      const opRole =
        nextPractice.learning.karaokeOperator.role ??
        nextPractice.learning.karaokeOperator.service;
      allowedAddedRoles.add(opRole);
    }
    if (nextPractice.dance?.rendererUpstreamUrl) {
      const rendererRole =
        nextPractice.dance.rendererRole ?? nextPractice.dance.rendererService;
      allowedAddedRoles.add(rendererRole);
    }
  }
  if (successor.telegram) {
    validateWeb2TelegramPolicy(successor.telegram);
    allowedAddedRoles.add("telegram");
  }
  // Compare successor target container specs against local signed predecessor material.
  insist(
    successor.target.containers.length === prior.target.containers.length &&
      successor.target.containers.length > 0,
    "web2_upgrade_target_container_topology_changed",
    409,
  );
  const priorPractice = prior.privatePractice ?? prior.privatePracticeTemplate;
  const durableRootSet = new Set(
    [
      ...Object.values(prior.graph.stateRoots),
      priorPractice?.learning?.karaokeOperator.stateRoot,
      priorPractice?.dance?.rendererStateRoot,
      prior.telegram?.enabled ? prior.telegram.stateRoot : undefined,
    ].filter((root) => root !== undefined),
  );
  for (const priorSpec of prior.target.containers) {
    const nextSpec = successor.target.containers.find(
      (c) => c.key === priorSpec.key,
    );
    const priorRoleSet = new Set(priorSpec.roles);
    const nextRoleSet = new Set(nextSpec?.roles ?? []);
    const rolesCompatible =
      nextSpec !== undefined &&
      priorSpec.roles.every((r) => nextRoleSet.has(r)) &&
      nextSpec.roles.every(
        (r) => priorRoleSet.has(r) || allowedAddedRoles.has(r),
      );
    insist(
      nextSpec !== undefined &&
        nextSpec.ingress === priorSpec.ingress &&
        nextSpec.user === priorSpec.user &&
        rolesCompatible &&
        canonical(nextSpec.ports) === canonical(priorSpec.ports),
      "web2_upgrade_target_container_spec_mismatch",
      409,
    );
    // Every durable state mount on the prior container must remain mounted at the exact same path.
    for (const priorMount of priorSpec.mounts) {
      if (!durableRootSet.has(priorMount.source)) continue;
      const matchingMount = nextSpec.mounts.find(
        (m) =>
          m.source === priorMount.source &&
          m.target === priorMount.target &&
          m.readOnly === priorMount.readOnly,
      );
      insist(
        matchingMount !== undefined,
        "web2_upgrade_target_durable_mount_changed",
        409,
      );
    }
    // Packaged entrypoint must live under the successor release root, and the
    // launch configuration argument must resolve inside a mounted container path.
    const launchArg = nextSpec.argv[nextSpec.argv.length - 1] ?? "";
    const launchMounted = nextSpec.mounts.some(
      (m) => launchArg === m.target || launchArg.startsWith(m.target + "/"),
    );
    insist(
      (nextSpec.argv[0] ?? "").startsWith(successor.graph.releaseRoot + "/") &&
        launchMounted,
      "web2_upgrade_target_packaged_argv_invalid",
      409,
    );
  }
  const ownerBindingNames = [
    "COMMUNITY_NAME",
    "PLAN_ID",
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
    "NATIVE_APPLICATION_ORIGINAL_JSON",
    "NATIVE_APPLICATION_UPGRADE_JSON",
    "NATIVE_READBACK_KEY",
  ];
  insist(
    !successor.graph.applicationBindings.some((b) =>
      ownerBindingNames.includes(b.name),
    ),
    "web2_upgrade_reserved_binding_refused",
    409,
  );
  return extractConfiguredMirrors(successor.graph);
}

function buildPlanSummary(plan: Web2InstallPlan): LinuxWeb2PlanSummary {
  return {
    planId: plan.planId,
    planDigest: canonicalDigest(plan),
    installationId: plan.installationId,
    binding: {
      generation: plan.generation,
      planId: plan.planId,
      durableScope: plan.durableScope,
      releaseArtifactDigest: plan.releaseArtifactDigest as Hex,
      releaseSourceDigest: plan.releaseSourceDigest as Hex,
      targetDigest: plan.targetDigest,
      hostFingerprint: plan.hostFingerprint,
    },
    summary: {
      name: plan.draft.name,
      origin: plan.draft.origin,
      communityId: plan.draft.enrollment.communityId,
      controller: plan.draft.configuration.controller,
      publisher: plan.draft.configuration.publisher,
      registrationTransaction:
        plan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
          ? plan.enrollment.transactionHash
          : null,
      verifiedListing: false,
      namesEnabled: false,
      learningEnabled: false,
      danceEnabled: false,
    },
  };
}

interface UpstreamHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** The feed and the community answer carry 100 songs with up to 32,768
 * characters of lyrics each. */
const MAX_READBACK_BYTES = 16 * 1024 ** 2;

async function fetchUpstreamHttps(
  ingress: PublicIngress,
  ca: Buffer,
  path: string,
  headers: Record<string, string>,
  timeoutMs = 5_000,
): Promise<UpstreamHttpResponse> {
  const upstream = new URL(ingress.upstream);
  const hostHeader = new URL(ingress.origin).host;
  return new Promise<UpstreamHttpResponse>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port),
        path,
        method: "GET",
        ca,
        servername: ingress.upstreamServerName,
        rejectUnauthorized: true,
        timeout: timeoutMs,
        headers: {
          host: hostHeader,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_READBACK_BYTES) {
            req.destroy(new Error("web2_upgrade_readback_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.once("error", reject);
        res.once("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () =>
      req.destroy(new Error("web2_upgrade_readback_timeout")),
    );
    req.end();
  });
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

async function verifyStage5ActivationCapabilities(input: {
  ingress: PublicIngress;
  activePrivatePractice?: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  publishingGrantExpiresAt?: number;
  now?: () => number;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}) {
  assert(
    (await realpath(input.ingress.upstreamCaFile)) ===
      input.ingress.upstreamCaFile,
    "web2_upgrade_upstream_ca_symlink_refused",
  );
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  await verifyInternalActivationCapabilities({
    fetchUpstream: (path, headers) => fetchUpstreamHttps(input.ingress, ca, path, headers),
    activePrivatePractice: input.activePrivatePractice,
    publishingGrantExpiresAt: input.publishingGrantExpiresAt,
    now: input.now,
    timeoutMs: input.timeoutMs,
    checkLive: input.checkLive,
  });
}

interface Web2InitializeReceipt {
  schema: "pirate.web2-initialize-receipt/1";
  installationId: string;
  durableScope: string;
  generation: number;
  planDigest: string;
  artifactDigest: string;
  releaseSha256: string;
  originalDigest: string;
  upgradeDigest: string | null;
  reply: {
    initialized?: boolean;
    upgraded?: boolean;
    generation?: number;
    upgradeDigest?: string;
    releaseSha256?: string;
  };
}

export function validatePredecessorBaseline(
  baseline: unknown,
  expectedCommunityId: string,
  expectedOrigin: string,
): Web2UpgradePredecessorBaseline {
  insist(
    baseline !== null && typeof baseline === "object",
    "web2_upgrade_baseline_invalid",
    409,
  );
  const b = baseline as Web2UpgradePredecessorBaseline;
  insist(
    b.schema === "pirate.web2-upgrade-baseline/1" &&
      b.communityId === expectedCommunityId &&
      b.canonicalOrigin === expectedOrigin &&
      typeof b.emptyFeed === "boolean",
    "web2_upgrade_baseline_invalid",
    409,
  );
  if (b.emptyFeed) {
    insist(b.samplePost === undefined, "web2_upgrade_baseline_invalid", 409);
    return b;
  }
  insist(
    b.samplePost !== undefined &&
      typeof b.samplePost === "object" &&
      b.samplePost !== null &&
      typeof b.samplePost.postId === "string" &&
      /^0x[a-f0-9]{64}$/i.test(b.samplePost.postId) &&
      typeof b.samplePost.proofSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(b.samplePost.proofSha256) &&
      typeof b.samplePost.audioRange === "string" &&
      /^bytes=[0-9]+-[0-9]+$/.test(b.samplePost.audioRange) &&
      Number.isSafeInteger(b.samplePost.audioByteLength) &&
      b.samplePost.audioByteLength > 0 &&
      typeof b.samplePost.audioRangeSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(b.samplePost.audioRangeSha256),
    "web2_upgrade_baseline_invalid",
    409,
  );
  return b;
}

async function capturePredecessorBaseline(input: {
  ingress: PublicIngress;
  expectedOrigin: string;
  expectedCommunityId: Hex;
  expectedPostId?: Hex;
  expectedPostAudioRange?: string;
  expectedPostAudioRangeSha256?: string;
  sessionCookieFile?: string;
  expectedSessionAuthorId?: Hex;
  expectedProfileDisplayName?: string;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}): Promise<Web2UpgradePredecessorBaseline> {
  assert(
    (await realpath(input.ingress.upstreamCaFile)) ===
      input.ingress.upstreamCaFile,
    "web2_upgrade_upstream_ca_symlink_refused",
  );
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  const audioRange = input.expectedPostAudioRange ?? "bytes=0-1023";
  insist(
    /^bytes=[0-9]+-[0-9]+$/.test(audioRange),
    "web2_upgrade_readback_audio_expectation_invalid",
    400,
  );
  if (input.expectedPostAudioRangeSha256 !== undefined) {
    insist(
      input.expectedPostId !== undefined &&
        /^[a-f0-9]{64}$/.test(input.expectedPostAudioRangeSha256),
      "web2_upgrade_readback_audio_expectation_invalid",
      400,
    );
  }
  if (
    input.expectedSessionAuthorId !== undefined ||
    input.expectedProfileDisplayName !== undefined
  ) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_required",
      400,
    );
  }
  let sessionCookieBuffer: Buffer | undefined;
  let sessionCookieHeader: string | undefined;
  if (input.sessionCookieFile !== undefined) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_invalid",
      400,
    );
    const cookieFile = await privateFile(input.sessionCookieFile, 8192);
    try {
      sessionCookieBuffer = await cookieFile.readFile();
    } finally {
      await cookieFile.close();
    }
    sessionCookieHeader = sessionCookieBuffer.toString("utf8").trim();
    insist(
      sessionCookieHeader.length > 0 &&
        !/[\r\n\x00]/.test(sessionCookieHeader),
      "web2_upgrade_readback_session_cookie_invalid",
      400,
    );
  }

  const externalOrigin = "https://mirror-readback.invalid";
  const baselineBudgetMs = Math.max(5_000, Math.min(input.timeoutMs, 120_000));
  const deadline = Date.now() + baselineBudgetMs;
  let lastError: unknown;
  try {
    while (Date.now() <= deadline) {
      await input.checkLive();
      try {
        const clientRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/.well-known/pirate-client.json",
          { origin: externalOrigin },
        );
        insist(
          clientRes.status === 200,
          "web2_upgrade_baseline_client_unavailable",
          503,
        );
        const clientJson = JSON.parse(clientRes.body.toString("utf8")) as {
          canonicalOrigin?: string;
          communityId?: string;
        };
        insist(
          clientJson.canonicalOrigin === input.expectedOrigin &&
            clientJson.communityId === input.expectedCommunityId,
          "web2_upgrade_baseline_identity_mismatch",
          503,
        );

        const communityRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/public/community",
          { origin: externalOrigin },
        );
        insist(
          communityRes.status === 200,
          "web2_upgrade_baseline_community_unavailable",
          503,
        );
        const communityJson = JSON.parse(
          communityRes.body.toString("utf8"),
        ) as { communityId?: string };
        insist(
          communityJson.communityId === input.expectedCommunityId,
          "web2_upgrade_baseline_community_mismatch",
          503,
        );

        const feedRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/feed",
          { origin: externalOrigin },
        );
        insist(
          feedRes.status === 200,
          "web2_upgrade_baseline_feed_unavailable",
          503,
        );
        const feedJson = JSON.parse(feedRes.body.toString("utf8")) as {
          posts?: Array<{ manifest?: { postId?: string } }>;
        };
        insist(
          Array.isArray(feedJson.posts),
          "web2_upgrade_baseline_feed_invalid",
          503,
        );

        let samplePost: Web2UpgradePredecessorBaseline["samplePost"];
        if (input.expectedPostId !== undefined) {
          insist(
            feedJson.posts.length > 0,
            "web2_upgrade_baseline_expected_post_missing",
            503,
          );
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${input.expectedPostId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200,
            "web2_upgrade_baseline_proof_unavailable",
            503,
          );
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${input.expectedPostId}/audio`,
            { origin: externalOrigin, range: audioRange },
          );
          insist(
            audioRes.status === 206 && audioRes.body.length > 0,
            "web2_upgrade_baseline_audio_unavailable",
            503,
          );
          const audioSha = hash(audioRes.body);
          if (input.expectedPostAudioRangeSha256 !== undefined) {
            insist(
              audioSha === input.expectedPostAudioRangeSha256,
              "web2_upgrade_baseline_audio_digest_mismatch",
              503,
            );
          }
          samplePost = {
            postId: input.expectedPostId,
            proofSha256: hash(proofRes.body),
            audioRange,
            audioByteLength: audioRes.body.length,
            audioRangeSha256: audioSha,
          };
        } else if (feedJson.posts.length > 0) {
          // Bounded single-post baseline capture (no unbounded feed crawl).
          const firstPostId = feedJson.posts[0]?.manifest?.postId;
          insist(
            typeof firstPostId === "string" &&
              /^0x[a-f0-9]{64}$/i.test(firstPostId),
            "web2_upgrade_baseline_feed_invalid",
            503,
          );
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${firstPostId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200,
            "web2_upgrade_baseline_proof_unavailable",
            503,
          );
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${firstPostId}/audio`,
            { origin: externalOrigin, range: audioRange },
          );
          insist(
            audioRes.status === 206 && audioRes.body.length > 0,
            "web2_upgrade_baseline_audio_unavailable",
            503,
          );
          samplePost = {
            postId: firstPostId as Hex,
            proofSha256: hash(proofRes.body),
            audioRange,
            audioByteLength: audioRes.body.length,
            audioRangeSha256: hash(audioRes.body),
          };
        }

        if (sessionCookieHeader !== undefined) {
          const authSessionRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/session",
            { cookie: sessionCookieHeader },
          );
          insist(
            authSessionRes.status === 200 &&
              headerValue(
                authSessionRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_baseline_private_session_unavailable",
            503,
          );
          const authSessionJson = JSON.parse(
            authSessionRes.body.toString("utf8"),
          ) as { authenticated?: boolean; authorId?: string };
          insist(
            authSessionJson.authenticated === true &&
              (input.expectedSessionAuthorId === undefined ||
                authSessionJson.authorId === input.expectedSessionAuthorId),
            "web2_upgrade_baseline_private_session_mismatch",
            503,
          );
          const ownerProfileRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/profile/owner",
            { cookie: sessionCookieHeader },
          );
          insist(
            ownerProfileRes.status === 200 &&
              headerValue(
                ownerProfileRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_baseline_private_profile_unavailable",
            503,
          );
          const ownerProfileJson = JSON.parse(
            ownerProfileRes.body.toString("utf8"),
          ) as { profile?: { displayName?: string } };
          if (input.expectedProfileDisplayName !== undefined) {
            insist(
              ownerProfileJson.profile?.displayName ===
                input.expectedProfileDisplayName,
              "web2_upgrade_baseline_private_profile_mismatch",
              503,
            );
          }
        }

        return validatePredecessorBaseline(
          {
            schema: "pirate.web2-upgrade-baseline/1",
            communityId: input.expectedCommunityId,
            canonicalOrigin: input.expectedOrigin,
            emptyFeed: samplePost === undefined,
            ...(samplePost ? { samplePost } : {}),
          },
          input.expectedCommunityId,
          input.expectedOrigin,
        );
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await delay(100);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("web2_upgrade_baseline_capture_failed");
  } finally {
    sessionCookieBuffer?.fill(0);
    sessionCookieHeader = undefined;
  }
}

interface ServiceBootPromotionPlan {
  serviceConfigurationFile: string;
  runtimeProfileFile: string;
  backendConfigurationFile: string;
  wizardDirectory?: string;
  media?: Web2ServiceSpeechKeyReference;
  effectiveServiceSpeech?: Web2ServiceSpeechKeyReference;
  checkCollector?: ReturnType<typeof preservedCollector>;
  promote(lease: OperationLease): Promise<void>;
}

function parseServiceSpeechKeyReference(
  raw: unknown,
  errorCode: string,
): Web2ServiceSpeechKeyReference {
  insist(
    raw !== null && typeof raw === "object" && !Array.isArray(raw),
    errorCode,
    400,
  );
  const record = raw as Record<string, unknown>;
  insist(
    Object.keys(record).sort().join(",") === "keyGeneration,keyRef" &&
      typeof record.keyRef === "string" &&
      record.keyRef.length > 0 &&
      record.keyRef.length <= 256 &&
      !/[\x00-\x1f\x7f\u2028\u2029]/.test(record.keyRef) &&
      typeof record.keyGeneration === "number" &&
      Number.isSafeInteger(record.keyGeneration) &&
      record.keyGeneration > 0,
    errorCode,
    400,
  );
  return {
    keyRef: record.keyRef as string,
    keyGeneration: record.keyGeneration as number,
  };
}

function isTrustAnchorShape(raw: unknown): raw is TrustAnchor {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    Object.keys(r).sort().join(",") === "keyId,spki" &&
    typeof r.keyId === "string" &&
    r.keyId.length > 0 &&
    typeof r.spki === "string" &&
    r.spki.length > 0
  );
}

/** Closed-world allowlist of historical deploy/linux/web2-production-bootstrap.ts
 * SHA-256 digests (from b427d02b through ff43d8cf before #145) whose production
 * bootstrap accepted a 17-key backend.json without `speech`. Any required-speech
 * digest (including f56d5ef3 0eecfc62...) or unknown/absent digest fails closed. */
export const KNOWN_LEGACY_17KEY_COMPATIBLE_BOOTSTRAP_SHA256S: ReadonlySet<string> =
  new Set([
    "8b113b3e6dc163eef194b216380e5e5dd56d7a6647de224b4b7fc91bcde878c7", // b427d02b (gen-1 17-key only)
    "a95ab165431f12550677f98ffaf723f32da596870ecf8e660fd838300917c0d3", // d3b4a18c (17-key only)
    "381d5d1773b88e680616ed49a2d1652e56c83f2eb165897b7a3a640d570f878c", // 76693bfe (17-key only)
    "1d9b760f8da6bf48c910dcc822c578fb19c27cf0a35b043993d35368b744f41a", // 57025528 (optional speech)
    "94b35208b12a0d04809533423fa7d2da7b5ed6cf1666d94ca0e88dbeb861748a", // f9b9836f (optional speech)
    "31172f9db92055492bfa78fa186f1c9753cb75a847fe10647fda9797d3d05f23", // b5b97636 (optional speech)
    "d9ce1e84af765e37e1fd838a6e7b5012e660b90b302224a22626c8294c34956a", // d7024db2 (optional speech)
    "3399cb94171f87cc36460524fa8f9209842aeeade45280b387d1b19de29a8fe4", // 518fd4ce..ff43d8cf (optional speech)
  ]);

export function isKnownLegacy17KeyCompatibleBootstrapRelease(
  release: Pick<Web2BootstrapRelease, "files" | "sourceHashes">,
): boolean {
  const fileSha = release.files["source/deploy/linux/web2-production-bootstrap.ts"];
  const sourceSha = release.sourceHashes["deploy/linux/web2-production-bootstrap.ts"];
  return (
    typeof fileSha === "string" &&
    fileSha === sourceSha &&
    KNOWN_LEGACY_17KEY_COMPATIBLE_BOOTSTRAP_SHA256S.has(fileSha)
  );
}

let cachedRunningProductionBootstrapSha256: string | undefined;
async function runningProductionBootstrapSha256(): Promise<string> {
  if (!cachedRunningProductionBootstrapSha256) {
    const modulePath = fileURLToPath(
      new URL("./web2-production-bootstrap.ts", import.meta.url),
    );
    cachedRunningProductionBootstrapSha256 = hash(await readFile(modulePath));
  }
  return cachedRunningProductionBootstrapSha256;
}

/** Compare authenticated records only. The serving lease still needs
 * current admission after a promotion or return. */
export function preservedCollector(
  configuration: Web2InstallPlan["draft"]["configuration"],
  policy: Pick<Web2RuntimeBindingPolicy, "origin" | "installationId" | "publisherCustody"> &
    { ingress: { tls: Pick<PublicIngress["tls"], "kind"> } },
  installed: ReturnType<typeof authenticateInstalledWeb2ManagedServiceInputs> | undefined,
  activation: Pick<InstalledWeb2ManagedServiceInputs, "managedProfileHash" | "managedProfileGeneration"> &
    { attachment: Pick<Web2PublishingActivation["attachment"], "selection" | "custodyBindingDigest"> } | undefined,
  expectedLearningRecords?: Parameters<typeof collectorSelector>[0]["expectedLearningRecords"],
) {
  const selected = policy.ingress.tls.kind === "hns-primary";
  if (!installed) {
    insist(!selected, "web2_upgrade_managed_inputs_unavailable", 409);
    return;
  }
  const { body, r } = installed;
  const { collector, registration, serviceTrust } = body;
  const collectorFor = collectorSelector({ selected, collector, registration, trust: serviceTrust, expectedLearningRecords });
  if (!selected) return;
  const custody = policy.publisherCustody;
  insist(collector && custody && activation && body.installationId === policy.installationId &&
    r.scope.origin === policy.origin && r.custody.keyReference === custody.keyReference &&
    r.custody.generation === custody.generation && r.scope.publisher === custody.publisher.toLowerCase() &&
    activation.attachment.custodyBindingDigest === r.custody.custodyBindingDigest &&
    canonical(activation.attachment.selection) === canonical(selectionFor(r)) &&
    body.managedProfileHash && activation.managedProfileHash === body.managedProfileHash &&
    body.managedProfileGeneration && activation.managedProfileGeneration === body.managedProfileGeneration,
    "collector_attachment_changed", 409);
  const original = collectorFor(configuration)?.body.configurationSha256;
  const practice = collector.practice?.body.configurationSha256;
  const transaction = r.registrationOriginal.transactionHash;
  return (evidence: Pick<Web2EnrollmentEvidence, "transactionHash" | "configurationRevision" | "configurationSha256">) => {
    const expected = evidence.configurationRevision === 1 ? original : evidence.configurationRevision === 2 ? practice : undefined;
    insist(evidence.transactionHash === transaction && expected === "0x" + evidence.configurationSha256,
      "collector_registration_changed", 409);
  };
}

async function collectReservedNonSpeechKeyRefs(input: {
  backendConfig: Record<string, unknown>;
  installationId: string;
  priorPolicyBody: Web2RuntimeBindingPolicy;
  successorPolicyBody: Web2RuntimeBindingPolicy;
}) {
  const { backendConfig, installationId, priorPolicyBody, successorPolicyBody } = input;
  const reserved = new Set<string>();
  const media = backendConfig.media;
  if (
    media !== null &&
    typeof media === "object" &&
    !Array.isArray(media) &&
    typeof (media as Record<string, unknown>).keyRef === "string"
  ) {
    reserved.add((media as Record<string, unknown>).keyRef as string);
  }
  if (typeof priorPolicyBody.publisherCustody?.keyReference === "string") {
    reserved.add(priorPolicyBody.publisherCustody.keyReference);
  }
  if (typeof successorPolicyBody.publisherCustody?.keyReference === "string") {
    reserved.add(successorPolicyBody.publisherCustody.keyReference);
  }
  const wizard = backendConfig.wizard;
  if (wizard !== null && typeof wizard === "object" && !Array.isArray(wizard)) {
    const policy = (wizard as Record<string, unknown>).policy;
    if (policy !== null && typeof policy === "object" && !Array.isArray(policy)) {
      const custody = (policy as Record<string, unknown>).publisherCustody;
      if (
        custody !== null &&
        typeof custody === "object" &&
        !Array.isArray(custody) &&
        typeof (custody as Record<string, unknown>).keyReference === "string"
      ) {
        reserved.add((custody as Record<string, unknown>).keyReference as string);
      }
    }
  }

  const managedInputsFile = backendConfig.managedInputsFile;
  const managedInputsTrust = backendConfig.managedInputsTrust;
  insist(
    typeof managedInputsFile === "string" &&
      isAbsolute(managedInputsFile) &&
      normalize(managedInputsFile) === managedInputsFile &&
      managedInputsFile !== "/" &&
      isTrustAnchorShape(managedInputsTrust),
    "web2_upgrade_managed_inputs_invalid",
    409,
  );
  // Only ordinary installations may still be waiting for managed delivery.
  const successorHasPolicyCustody = Object.hasOwn(
    successorPolicyBody,
    "publisherCustody",
  );
  let managedRecord: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  try {
    managedRecord = await readPrivateJSON(managedInputsFile, 16 * 1024 ** 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    insist(successorHasPolicyCustody, "web2_upgrade_managed_inputs_unavailable", 409);
    return { reserved, verified: undefined, managedInputsFile, managedInputsTrust };
  }
  const verified = authenticateInstalledWeb2ManagedServiceInputs(managedRecord, managedInputsTrust, installationId);
  reserved.add(verified.r.custody.keyReference);
  reserved.add(verified.r.credential.keyReference);
  return { reserved, verified, managedInputsFile, managedInputsTrust };
}

/** The signing keys that the managed services hold, and what the collector was
 * registered for. Preparation asks this too, so that a refusal comes before the stop. */
export async function readPreservedCollector(input: {
  backendConfig: Record<string, unknown>;
  originalPlan: Web2InstallPlan;
  trust: TrustAnchor;
  priorPolicyBody: Web2RuntimeBindingPolicy;
  successorPolicyBody: Web2RuntimeBindingPolicy;
}) {
  const { backendConfig, originalPlan, trust, priorPolicyBody, successorPolicyBody } = input;
  const { reserved, verified, managedInputsFile, managedInputsTrust } = await collectReservedNonSpeechKeyRefs({
    backendConfig,
    installationId: successorPolicyBody.installationId,
    priorPolicyBody,
    successorPolicyBody,
  });
  const selected = priorPolicyBody.ingress.tls.kind === "hns-primary";
  const activationFile = join(dirname(priorPolicyBody.currentAdmissionFile), "web2-publishing-activation.json");
  const activation = selected && verified ? web2PublishingActivationBody(
    verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(activationFile), trust), originalPlan,
  ) : undefined;
  const practice = successorPolicyBody.privatePractice ?? successorPolicyBody.privatePracticeTemplate;
  const checkCollector = preservedCollector(originalPlan.draft.configuration, successorPolicyBody, verified, activation,
    selected && practice ? web2PrivatePracticeRevisionBinding(practice).learningContract : undefined);
  if (checkCollector) {
    insist(priorPolicyBody.publisherCustody && canonical(priorPolicyBody.publisherCustody) === canonical(successorPolicyBody.publisherCustody) &&
      (!originalPlan.publishingAttachmentDigest || originalPlan.publishingAttachmentDigest === activation?.attachment.digest),
      "collector_attachment_changed", 409);
    if (originalPlan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1")
      checkCollector(originalPlan.enrollment);
  }
  return { reserved, verified, managedInputsFile, managedInputsTrust, activationFile, activation, checkCollector };
}

async function validateAndPlanServiceBootPromotion(input: {
  originalPlan: Web2InstallPlan;
  serviceConfigurationFile: string;
  lease: OperationLease;
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap: SignedRecord<Web2BootstrapRelease>;
  successorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  serviceSpeech?: Web2ServiceSpeechKeyReference;
  ensMirrorAdmissionFile?: string;
  verifyServiceSpeechKey?: (ref: Web2ServiceSpeechKeyReference) => Promise<void>;
  /** True ONLY on completed-receipt replay when existingCompleted has no
   * serviceSpeechDigest and the caller omitted serviceSpeech. Allows read-only
   * offline replay of a genuinely completed 17-key optional-speech installation
   * without mutating it, while still failing closed on forward upgrades and on
   * required-speech successors. */
  allowCompletedLegacy17KeyReplay?: boolean;
}): Promise<ServiceBootPromotionPlan> {
  const { serviceConfigurationFile, lease, trust } = input;
  const { installationId } = lease;
  insist(
    typeof serviceConfigurationFile === "string" &&
      isAbsolute(serviceConfigurationFile) &&
      normalize(serviceConfigurationFile) === serviceConfigurationFile &&
      serviceConfigurationFile !== "/",
    "web2_upgrade_service_boot_entry_invalid",
    400,
  );
  const serviceDir = dirname(serviceConfigurationFile);
  await privateDirectory(serviceDir);

  const priorPolicyBody = verifyRecord(input.priorPolicy, trust);
  const successorBootstrapBody = verifyRecord(input.successorBootstrap, trust);
  const successorPolicyBody = verifyRecord(input.successorPolicy, trust);
  const expectedBootstrapModuleSha = await runningProductionBootstrapSha256();
  const successorMatchesRunningBootstrap =
    successorBootstrapBody.files[
      "source/deploy/linux/web2-production-bootstrap.ts"
    ] === expectedBootstrapModuleSha &&
    successorBootstrapBody.sourceHashes[
      "deploy/linux/web2-production-bootstrap.ts"
    ] === expectedBootstrapModuleSha;
  const successorIsKnownLegacy17KeyCompatible =
    isKnownLegacy17KeyCompatibleBootstrapRelease(successorBootstrapBody);
  const priorBackendPath = join(
    priorPolicyBody.graph.releaseRoot,
    "source/backend.ts",
  );
  const successorBackendPath = join(
    successorBootstrapBody.root,
    "source/backend.ts",
  );
  const expectedTrustDigest = canonicalDigest(trust);

  const localConfig = await readPrivateJSON<{
    schema: string;
    release: SignedRecord<Web2BootstrapRelease>;
    trust: TrustAnchor;
    runtimeProfileFile: string;
  }>(serviceConfigurationFile, 16 * 1024 ** 2);
  insist(
    localConfig.schema === "pirate.web2-local-installation/1" &&
      Object.keys(localConfig).sort().join(",") ===
        "release,runtimeProfileFile,schema,trust" &&
      canonicalDigest(localConfig.trust) === expectedTrustDigest,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const localRelease = verifyRecord(localConfig.release, trust);
  const localMatchesPrior =
    localRelease.schema === "pirate.linux-web2-bootstrap-release/1" &&
    localRelease.root === priorPolicyBody.graph.releaseRoot &&
    localRelease.artifactDigest === priorPolicyBody.bootstrapArtifactDigest &&
    localRelease.sourceDigest === priorPolicyBody.bootstrapSourceDigest;
  const localMatchesSuccessor =
    canonicalDigest(localConfig.release) ===
    canonicalDigest(input.successorBootstrap);
  insist(
    localMatchesPrior || localMatchesSuccessor,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );

  const runtimeProfileFile = localConfig.runtimeProfileFile;
  insist(
    typeof runtimeProfileFile === "string" &&
      isAbsolute(runtimeProfileFile) &&
      normalize(runtimeProfileFile) === runtimeProfileFile &&
      runtimeProfileFile !== "/",
    "web2_upgrade_service_boot_entry_invalid",
    409,
  );
  await privateDirectory(dirname(runtimeProfileFile));
  const rawRuntimeProfile = await readPrivateJSON<Record<string, unknown>>(
    runtimeProfileFile,
    65536,
  );
  insist(
    rawRuntimeProfile.schema === "pirate.linux-web2-runtime/1",
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const parsedRuntimeProfile = linuxCreateRuntimeProfileFrom({
    ...rawRuntimeProfile,
    schema: "pirate.linux-create-runtime/1",
  });
  insist(
    parsedRuntimeProfile.installationId === installationId &&
      (parsedRuntimeProfile.backendConfigurationFile === priorBackendPath ||
        parsedRuntimeProfile.backendConfigurationFile === successorBackendPath),
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );

  const backendConfigurationFile = join(serviceDir, "service-secrets/backend.json");
  await privateDirectory(dirname(backendConfigurationFile));
  const backendConfig = await readPrivateJSON<Record<string, unknown>>(
    backendConfigurationFile,
    16 * 1024 ** 2,
  );
  const backendHasSpeech = Object.hasOwn(backendConfig, "speech");
  insist(
    backendConfig.schema === "pirate.production-web2-bootstrap/1" &&
      knownBackendConfigurationKeys(backendConfig) &&
      backendConfig.installationId === installationId &&
      canonicalDigest(backendConfig.trust) === expectedTrustDigest,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const backendBootstrapRec =
    backendConfig.bootstrap as SignedRecord<Web2BootstrapRelease>;
  const backendPolicyRec =
    backendConfig.bindingPolicy as SignedRecord<Web2RuntimeBindingPolicy>;
  const screenedBackend = JSON.stringify(
    backendConfig,
    function (this: unknown, key, value: unknown) {
      if (
        this === backendBootstrapRec?.body &&
        (key === "files" || key === "sourceHashes") &&
        value !== null &&
        typeof value === "object"
      )
        return Object.values(value);
      return value;
    },
  );
  insist(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(screenedBackend),
    "production_issuer_private_key_refused",
    400,
  );
  const backendBootstrap = verifyRecord(backendBootstrapRec, trust);
  const backendBootstrapMatchesPrior =
    backendBootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    backendBootstrap.root === priorPolicyBody.graph.releaseRoot &&
    backendBootstrap.artifactDigest === priorPolicyBody.bootstrapArtifactDigest &&
    backendBootstrap.sourceDigest === priorPolicyBody.bootstrapSourceDigest;
  const backendBootstrapMatchesSuccessor =
    canonicalDigest(backendBootstrapRec) ===
    canonicalDigest(input.successorBootstrap);
  const backendPolicyMatchesPrior =
    canonicalDigest(backendPolicyRec) === canonicalDigest(input.priorPolicy);
  const backendPolicyMatchesSuccessor =
    canonicalDigest(backendPolicyRec) === canonicalDigest(input.successorPolicy);
  if (
    successorPolicyBody.ingress.tls.kind !== "hns-primary" &&
    input.allowCompletedLegacy17KeyReplay === true &&
    successorIsKnownLegacy17KeyCompatible &&
    localMatchesSuccessor &&
    parsedRuntimeProfile.backendConfigurationFile === successorBackendPath &&
    backendBootstrapMatchesSuccessor &&
    backendPolicyMatchesSuccessor &&
    !backendHasSpeech
  ) {
    // Preserve read-only offline replay of an already-completed installation
    // whose signed successor bootstrap is in the closed-world allowlist of
    // historical 17-key-compatible releases (e.g. ff43d8cf before #145).
    const preservedBackendDigest = canonicalDigest(backendConfig);
    const preservedProfileDigest = canonicalDigest(rawRuntimeProfile);
    const preservedLocalDigest = canonicalDigest(localConfig);
    return {
      serviceConfigurationFile,
      runtimeProfileFile,
      backendConfigurationFile,
      async promote(lease: OperationLease) {
        await lease.assertHeld();
        const currentBackend = await readPrivateJSON<unknown>(
          backendConfigurationFile,
          16 * 1024 ** 2,
        );
        const currentProfile = await readPrivateJSON<unknown>(
          runtimeProfileFile,
          65536,
        );
        const currentLocal = await readPrivateJSON<unknown>(
          serviceConfigurationFile,
          16 * 1024 ** 2,
        );
        insist(
          canonicalDigest(currentBackend) === preservedBackendDigest &&
            canonicalDigest(currentProfile) === preservedProfileDigest &&
            canonicalDigest(currentLocal) === preservedLocalDigest,
          "web2_upgrade_service_boot_entry_mismatch",
          409,
        );
      },
    };
  }
  if (
    backendBootstrapMatchesSuccessor &&
    backendPolicyMatchesSuccessor &&
    !backendHasSpeech
  ) {
    // Any 17-key already-promoted successor whose bootstrap is NOT in the closed-world
    // legacy-17-key allowlist (including f56d5ef3 0eecfc62..., current HEAD, or any
    // unknown/unlisted release) fails closed explicitly.
    insist(false, "web2_upgrade_legacy_17key_successor_boot_unsupported", 409);
  }
  // Cryptographically bind the CLI's in-process bootstrap validator to the signed
  // successor release inventory before stopping generation 1 so this planner cannot
  // emit an 18-key backend.json for a 17-key-only or mismatched successor release.
  insist(
    successorMatchesRunningBootstrap,
    "web2_upgrade_successor_bootstrap_module_mismatch",
    409,
  );
  const existingSpeech = backendHasSpeech
    ? parseServiceSpeechKeyReference(
        backendConfig.speech,
        "web2_upgrade_service_boot_entry_mismatch",
      )
    : undefined;
  const requestedSpeech =
    input.serviceSpeech !== undefined
      ? parseServiceSpeechKeyReference(
          input.serviceSpeech,
          "web2_upgrade_service_speech_invalid",
        )
      : undefined;
  const plannedSpeech = requestedSpeech ?? existingSpeech;
  if (!plannedSpeech) {
    insist(false, "web2_upgrade_service_speech_required", 400);
  }
  const { reserved, verified, managedInputsFile, managedInputsTrust, activationFile, activation, checkCollector } =
    await readPreservedCollector({ backendConfig, originalPlan: input.originalPlan, trust, priorPolicyBody, successorPolicyBody });
  insist(
    !reserved.has(plannedSpeech.keyRef),
    "web2_upgrade_service_speech_key_ref_reused",
    400,
  );
  const backendSpeechMatchesSuccessor =
    existingSpeech !== undefined &&
    canonical(existingSpeech) === canonical(plannedSpeech);
  insist(
    (backendBootstrapMatchesPrior && backendPolicyMatchesPrior) ||
      (backendBootstrapMatchesSuccessor &&
        backendPolicyMatchesSuccessor &&
        backendSpeechMatchesSuccessor),
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  if (backendPolicyMatchesPrior && priorPolicyBody.ensMirrorAdmissionSha256 !== undefined) {
    // Publish could have started after preparation. The service lease owns a
    // boot directory directly under the installed control directory and keeps
    // the Wizard stopped from this preflight through promotion.
    await lease.assertHeld();
    insist(backendConfig.controlDirectory === dirname(lease.directory) &&
      backendConfig.wizardDirectory === parsedRuntimeProfile.wizardDirectory,
      "web2_upgrade_service_boot_entry_mismatch", 409);
    await requireFirstEnsPublishContinuity(parsedRuntimeProfile.wizardDirectory, priorPolicyBody, successorPolicyBody);
    await checkEnsPagePromotion({ trust, prior: priorPolicyBody, wizardDirectory: parsedRuntimeProfile.wizardDirectory,
      admissionFile: backendConfig.ensMirrorAdmissionFile }, successorPolicyBody, successorBootstrapBody, input.ensMirrorAdmissionFile);
  }
  if (backendBootstrapMatchesPrior && backendPolicyMatchesPrior && backendHasSpeech) {
    // Reject `speech` injected into a prior-shaped config when the signed prior
    // release shipped web2-production-bootstrap.ts without community-speech-bootstrap.ts
    // (for example, shipped generation-1 b427d02b which refused any 18th key).
    const priorFiles = backendBootstrap.files;
    // The mirror setting is held to the same rule.
    if (
      Object.hasOwn(priorFiles, "source/deploy/linux/web2-production-bootstrap.ts") &&
      (!Object.hasOwn(priorFiles, "source/deploy/linux/community-speech-bootstrap.ts") ||
        (Object.hasOwn(backendConfig, "ensMirrorAdmissionFile") &&
          !Object.hasOwn(priorFiles, "source/deploy/linux/web2-ens-mirror.ts")))
    ) {
      insist(false, "web2_upgrade_service_boot_entry_mismatch", 409);
    }
    await validateProductionWeb2BootstrapConfiguration(backendConfig);
  }

  // The policy names the exact bytes of the admission. A new one needs its own
  // file, because with the old one the server would switch the ENS page off.
  const { ensMirrorAdmissionFile } = input;
  if (ensMirrorAdmissionFile === undefined)
    insist(
      successorPolicyBody.ensMirrorAdmissionSha256 === priorPolicyBody.ensMirrorAdmissionSha256 ||
        backendPolicyMatchesSuccessor,
      "web2_upgrade_ens_admission_required",
      409,
    );
  else {
    insist(successorPolicyBody.ensMirrorAdmissionSha256 !== undefined, "web2_upgrade_ens_admission_invalid", 409);
    try {
      await readSignedWeb2EnsMirrorAdmission({
        admissionFile: ensMirrorAdmissionFile,
        optional: false,
        expectedSha256: successorPolicyBody.ensMirrorAdmissionSha256,
        trust,
        installationId,
        canonicalOrigin: successorPolicyBody.origin,
      });
    } catch {
      throw new CommunityError("web2_upgrade_ens_admission_invalid", 409);
    }
  }
  const promotedBackend: Record<string, unknown> = {
    ...structuredClone(backendConfig),
    ...(ensMirrorAdmissionFile !== undefined ? { ensMirrorAdmissionFile } : {}),
    bootstrap: structuredClone(input.successorBootstrap),
    bindingPolicy: structuredClone(input.successorPolicy),
    speech: structuredClone(plannedSpeech),
  };
  await validateProductionWeb2BootstrapConfiguration(promotedBackend);
  if (input.verifyServiceSpeechKey) {
    await input.verifyServiceSpeechKey(structuredClone(plannedSpeech));
  }
  const promotedRuntimeProfile = {
    ...structuredClone(rawRuntimeProfile),
    backendConfigurationFile: successorBackendPath,
  };
  const promotedLocalConfig = {
    ...structuredClone(localConfig),
    release: structuredClone(input.successorBootstrap),
  };

  const mediaConfig = backendConfig.media as
    | { keyRef?: unknown; keyGeneration?: unknown }
    | undefined;
  const mediaRef =
    mediaConfig &&
    typeof mediaConfig.keyRef === "string" &&
    typeof mediaConfig.keyGeneration === "number"
      ? { keyRef: mediaConfig.keyRef, keyGeneration: mediaConfig.keyGeneration }
      : undefined;

  return {
    serviceConfigurationFile,
    runtimeProfileFile,
    backendConfigurationFile,
    ...(typeof backendConfig.wizardDirectory === "string"
      ? { wizardDirectory: backendConfig.wizardDirectory }
      : {}),
    ...(mediaRef ? { media: mediaRef } : {}),
    effectiveServiceSpeech: structuredClone(plannedSpeech),
    checkCollector,
    async promote(lease: OperationLease) {
      await lease.assertHeld();
      if (checkCollector && verified) {
        const current = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(managedInputsFile, 16 * 1024 ** 2);
        insist(canonical(verifyRecord(current, managedInputsTrust)) === canonical(verified.body) &&
          canonical(verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(activationFile), trust)) === canonical(activation),
          "collector_attachment_changed", 409);
      }
      await privateDirectory(serviceDir);
      await privateDirectory(dirname(runtimeProfileFile));
      await privateDirectory(dirname(backendConfigurationFile));
      const desiredBackendDigest = canonicalDigest(promotedBackend);
      const desiredProfileDigest = canonicalDigest(promotedRuntimeProfile);
      const desiredLocalDigest = canonicalDigest(promotedLocalConfig);

      // Promote bottom-up so the top-level boot entry flips LAST only after
      // backend.json and web2-runtime-profile.json already match gen N+1.
      const currentBackend = await readPrivateJSON<unknown>(
        backendConfigurationFile,
        16 * 1024 ** 2,
      );
      let wroteAny = false;
      if (canonicalDigest(currentBackend) !== desiredBackendDigest) {
        await writeAtomicPrivateJson(backendConfigurationFile, promotedBackend);
        wroteAny = true;
      }
      const currentProfile = await readPrivateJSON<unknown>(
        runtimeProfileFile,
        65536,
      );
      if (canonicalDigest(currentProfile) !== desiredProfileDigest) {
        await writeAtomicPrivateJson(runtimeProfileFile, promotedRuntimeProfile);
        wroteAny = true;
      }
      const currentLocal = await readPrivateJSON<unknown>(
        serviceConfigurationFile,
        16 * 1024 ** 2,
      );
      if (canonicalDigest(currentLocal) !== desiredLocalDigest) {
        await writeAtomicPrivateJson(
          serviceConfigurationFile,
          promotedLocalConfig,
        );
        wroteAny = true;
      }

      // Re-read and verify exact promoted digests on disk.
      assert.equal(
        canonicalDigest(
          await readPrivateJSON<unknown>(backendConfigurationFile, 16 * 1024 ** 2),
        ),
        desiredBackendDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      assert.equal(
        canonicalDigest(await readPrivateJSON<unknown>(runtimeProfileFile, 65536)),
        desiredProfileDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      assert.equal(
        canonicalDigest(
          await readPrivateJSON<unknown>(serviceConfigurationFile, 16 * 1024 ** 2),
        ),
        desiredLocalDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      if (wroteAny) {
        await lease.record("web2-upgrade-service-boot-promoted", {
          installationId,
          generation: successorPolicyBody.generation,
          releaseArtifactDigest: successorBootstrapBody.artifactDigest,
          serviceConfigurationFile,
        });
      }
    },
  };
}

/** Real post-start verification against the newly started generation N+1
 * internal container TLS upstream (distinct from canonical public HTTPS ingress
 * and any later unmodified browser-CID check). Requires BOTH the launcher's
 * durable initialize receipt (proving actual maintenance.bootstrap initialize
 * upgraded D1 to exact upgradeDigest) AND internal upstream TLS readback
 * (bootstrap mirrors + CORS, public community/feed/post/proof/audio bound to
 * the pre-stop predecessor baseline + optional caller expectations, cross-origin
 * /api/session isolation, and optional runtime-only private session/profile
 * continuity read from a mode-0600 cookie file without persisting any secrets). */
interface StartedContainerState {
  running: boolean;
  text: string;
}

async function startedContainerStates(
  target: Web2RuntimeBindingPolicy["target"],
  lease: Parameters<typeof createLocalController>[1],
): Promise<StartedContainerState[]> {
  const controller = await createLocalController(target, lease);
  try {
    return (await controller.inspectRollbackSafety(AbortSignal.timeout(45_000))).map(({ spec, actual }) => ({
      running: actual?.State.Running === true,
      text: !actual ? `${spec.name} absent` : actual.State.Running === true ? `${spec.name} running`
        : `${spec.name} ${actual.State.Status}, exit code ${actual.State.ExitCode}`,
    }));
  } finally {
    await controller.dispose();
  }
}

async function verifyStartedUpstreamReadback(input: {
  ingress: PublicIngress;
  readinessDirectory: string;
  installationId: string;
  durableScope: string;
  generation: number;
  releaseSha256: string;
  originalDigest: string;
  upgradeDigest: string;
  expectedOrigin: string;
  expectedCommunityId: Hex;
  expectedMirrors: readonly string[];
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  expectedPostId?: Hex;
  expectedPostAudioRange?: string;
  expectedPostAudioRangeSha256?: string;
  sessionCookieFile?: string;
  expectedSessionAuthorId?: Hex;
  expectedProfileDisplayName?: string;
  timeoutMs: number;
  checkLive: () => Promise<void>;
  containerStates?: () => Promise<StartedContainerState[]>;
}) {
  assert(
    (await realpath(input.ingress.upstreamCaFile)) ===
      input.ingress.upstreamCaFile,
    "web2_upgrade_upstream_ca_symlink_refused",
  );
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  if (input.expectedPostAudioRangeSha256 !== undefined) {
    insist(
      input.expectedPostId !== undefined &&
        /^[a-f0-9]{64}$/.test(input.expectedPostAudioRangeSha256),
      "web2_upgrade_readback_audio_expectation_invalid",
      400,
    );
  }
  if (
    input.expectedSessionAuthorId !== undefined ||
    input.expectedProfileDisplayName !== undefined
  ) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_required",
      400,
    );
  }
  let sessionCookieBuffer: Buffer | undefined;
  let sessionCookieHeader: string | undefined;
  if (input.sessionCookieFile !== undefined) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_invalid",
      400,
    );
    const cookieFile = await privateFile(input.sessionCookieFile, 8192);
    try {
      sessionCookieBuffer = await cookieFile.readFile();
    } finally {
      await cookieFile.close();
    }
    sessionCookieHeader = sessionCookieBuffer.toString("utf8").trim();
    insist(
      sessionCookieHeader.length > 0 &&
        !/[\r\n\x00]/.test(sessionCookieHeader),
      "web2_upgrade_readback_session_cookie_invalid",
      400,
    );
  }
  const externalOrigin = "https://mirror-readback.invalid";
  const initReceiptPath = join(
    input.readinessDirectory,
    "web2-initialize-receipt.json",
  );
  const deadline = Date.now() + input.timeoutMs;
  let lastError: unknown,
    nextContainerCheck = Date.now() + READBACK_CONTAINER_CHECK_MS;

  try {
    while (Date.now() <= deadline) {
      await input.checkLive();
      try {
        const initReceipt =
          await optionalWeb2Record<Web2InitializeReceipt>(initReceiptPath);
        // The receipt of an earlier generation stays until this one replaces it.
        insist(
          initReceipt !== null && !(initReceipt.generation < input.generation),
          "web2_upgrade_initialize_receipt_missing",
          503,
        );
        insist(
          initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
            initReceipt.installationId === input.installationId &&
            initReceipt.durableScope === input.durableScope &&
            initReceipt.generation === input.generation &&
            initReceipt.releaseSha256 === input.releaseSha256 &&
            initReceipt.originalDigest === input.originalDigest &&
            initReceipt.upgradeDigest === input.upgradeDigest &&
            initReceipt.reply?.initialized === true &&
            initReceipt.reply?.upgraded === true &&
            initReceipt.reply?.generation === input.generation &&
            initReceipt.reply?.upgradeDigest === input.upgradeDigest,
          "web2_upgrade_initialize_receipt_mismatch",
          503,
        );
        const clientRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/.well-known/pirate-client.json",
          { origin: externalOrigin },
        );
        insist(
          clientRes.status === 200,
          "web2_upgrade_readback_client_unavailable",
          503,
        );
        insist(
          headerValue(clientRes.headers, "access-control-allow-origin") === "*" &&
            headerValue(clientRes.headers, "access-control-allow-credentials") ===
              undefined,
          "web2_upgrade_readback_cors_mismatch",
          503,
        );
        const clientJson = JSON.parse(clientRes.body.toString("utf8")) as {
          canonicalOrigin?: string;
          communityId?: string;
          mirrors?: string[];
        };
        insist(
          clientJson.canonicalOrigin === input.expectedOrigin &&
            clientJson.communityId === input.expectedCommunityId &&
            Array.isArray(clientJson.mirrors) &&
            canonical(clientJson.mirrors) === canonical(input.expectedMirrors),
          "web2_upgrade_readback_mirrors_mismatch",
          503,
        );

        const communityRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/public/community",
          { origin: externalOrigin },
        );
        insist(
          communityRes.status === 200 &&
            headerValue(communityRes.headers, "access-control-allow-origin") ===
              "*",
          "web2_upgrade_readback_community_unavailable",
          503,
        );
        const communityJson = JSON.parse(
          communityRes.body.toString("utf8"),
        ) as { communityId?: string };
        insist(
          communityJson.communityId === input.expectedCommunityId,
          "web2_upgrade_readback_community_mismatch",
          503,
        );

        const feedRes = await fetchUpstreamHttps(input.ingress, ca, "/api/feed", {
          origin: externalOrigin,
        });
        insist(
          feedRes.status === 200 &&
            headerValue(feedRes.headers, "access-control-allow-origin") === "*",
          "web2_upgrade_readback_feed_unavailable",
          503,
        );
        const feedJson = JSON.parse(feedRes.body.toString("utf8")) as {
          posts?: Array<{ manifest?: { postId?: string } }>;
        };
        insist(
          Array.isArray(feedJson.posts),
          "web2_upgrade_readback_feed_invalid",
          503,
        );

        const verifiedBaseline = input.predecessorBaseline
          ? validatePredecessorBaseline(
              input.predecessorBaseline,
              input.expectedCommunityId,
              input.expectedOrigin,
            )
          : undefined;

        const verifyPostProofAndAudio = async (check: {
          postId: Hex;
          expectedProofSha256?: string;
          audioRange: string;
          expectedAudioByteLength?: number;
          expectedAudioRangeSha256?: string;
          missingCode: string;
        }) => {
          insist(feedJson.posts!.length > 0, check.missingCode, 503);
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${check.postId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200 &&
              headerValue(proofRes.headers, "access-control-allow-origin") ===
                "*",
            proofRes.status === 404
              ? check.missingCode
              : "web2_upgrade_readback_proof_unavailable",
            503,
          );
          if (check.expectedProofSha256 !== undefined) {
            insist(
              hash(proofRes.body) === check.expectedProofSha256,
              "web2_upgrade_readback_baseline_proof_mismatch",
              503,
            );
          }
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${check.postId}/audio`,
            {
              origin: externalOrigin,
              range: check.audioRange,
            },
          );
          insist(
            audioRes.status === 206 &&
              headerValue(audioRes.headers, "access-control-allow-origin") ===
                "*" &&
              headerValue(
                audioRes.headers,
                "access-control-allow-credentials",
              ) === undefined &&
              audioRes.body.length > 0,
            audioRes.status === 404
              ? check.missingCode
              : "web2_upgrade_readback_audio_unavailable",
            503,
          );
          if (check.expectedAudioByteLength !== undefined) {
            insist(
              audioRes.body.length === check.expectedAudioByteLength,
              "web2_upgrade_readback_audio_digest_mismatch",
              503,
            );
          }
          if (check.expectedAudioRangeSha256 !== undefined) {
            insist(
              hash(audioRes.body) === check.expectedAudioRangeSha256,
              "web2_upgrade_readback_audio_digest_mismatch",
              503,
            );
          }
        };

        if (verifiedBaseline && !verifiedBaseline.emptyFeed) {
          const sample = verifiedBaseline.samplePost!;
          await verifyPostProofAndAudio({
            postId: sample.postId,
            expectedProofSha256: sample.proofSha256,
            audioRange: sample.audioRange,
            expectedAudioByteLength: sample.audioByteLength,
            expectedAudioRangeSha256: sample.audioRangeSha256,
            missingCode: "web2_upgrade_readback_baseline_post_missing",
          });
        } else if (!verifiedBaseline && feedJson.posts.length > 0 && !input.expectedPostId) {
          insist(false, "web2_upgrade_readback_expected_post_required", 503);
        }

        if (
          input.expectedPostId &&
          (!verifiedBaseline ||
            verifiedBaseline.emptyFeed ||
            verifiedBaseline.samplePost?.postId !== input.expectedPostId ||
            input.expectedPostAudioRange !== undefined ||
            input.expectedPostAudioRangeSha256 !== undefined)
        ) {
          await verifyPostProofAndAudio({
            postId: input.expectedPostId,
            audioRange: input.expectedPostAudioRange ?? "bytes=0-1023",
            expectedAudioRangeSha256: input.expectedPostAudioRangeSha256,
            missingCode: "web2_upgrade_readback_post_missing",
          });
        }

        const sessionCorsRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/session",
          { origin: externalOrigin },
        );
        insist(
          headerValue(sessionCorsRes.headers, "access-control-allow-origin") ===
            undefined,
          "web2_upgrade_readback_session_cors_leak",
          503,
        );

        if (sessionCookieHeader !== undefined) {
          const authSessionRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/session",
            { cookie: sessionCookieHeader },
          );
          insist(
            authSessionRes.status === 200 &&
              headerValue(
                authSessionRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_readback_private_session_unavailable",
            503,
          );
          const authSessionJson = JSON.parse(
            authSessionRes.body.toString("utf8"),
          ) as { authenticated?: boolean; authorId?: string };
          insist(
            authSessionJson.authenticated === true &&
              (input.expectedSessionAuthorId === undefined ||
                authSessionJson.authorId === input.expectedSessionAuthorId),
            "web2_upgrade_readback_private_session_mismatch",
            503,
          );

          const ownerProfileRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/profile/owner",
            { cookie: sessionCookieHeader },
          );
          insist(
            ownerProfileRes.status === 200 &&
              headerValue(
                ownerProfileRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_readback_private_profile_unavailable",
            503,
          );
          const ownerProfileJson = JSON.parse(
            ownerProfileRes.body.toString("utf8"),
          ) as { profile?: { displayName?: string } };
          if (input.expectedProfileDisplayName !== undefined) {
            insist(
              ownerProfileJson.profile?.displayName ===
                input.expectedProfileDisplayName,
              "web2_upgrade_readback_private_profile_mismatch",
              503,
            );
          }
        }
        // What the web service asks before it opens the public address. A version
        // that cannot answer it must fail here, where the upgrade can go back.
        await inspectCommunityIngress(input.ingress, input.expectedCommunityId);
        return;
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        if (input.containerStates && Date.now() >= nextContainerCheck) {
          // An ended container is never restarted by Docker. Do not wait for it.
          const states = await input.containerStates().catch(() => undefined);
          if (states?.some((row) => !row.running)) break;
          nextContainerCheck = Date.now() + READBACK_CONTAINER_CHECK_MS;
        }
        await delay(100);
      }
    }
    const failure = lastError instanceof Error
      ? lastError
      : new Error("web2_upgrade_readback_failed");
    // The last look alone cannot tell a slow start from a container that ended.
    const containers = await input.containerStates?.().catch(() => undefined);
    if (!containers) throw failure;
    const state = containers.map((row) => row.text).join("; ");
    if (containers.some((row) => !row.running)) {
      throw new CommunityError("web2_upgrade_container_stopped", 503, { readback: failure.message, containers: state });
    }
    throw failure instanceof CommunityError
      ? new CommunityError(failure.code, failure.status, { ...failure.details, containers: state })
      : failure;
  } finally {
    sessionCookieBuffer?.fill(0);
    sessionCookieHeader = undefined;
  }
}

// The live upgrade slot changes before the completion receipt does. Retain
// the verified predecessor outside both slots, including its local receipt.
// The operation journal and then the completion receipt pin the same bytes.
export interface UpgradePredecessor {
  upgrade: Web2NativeUpgrade;
  receipt: CompletedWeb2UpgradeReceipt;
  launchDigest: string;
  successorPolicyDigest: string;
  wizardDirectory?: string;
  activationPin?: Web2UpgradeActivationPin;
}

function currentOperationReceipt(
  inputs: {
    priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  },
  journal: Web2UpgradeJournal | null,
  completed: CompletedWeb2UpgradeReceipt | null,
) {
  const prior = inputs.priorPolicy.body;
  const priorDigest = canonicalDigest(inputs.priorPolicy);
  const successor = inputs.successorPolicy;
  if (journal) {
    insist(
      journal.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
        journal.installationId === prior.installationId &&
        journal.durableScope === prior.graph.durableScope &&
        journal.previousGeneration === prior.generation &&
        journal.priorPolicyDigest === priorDigest &&
        journal.targetGeneration > prior.generation &&
        (!successor || (journal.targetGeneration === successor.body.generation &&
          journal.successorPolicyDigest === canonicalDigest(successor))),
      "web2_upgrade_journal_conflict",
      409,
    );
  }
  if (!completed) return null;
  insist(
    completed.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      completed.installationId === prior.installationId &&
      completed.durableScope === prior.graph.durableScope &&
      completed.previousGeneration < completed.generation,
    "web2_upgrade_completed_conflict",
    409,
  );
  if (completed.generation === prior.generation) {
    insist(completed.successorPolicyDigest === priorDigest, "web2_upgrade_prior_policy_mismatch", 409);
    return null;
  }
  insist(
    completed.previousGeneration === prior.generation &&
      completed.priorPolicyDigest === priorDigest &&
      (!successor || (completed.generation === successor.body.generation &&
        completed.successorPolicyDigest === canonicalDigest(successor))) &&
      (!journal || (completed.generation === journal.targetGeneration &&
        completed.originalDigest === journal.originalNativeDigest &&
        completed.originalPlanDigest === journal.originalPlanDigest &&
        completed.previousReleaseSha256 === journal.previousReleaseSha256 &&
        completed.releaseSha256 === journal.targetReleaseSha256 &&
        completed.targetDigest === journal.targetDigest &&
        completed.successorBootstrapDigest === journal.successorBootstrapDigest &&
        completed.controllerApprovalDigest === journal.controllerApprovalDigest &&
        completed.successorPolicyDigest === journal.successorPolicyDigest &&
        completed.upgradeDigest === journal.upgradeDigest &&
        completed.predecessorDigest === journal.predecessorDigest &&
        completed.backupManifestPath === journal.backupManifestPath &&
        completed.backupManifestSha256 === journal.backupManifestSha256)),
    "web2_upgrade_completed_conflict",
    409,
  );
  return completed;
}

async function readPredecessor(directory: string, digest: string | undefined) {
  insist(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
    "web2_upgrade_prior_record_missing", 409);
  const saved = await optionalWeb2Record<UpgradePredecessor>(
    join(directory, "web2-upgrade-predecessor-" + digest + ".json"),
  );
  insist(saved && canonicalDigest(saved) === digest, "web2_upgrade_prior_record_changed", 409);
  return saved;
}

function verifyHopArchive(
  manifest: Web2PreMigrationBackupManifest,
  predecessorDigest: string,
  upgradeDigest: string | undefined,
) {
  insist(
    manifest.predecessor && canonicalDigest(manifest.predecessor) === predecessorDigest &&
      manifest.predecessor.receipt.generation === manifest.previousGeneration &&
      manifest.predecessor.receipt.successorPolicyDigest === manifest.priorPolicyDigest &&
      manifest.predecessor.successorPolicyDigest === manifest.successorPolicyDigest &&
      typeof upgradeDigest === "string" && /^[0-9a-f]{64}$/.test(upgradeDigest) &&
      manifest.upgradeDigest === upgradeDigest,
    "web2_restore_backup_binding_mismatch", 409,
  );
}

/** The backup exists, but Stage 4 has not finished. Until it writes
 * web2-upgrade.json, that file still holds the predecessor's own upgrade. */
const upgradeNotCommitted = (journal: Web2UpgradeJournal | null) =>
  journal?.phase === "backed_up" || journal?.phase === "retiring_prior" ||
  journal?.phase === "retired_prior";

async function verifyCompletedPredecessor(
  directory: string,
  receipt: CompletedWeb2UpgradeReceipt,
  current: Web2NativeUpgrade,
  original: Web2NativeOriginal,
) {
  if (current.previousGeneration === original.record.body.generation) {
    insist(receipt.predecessorDigest === undefined, "web2_upgrade_completed_conflict", 409);
    return;
  }
  const saved = await readPredecessor(directory, receipt.predecessorDigest);
  const prior = await web2NativeUpgrade(nativeCanonical(saved.upgrade), nativeCanonical(original));
  insist(
    saved.successorPolicyDigest === receipt.successorPolicyDigest &&
      saved.receipt.successorPolicyDigest === receipt.priorPolicyDigest &&
      prior.upgradeDigest === saved.receipt.upgradeDigest &&
      prior.upgradeDigest === current.previousUpgradeDigest &&
      prior.upgrade.record.body.generation === current.previousGeneration &&
      current.previousGeneration === receipt.previousGeneration &&
      current.previousPlanDigest === nativeDigest(prior.upgrade.record.body) &&
      current.previousReleaseSha256 === prior.upgrade.releaseSha256 &&
      current.previousReleaseSha256 === receipt.previousReleaseSha256 &&
      current.record.body.generation === receipt.generation &&
      current.releaseSha256 === receipt.releaseSha256,
    "web2_upgrade_prior_record_mismatch", 409,
  );
}

async function verifyPredecessor(
  saved: UpgradePredecessor,
  original: Web2NativeOriginal,
  policy: SignedRecord<Web2RuntimeBindingPolicy>,
  successorDigest: string,
  previousRelease: string,
  trust: TrustAnchor,
  launch: Web2LaunchConfiguration,
) {
  const prior = verifyRecord(policy, trust);
  const verified = await web2NativeUpgrade(nativeCanonical(saved.upgrade), nativeCanonical(original));
  const release = verifyRecord(launch.release, trust);
  requireMaintenanceGraph(prior, release.graph);
  requireLiveGraph(prior, release.graph);
  const plan = verified.upgrade.record.body;
  requireUpgradeCollectorSelection(prior, plan, release, launch.minimumGeneration);
  const receipt = saved.receipt;
  const target = web2TargetDigest(prior.target, publicIngressFrom(prior.ingress), prior.nativeRuntimeDirectory);
  insist(
    canonicalDigest(original.trust) === canonicalDigest(trust) &&
      saved.successorPolicyDigest === successorDigest &&
      canonicalDigest(launch) === saved.launchDigest &&
      launch.schema === "pirate.linux-web2-launch/1" &&
      launch.currentAdmissionFile === prior.currentAdmissionFile &&
      launch.privateRuntimeDirectory === prior.nativeRuntimeDirectory &&
      launch.maintenanceDirectory === prior.target.maintenanceDirectory &&
      canonicalDigest(launch.trust) === canonicalDigest(trust) &&
      launch.minimumGeneration === prior.generation &&
      launch.upgradeDigest === verified.upgradeDigest &&
      canonicalDigest(launch.applicationRelease) === canonicalDigest(saved.upgrade.release) &&
      canonicalDigest(web2ApplicationReleaseBody(release)) ===
        canonicalDigest(saved.upgrade.release.body) &&
      plan.generation === prior.generation && plan.targetDigest === target &&
      plan.releaseArtifactDigest === prior.bootstrapArtifactDigest &&
      plan.releaseSourceDigest === prior.bootstrapSourceDigest &&
      plan.hostFingerprint === prior.hostFingerprint &&
      saved.upgrade.releaseSha256 === previousRelease &&
      receipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      receipt.installationId === prior.installationId &&
      receipt.durableScope === prior.graph.durableScope &&
      receipt.originalDigest === verified.originalDigest &&
      receipt.originalPlanDigest === canonicalDigest(original.record.body) &&
      receipt.previousGeneration === saved.upgrade.previousGeneration &&
      receipt.previousReleaseSha256 === saved.upgrade.previousReleaseSha256 &&
      receipt.generation === prior.generation &&
      receipt.targetDigest === target &&
      receipt.releaseSha256 === previousRelease &&
      receipt.successorPolicyDigest === canonicalDigest(policy) &&
      receipt.upgradeDigest === verified.upgradeDigest,
    "web2_upgrade_prior_record_mismatch",
    409,
  );
  return verified;
}

// A completed hop can predate a later practice activation or publishing
// renewal. Preserve its original provenance only for an unchanged pair.
function recoveredActivationPin(
  receipt: CompletedWeb2UpgradeReceipt,
  active: Web2UpgradeActivationPin,
  successorContainers: ContainerInstance[],
): Web2UpgradeActivationPin {
  const prior = receipt.activationPin;
  const unchanged = prior &&
    prior.publishingActivationDigest === active.publishingActivationDigest &&
    prior.privatePracticeActivationDigest === active.privatePracticeActivationDigest &&
    prior.restartElapsedMs === active.restartElapsedMs;
  return { ...(unchanged ? prior : active), successorContainers };
}

async function installedPracticeActivation(
  pin: Web2UpgradeActivationPin,
  policy: SignedRecord<Web2RuntimeBindingPolicy>,
  trust: TrustAnchor,
  originalPlan: Web2InstallPlan,
): Promise<{ digest: string; body: Web2PrivatePracticeActivation } | undefined> {
  if (!pin.privatePracticeActivationDigest) return undefined;
  insist(policy.body.privatePracticeTemplate, "web2_upgrade_activation_receipt_unsettled", 409);
  const body = web2PrivatePracticeActivationBody(
    verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(
      join(dirname(policy.body.currentAdmissionFile), "web2-private-practice-activation.json"),
    ), trust), originalPlan, policy.body.privatePracticeTemplate,
  );
  return { digest: canonicalDigest(body), body };
}

/** Generation 1 returns in a container with a new ID. Its applied receipts must
 * name that one, or every later upgrade refuses them after it stopped the site.
 * The journal pins what they said before. The new ID is saved before either
 * receipt is written, so a repeat may find one of each. A receipt that cannot be
 * followed is reported and never keeps the restored site down. */
async function reattestFirstGeneration(input: {
  /** Of the upgrade that is undone, and of an earlier run of this way back. */
  forwardPin: Web2UpgradeActivationPin;
  resumePin?: Web2UpgradeActivationPin;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  trust: TrustAnchor;
  originalPlan: Web2InstallPlan;
  running: ContainerInstance[];
  persist: (pin: Web2UpgradeActivationPin) => Promise<void>;
}) {
  const { forwardPin, policy, trust, originalPlan, running } = input;
  try {
    const common = {
      planDirectory: policy.body.bindingDirectory, originalPlan,
      activePrivatePractice: await installedPracticeActivation(forwardPin, policy, trust, originalPlan),
    };
    let pin = input.resumePin;
    if (!pin) {
      const { successorContainers, ...prior } = forwardPin;
      pin = { ...(successorContainers
        ? await pinAppliedReceipts({ ...common, pin: forwardPin, successorRunning: successorContainers })
        : prior), successorContainers: running };
      await input.persist(pin);
    }
    await reattestAppliedActivationReceipts({ ...common, pin, successorRunning: running });
  } catch (error) {
    process.stderr.write(JSON.stringify({
      event: "web2-first-generation-receipts-not-renamed",
      code: error instanceof CommunityError ? error.code : "unexpected_error", at: Date.now(),
    }) + "\n");
  }
}

// Recovery recreates retired containers with new IDs. Verify the old applied
// pair against a pinned lifetime before any stop, then pin the replacement
// lifetime before writing either receipt. A retry may see one of each.
async function predecessorRecovery(input: {
  saved: UpgradePredecessor;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  trust: TrustAnchor;
  originalPlan: Web2InstallPlan;
  now: () => number;
  forwardPin?: Web2UpgradeActivationPin;
  interruptedStart?: boolean;
  resumePin?: Web2UpgradeActivationPin;
  currentRunning?: ContainerInstance[];
}) {
  const { saved, policy, trust, originalPlan, forwardPin, resumePin } = input;
  const planDirectory = policy.body.bindingDirectory;
  const wizardDirectory = saved.wizardDirectory;
  const activationRoot = dirname(policy.body.currentAdmissionFile);
  const pin = saved.activationPin;
  const error = "web2_upgrade_activation_receipt_unsettled";
  await assertNoInProgressRenewalOrActivationRestart(planDirectory, wizardDirectory);
  if (!pin) {
    insist(!forwardPin && !resumePin && !saved.receipt.activationPin &&
      !(await hasAppliedActivationReceipts(planDirectory)), error, 409);
    return;
  }
  const publishing = web2PublishingActivationBody(
    verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(
      join(activationRoot, "web2-publishing-activation.json"),
    ), trust), originalPlan,
  );
  const publishingActivationDigest = canonicalDigest(publishing);
  insist(!pin.privatePracticeActivationDigest || wizardDirectory, error, 409);
  const activePrivatePractice = await installedPracticeActivation(pin, policy, trust, originalPlan);
  insist(publishingActivationDigest === pin.publishingActivationDigest &&
    activePrivatePractice?.digest === pin.privatePracticeActivationDigest, error, 409);
  let recoveryPin = resumePin;
  if (!recoveryPin && input.interruptedStart && forwardPin?.successorContainers) {
    const { successorContainers, ...prior } = forwardPin;
    insist(canonicalDigest(prior) === canonicalDigest(pin), error, 409);
    recoveryPin = await pinInterruptedActivation({
      pin: forwardPin, planDirectory, originalPlan, activePrivatePractice,
      successorRunning: successorContainers, priorPolicy: policy, trust, wizardDirectory,
    });
  }
  if (!recoveryPin) {
    // A completed successor may already have re-attested both receipts.
    // Never infer lineage from the container IDs in the files being checked.
    const running = input.currentRunning ?? forwardPin?.successorContainers ?? pin.priorContainers;
    recoveryPin = await verifyPreStopActivationState({
      planDirectory, wizardDirectory, trust, priorPolicy: policy, originalPlan,
      publishingActivationDigest, activePrivatePractice, running,
    });
    insist(recoveryPin && (forwardPin?.successorContainers ||
      canonicalDigest(recoveryPin) === canonicalDigest(pin)), error, 409);
  }
  insist(recoveryPin.publishingActivationDigest === publishingActivationDigest &&
    recoveryPin.privatePracticeActivationDigest === activePrivatePractice?.digest &&
    recoveryPin.restartElapsedMs === pin.restartElapsedMs, error, 409);
  const source = recoveryPin;
  return {
    pin: source,
    async finish(
      running: ContainerInstance[],
      persist: (next: Web2UpgradeActivationPin) => Promise<void>,
      checkLive: () => Promise<void>,
    ) {
      const ingress = publicIngressFrom(policy.body.ingress);
      await verifyStage5ActivationCapabilities({
        ingress, activePrivatePractice, checkLive, now: input.now, timeoutMs: READBACK_TIMEOUT_MS,
        publishingGrantExpiresAt: Math.min(
          publishing.attachment.selection.grant.expiresAt,
          publishing.attachment.authorization.authorization.expiresAt,
        ),
      });
      const pinned = { ...source, successorContainers: source.successorContainers ?? running };
      if (!source.successorContainers) await persist(pinned);
      const applied = await reattestAppliedActivationReceipts({
        pin: pinned, planDirectory, originalPlan, activePrivatePractice, successorRunning: running,
      });
      const activationPin = recoveredActivationPin(saved.receipt, pin, applied.successorContainers!);
      await verifyCompletedActivationReattestation({
        pin: activationPin, planDirectory, wizardDirectory, trust, policy,
        originalPlan, currentPublishingActivationDigest: publishingActivationDigest,
        activePrivatePractice, currentRunning: running,
      });
      const completedPath = join(planDirectory, "web2-upgrade-completed.json");
      const completed = { ...saved.receipt, activationPin };
      // A retry may read canonical journal keys in a different order. Preserve
      // the already verified bytes of a completed recovery in that case.
      const existing = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(completedPath);
      if (canonicalDigest(existing) !== canonicalDigest(completed)) {
        await writeAtomicPrivateJson(completedPath, completed);
      }
    },
  };
}

async function verifyRecreatedPredecessor(
  saved: UpgradePredecessor,
  policy: Web2RuntimeBindingPolicy,
  baseline: Web2UpgradePredecessorBaseline,
  checkLive: () => Promise<void>,
) {
  const { receipt } = saved;
  await verifyStartedUpstreamReadback({
    ingress: publicIngressFrom(policy.ingress),
    readinessDirectory: policy.graph.stateRoots.readiness!,
    installationId: policy.installationId, durableScope: policy.graph.durableScope,
    generation: receipt.generation, releaseSha256: receipt.releaseSha256,
    originalDigest: receipt.originalDigest, upgradeDigest: receipt.upgradeDigest,
    expectedOrigin: policy.origin,
    expectedCommunityId: saved.upgrade.record.body.draft.enrollment.communityId,
    expectedMirrors: extractConfiguredMirrors(policy.graph),
    predecessorBaseline: baseline, timeoutMs: READBACK_TIMEOUT_MS, checkLive,
  });
}

function matchesCompletedReceipt(
  receipt: CompletedWeb2UpgradeReceipt,
  expected: Omit<
    CompletedWeb2UpgradeReceipt,
    | "schema"
    | "upgradeDigest"
    | "predecessorBaseline"
    | "activationPin"
    | "backupManifestPath"
    | "backupManifestSha256"
  >,
): boolean {
  const {
    schema: receiptSchema,
    upgradeDigest: _u,
    predecessorBaseline: _b,
    activationPin: _ap,
    predecessorDigest: _pd,
    backupManifestPath: _bp,
    backupManifestSha256: _bs,
    ...saved
  } = receipt;
  return (
    receiptSchema === "pirate.web2-state-preserving-upgrade-completed/1" &&
    canonical(saved) === canonical(expected)
  );
}

function matchesCompletedReceiptForRecovery(
  receipt: CompletedWeb2UpgradeReceipt,
  expected: Omit<
    CompletedWeb2UpgradeReceipt,
    | "schema"
    | "upgradeDigest"
    | "predecessorBaseline"
    | "activationPin"
    | "backupManifestPath"
    | "backupManifestSha256"
  >,
  explicitServiceSpeechProvided: boolean,
): boolean {
  if (matchesCompletedReceipt(receipt, expected)) return true;
  if (
    !explicitServiceSpeechProvided &&
    receipt.serviceSpeechDigest === undefined &&
    expected.serviceSpeechDigest !== undefined
  ) {
    const { serviceSpeechDigest: _ignored, ...legacyExpected } = expected;
    return matchesCompletedReceipt(receipt, legacyExpected);
  }
  return false;
}

async function reclaimMaintenanceGuardForRetry(
  directory: string,
  lease: OperationLease,
) {
  await lease.assertHeld();
  await privateDirectory(directory);
  const guardPath = join(directory, "maintenance-guard.json");
  let prior: {
    schema?: string;
    installationId?: string;
    operationId?: string;
    intent?: { sha256?: string };
    holder?: ProcessIdentity;
  };
  try {
    const file = await privateFile(guardPath, 65536);
    try {
      prior = JSON.parse((await file.readFile()).toString("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  assert(
    prior.schema === "pirate.maintenance-guard/1" &&
      prior.installationId === lease.installationId,
    "maintenance_guard_installation_mismatch",
  );
  if (
    prior.operationId === lease.operationId &&
    prior.intent?.sha256 === lease.intentRef.sha256 &&
    JSON.stringify(prior.holder) === JSON.stringify(lease.holder)
  ) {
    return;
  }
  if (prior.holder && prior.holder.hostPid !== process.pid) {
    await assertProcessAbsent(prior.holder);
  }
  await writeAtomicPrivateJson(guardPath, {
    schema: "pirate.maintenance-guard/1",
    installationId: lease.installationId,
    operationId: lease.operationId,
    intent: lease.intentRef,
    holder: lease.holder,
  });
  await lease.record("web2-upgrade-maintenance-guard-reclaimed", {
    previousOperationId: prior.operationId ?? null,
    operationId: lease.operationId,
  });
}

/** The containers of a version that this operation already started once. Docker
 * never restarts them, so after a power cut they are stopped and only this
 * operation can start them. It starts the existing ones and never creates one. */
async function runningStartedContainers(
  controller: Awaited<ReturnType<typeof createLocalController>>,
  beforeStart: () => Promise<void>,
  checkCurrent: () => Promise<void>,
  signal?: AbortSignal,
  refusal = "web2_upgrade_completed_container_not_running",
): Promise<ContainerInstance[]> {
  let { resources } = await controller.inspect(signal ?? AbortSignal.timeout(45_000));
  assert(resources.every((row) => row.actual), refusal);
  if (!resources.every((row) => row.actual.State.Running === true)) {
    await beforeStart();
    ({ resources } = await controller.start(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkCurrent,
    ));
  }
  return extractRunningContainerInstances(resources, refusal);
}

async function cleanupStagingFiles(
  planDirectory: string,
  paths: readonly string[],
) {
  for (const path of paths) await rm(path, { force: true });
  await syncDirectory(planDirectory);
}

/** Execute a crash-safe, state-preserving same-installation Linux Web2 upgrade.
 * Refuses invalid authority, foreign trust, schema drift, active rollback, or
 * conflicting retries before stopping any running writer. Reconciles lost stop,
 * rm, create, completion-tail, and post-completion retries idempotently. */
export async function executeWeb2StatePreservingUpgrade(
  inputs: Web2StatePreservingUpgradeInputs,
  signal?: AbortSignal,
): Promise<Web2StatePreservingUpgradeOutcome> {
  return withDanceRenderer(inputs.openDanceRenderer, (renderer) =>
    runWeb2StatePreservingUpgrade(inputs, renderer, signal),
  );
}

async function withDanceRenderer<T>(
  open: OpenWeb2UpgradeDanceRenderer | undefined,
  operation: (renderer: Web2UpgradeDanceRendererCustody) => Promise<T>,
): Promise<T> {
  const renderer = web2UpgradeDanceRendererCustody(open);
  try {
    return await operation(renderer);
  } finally {
    await renderer.close();
  }
}

async function runWeb2StatePreservingUpgrade(
  inputs: Web2StatePreservingUpgradeInputs,
  danceRenderer: Web2UpgradeDanceRendererCustody,
  signal?: AbortSignal,
): Promise<Web2StatePreservingUpgradeOutcome> {
  const {
    lease,
    now,
    signRelease,
    signApplicationRelease,
    signAdmission,
    signProfile,
  } = inputs;
  const captured = structuredClone({
    trust: inputs.trust,
    priorPolicy: inputs.priorPolicy,
    successorBootstrap: inputs.successorBootstrap,
    successorPolicy: inputs.successorPolicy,
    controllerApproval: inputs.controllerApproval,
    serviceConfigurationFile: inputs.serviceConfigurationFile,
    serviceSpeech: inputs.serviceSpeech,
    ensMirrorAdmissionFile: inputs.ensMirrorAdmissionFile,
    allowHeadlessWithoutServiceBoot: inputs.allowHeadlessWithoutServiceBoot,
    wizardDirectory: inputs.wizardDirectory,
    readback: inputs.readback,
  });
  const chain = ownWeb2ChainAuthority(inputs.chain);

  const checkLeaseAndSignal = async () => {
    assert(!signal?.aborted, "web2_upgrade_cancelled");
    await lease.assertHeld();
  };
  const checkLive = async () => {
    await checkLeaseAndSignal();
    const t = now();
    assert(
      Number.isSafeInteger(t) &&
        successorPolicy.issuedAt <= t &&
        t < successorPolicy.expiresAt,
      "web2_upgrade_policy_expired",
    );
  };

  // --- Stage 0: Read-only preflight, local artifact & completion verification (ZERO stops!) ---
  await lease.assertHeld();
  const priorPolicy = verifyRecord(captured.priorPolicy, captured.trust);
  const successorPolicy = verifyRecord(
    captured.successorPolicy,
    captured.trust,
  );
  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.successorBootstrap,
    captured.trust,
  );
  const expectedMirrors = await validatePolicyContinuity(
    priorPolicy,
    successorPolicy,
    bootstrap,
    lease.installationId,
  );
  // The reviewed Docker client must already be installed. The predecessor's
  // commands then run it under the successor's signed digest, never its own.
  const dockerBinaryTransition = policyDockerBinary(successorPolicy);
  if (dockerBinaryTransition) {
    await requireInstalledDockerBinary(
      successorPolicy.target, dockerBinaryTransition.successorSha256,
      "web2_upgrade_docker_binary_not_rotated",
    );
  }
  const priorTarget = withDockerBinary(priorPolicy.target, successorPolicy.target.dockerSha256);
  const requestingGiveUp = inputs.giveUpLiveId !== undefined || inputs.giveUpLiveNonce !== undefined;
  let authorizedGiveUp: Web2GiveUpLiveTransition | undefined;
  if (requestingGiveUp) {
    insist(
      inputs.siteDownLive === true &&
        typeof inputs.giveUpLiveId === "string" &&
        typeof inputs.giveUpLiveNonce === "string" &&
        successorPolicy.target.giveUpLive !== undefined,
      "web2_live_give_up_approval_mismatch",
      409,
    );
    const signedGiveUp = parseWeb2GiveUpLiveTransition(
      successorPolicy.target.giveUpLive,
      "web2_live_give_up_approval_mismatch",
    );
    insist(
      signedGiveUp.id === inputs.giveUpLiveId &&
        signedGiveUp.approvalNonce === inputs.giveUpLiveNonce,
      "web2_live_give_up_approval_mismatch",
      409,
    );
    authorizedGiveUp = signedGiveUp;
  }
  const requireSettledLiveForUpgrade = async () => {
    const options = inputs.siteDownLive
      ? { allowWaitingOrders: true, ...(authorizedGiveUp ? { abandonLiveId: authorizedGiveUp.id } : {}) }
      : undefined;
    const paidCheck = await inspectPaidLiveState(priorPolicy, now(), options);
    if (paidCheck.code) throw new Error(paidCheck.code);
    if (paidCheck.abandoned) {
      insist(
        authorizedGiveUp !== undefined && matchesGiveUpLiveDetail(authorizedGiveUp, paidCheck.abandoned),
        "web2_live_give_up_approval_mismatch",
        409,
      );
    }
    if (authorizedGiveUp && !authorizedGiveUp.paid) {
      const freeCheck = await inspectFreeLiveState(priorPolicy, now(), { abandonLiveId: authorizedGiveUp.id });
      if (freeCheck.code) throw new Error(freeCheck.code);
      if (freeCheck.abandoned) {
        insist(
          matchesGiveUpLiveDetail(authorizedGiveUp, freeCheck.abandoned),
          "web2_live_give_up_approval_mismatch",
          409,
        );
      }
    }
  };
  await validateWeb2SuccessorFeatures(priorPolicy, successorPolicy, bootstrap);
  await verifyOperatorSigner(priorPolicy, successorPolicy);
  await verifyWeb2DrawingKeySelection(
    successorPolicy.graph,
    successorPolicy.privatePractice ?? successorPolicy.privatePracticeTemplate,
  );

  const priorIngress = publicIngressFrom(priorPolicy.ingress);
  const ingress = publicIngressFrom(successorPolicy.ingress);
  assert(ingress.origin === successorPolicy.origin, "web2_upgrade_origin_mismatch");
  const targetDigest = web2TargetDigest(
    successorPolicy.target,
    ingress,
    successorPolicy.nativeRuntimeDirectory,
  );

  const planDirectory = successorPolicy.bindingDirectory;
  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const stagedBoundPath = join(planDirectory, "web2-upgrade-bound-runtime.json");
  const stagedAdmissionPath = join(planDirectory, "web2-upgrade-admission.json");
  const priorAdmissionBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-admission.json",
  );
  const priorLaunchBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-launch.json",
  );
  const priorIngressBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-ingress.caddyfile",
  );
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const completedPath = join(planDirectory, "web2-upgrade-completed.json");
  const restoreJournalPath = join(planDirectory, "web2-restore-journal.json");
  insist(
    (await optionalWeb2RestoreRecord<Web2RestoreJournal>(restoreJournalPath)) === null,
    "web2_restore_in_progress",
    409,
  );
  const activationFile = join(
    dirname(successorPolicy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  const privatePracticeActivationFile = join(
    dirname(successorPolicy.currentAdmissionFile),
    "web2-private-practice-activation.json",
  );
  // Keep journalPath LAST so crash between cleanup deletions never leaves
  // orphaned staged files without a journal or regresses phase on retry.
  const transientPaths = [
    stagedPath,
    stagedBoundPath,
    stagedAdmissionPath,
    priorAdmissionBackupPath,
    priorLaunchBackupPath,
    priorIngressBackupPath,
    journalPath,
  ];

  // Read immutable GEN-1 original plan and verify against trust anchor.
  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, captured.trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === lease.installationId &&
      originalPlan.durableScope === successorPolicy.graph.durableScope &&
      originalPlan.hostFingerprint === successorPolicy.hostFingerprint &&
      originalPlan.draft.origin === successorPolicy.origin,
    "web2_upgrade_original_plan_changed",
    409,
  );

  // Verify existing publishing activation (if present) stays valid against immutable original.
  let hasPublishingActivation = false;
  let publishingActivationDigest: string | undefined;
  let publishingGrantExpiresAt: number | undefined;
  try {
    const rawActivation = await readPrivateText(activationFile);
    if (rawActivation.length > 0) {
      const verifiedActivation = web2PublishingActivationBody(
        verifyRecord(
          JSON.parse(rawActivation) as SignedRecord<unknown>,
          captured.trust,
        ),
        originalPlan,
      );
      hasPublishingActivation = true;
      publishingActivationDigest = canonicalDigest(verifiedActivation);
      publishingGrantExpiresAt = Math.min(
        verifiedActivation.attachment.selection.grant.expiresAt,
        verifiedActivation.attachment.authorization.authorization.expiresAt,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Verify existing private-practice template activation (if present) against immutable original and template.
  let activePrivatePractice:
    | { digest: string; body: Web2PrivatePracticeActivation }
    | undefined;
  const practiceTemplate =
    successorPolicy.privatePracticeTemplate ?? priorPolicy.privatePracticeTemplate;
  if (practiceTemplate) {
    try {
      const rawPrivatePractice = await readPrivateText(
        privatePracticeActivationFile,
      );
      if (rawPrivatePractice.length > 0) {
        const verifiedPrivatePractice = web2PrivatePracticeActivationBody(
          verifyRecord(
            JSON.parse(rawPrivatePractice) as SignedRecord<unknown>,
            captured.trust,
          ),
          originalPlan,
          practiceTemplate,
        );
        activePrivatePractice = {
          digest: canonicalDigest(verifiedPrivatePractice),
          body: verifiedPrivatePractice,
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  // Read installed launch config and reconstruct or read immutable GEN-1 Web2NativeOriginal (never altered!).
  const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath,
    16 * 1024 ** 2,
  );
  const existingRelease = verifyRecord(existingLaunch.release, captured.trust);
  const successorLaunch = existingLaunch.minimumGeneration === successorPolicy.generation;
  const launchPolicy = successorLaunch ? successorPolicy : priorPolicy;
  requireMaintenanceGraph(launchPolicy, existingRelease.graph);
  requireLiveGraph(launchPolicy, existingRelease.graph);
  // Refuse policy loss, a new grant, an unsupported successor or a recovery
  // before preparing the transition. Success would otherwise clear the restore receipt.
  const planFiles = await readdir(planDirectory);
  const requested = await requireDiscussionUpgrade({
    planFiles, priorPolicy, successorPolicy, bootstrap, originalPlan, launch: existingLaunch, launchGraph: existingRelease.graph,
  });
  const preservedOwnerBindingNames = new Set([
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
    // Bound even while its file is empty, so a later activation stays visible.
    "WEB2_PUBLISHING_ACTIVATION_JSON",
  ]);
  const preservedOwnerBindings = existingRelease.graph.applicationBindings
    .filter((b) => preservedOwnerBindingNames.has(b.name))
    .map((b) => structuredClone(b));
  const preservedActivation = preservedOwnerBindings.find(
    (b) => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON",
  );
  insist(
    !preservedActivation || preservedActivation.file === activationFile,
    "web2_upgrade_publishing_activation_changed",
    409,
  );

  let originalNative =
    await optionalWeb2Record<Web2NativeOriginal>(originalNativePath);
  const committedUpgrade =
    await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  if (!originalNative) {
    insist(
      existingLaunch.upgradeDigest === undefined,
      "web2_upgrade_original_native_missing",
      409,
    );
    originalNative = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
  }
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);

  const initialRestoreReceiptBytes = await optionalPrivateBytes(
    join(planDirectory, RESTORE_COMPLETED),
    Number.POSITIVE_INFINITY,
  );
  const initialPriorRestoreReceiptSha256 =
    initialRestoreReceiptBytes !== null ? hash(initialRestoreReceiptBytes) : null;

  if (requested && planFiles.includes(RESTORE_COMPLETED)) {
    const failure = "web2_upgrade_discussion_continuity_required";
    try {
      const restoreCompletedBytes = await readPrivateBytes(
        join(planDirectory, RESTORE_COMPLETED),
        Number.POSITIVE_INFINITY,
      );
      const restoreCompletedRaw = restoreCompletedBytes.toString("utf8");
      const priorLaunchForRestore =
        existingLaunch.minimumGeneration === successorPolicy.generation
          ? await readPrivateJSON<Web2LaunchConfiguration>(
              priorLaunchBackupPath,
              16 * 1024 ** 2,
            )
          : existingLaunch;
      verifyPriorLaunchConfigurationForRestore({
        launch: priorLaunchForRestore,
        priorPolicy,
        originalNative,
        trust: captured.trust,
        errorCode: failure,
      });
      let currentPriorReceipt: CompletedWeb2UpgradeReceipt | undefined;
      if (priorPolicy.generation > 1) {
        const storedPriorReceipt =
          await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(completedPath);
        if (storedPriorReceipt?.generation === priorPolicy.generation) {
          currentPriorReceipt = storedPriorReceipt;
        } else {
          const activeJournal =
            await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
          insist(activeJournal?.predecessorDigest, failure, 409);
          const activePred = await readPredecessor(
            planDirectory,
            activeJournal.predecessorDigest,
          );
          insist(
            activePred.receipt.generation === priorPolicy.generation &&
              activePred.successorPolicyDigest === canonicalDigest(captured.successorPolicy) &&
              activePred.launchDigest === canonicalDigest(priorLaunchForRestore),
            failure,
            409,
          );
          await verifyPredecessor(
            activePred,
            originalNative,
            captured.priorPolicy,
            canonicalDigest(captured.successorPolicy),
            activePred.upgrade.releaseSha256,
            captured.trust,
            priorLaunchForRestore,
          );
          currentPriorReceipt = activePred.receipt;
        }
        insist(
          currentPriorReceipt.upgradeDigest === priorLaunchForRestore.upgradeDigest,
          failure,
          409,
        );
      }
      const verifiedRestore = await verifyUnopenedRestoreReceipt(restoreCompletedRaw, {
        installationId: lease.installationId,
        durableScope: priorPolicy.graph.durableScope,
        original: originalNative,
        originalDigest: originalNativeDigest,
        originalPlanDigest: canonicalDigest(originalPlan),
        generation: priorPolicy.generation,
        launchDigest: canonicalDigest(priorLaunchForRestore),
        ...(currentPriorReceipt
          ? {
              currentReceipt: currentPriorReceipt as unknown as Record<string, unknown>,
              currentUpgradeDigest: currentPriorReceipt.upgradeDigest,
              loadPredecessor: async (digest) => {
                try {
                  return await readPrivateText(
                    join(planDirectory, "web2-upgrade-predecessor-" + digest + ".json"),
                    16 * 1024 ** 2,
                  );
                } catch (error) {
                  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
                  throw error;
                }
              },
            }
          : {}),
        code: failure,
        status: 409,
      });
      const expectedPriorPolicyDigest = canonicalDigest(captured.priorPolicy);
      insist(verifiedRestore.priorPolicyDigest === expectedPriorPolicyDigest, failure, 409);
      await verifyHostRestoreEvidenceOnHost({
        maintenanceDirectory: priorPolicy.target.maintenanceDirectory,
        planDirectory,
        verified: verifiedRestore,
        rawReceiptBytes: restoreCompletedBytes,
        errorCode: failure,
      });
    } catch (error) {
      if (error instanceof CommunityError && error.code === failure) throw error;
      throw new CommunityError(failure, 409);
    }
  }

  // Verify migration & Web2 schema transition before stopping anything:
  // either identical same-schema (zero appended migrations, byte-identical overlays)
  // OR a reviewed bounded pure-append migration profile whose upgraded sqlite_schema
  // matches a fresh successor installation byte-for-byte.
  const priorMigrationPlan = await readVerifiedMigrationPlan(
    priorPolicy.graph.migrationPlanFile,
  );
  const successorMigrationPlan = await readVerifiedMigrationPlan(
    successorPolicy.graph.migrationPlanFile,
    bootstrap.files["migration-plan.json"],
  );
  if (requested) requireDiscussionMigration(bootstrap, successorMigrationPlan.migrations);
  const migrationTransition = await validateAppendOnlyMigrationTransition(
    priorMigrationPlan.migrations,
    successorMigrationPlan.migrations,
  );
  if (migrationTransition.mode === "same_schema")
    insist(
      canonical(priorMigrationPlan.web2Schema) ===
        canonical(successorMigrationPlan.web2Schema),
      "web2_upgrade_schema_drift_refused",
      409,
    );
  else
    await verifyAppendOnlySchemaEquivalence(
      priorMigrationPlan,
      successorMigrationPlan,
    );
  const { manifestSha256: priorSchemaManifestSha256 } =
    await validateWeb2SchemaPlan(priorMigrationPlan.web2Schema, {
      privateDance: selectWeb2PrivateDance(priorMigrationPlan.migrations),
    });
  const appendedMigrationRefs = migrationTransition.appended.map((m) => ({
    name: m.name,
    sha256: m.sha256,
  }));
  const appendJournalFields =
    migrationTransition.mode === "append_only"
      ? {
          schemaMigrationMode: "append_only" as const,
          appendProfileId: migrationTransition.profileId!,
          appendedMigrations: appendedMigrationRefs,
        }
      : {};

  if (
    captured.serviceConfigurationFile &&
    captured.allowHeadlessWithoutServiceBoot === true
  ) {
    insist(false, "web2_upgrade_conflicting_headless_flag", 400);
  }
  if (
    bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    !captured.serviceConfigurationFile &&
    (captured.allowHeadlessWithoutServiceBoot !== true || priorPolicy.ingress.tls.kind === "hns-primary")
  ) {
    insist(false, "web2_upgrade_service_boot_entry_required", 409);
  }
  if (
    captured.serviceSpeech !== undefined &&
    !captured.serviceConfigurationFile
  ) {
    insist(false, "web2_upgrade_service_speech_requires_service_boot_entry", 400);
  }
  const normalizedServiceSpeech =
    captured.serviceSpeech !== undefined
      ? parseServiceSpeechKeyReference(
          captured.serviceSpeech,
          "web2_upgrade_service_speech_invalid",
        )
      : undefined;
  const existingCompleted =
    await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(completedPath);
  const serviceBootPromotion = captured.serviceConfigurationFile
    ? await validateAndPlanServiceBootPromotion({
        originalPlan,
        serviceConfigurationFile: captured.serviceConfigurationFile,
        lease,
        trust: captured.trust,
        priorPolicy: captured.priorPolicy,
        successorBootstrap: captured.successorBootstrap,
        successorPolicy: captured.successorPolicy,
        ...(normalizedServiceSpeech
          ? { serviceSpeech: normalizedServiceSpeech }
          : {}),
        ensMirrorAdmissionFile: captured.ensMirrorAdmissionFile,
        ...(inputs.verifyServiceSpeechKey
          ? { verifyServiceSpeechKey: inputs.verifyServiceSpeechKey }
          : {}),
        allowCompletedLegacy17KeyReplay:
          existingCompleted?.generation === successorPolicy.generation &&
          existingCompleted.serviceSpeechDigest === undefined &&
          normalizedServiceSpeech === undefined,
      })
    : undefined;
  const effectiveServiceSpeech =
    serviceBootPromotion?.effectiveServiceSpeech ?? normalizedServiceSpeech;
  const serviceSpeechJournalField = effectiveServiceSpeech
    ? { serviceSpeechDigest: canonicalDigest(effectiveServiceSpeech) }
    : {};

  const baseJournal: Omit<
    Web2UpgradeJournal,
    | "phase"
    | "upgradeDigest"
    | "rollbackFromPhase"
    | "rollbackEffectsApplied"
    | "predecessorBaseline"
    | "backupManifestPath"
    | "backupManifestSha256"
    | "priorRestoreReceiptSha256"
  > = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    targetGeneration: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    targetReleaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
    ...serviceSpeechJournalField,
    ...appendJournalFields,
  };

  const expectedReceiptBase: Omit<
    CompletedWeb2UpgradeReceipt,
    | "schema"
    | "upgradeDigest"
    | "predecessorBaseline"
    | "backupManifestPath"
    | "backupManifestSha256"
  > = {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
    ...serviceSpeechJournalField,
    ...appendJournalFields,
  };

  const makeOutcome = (
    upgradeDigest: string,
    backupInfo?: { manifestPath: string; manifestSha256: string },
  ): Web2StatePreservingUpgradeOutcome => ({
    installationId: lease.installationId,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    originalDigest: originalNativeDigest,
    upgradeDigest,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
    ...(migrationTransition.mode === "append_only"
      ? {
          schemaMigrationMode: "append_only" as const,
          appendedMigrations: appendedMigrationRefs,
        }
      : {}),
    ...(backupInfo
      ? {
          backupManifestPath: backupInfo.manifestPath,
          backupManifestSha256: backupInfo.manifestSha256,
        }
      : {}),
  });

  // Verify local durable completion evidence BEFORE requiring live policy expiry
  // or fresh remote chain authority so lost replies and cleanup-tail retries
  // recover offline without repeating any signing or container effects.
  let journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  // Stage 4 writes the upgrade slot before the launch. During that window
  // the predecessor archive still identifies the plan for the old launch.
  const phase = journal?.phase === "rolling_back" ? journal.rollbackFromPhase : journal?.phase;
  if (priorPolicy.ingress?.tls?.kind === "hns-primary" || successorPolicy.ingress?.tls?.kind === "hns-primary") {
    const completed = existingCompleted?.generation === successorPolicy.generation;
    insist(successorLaunch
      ? completed || (phase && PHASE_ORDER[phase] >= PHASE_ORDER.retired_prior)
      : !completed && (!phase || PHASE_ORDER[phase] < PHASE_ORDER.committed),
      "web2_upgrade_collector_launch_changed", 409);
  }
  const launchUpgrade = !successorLaunch && phase === "retired_prior" &&
    priorPolicy.ingress?.tls?.kind === "hns-primary" && priorPolicy.generation !== originalPlan.generation
    ? (await readPredecessor(planDirectory, journal?.predecessorDigest)).upgrade : committedUpgrade;
  requireCollectorLaunch(launchPolicy, existingLaunch, successorLaunch ? undefined : originalPlan,
    launchUpgrade, captured.trust, existingRelease);
  if (existingCompleted && (priorPolicy.generation === originalPlan.generation ||
      currentOperationReceipt(captured, journal, existingCompleted))) {
    if (
      matchesCompletedReceiptForRecovery(
        existingCompleted,
        expectedReceiptBase,
        normalizedServiceSpeech !== undefined,
      )
    ) {
      insist(
        committedUpgrade !== null,
        "web2_upgrade_completed_record_missing",
        409,
      );
      const verifiedCommitted = await web2NativeUpgrade(
        nativeCanonical(committedUpgrade),
        nativeCanonical(originalNative),
      );
      insist(
        verifiedCommitted.upgradeDigest === existingCompleted.upgradeDigest,
        "web2_upgrade_completed_digest_mismatch",
        409,
      );
      await verifyCompletedPredecessor(planDirectory, existingCompleted, committedUpgrade, originalNative);
      const enrollment = verifiedCommitted.upgrade.record.body.enrollment;
      if (enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") serviceBootPromotion?.checkCollector?.(enrollment);
      if (journal) {
        const {
          phase: _p,
          upgradeDigest: _u,
          rollbackFromPhase: _r,
          rollbackEffectsApplied: _e,
          predecessorDigest: _pd,
          predecessorBaseline: savedJournalBaseline,
          activationPin: _ap,
          backupManifestPath: _bp,
          backupManifestSha256: _bs,
          priorRestoreReceiptSha256: _pr,
          ...savedBase
        } = journal;
        const expectedJournalForCompleted =
          normalizedServiceSpeech === undefined &&
          existingCompleted.serviceSpeechDigest === undefined &&
          savedBase.serviceSpeechDigest === undefined
            ? (() => {
                const { serviceSpeechDigest: _ignored, ...legacyBase } = baseJournal;
                return legacyBase;
              })()
            : baseJournal;
        insist(
          canonical(savedBase) === canonical(expectedJournalForCompleted),
          "web2_upgrade_journal_conflict",
          409,
        );
        if (
          savedJournalBaseline !== undefined &&
          existingCompleted.predecessorBaseline !== undefined
        ) {
          insist(
            canonical(savedJournalBaseline) ===
              canonical(existingCompleted.predecessorBaseline),
            "web2_upgrade_baseline_mismatch",
            409,
          );
        }
      }
      const completedBaseline = existingCompleted.predecessorBaseline
        ? validatePredecessorBaseline(
            existingCompleted.predecessorBaseline,
            originalPlan.draft.enrollment.communityId,
            successorPolicy.origin,
          )
        : undefined;
      const successorController = await createLocalController(
        successorPolicy.target,
        lease,
      );
      let completedRunning: ContainerInstance[] = [];
      try {
        completedRunning = await runningStartedContainers(
          successorController,
          () => danceRenderer.require(captured.successorPolicy, captured.trust),
          checkLeaseAndSignal,
          signal,
        );
      } finally {
        await successorController.dispose();
      }
      await assertNoInProgressRenewalOrActivationRestart(
        planDirectory,
        captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory,
      );
      if (existingCompleted.activationPin) {
        await verifyCompletedActivationReattestation({
          pin: existingCompleted.activationPin,
          planDirectory,
          wizardDirectory:
            captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory,
          trust: captured.trust,
          policy: captured.successorPolicy,
          originalPlan,
          currentPublishingActivationDigest: publishingActivationDigest,
          activePrivatePractice,
          currentRunning: completedRunning,
        });
      } else if (
        activePrivatePractice ||
        (await hasAppliedActivationReceipts(planDirectory))
      ) {
        insist(false, "web2_upgrade_activation_receipt_unsettled", 409);
      }
      await verifyStartedUpstreamReadback({
        containerStates: () => startedContainerStates(successorPolicy.target, lease),
        ingress,
        readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
        installationId: lease.installationId,
        durableScope: successorPolicy.graph.durableScope,
        generation: successorPolicy.generation,
        releaseSha256: successorMigrationPlan.releaseSha256,
        originalDigest: originalNativeDigest,
        upgradeDigest: existingCompleted.upgradeDigest,
        expectedOrigin: successorPolicy.origin,
        expectedCommunityId: originalPlan.draft.enrollment.communityId,
        expectedMirrors,
        predecessorBaseline: completedBaseline,
        expectedPostId: captured.readback?.expectedPostId,
        expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
        expectedPostAudioRangeSha256:
          captured.readback?.expectedPostAudioRangeSha256,
        sessionCookieFile: captured.readback?.sessionCookieFile,
        expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
        expectedProfileDisplayName:
          captured.readback?.expectedProfileDisplayName,
        timeoutMs: captured.readback?.timeoutMs ?? SUCCESSOR_READBACK_TIMEOUT_MS,
        checkLive: checkLeaseAndSignal,
      });
      const completedBackupsRoot = join(priorPolicy.target.maintenanceDirectory, "backups");
      await archiveAndClearPriorRestoreReceipt({
        backupsRoot: completedBackupsRoot,
        planDirectory,
        completedGeneration: successorPolicy.generation,
        upgradeDigest: existingCompleted.upgradeDigest,
        installationId: lease.installationId,
        durableScope: successorPolicy.graph.durableScope,
        originalDigest: originalNativeDigest,
        activeDiscussion: Boolean(requested),
        journal,
      });
      if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
      await recordUpgradeOpenedBoundary(completedBackupsRoot, {
        installationId: lease.installationId,
        durableScope: successorPolicy.graph.durableScope,
        originalDigest: originalNativeDigest,
        previousGeneration: priorPolicy.generation,
        generation: successorPolicy.generation,
        upgradeDigest: existingCompleted.upgradeDigest,
        priorPolicyDigest: canonicalDigest(captured.priorPolicy),
        successorPolicyDigest: canonicalDigest(captured.successorPolicy),
      });
      await cleanupStagingFiles(planDirectory, transientPaths);
      return makeOutcome(
        existingCompleted.upgradeDigest,
        existingCompleted.backupManifestPath &&
          existingCompleted.backupManifestSha256
          ? {
              manifestPath: existingCompleted.backupManifestPath,
              manifestSha256: existingCompleted.backupManifestSha256,
            }
          : undefined,
      );
    }
    if (existingCompleted.generation >= successorPolicy.generation) {
      insist(false, "web2_upgrade_completed_conflict", 409);
    }
  }

  // Not already completed: require live policy window and fresh remote chain authority.
  await checkLive();

  const repairWizardDirectory =
    captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory;
  if (inputs.repairConfigurationPins && repairWizardDirectory) {
    try {
      await inputs.repairConfigurationPins({
        wizardDirectory: repairWizardDirectory,
        media: serviceBootPromotion?.media,
        originalPlan,
        activePrivatePractice: activePrivatePractice?.body,
        privatePracticePolicy: successorPolicy.privatePractice,
      });
    } catch (error) {
      const code =
        error instanceof CommunityError
          ? error.code
          : "web2_configuration_pin_repair_failed";
      console.error(
        JSON.stringify({ event: "web2_configuration_pin_repair_failed", code }),
      );
    }
  }

  // Re-authenticate on-chain registration at fresh safe block (supporting both
  // pre-registered drafts and chain-first pre-registration installs like the
  // live phone host where web2-original.json predates on-chain registration)
  // and verify controller approval.
  const privatePracticeRevision = successorPolicy.privatePractice
    ? web2PrivatePracticeRevisionBinding(successorPolicy.privatePractice)
    : activePrivatePractice
      ? web2PrivatePracticeRevisionBinding(activePrivatePractice.body.privatePractice)
      : undefined;
  let registrationWitness: Hex | undefined;
  // Both reads belong together: the approval is checked at the block that the
  // registration was read at, so a late safe block needs both again.
  const authorize = async () => {
    const freshInstallEnrollment = await authenticateWeb2InstallEnrollment(
      {
        ...chain,
        initialSetup: false,
        registrationMayMove: registrationRecordedOnInclusion(originalPlan),
        ...(privatePracticeRevision ? { privatePracticeRevision } : {}),
      },
      originalPlan.draft,
      (raw) => {
        if (needsRegistrationWitness(originalPlan.draft))
          registrationWitness = raw;
      },
    );
    insist(
      freshInstallEnrollment.schema === "pirate.linux-web2-enrollment-evidence/1",
      "web2_upgrade_registration_not_confirmed",
      409,
    );
    const freshEvidence = freshInstallEnrollment;
    serviceBootPromotion?.checkCollector?.(freshEvidence);
    if (activePrivatePractice) {
      insist(
        freshEvidence.configurationRevision ===
          activePrivatePractice.body.configurationRevision &&
          /^[a-f0-9]{64}$/.test(freshEvidence.configurationSha256) &&
          `0x${freshEvidence.configurationSha256}` ===
            activePrivatePractice.body.configurationSha256,
        "web2_upgrade_private_practice_activation_changed",
        409,
      );
    }
    if (
      originalPlan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
    ) {
      const revMatches = privatePracticeRevision
        ? freshEvidence.configurationRevision ===
            originalPlan.enrollment.configurationRevision
          ? freshEvidence.configurationSha256 ===
            originalPlan.enrollment.configurationSha256
          : Number.isSafeInteger(freshEvidence.configurationRevision) &&
            freshEvidence.configurationRevision >= 2 &&
            freshEvidence.configurationRevision >
              originalPlan.enrollment.configurationRevision &&
            (privatePracticeRevision.configurationRevision === undefined ||
              freshEvidence.configurationRevision ===
                privatePracticeRevision.configurationRevision) &&
            freshEvidence.configurationSha256 !==
              originalPlan.enrollment.configurationSha256
        : freshEvidence.configurationRevision ===
            originalPlan.enrollment.configurationRevision &&
          freshEvidence.configurationSha256 ===
            originalPlan.enrollment.configurationSha256;
      insist(
        freshEvidence.transactionHash === originalPlan.enrollment.transactionHash &&
          freshEvidence.registrationBlock ===
            originalPlan.enrollment.registrationBlock &&
          freshEvidence.registrationBlockHash ===
            originalPlan.enrollment.registrationBlockHash &&
          revMatches,
        "web2_upgrade_registration_lineage_changed",
        409,
      );
    }

    const successorPlanBody: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: originalPlan.planId,
      installationId: lease.installationId,
      durableScope: successorPolicy.graph.durableScope,
      generation: successorPolicy.generation,
      draft: originalPlan.draft,
      releaseArtifactDigest: bootstrap.artifactDigest,
      releaseSourceDigest: bootstrap.sourceDigest,
      ...(originalPlan.publishingAttachmentDigest
        ? { publishingAttachmentDigest: originalPlan.publishingAttachmentDigest }
        : {}),
      targetDigest,
      hostFingerprint: successorPolicy.hostFingerprint,
      enrollment: freshEvidence,
      registrationAuthority: originalPlan.registrationAuthority,
    };
    await checkRegisteredInstallApproval(
      chain,
      originalPlan.draft,
      buildPlanSummary(successorPlanBody),
      captured.controllerApproval,
      freshEvidence,
    );
    return { freshEvidence, successorPlanBody };
  };
  const { freshEvidence, successorPlanBody } = await waitForSafeBlock(
    authorize, inputs.waitForChainUntil, checkLive,
  );

  // Verify previous generation continuity (either gen 1 original or an existing committed upgrade).
  let predecessor: UpgradePredecessor | undefined;
  let previousPlanDigest: string;
  let previousUpgradeDigest: string | undefined;
  if (priorPolicy.generation === originalPlan.generation) {
    if (priorPolicy.ingress?.tls?.kind === "hns-primary" && phase && PHASE_ORDER[phase] >= PHASE_ORDER.staged) {
      const priorLaunch = await readPrivateJSON<Web2LaunchConfiguration>(priorLaunchBackupPath, 16 * 1024 ** 2);
      requireCollectorLaunch(priorPolicy, priorLaunch, originalPlan, undefined, captured.trust);
    }
    previousPlanDigest = nativeDigest(originalPlan);
  } else {
    insist(committedUpgrade && existingCompleted, "web2_upgrade_prior_record_missing", 409);
    insist(canonicalDigest(originalNative.record) === canonicalDigest(signedOriginalPlan),
      "web2_upgrade_original_plan_changed", 409);
    const wizardDirectory = captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory;
    const successorDigest = canonicalDigest(captured.successorPolicy);
    predecessor = journal
      ? await readPredecessor(planDirectory, journal.predecessorDigest)
      : {
          upgrade: committedUpgrade,
          receipt: existingCompleted,
          launchDigest: canonicalDigest(existingLaunch),
          successorPolicyDigest: successorDigest,
          ...(wizardDirectory ? { wizardDirectory } : {}),
        };
    const priorLaunch = phase && PHASE_ORDER[phase] >= PHASE_ORDER.staged
      ? await readPrivateJSON<Web2LaunchConfiguration>(priorLaunchBackupPath, 16 * 1024 ** 2)
      : existingLaunch;
    const verifiedPrior = await verifyPredecessor(
      predecessor, originalNative, captured.priorPolicy, successorDigest,
      priorMigrationPlan.releaseSha256, captured.trust, priorLaunch,
    );
    insist(
      canonicalDigest(existingCompleted) === canonicalDigest(predecessor.receipt) &&
        predecessor.wizardDirectory === wizardDirectory,
      "web2_upgrade_prior_receipt_mismatch", 409,
    );
    // The slot may already have changed during the multi-file commit even
    // when the journal still says retired_prior. Only these two records fit.
    const activeDigest = nativeDigest(committedUpgrade);
    insist(
      (activeDigest === verifiedPrior.upgradeDigest &&
        (!phase || PHASE_ORDER[phase] < PHASE_ORDER.committed)) ||
      (phase && PHASE_ORDER[phase] >= PHASE_ORDER.retired_prior &&
        activeDigest === journal?.upgradeDigest &&
        committedUpgrade.record.body.generation === successorPolicy.generation &&
        committedUpgrade.previousGeneration === priorPolicy.generation &&
        committedUpgrade.previousPlanDigest === nativeDigest(verifiedPrior.upgrade.record.body) &&
        committedUpgrade.previousUpgradeDigest === verifiedPrior.upgradeDigest &&
        committedUpgrade.previousReleaseSha256 === priorMigrationPlan.releaseSha256 &&
        committedUpgrade.releaseSha256 === successorMigrationPlan.releaseSha256),
      "web2_upgrade_prior_generation_mismatch", 409,
    );
    const prevEnr = verifiedPrior.upgrade.record.body.enrollment;
    if (prevEnr.schema === "pirate.linux-web2-enrollment-evidence/1") {
      const monotonicOk =
        freshEvidence.configurationRevision === prevEnr.configurationRevision
          ? freshEvidence.configurationSha256 === prevEnr.configurationSha256
          : Number.isSafeInteger(freshEvidence.configurationRevision) &&
            freshEvidence.configurationRevision >
              prevEnr.configurationRevision &&
            freshEvidence.configurationSha256 !== prevEnr.configurationSha256;
      insist(monotonicOk, "web2_upgrade_registration_lineage_changed", 409);
    }
    previousPlanDigest = nativeDigest(verifiedPrior.upgrade.record.body);
    previousUpgradeDigest = verifiedPrior.upgradeDigest;
  }

  // Checked once, while the predecessor still runs. A retry after the stop must
  // be able to finish, so nothing later refuses for space.
  let spaceChecked = false;
  const requireSpace = async (
    controller: Awaited<ReturnType<typeof createLocalController>>,
  ) => {
    if (spaceChecked) return;
    const { text } = await controller.command(
      ["info", "--format", "{{json .}}"],
      signal ?? AbortSignal.timeout(45_000),
    );
    await requireUpgradeSpace({
      prior: priorPolicy,
      successor: successorPolicy,
      dockerFolders: dockerFolders(JSON.parse(text)),
      ...(inputs.readSpace ? { readSpace: inputs.readSpace } : {}),
    });
    spaceChecked = true;
  };

  let predecessorBaseline: Web2UpgradePredecessorBaseline;
  let activationPin: Web2UpgradeActivationPin | undefined;
  // This phase precedes the baseline, so its retry repeats the preflight.
  const startingPredecessor = journal !== null &&
    (journal.phase === "rolling_back" ? journal.rollbackFromPhase : journal.phase) === "starting_predecessor";
  if (journal && !startingPredecessor) {
    const {
      phase: _p,
      upgradeDigest: _u,
      rollbackFromPhase: _r,
      rollbackEffectsApplied: _e,
      predecessorDigest: _pd,
      predecessorBaseline: savedJournalBaseline,
      activationPin: savedActivationPin,
      backupManifestPath: _bp,
      backupManifestSha256: _bs,
      priorRestoreReceiptSha256: savedPriorRestoreReceiptSha256,
      ...savedBase
    } = journal;
    insist(
      canonical(savedBase) === canonical(baseJournal) &&
        Object.hasOwn(PHASE_ORDER, journal.phase) &&
        (savedPriorRestoreReceiptSha256 === undefined ||
          savedPriorRestoreReceiptSha256 === initialPriorRestoreReceiptSha256),
      "web2_upgrade_journal_conflict",
      409,
    );
    predecessorBaseline = validatePredecessorBaseline(
      savedJournalBaseline,
      originalPlan.draft.enrollment.communityId,
      priorPolicy.origin,
    );
    await assertNoInProgressRenewalOrActivationRestart(
      planDirectory,
      captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory,
    );
    activationPin = savedActivationPin;
    if (activationPin) {
      insist(
        activationPin.publishingActivationDigest === publishingActivationDigest &&
          activationPin.privatePracticeActivationDigest ===
            activePrivatePractice?.digest,
        "web2_upgrade_activation_receipt_unsettled",
        409,
      );
    } else if (
      activePrivatePractice ||
      (await hasAppliedActivationReceipts(planDirectory))
    ) {
      insist(false, "web2_upgrade_activation_receipt_unsettled", 409);
    }
    if (journal.phase === "rolling_back") {
      // Distinguish zero rollback effects (e.g. crash or racing-start refusal before
      // any container/file/guard mutation) from a partially applied rollback.
      if (
        journal.rollbackEffectsApplied === false &&
        journal.rollbackFromPhase !== undefined &&
        journal.rollbackFromPhase !== "rolling_back" &&
        Object.hasOwn(PHASE_ORDER, journal.rollbackFromPhase)
      ) {
        if (PHASE_ORDER[journal.rollbackFromPhase] >= PHASE_ORDER.committed) {
          insist(
            committedUpgrade !== null,
            "web2_upgrade_rollback_in_progress",
            409,
          );
        }
        const restored: Web2UpgradeJournal = {
          ...baseJournal,
          ...(journal.predecessorDigest ? { predecessorDigest: journal.predecessorDigest } : {}),
          predecessorBaseline,
          ...(activationPin ? { activationPin } : {}),
          ...(journal.priorRestoreReceiptSha256 !== undefined
            ? { priorRestoreReceiptSha256: journal.priorRestoreReceiptSha256 }
            : {}),
          phase: journal.rollbackFromPhase,
          ...(journal.upgradeDigest
            ? { upgradeDigest: journal.upgradeDigest }
            : {}),
          ...(journal.backupManifestPath
            ? { backupManifestPath: journal.backupManifestPath }
            : {}),
          ...(journal.backupManifestSha256
            ? { backupManifestSha256: journal.backupManifestSha256 }
            : {}),
        };
        await writeAtomicPrivateJson(journalPath, restored);
        await lease.record("web2-upgrade-zero-effect-rollback-cleared", {
          installationId: lease.installationId,
          restoredPhase: restored.phase,
        });
        journal = restored;
      } else {
        insist(false, "web2_upgrade_rollback_in_progress", 409);
      }
    }
  } else {
    if (journal) {
      const {
        phase, predecessorDigest: _pd, rollbackFromPhase: _r, rollbackEffectsApplied,
        priorRestoreReceiptSha256: savedPriorRestoreReceiptSha256, ...savedBase
      } = journal;
      insist(
        canonical(savedBase) === canonical(baseJournal) &&
          (savedPriorRestoreReceiptSha256 === undefined ||
            savedPriorRestoreReceiptSha256 === initialPriorRestoreReceiptSha256),
        "web2_upgrade_journal_conflict",
        409,
      );
      insist(phase !== "rolling_back" || rollbackEffectsApplied === false, "web2_upgrade_rollback_in_progress", 409);
    }
    // Run host fingerprint check and capture the live predecessor baseline
    // (single bounded post/proof/fixed-range audio digest or legitimately empty
    // feed, zero secrets) BEFORE creating journal or stopping anything.
    const preflightController = await createLocalController(
      priorTarget,
      lease,
    );
    try {
      const host = await preflightController.inspectHost(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        host.supported && host.fingerprint === successorPolicy.hostFingerprint,
        "web2_upgrade_host_changed",
      );
      await requireSpace(preflightController);
      const resolvedWizardDirectory =
        captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory;
      await assertNoInProgressRenewalOrActivationRestart(
        planDirectory,
        resolvedWizardDirectory,
      );
      if ((dockerBinaryTransition || inputs.startStoppedPredecessor) && host.resources.every((r) => r.actual !== null) &&
          host.resources.some((r) => r.actual.State.Running !== true)) {
        // Updating Docker can restart its daemon, or a reboot during recovery of
        // a broken prior upgrade leaves the predecessor stopped (--restart=no).
        // Another operation's guard forbids starting it. Refuse before the
        // journal, whose rollback would remove the guard.
        await assertStartAllowed(priorPolicy.target.maintenanceDirectory);
        await danceRenderer.require(captured.priorPolicy, captured.trust);
        // The journal comes first. From here only this operation's retry or
        // its rollback may start a generation.
        if (predecessor) {
          await retainWeb2Record(
            planDirectory,
            "web2-upgrade-predecessor-" + canonicalDigest(predecessor),
            JSON.parse(canonical(predecessor)),
          );
        }
        journal = {
          ...baseJournal,
          ...(predecessor ? { predecessorDigest: canonicalDigest(predecessor) } : {}),
          priorRestoreReceiptSha256:
            journal?.priorRestoreReceiptSha256 ?? initialPriorRestoreReceiptSha256,
          phase: "starting_predecessor",
        };
        await writeAtomicPrivateJson(journalPath, journal);
        await lease.record("web2-upgrade-starting-predecessor", journal);
        if (inputs.onPhasePersisted) await inputs.onPhasePersisted("starting_predecessor", journal);
        await preflightController.start(
          signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
          checkLive,
        );
        await awaitRestartedDanceApplication(priorPolicy, checkLive);
        // The successor's own renderer opens later, before the stop.
        await danceRenderer.close();
      }
      const hasAppliedReceipt =
        Boolean(activePrivatePractice) ||
        (await hasAppliedActivationReceipts(planDirectory));
      if (hasAppliedReceipt) {
        const priorState = await preflightController.inspect(
          signal ?? AbortSignal.timeout(45_000),
        );
        const priorRunning = extractRunningContainerInstances(
          priorState.resources,
          "web2_upgrade_activation_receipt_unsettled",
        );
        if (predecessor?.receipt.activationPin) {
          await verifyCompletedActivationReattestation({
            pin: predecessor.receipt.activationPin,
            planDirectory, wizardDirectory: resolvedWizardDirectory,
            trust: captured.trust, policy: captured.priorPolicy, originalPlan,
            currentPublishingActivationDigest: publishingActivationDigest,
            activePrivatePractice, currentRunning: priorRunning,
          });
        }
        activationPin = await verifyPreStopActivationState({
          planDirectory,
          wizardDirectory: resolvedWizardDirectory,
          trust: captured.trust,
          priorPolicy: captured.priorPolicy,
          originalPlan,
          publishingActivationDigest,
          activePrivatePractice,
          running: priorRunning,
        });
      }
    } finally {
      await preflightController.dispose();
    }
    predecessorBaseline = await capturePredecessorBaseline({
      ingress: publicIngressFrom(priorPolicy.ingress),
      expectedOrigin: priorPolicy.origin,
      expectedCommunityId: originalPlan.draft.enrollment.communityId,
      expectedPostId: captured.readback?.expectedPostId,
      expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
      expectedPostAudioRangeSha256:
        captured.readback?.expectedPostAudioRangeSha256,
      sessionCookieFile: captured.readback?.sessionCookieFile,
      expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
      expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
      timeoutMs: captured.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
      checkLive,
    });
    if (predecessor) {
      if (activationPin) predecessor.activationPin = activationPin;
      await retainWeb2Record(
        planDirectory,
        "web2-upgrade-predecessor-" + canonicalDigest(predecessor),
        JSON.parse(canonical(predecessor)),
      );
    }
    journal = {
      ...baseJournal,
      ...(predecessor ? { predecessorDigest: canonicalDigest(predecessor) } : {}),
      predecessorBaseline,
      ...(activationPin ? { activationPin } : {}),
      priorRestoreReceiptSha256:
        journal?.priorRestoreReceiptSha256 ?? initialPriorRestoreReceiptSha256,
      phase: "prepared",
    };
    await writeAtomicPrivateJson(journalPath, journal);
    await lease.record("web2-upgrade-prepared", journal);
    if (inputs.onPhasePersisted) await inputs.onPhasePersisted("prepared", journal);
  }

  const advance = async (
    phase: Web2UpgradePhase,
    upgradeDigest?: string,
    extra?: { backupManifestPath?: string; backupManifestSha256?: string },
  ) => {
    journal = {
      ...journal!,
      phase,
      ...(upgradeDigest ? { upgradeDigest } : {}),
      ...(extra?.backupManifestPath
        ? { backupManifestPath: extra.backupManifestPath }
        : {}),
      ...(extra?.backupManifestSha256
        ? { backupManifestSha256: extra.backupManifestSha256 }
        : {}),
    };
    await writeAtomicPrivateJson(journalPath, journal);
    if (inputs.onPhasePersisted) await inputs.onPhasePersisted(phase, journal);
  };

  const buildGraph = (): NativeGraph => {
    const baseGraph: NativeGraph = {
      ...structuredClone(successorPolicy.graph),
      directoryRuntimeBinding: JSON.stringify(originalPlan.draft.deployment),
      applicationBindings: [
        ...structuredClone(successorPolicy.graph.applicationBindings),
        { name: "COMMUNITY_NAME", text: originalPlan.draft.name },
        { name: "PLAN_ID", text: originalPlan.draft.deployment.planId },
        ...preservedOwnerBindings.map((b) => structuredClone(b)),
        ...(hasPublishingActivation && !preservedActivation
          ? [{ name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile }]
          : []),
      ],
    };
    return applyWeb2PolicyFeatures(
      baseGraph,
      successorPolicy,
      originalPlan.draft,
    );
  };

  // --- Stage 1: Sign & stage successor artifacts + pre-stop Docker/config preflight (ZERO stops!) ---
  let staged = await optionalWeb2Record<StagedWeb2UpgradeArtifacts>(stagedPath);
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.staged) {
    await checkLive();
    // Preserve exact signed prior host admission and launch config BEFORE any stop
    // or Stage 4 commit so rollback can recover if gen-2 create/start fails prior to D1 transition.
    const priorAdmissionRecord = await readPrivateJSON<
      SignedRecord<Web2HostAdmission>
    >(successorPolicy.currentAdmissionFile, 16 * 1024 ** 2);
    const verifiedPriorAdmission = verifyRecord(
      priorAdmissionRecord,
      captured.trust,
    );
    insist(
      verifiedPriorAdmission.generation === priorPolicy.generation &&
        verifiedPriorAdmission.installationId === lease.installationId,
      "web2_upgrade_prior_admission_mismatch",
      409,
    );
    await retainWeb2Record(
      planDirectory,
      "web2-upgrade-prior-admission",
      priorAdmissionRecord,
    );
    await retainWeb2Record(
      planDirectory,
      "web2-upgrade-prior-launch",
      existingLaunch,
    );
    const priorIngressBytes = await optionalPrivateBytes(
      priorIngress.configurationFile,
    );
    if (priorIngressBytes !== null) {
      const existingIngressBackup = await optionalPrivateBytes(
        priorIngressBackupPath,
      );
      if (existingIngressBackup !== null) {
        insist(
          existingIngressBackup.equals(priorIngressBytes),
          "web2_upgrade_prior_ingress_backup_changed",
          409,
        );
      } else {
        await writeAtomicPrivateBytes(priorIngressBackupPath, priorIngressBytes);
      }
    }
    const graph = buildGraph();
    requireDiscussionContinuity(successorPolicy.graph, graph);
    requireMaintenanceGraph(successorPolicy, graph);
    requireLiveGraph(successorPolicy, graph);
    const releaseBody: FullRelease = {
      ...structuredClone(bootstrap),
      schema: "pirate.complete-linux-web2-release/1",
      graph,
      requiredRoles: graph.requiredRoles,
    };
    requireUpgradeCollectorSelection(successorPolicy, successorPlanBody, releaseBody, successorPolicy.generation);
    const admissionBody = upgradeAdmission(successorPlanBody, successorPolicy, now());
    // Sign sequentially so the managed key agent's full-release and
    // application-release 28k+ file verifications do not contend on disk I/O.
    const signedRelease = await signRelease(structuredClone(releaseBody));
    const signedAppRelease = await signApplicationRelease(
      web2ApplicationReleaseBody(releaseBody),
    );
    const signedAdmission = await signAdmission(structuredClone(admissionBody));
    assert(
      canonicalDigest(verifyRecord(signedRelease, captured.trust)) ===
        canonicalDigest(releaseBody) &&
        canonicalDigest(verifyRecord(signedAppRelease, captured.trust)) ===
          canonicalDigest(web2ApplicationReleaseBody(releaseBody)) &&
        canonicalDigest(verifyRecord(signedAdmission, captured.trust)) ===
          canonicalDigest(admissionBody),
      "web2_upgrade_signer_changed_body",
    );
    await verifyInstalledRelease(signedRelease, captured.trust);

    await writeAtomicPrivateJson(stagedBoundPath, {
      schema: "pirate.web2-bound-runtime/1",
      // The managed key agent signs the plan only when this runtime was bound
      // from the exact signed host policy it was configured with.
      intent: {
        policyDigest: baseJournal.successorPolicyDigest,
        bootstrapDigest: baseJournal.successorBootstrapDigest,
      },
      release: signedRelease,
      applicationRelease: signedAppRelease,
      admission: signedAdmission,
    });
    await writeAtomicPrivateJson(stagedAdmissionPath, signedAdmission);

    const signedPlan = await signProfile(
      structuredClone(successorPlanBody),
      successorPlanBody.generation,
      registrationWitness,
    );
    assert(
      canonicalDigest(verifyRecord(signedPlan, captured.trust)) ===
        canonicalDigest(successorPlanBody),
      "web2_upgrade_signer_changed_body",
    );

    const upgradeRecord: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest: originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      previousPlanDigest,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      ...(previousUpgradeDigest ? { previousUpgradeDigest } : {}),
      releaseSha256: successorMigrationPlan.releaseSha256,
      record: signedPlan,
      release: signedAppRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
    const verifiedUpgrade = await web2NativeUpgrade(
      nativeCanonical(upgradeRecord),
      nativeCanonical(originalNative),
    );
    staged = {
      schema: "pirate.web2-staged-upgrade-artifacts/1",
      originalNative,
      upgrade: upgradeRecord,
      release: signedRelease,
      applicationRelease: signedAppRelease,
      admission: signedAdmission,
      plan: signedPlan,
    };
    await writeAtomicPrivateJson(stagedPath, staged);
    await advance("staged", verifiedUpgrade.upgradeDigest);
    await lease.record("web2-upgrade-staged", {
      upgradeDigest: verifiedUpgrade.upgradeDigest,
      generation: successorPolicy.generation,
    });
  } else if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    // Never re-sign once phase >= staged; require intact staged artifacts before commit.
    insist(staged !== null, "web2_upgrade_staged_artifacts_missing", 409);
    const verifiedStaged = await web2NativeUpgrade(
      nativeCanonical(staged.upgrade),
      nativeCanonical(staged.originalNative),
    );
    insist(
      verifiedStaged.originalDigest === originalNativeDigest &&
        (!predecessor || (journal.upgradeDigest &&
          staged.upgrade.previousGeneration === priorPolicy.generation &&
          staged.upgrade.previousUpgradeDigest === previousUpgradeDigest &&
          staged.upgrade.previousPlanDigest === previousPlanDigest &&
          staged.upgrade.record.body.generation === successorPolicy.generation &&
          staged.upgrade.record.body.targetDigest === targetDigest &&
          staged.upgrade.releaseSha256 === successorMigrationPlan.releaseSha256)) &&
        (!journal.upgradeDigest ||
          verifiedStaged.upgradeDigest === journal.upgradeDigest),
      "web2_upgrade_staged_artifacts_changed",
      409,
    );
    const verifiedRelease = await verifyInstalledRelease(staged.release, captured.trust);
    const stagedPlan = verifiedStaged.upgrade.record.body;
    requireUpgradeCollectorSelection(successorPolicy, stagedPlan, verifiedRelease, successorPolicy.generation);
    if (successorPolicy.ingress.tls.kind === "hns-primary") {
      insist(canonicalDigest(staged.plan) === canonicalDigest(verifiedStaged.upgrade.record) &&
        canonicalDigest(stagedPlan.draft) === canonicalDigest(originalPlan.draft) &&
        canonicalDigest(staged.applicationRelease) === canonicalDigest(verifiedStaged.upgrade.release) &&
        canonicalDigest(verifiedStaged.original.trust) === canonicalDigest(captured.trust) &&
        canonicalDigest(verifiedStaged.original.record) === canonicalDigest(signedOriginalPlan) &&
        canonicalDigest(web2ApplicationReleaseBody(verifiedRelease)) === canonicalDigest(staged.applicationRelease.body),
        "web2_upgrade_collector_staged_changed", 409);
    }
    requireDiscussionContinuity(successorPolicy.graph, verifiedRelease.graph);
    if (requested) insist(verifiedRelease.artifactDigest === bootstrap.artifactDigest &&
      verifiedRelease.sourceDigest === bootstrap.sourceDigest &&
      staged.upgrade.record.body.generation === successorPolicy.generation &&
      staged.upgrade.previousGeneration === priorPolicy.generation &&
      staged.upgrade.releaseSha256 === successorMigrationPlan.releaseSha256 &&
      staged.upgrade.record.body.targetDigest === targetDigest &&
      canonicalDigest(verifiedRelease.graph) === canonicalDigest(buildGraph()),
      "web2_upgrade_discussion_staged_changed", 409);
    requireMaintenanceGraph(successorPolicy, verifiedRelease.graph);
    requireLiveGraph(successorPolicy, verifiedRelease.graph);
  }

  let stagedInputs: StagedAdmissionInputs | undefined;
  let upgradeDigest: string;
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    assert(staged, "web2_upgrade_staged_artifacts_missing");
    stagedInputs = {
      policy: successorPolicy,
      plan: staged.upgrade.record.body,
      admission: successorPolicy.ingress.tls.kind === "hns-primary"
        ? verifyRecord(staged.admission, captured.trust) : undefined,
      now,
    };
    requireStagedAdmission(stagedInputs);
    upgradeDigest = nativeDigest(staged.upgrade);
  } else {
    // Recovery in committed/creating/created/starting/completed: verify committed
    // web2-upgrade.json directly without ever re-signing or requiring stagedPath.
    insist(committedUpgrade !== null, "web2_upgrade_committed_record_missing", 409);
    const verifiedCommitted = await web2NativeUpgrade(
      nativeCanonical(committedUpgrade),
      nativeCanonical(originalNative),
    );
    insist(
      !journal.upgradeDigest ||
        verifiedCommitted.upgradeDigest === journal.upgradeDigest,
      "web2_upgrade_staged_artifacts_changed",
      409,
    );
    upgradeDigest = verifiedCommitted.upgradeDigest;
  }

  // The control service owns the Dance renderer and is stopped for an upgrade.
  // Own it here so the successor can start; refuse while that is still free.
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.completed)
    await danceRenderer.require(captured.successorPolicy, captured.trust);

  // Before stopping the original container, prove the packaged successor image
  // exists on the daemon and its daemon-effective Config matches configurationDigest.
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.stopping) {
    await checkLive();
    // The launcher repeats these checks after rollback is no longer allowed.
    assert(staged, "web2_upgrade_staged_artifacts_missing");
    const successorGraph = verifyRecord(staged.release, captured.trust).graph;
    if (successorPolicy.pirateNames?.enabled && !priorPolicy.pirateNames?.enabled)
      await ensureWeb2PirateNamesSigningKey({
        signingKeyFile: successorPolicy.pirateNames.signingKeyFile,
        publicKeyFile: successorPolicy.pirateNames.publicKeyFile,
        ...(successorGraph.fixtureTransport ? { allowVolatileForTest: true } : {}),
      });
    await ensureAddedTelegramStateRoot(priorPolicy, successorPolicy);
    for (const root of Object.values(successorGraph.stateRoots))
      await privateDirectory(root);
    await verifyWeb2TelegramSecretCustody(successorGraph);
    await verifyWeb2LiveSecretCustody(successorGraph);
    // Refuse while the writer still runs, so a capture is never cut off here.
    await requireSettledLiveForUpgrade();
    {
      const warnings: string[] = [];
      await requireNoOldRewardPayment(priorPolicy, {
        now: now(),
        checkDrawings: !inputs.allowDrawingInterruption,
        warnings,
      });
      if (warnings.length) await lease.record("web2-upgrade-reward-drawing-time-unknown", { warnings });
    }
    await verifyWeb2PirateNamesSecretCustody(
      successorGraph,
      originalPlan.draft.enrollment.communityId,
      originalPlan.draft.origin,
    );
    const preflightSuccessor = await createLocalController(
      successorPolicy.target,
      lease,
    );
    try {
      await requireSpace(preflightSuccessor);
      await preflightSuccessor.preflightSuccessorForUpgrade(
        signal ?? AbortSignal.timeout(60_000),
        checkLive,
      );
    } finally {
      await preflightSuccessor.dispose();
    }
  }

  // --- Stage 2: Whole-writer stop barrier (maintenance guard + 2 consecutive clean scans) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.stopped) {
    await checkLive();
    assert(stagedInputs, "web2_upgrade_staged_artifacts_missing");
    await stopForStagedUpgrade({
      ...stagedInputs,
      phase: journal.phase,
      advance: (phase) => advance(phase, upgradeDigest),
      reclaim: () => reclaimMaintenanceGuardForRetry(priorPolicy.target.maintenanceDirectory, lease),
      stop: async () => {
        const priorController = await createLocalController(priorTarget, lease);
        try {
          await priorController.stop(
            signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * 2),
            checkLive,
            { acceptKilled: true },
          );
        } finally {
          await priorController.dispose();
        }
      },
    });
  }

  // --- Stage 2.5: quiesced SQLite backup inside the writer stop barrier,
  // preserving actual prior private control files and object-storage inventory,
  // verified by trial-restoring to a separate temporary directory BEFORE retiring
  // the prior generation or running any DDL. A same-schema successor still
  // rewrites the release lineage in D1, so it needs the same way back. ---
  let backupInfo: { manifestPath: string; manifestSha256: string } | undefined =
    journal.backupManifestPath && journal.backupManifestSha256
      ? {
          manifestPath: journal.backupManifestPath,
          manifestSha256: journal.backupManifestSha256,
        }
      : undefined;
  const backupsRoot = join(
    priorPolicy.target.maintenanceDirectory,
    "backups",
  );
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.backed_up) {
    await checkLive();
    // Work may have begun between the first check and the stop barrier. Nothing
    // has been retired yet, so the ordinary rollback restarts this generation.
    await requireSettledLiveForUpgrade();
    {
      const warnings: string[] = [];
      await requireNoOldRewardPayment(priorPolicy, {
        now: now(),
        checkDrawings: !inputs.allowDrawingInterruption,
        warnings,
      });
      if (warnings.length) await lease.record("web2-upgrade-reward-drawing-time-unknown", { warnings });
    }
    if (journal.phase !== "backing_up") {
      await advance("backing_up", upgradeDigest);
    }
    const backupDirName = `${lease.installationId}-gen${priorPolicy.generation}-to-gen${successorPolicy.generation}-${upgradeDigest.slice(0, 16)}`;
    const controlFilesToPreserve: Array<{
      key: PreservedControlFileRecord["key"];
      sourcePath: string;
      required: boolean;
    }> = [
      {
        key: "hostAdmission",
        sourcePath: priorPolicy.currentAdmissionFile,
        required: true,
      },
      {
        key: "web2Launch",
        sourcePath: launchPath,
        required: true,
      },
      {
        key: "web2BoundRuntime",
        sourcePath: join(planDirectory, "web2-bound-runtime.json"),
        required: false,
      },
      {
        key: "ingressCaddyfile",
        sourcePath: priorIngress.configurationFile,
        required: false,
      },
    ];
    if (serviceBootPromotion) {
      controlFilesToPreserve.push(
        {
          key: "serviceBackend",
          sourcePath: serviceBootPromotion.backendConfigurationFile,
          required: true,
        },
        {
          key: "serviceRuntimeProfile",
          sourcePath: serviceBootPromotion.runtimeProfileFile,
          required: true,
        },
        {
          key: "serviceLocalInstallation",
          sourcePath: serviceBootPromotion.serviceConfigurationFile,
          required: true,
        },
      );
    }
    const createdBackup = await createAndVerifyPreMigrationBackup({
      backupsRoot,
      backupDirName,
      databaseRoot: priorPolicy.graph.stateRoots.database!,
      objectsRoot: priorPolicy.graph.stateRoots.objects!,
      installationId: lease.installationId,
      durableScope: successorPolicy.graph.durableScope,
      originalDigest: originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      targetGeneration: successorPolicy.generation,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      targetReleaseSha256: successorMigrationPlan.releaseSha256,
      priorPolicyDigest: canonicalDigest(captured.priorPolicy),
      successorPolicyDigest: canonicalDigest(captured.successorPolicy),
      priorMigrations: priorMigrationPlan.migrations,
      priorMigrationLedgerDigest: migrationTransition.priorLedgerDigest,
      priorSchemaManifestSha256,
      appendedMigrations: appendedMigrationRefs,
      ...(migrationTransition.profileId
        ? { appendProfileId: migrationTransition.profileId }
        : {}),
      predecessorBaseline,
      lineage: { ...(predecessor ? { predecessor } : {}), upgradeDigest },
      controlFilesToPreserve,
    });
    insist(
      createdBackup.manifest.upgradeDigest === upgradeDigest,
      "web2_restore_backup_binding_mismatch",
      409,
    );
    if (predecessor) {
      verifyHopArchive(createdBackup.manifest, journal.predecessorDigest!, upgradeDigest);
      const bytes = await backupManifestBytes(createdBackup.manifestPath);
      insist(bytes && hash(bytes) === createdBackup.manifestSha256,
        "web2_restore_backup_manifest_digest_mismatch", 409);
    }
    backupInfo = {
      manifestPath: createdBackup.manifestPath,
      manifestSha256: createdBackup.manifestSha256,
    };
    await advance("backed_up", upgradeDigest, {
      backupManifestPath: createdBackup.manifestPath,
      backupManifestSha256: createdBackup.manifestSha256,
    });
    await lease.record("web2-upgrade-pre-migration-backup-verified", {
      installationId: lease.installationId,
      generation: successorPolicy.generation,
      backupManifestPath: createdBackup.manifestPath,
      backupManifestSha256: createdBackup.manifestSha256,
      sqliteFilesChecked:
        createdBackup.manifest.trialRestoreVerified.sqliteFilesChecked,
      objectCount: createdBackup.manifest.objectInventory.length,
    });
  } else {
    insist(
      backupInfo !== undefined,
      "web2_upgrade_backup_manifest_missing",
      409,
    );
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.starting) {
      // Re-verify durable backup archive on pre-start retry so tampering
      // between backed_up and starting is refused before any DDL runs.
      const verified = await verifyPreMigrationBackupArchive({
        manifestPath: backupInfo.manifestPath,
        expectedManifestSha256: backupInfo.manifestSha256,
        installationId: lease.installationId,
        durableScope: successorPolicy.graph.durableScope,
        originalDigest: originalNativeDigest,
        priorPolicyDigest: canonicalDigest(captured.priorPolicy),
        objectsRoot: priorPolicy.graph.stateRoots.objects!,
        trialVerifyRoot: backupsRoot,
      });
      if (predecessor) verifyHopArchive(verified.manifest, journal.predecessorDigest!, upgradeDigest);
    } else if (predecessor) {
      // D1 may already have advanced. Check only the immutable manifest here.
      const bytes = await backupManifestBytes(backupInfo.manifestPath);
      insist(bytes && hash(bytes) === backupInfo.manifestSha256, "web2_restore_backup_manifest_digest_mismatch", 409);
      verifyHopArchive(JSON.parse(bytes.toString("utf8")), journal.predecessorDigest!, upgradeDigest);
    }
  }

  // --- Stage 3: Retire stopped prior container (durable state roots remain untouched!) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.retired_prior) {
    await checkLive();
    if (journal.phase !== "retiring_prior")
      await advance("retiring_prior", upgradeDigest);
    const priorController = await createLocalController(
      priorTarget,
      lease,
    );
    try {
      await priorController.retireStopped(
        signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
        checkLive,
      );
    } finally {
      await priorController.dispose();
    }
    await advance("retired_prior", upgradeDigest);
  }

  // --- Stage 4: Atomically commit gen N+1 host control files while maintenance guard is held ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    assert(staged, "web2_upgrade_staged_artifacts_changed");
    await checkLive();
    await retainWeb2Record(
      planDirectory,
      "web2-original-native",
      staged.originalNative,
    );
    const recheckedOriginal =
      await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
    assert(
      canonicalDigest(recheckedOriginal) === canonicalDigest(signedOriginalPlan),
      "original_install_record_changed",
    );
    if (hasPublishingActivation) {
      const rawActivation = await readPrivateText(activationFile);
      const rechecked = web2PublishingActivationBody(
        verifyRecord(
          JSON.parse(rawActivation) as SignedRecord<unknown>,
          captured.trust,
        ),
        originalPlan,
      );
      insist(
        canonicalDigest(rechecked) === publishingActivationDigest,
        "web2_upgrade_publishing_activation_changed",
        409,
      );
    }
    if (activePrivatePractice && practiceTemplate) {
      const rawPrivatePractice = await readPrivateText(
        privatePracticeActivationFile,
      );
      const rechecked = web2PrivatePracticeActivationBody(
        verifyRecord(
          JSON.parse(rawPrivatePractice) as SignedRecord<unknown>,
          captured.trust,
        ),
        originalPlan,
        practiceTemplate,
      );
      insist(
        canonicalDigest(rechecked) === activePrivatePractice.digest,
        "web2_upgrade_private_practice_activation_changed",
        409,
      );
    }
    await writeAtomicPrivateJson(upgradePath, staged.upgrade);
    await writeAtomicPrivateJson(
      successorPolicy.currentAdmissionFile,
      staged.admission,
    );
    const launchConfig: Web2LaunchConfiguration = {
      schema: "pirate.linux-web2-launch/1",
      release: staged.release,
      applicationRelease: staged.applicationRelease,
      trust: captured.trust,
      currentAdmissionFile: successorPolicy.currentAdmissionFile,
      minimumGeneration: successorPolicy.generation,
      privateRuntimeDirectory: successorPolicy.nativeRuntimeDirectory,
      maintenanceDirectory: successorPolicy.target.maintenanceDirectory,
      upgradeDigest,
    };
    await writeAtomicPrivateJson(launchPath, launchConfig);
    const existingIngressConfig = await optionalPrivateBytes(
      ingress.configurationFile,
    );
    if (existingIngressConfig !== null) {
      const renderedSuccessorIngress = Buffer.from(renderPublicIngress(ingress));
      if (!existingIngressConfig.equals(renderedSuccessorIngress)) {
        await writeAtomicPrivateBytes(
          ingress.configurationFile,
          renderedSuccessorIngress,
        );
      }
    }
    await advance("committed", upgradeDigest);
    await lease.record("web2-upgrade-committed", {
      installationId: lease.installationId,
      generation: successorPolicy.generation,
      upgradeDigest,
    });
  }

  // --- Stage 5: Release maintenance guard, create (or reconcile), start, verify live upstream, and atomically finalize ---
  let successorRunning: ContainerInstance[] = [];
  const successorController = await createLocalController(
    successorPolicy.target,
    lease,
  );
  try {
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.created) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      if (journal.phase !== "creating") await advance("creating", upgradeDigest);
      const reconciled = await successorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
        { allowStopped: true },
      );
      // L2 safety: if the verified signed successor container had already started
      // (e.g. out-of-band start after a lost create reply), advance straight to the
      // forward-only "starting" boundary rather than recording "created".
      await advance(
        reconciled.anyAlreadyStarted ? "starting" : "created",
        upgradeDigest,
      );
    }
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.completed) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      // Rollback closes at "starting": prove the renderer immediately before.
      await danceRenderer.require(captured.successorPolicy, captured.trust);
      if (journal.phase !== "starting") await advance("starting", upgradeDigest);
      await successorController.start(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
      const startedState = await successorController.inspect(
        signal ?? AbortSignal.timeout(45_000),
      );
      successorRunning = extractRunningContainerInstances(
        startedState.resources,
        "web2_upgrade_completed_container_not_running",
      );
    } else {
      // Tail recovery when journal.phase === "completed" was persisted before
      // durable receipt/cleanup finished.
      successorRunning = await runningStartedContainers(
        successorController,
        () => danceRenderer.require(captured.successorPolicy, captured.trust),
        checkLive,
        signal,
      );
    }
  } finally {
    await successorController.dispose();
  }

  // Always verify launcher initialize receipt + internal upstream TLS readback
  // on the started generation N+1 container before writing the durable completion
  // receipt or cleaning up staging files.
  await verifyStartedUpstreamReadback({
    containerStates: () => startedContainerStates(successorPolicy.target, lease),
    ingress,
    readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    releaseSha256: successorMigrationPlan.releaseSha256,
    originalDigest: originalNativeDigest,
    upgradeDigest,
    expectedOrigin: successorPolicy.origin,
    expectedCommunityId: originalPlan.draft.enrollment.communityId,
    expectedMirrors,
    predecessorBaseline,
    expectedPostId: captured.readback?.expectedPostId,
    expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
    expectedPostAudioRangeSha256:
      captured.readback?.expectedPostAudioRangeSha256,
    sessionCookieFile: captured.readback?.sessionCookieFile,
    expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
    expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
    timeoutMs: captured.readback?.timeoutMs ?? SUCCESSOR_READBACK_TIMEOUT_MS,
    checkLive,
  });

  // Verify live internal publishing / private-practice capabilities over
  // authenticated upstream TLS (Caddy is stopped during upgrade), pin the
  // successor container lineage in the journal FIRST, and only then re-attest
  // applied activation receipts.
  let completedActivationPin: Web2UpgradeActivationPin | undefined;
  if (activationPin) {
    await verifyStage5ActivationCapabilities({
      ingress,
      activePrivatePractice,
      publishingGrantExpiresAt,
      now,
      timeoutMs: captured.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
      checkLive,
    });
    if (!activationPin.successorContainers) {
      activationPin = {
        ...activationPin,
        successorContainers: successorRunning.map((row) => ({ ...row })),
      };
      journal = { ...journal!, activationPin };
      await writeAtomicPrivateJson(journalPath, journal);
    }
    completedActivationPin = await reattestAppliedActivationReceipts({
      pin: activationPin,
      planDirectory,
      originalPlan,
      activePrivatePractice,
      successorRunning,
    });
  }

  // Persist the durable completion receipt FIRST, promote the persisted
  // installed service boot entry (if configured), mark completed/record lease,
  // and remove transient staging/journal files ONLY LAST so any crash during
  // boot-entry promotion remains blocked from unsafe boot and recovers on retry.
  const receipt: CompletedWeb2UpgradeReceipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    ...expectedReceiptBase,
    ...(journal.predecessorDigest ? { predecessorDigest: journal.predecessorDigest } : {}),
    ...(backupInfo
      ? {
          backupManifestPath: backupInfo.manifestPath,
          backupManifestSha256: backupInfo.manifestSha256,
        }
      : {}),
    predecessorBaseline,
    ...(completedActivationPin ? { activationPin: completedActivationPin } : {}),
    upgradeDigest,
  };
  await writeAtomicPrivateJson(completedPath, receipt);
  await archiveAndClearPriorRestoreReceipt({
    backupsRoot,
    planDirectory,
    completedGeneration: successorPolicy.generation,
    upgradeDigest,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalDigest: originalNativeDigest,
    activeDiscussion: Boolean(requested),
    journal,
  });
  if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
  const outcome = makeOutcome(upgradeDigest, backupInfo);
  await lease.record("web2-state-preserving-upgrade-completed", outcome);
  if (journal.phase !== "completed") await advance("completed", upgradeDigest);
  await recordUpgradeOpenedBoundary(backupsRoot, {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    upgradeDigest,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
  });
  await cleanupStagingFiles(planDirectory, transientPaths);
  return outcome;
}

/** A running container is not enough for a Dance generation: its launcher still
 * has to find the renderer, which closes with this operation. Wait until the
 * application answers, so the renderer is never taken from under its start. */
async function awaitRestartedDanceApplication(
  policy: Web2RuntimeBindingPolicy,
  checkCurrent: () => Promise<void>,
) {
  if (!usesHostDanceRenderer(policy)) return;
  const ingress = publicIngressFrom(policy.ingress),
    ca = await readFile(ingress.upstreamCaFile),
    deadline = Date.now() + READBACK_TIMEOUT_MS;
  assert.equal(
    hash(ca),
    ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  for (;;) {
    await checkCurrent();
    try {
      const answered = await fetchUpstreamHttps(
        ingress,
        ca,
        "/.well-known/pirate-client.json",
        {},
      );
      if (answered.status === 200) return;
    } catch {
      // Still starting; the deadline decides.
    }
    insist(
      Date.now() < deadline,
      "web2_upgrade_restarted_application_unavailable",
      503,
    );
    await delay(250);
  }
}

/** A rollback recreates the predecessor's containers, so its upgrade receipt
 * changes. An unopened restore receipt names that receipt and is itself pinned.
 * Verify all three against the retained predecessor, then move the restore receipt
 * and its pin forward, in that order. */
export async function reattestRestoreReceiptAfterRollback(options: {
  maintenanceDirectory: string;
  planDirectory: string;
  installationId: string;
  durableScope: string;
  generation: number;
  priorPolicyDigest: string;
  originalPlanDigest: string;
  saved: UpgradePredecessor;
  rollbackContainers?: ContainerInstance[];
  priorRestoreReceiptSha256?: string | null;
  existingRestoreBytes: Buffer;
}) {
  const {
    maintenanceDirectory, planDirectory, installationId, durableScope, generation,
    priorPolicyDigest, originalPlanDigest, saved, rollbackContainers,
    priorRestoreReceiptSha256, existingRestoreBytes,
  } = options;
  const backupsRoot = join(maintenanceDirectory, "backups");
  const restoreCompletedPath = join(planDirectory, RESTORE_COMPLETED);
  const conflict = "web2_restore_completed_conflict";
  const native = await readPrivateJSON<Web2NativeOriginal>(
    join(planDirectory, "web2-original-native.json"),
  );
  const currentReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(planDirectory, "web2-upgrade-completed.json"),
  );
  const currentReceiptDigest = canonicalDigest(currentReceipt);
  const expectedRecoveredReceipt: CompletedWeb2UpgradeReceipt =
    saved.activationPin && rollbackContainers
      ? {
          ...saved.receipt,
          activationPin: recoveredActivationPin(
            saved.receipt,
            saved.activationPin,
            rollbackContainers,
          ),
        }
      : saved.receipt;
  insist(
    currentReceiptDigest === canonicalDigest(expectedRecoveredReceipt),
    conflict,
    409,
  );
  const existingRestoreRaw = existingRestoreBytes.toString("utf8");
  const existingRestore = JSON.parse(existingRestoreRaw) as Web2RestoreCompletedReceipt;
  const loadPredecessor = async (digest: string) => {
    try {
      return await readPrivateText(
        join(planDirectory, "web2-upgrade-predecessor-" + digest + ".json"),
        16 * 1024 ** 2,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    }
  };
  // The bytes that the pin still names when the receipt has yet to follow, or when
  // an earlier run was cut after it wrote the receipt and before it wrote the pin.
  let priorRestoreBytes: Buffer | null = existingRestoreBytes;
  const receiptWritten = existingRestore.restoredReceiptDigest === currentReceiptDigest;
  if (receiptWritten) {
    priorRestoreBytes = null;
    const pin = await readRestorePin(backupsRoot);
    if (pin?.state === "active" && pin.receiptSha256 !== hash(existingRestoreBytes)) {
      insist(UPGRADE_HEX64.test(pin.receiptSha256), conflict, 409);
      priorRestoreBytes = await optionalPrivateBytes(
        join(
          backupsRoot,
          "restore-receipts",
          `web2-restore-completed-${pin.receiptSha256}.json`,
        ),
        Number.POSITIVE_INFINITY,
      );
      insist(
        priorRestoreBytes !== null && hash(priorRestoreBytes) === pin.receiptSha256,
        conflict,
        409,
      );
    }
  }
  if (priorRestoreBytes === null) {
    const verifiedExisting = await verifyUnopenedRestoreReceipt(existingRestoreRaw, {
      installationId,
      durableScope,
      original: native,
      originalDigest: currentReceipt.originalDigest,
      originalPlanDigest,
      generation,
      launchDigest: saved.launchDigest,
      currentReceipt: currentReceipt as unknown as Record<string, unknown>,
      currentUpgradeDigest: currentReceipt.upgradeDigest,
      loadPredecessor,
      code: conflict,
      status: 409,
    });
    insist(
      verifiedExisting.priorPolicyDigest === priorPolicyDigest,
      conflict,
      409,
    );
    await verifyHostRestoreEvidenceOnHost({
      maintenanceDirectory,
      planDirectory,
      verified: verifiedExisting,
      rawReceiptBytes: existingRestoreBytes,
      errorCode: conflict,
    });
  } else {
    const priorRestoreRaw = priorRestoreBytes.toString("utf8");
    const priorRestore = JSON.parse(priorRestoreRaw) as Web2RestoreCompletedReceipt;
    insist(
      (priorRestoreReceiptSha256 === undefined ||
        priorRestoreReceiptSha256 === hash(priorRestoreBytes)) &&
        priorRestore.restoredReceiptDigest === canonicalDigest(saved.receipt),
      conflict,
      409,
    );
    const verifiedPrior = await verifyUnopenedRestoreReceipt(priorRestoreRaw, {
      installationId,
      durableScope,
      original: native,
      originalDigest: saved.receipt.originalDigest,
      originalPlanDigest,
      generation,
      launchDigest: saved.launchDigest,
      currentReceipt: saved.receipt as unknown as Record<string, unknown>,
      currentUpgradeDigest: saved.receipt.upgradeDigest,
      loadPredecessor,
      code: conflict,
      status: 409,
    });
    insist(
      verifiedPrior.priorPolicyDigest === priorPolicyDigest,
      conflict,
      409,
    );
    await verifyHostRestoreEvidenceOnHost({
      maintenanceDirectory,
      planDirectory,
      verified: verifiedPrior,
      rawReceiptBytes: priorRestoreBytes,
      errorCode: conflict,
    });
    const updatedRestore: Web2RestoreCompletedReceipt = {
      ...priorRestore,
      restoredReceiptDigest: currentReceiptDigest,
    };
    if (receiptWritten) {
      // Finish only the exact receipt that the cut run wrote from the archived one.
      insist(
        existingRestoreBytes.equals(Buffer.from(JSON.stringify(updatedRestore) + "\n")),
        conflict,
        409,
      );
    } else {
      await archiveRestoreCompletedReceipt(backupsRoot, restoreCompletedPath);
      await writeAtomicPrivateJson(restoreCompletedPath, updatedRestore);
    }
    const updatedBytes = await readPrivateBytes(
      restoreCompletedPath,
      Number.POSITIVE_INFINITY,
    );
    await writeRestorePin(backupsRoot, {
      schema: "pirate.web2-restore-pin/1",
      installationId: verifiedPrior.installationId,
      durableScope: verifiedPrior.durableScope,
      originalDigest: verifiedPrior.originalDigest,
      state: "active",
      restoreId: verifiedPrior.restoreId,
      restoredGeneration: verifiedPrior.restoredGeneration,
      targetGeneration: verifiedPrior.targetGeneration,
      upgradeDigest: verifiedPrior.upgradeDigest,
      backupManifestPath: verifiedPrior.backupManifestPath,
      backupManifestSha256: verifiedPrior.backupManifestSha256,
      preservedSuccessorDir: verifiedPrior.preservedSuccessorDir,
      preservedSuccessorManifestSha256: verifiedPrior.preservedSuccessorManifestSha256,
      restoredLaunchDigest: verifiedPrior.restoredLaunchDigest,
      receiptSha256: hash(updatedBytes),
      ...(verifiedPrior.predecessorDigest !== undefined
        ? { predecessorDigest: verifiedPrior.predecessorDigest }
        : {}),
      restoredReceiptDigest: currentReceiptDigest,
      successorNeverOpened: true,
    });
  }
}

/** Roll back an interrupted upgrade while the durable database has NOT yet
 * transitioned to generation N+1. Bound to the journal's installationId,
 * previousGeneration, and signed priorPolicyDigest. Restores backed-up gen-N
 * admission and launch config (and recreates retired gen-N container if needed)
 * before restarting gen-N. Retains web2-upgrade-journal.json in "rolling_back"
 * phase until the prior container is confirmed running so failed or interrupted
 * restarts stay recoverable. */
export async function rollbackStoppedWeb2Upgrade(
  inputs: Pick<
    Web2StatePreservingUpgradeInputs,
    "lease" | "trust" | "priorPolicy" | "now"
  > & {
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
    openDanceRenderer?: OpenWeb2UpgradeDanceRenderer;
  },
  signal?: AbortSignal,
) {
  return withDanceRenderer(inputs.openDanceRenderer, (renderer) =>
    runStoppedWeb2Rollback(inputs, renderer, signal),
  );
}

async function runStoppedWeb2Rollback(
  inputs: Parameters<typeof rollbackStoppedWeb2Upgrade>[0],
  danceRenderer: Web2UpgradeDanceRendererCustody,
  signal?: AbortSignal,
) {
  const { lease, now } = inputs;
  await lease.assertHeld();
  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const successorPolicy = inputs.successorPolicy
    ? verifyRecord(inputs.successorPolicy, inputs.trust)
    : undefined;
  const planDirectory = priorPolicy.bindingDirectory;
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const stagedBoundPath = join(planDirectory, "web2-upgrade-bound-runtime.json");
  const stagedAdmissionPath = join(planDirectory, "web2-upgrade-admission.json");
  const priorAdmissionBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-admission.json",
  );
  const priorLaunchBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-launch.json",
  );
  const priorIngressBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-ingress.caddyfile",
  );
  const priorIngress = publicIngressFrom(priorPolicy.ingress);
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");

  const journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  insist(
    (await optionalWeb2RestoreRecord<Web2RestoreJournal>(
      join(planDirectory, "web2-restore-journal.json"),
    )) === null,
    "web2_restore_in_progress",
    409,
  );
  insist(journal !== null, "web2_upgrade_journal_missing", 409);
  insist(
    journal.installationId === lease.installationId &&
      journal.previousGeneration === priorPolicy.generation &&
      journal.priorPolicyDigest === canonicalDigest(inputs.priorPolicy) &&
      (!inputs.successorPolicy ||
        journal.successorPolicyDigest === canonicalDigest(inputs.successorPolicy)),
    "web2_upgrade_journal_conflict",
    409,
  );
  // Persistently conservative forward-only cutoff: once journal.phase reaches
  // "starting" (synced BEFORE successorController.start is ever called), D1
  // initialization could have begun or committed ahead of web2-initialize-receipt.json.
  // Never allow rollback at or past "starting" even when the receipt is absent!
  const rollbackAllowedPhases = new Set<Web2UpgradePhase>([
    "starting_predecessor",
    "prepared",
    "staged",
    "stopping",
    "stopped",
    "backing_up",
    "backed_up",
    "retiring_prior",
    "retired_prior",
    "committed",
    "creating",
    "created",
  ]);
  const effectivePhase =
    journal.phase === "rolling_back" ? journal.rollbackFromPhase : journal.phase;
  insist(
    effectivePhase !== undefined && rollbackAllowedPhases.has(effectivePhase),
    "web2_upgrade_rollback_past_start_boundary",
    409,
  );

  // Defense in depth: also refuse if web2-initialize-receipt.json already shows gen N+1.
  const initReceiptPath = join(
    priorPolicy.graph.stateRoots.readiness!,
    "web2-initialize-receipt.json",
  );
  const initReceipt =
    await optionalWeb2Record<Web2InitializeReceipt>(initReceiptPath);
  if (
    initReceipt &&
    initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
    ((journal.upgradeDigest &&
      initReceipt.upgradeDigest === journal.upgradeDigest) ||
      initReceipt.releaseSha256 === journal.targetReleaseSha256 ||
      initReceipt.generation >= journal.targetGeneration)
  ) {
    insist(false, "web2_upgrade_rollback_past_start_boundary", 409);
  }

  const pastRetirement =
    effectivePhase === "retiring_prior" ||
    effectivePhase === "retired_prior" ||
    effectivePhase === "committed" ||
    effectivePhase === "creating" ||
    effectivePhase === "created";
  const successorMayExist =
    effectivePhase === "creating" || effectivePhase === "created";
  if (successorMayExist) {
    insist(
      successorPolicy !== undefined,
      "web2_upgrade_rollback_successor_policy_required",
      409,
    );
  }

  const original = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(join(planDirectory, "web2-original.json")),
    inputs.trust,
  );
  const restoredReceiptPath = join(planDirectory, "web2-upgrade-completed.json");
  const storedReceipt = await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(restoredReceiptPath);
  insist(!currentOperationReceipt(inputs, journal, storedReceipt),
    "web2_upgrade_rollback_past_start_boundary", 409);
  let saved: UpgradePredecessor | undefined;
  let recovery: Awaited<ReturnType<typeof predecessorRecovery>>;
  // Check the exact launch we will restore before the first rollback effect.
  const priorLaunchBackup = await optionalWeb2Record<Web2LaunchConfiguration>(priorLaunchBackupPath);
  const priorLaunch = priorLaunchBackup ?? await readPrivateJSON<Web2LaunchConfiguration>(launchPath, 16 * 1024 ** 2);
  if (!pastRetirement && priorLaunchBackup) {
    const current = await readPrivateJSON<Web2LaunchConfiguration>(launchPath, 16 * 1024 ** 2);
    if (priorPolicy.ingress?.tls?.kind === "hns-primary") {
      insist(canonicalDigest(current) === canonicalDigest(priorLaunchBackup), "web2_upgrade_collector_launch_changed", 409);
    } else {
      requireCollectorLaunch(priorPolicy, current, original, undefined, inputs.trust);
    }
  }
  if (priorPolicy.generation === original.generation) {
    requireCollectorLaunch(priorPolicy, priorLaunch, original, undefined, inputs.trust);
  } else {
    saved = await readPredecessor(planDirectory, journal.predecessorDigest);
    const native = await readPrivateJSON<Web2NativeOriginal>(
      join(planDirectory, "web2-original-native.json"),
    );
    await verifyPredecessor(
      saved, native, inputs.priorPolicy, journal.successorPolicyDigest,
      journal.previousReleaseSha256, inputs.trust, priorLaunch,
    );
    const admission = verifyRecord(
      (await optionalWeb2Record<SignedRecord<Web2HostAdmission>>(priorAdmissionBackupPath))
        ?? await readPrivateJSON<SignedRecord<Web2HostAdmission>>(priorPolicy.currentAdmissionFile),
      inputs.trust,
    );
    const slot = await readPrivateJSON<Web2NativeUpgrade>(upgradePath);
    insist(
      canonicalDigest(original) === saved.receipt.originalPlanDigest &&
        journal.originalNativeDigest === saved.receipt.originalDigest &&
        journal.originalPlanDigest === saved.receipt.originalPlanDigest &&
        admission.generation === priorPolicy.generation &&
        admission.installationId === lease.installationId &&
        admission.targetDigest === saved.receipt.targetDigest &&
        admission.releaseArtifactDigest === priorPolicy.bootstrapArtifactDigest &&
        (nativeDigest(slot) === saved.receipt.upgradeDigest ||
          (pastRetirement && nativeDigest(slot) === journal.upgradeDigest)) &&
        storedReceipt && (canonicalDigest(storedReceipt) === canonicalDigest(saved.receipt) ||
          (journal.phase === "rolling_back" && journal.rollbackContainers &&
            saved.activationPin && canonicalDigest(storedReceipt) === canonicalDigest({
              ...saved.receipt,
              activationPin: recoveredActivationPin(
                saved.receipt, saved.activationPin, journal.rollbackContainers,
              ),
            }))),
      "web2_upgrade_prior_record_mismatch", 409,
    );
    if (pastRetirement) {
      insist(successorPolicy, "web2_upgrade_rollback_successor_policy_required", 409);
      insist(!journal.activationPin?.successorContainers,
        "web2_upgrade_rollback_past_start_boundary", 409);
      recovery = await predecessorRecovery({
        saved, policy: inputs.priorPolicy, trust: inputs.trust, now, originalPlan: original,
        forwardPin: journal.activationPin,
        resumePin: journal.rollbackContainers && saved.activationPin
          ? { ...saved.activationPin, successorContainers: journal.rollbackContainers }
          : undefined,
      });
    }
  }

  const checkCurrent = async () => {
    assert(!signal?.aborted, "web2_upgrade_rollback_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_upgrade_clock_invalid");
  };

  const containerHasEverStarted = (actual: {
    State: { Status?: string; Running?: boolean; Dead?: boolean; Pid?: number; StartedAt?: string };
  }) =>
    (actual.State.Status !== "created" && actual.State.Dead !== true) ||
    actual.State.Running === true ||
    actual.State.Pid !== 0 ||
    (typeof actual.State.StartedAt === "string" &&
      actual.State.StartedAt.length > 0 &&
      !actual.State.StartedAt.startsWith("0001-01-01"));

  // The restored service accepts only the predecessor's Docker client, so the
  // operator puts that back first. Refuse here, while a forward retry is open.
  await requireInstalledDockerBinary(
    priorPolicy.target, priorPolicy.target.dockerSha256,
    "web2_upgrade_rollback_prior_docker_binary_required",
  );
  const successorTarget = successorPolicy &&
    withDockerBinary(successorPolicy.target, priorPolicy.target.dockerSha256);

  // S4 zero-effect preflight: BEFORE writing "rolling_back" to the journal,
  // inspect successor containers read-only. If any successor container has ever
  // started (e.g. started outside the orchestrator while the journal still says
  // "created"), refuse with ZERO disk, journal, or container mutations so exact
  // forward recovery remains viable.
  if (pastRetirement && successorTarget) {
    const preflightSuccessor = await createLocalController(
      successorTarget,
      lease,
    );
    try {
      const inspected = await preflightSuccessor.inspectRollbackSafety(
        signal ?? AbortSignal.timeout(45_000),
      );
      for (const resource of inspected) {
        if (resource.actual && containerHasEverStarted(resource.actual)) {
          insist(false, "web2_upgrade_rollback_successor_already_started", 409);
        }
      }
    } finally {
      await preflightSuccessor.dispose();
    }
  }

  // The restarted predecessor needs its renderer; refuse before any effect.
  await danceRenderer.require(inputs.priorPolicy, inputs.trust);

  // Persist "rolling_back" with rollbackEffectsApplied=false BEFORE touching any
  // container, host control file, or maintenance guard. Once any rollback side
  // effect is about to be applied, flip rollbackEffectsApplied=true so partial
  // rollback is strictly distinguished from a zero-effect refusal or crash.
  let effectsApplied =
    journal.phase === "rolling_back"
      ? (journal.rollbackEffectsApplied ?? true)
      : false;
  let rollingBack: Web2UpgradeJournal =
    journal.phase === "rolling_back"
      ? { ...journal, rollbackEffectsApplied: effectsApplied }
      : {
          ...journal,
          phase: "rolling_back",
          rollbackFromPhase: journal.phase,
          rollbackEffectsApplied: false,
        };
  if (journal.phase !== "rolling_back") {
    await writeAtomicPrivateJson(journalPath, rollingBack);
    await lease.record("web2-upgrade-rollback-started", {
      installationId: lease.installationId,
      restoredGeneration: priorPolicy.generation,
      abortedTargetGeneration: journal.targetGeneration,
      fromPhase: journal.phase,
    });
  }
  const markRollbackEffectsApplied = async () => {
    if (effectsApplied) return;
    effectsApplied = true;
    rollingBack = { ...rollingBack, rollbackEffectsApplied: true };
    await writeAtomicPrivateJson(journalPath, rollingBack);
  };

  if (pastRetirement) {
    // Remove any unstarted successor container created before D1 transitioned.
    // If a start raced between our pre-write read-only inspect and removal,
    // revert the zero-effect rolling_back journal so forward recovery stays viable.
    if (successorTarget) {
      const successorController = await createLocalController(
        successorTarget,
        lease,
      );
      try {
        await successorController.removeUnstartedOrStoppedForRollback(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
          checkCurrent,
          markRollbackEffectsApplied,
        );
      } catch (error) {
        const isStartedRefusal =
          error instanceof Error &&
          error.message.includes("rollback_successor_already_started");
        if (isStartedRefusal && !effectsApplied) {
          if (journal.phase !== "rolling_back") {
            await writeAtomicPrivateJson(journalPath, journal);
          }
          insist(false, "web2_upgrade_rollback_successor_already_started", 409);
        }
        if (journal.phase !== "rolling_back") {
          // Even if a start raced between Pass 1 inspect and docker container rm
          // on the very first container, check whether all successor containers
          // are still present and at least one has started (zero removals).
          const postFail = await successorController
            .inspectRollbackSafety(AbortSignal.timeout(15_000))
            .catch(() => null);
          if (
            postFail &&
            postFail.some(
              (r) => r.actual && containerHasEverStarted(r.actual),
            )
          ) {
            await writeAtomicPrivateJson(journalPath, journal);
            insist(
              false,
              "web2_upgrade_rollback_successor_already_started",
              409,
            );
          }
        }
        throw error;
      } finally {
        await successorController.dispose();
      }
    }
    await markRollbackEffectsApplied();
    // Restore backed-up signed prior admission and launch config when present.
    const priorAdmissionBackup = await optionalWeb2Record<
      SignedRecord<Web2HostAdmission>
    >(priorAdmissionBackupPath);
    if (priorAdmissionBackup) {
      const verifiedBackupAdmission = verifyRecord(
        priorAdmissionBackup,
        inputs.trust,
      );
      insist(
        verifiedBackupAdmission.generation === priorPolicy.generation &&
          verifiedBackupAdmission.installationId === lease.installationId,
        "web2_upgrade_prior_admission_backup_invalid",
        409,
      );
      await writeAtomicPrivateJson(
        priorPolicy.currentAdmissionFile,
        priorAdmissionBackup,
      );
    }
    if (priorLaunchBackup) {
      verifyRecord(priorLaunchBackup.release, inputs.trust);
      insist(
        priorLaunchBackup.minimumGeneration === priorPolicy.generation,
        "web2_upgrade_prior_launch_backup_invalid",
        409,
      );
      await writeAtomicPrivateJson(launchPath, priorLaunchBackup);
    }
    const priorIngressBackup = await optionalPrivateBytes(
      priorIngressBackupPath,
    );
    if (priorIngressBackup !== null) {
      await writeAtomicPrivateBytes(
        priorIngress.configurationFile,
        priorIngressBackup,
      );
    }
    if (saved) {
      await writeAtomicPrivateJson(upgradePath, saved.upgrade);
      // The verified receipt may already name the recreated container on a retry.
    } else {
      await rm(upgradePath, { force: true });
    }
    await syncDirectory(planDirectory);
  }

  await markRollbackEffectsApplied();
  await releaseMaintenanceGuard(
    priorPolicy.target.maintenanceDirectory,
    signal ?? AbortSignal.timeout(15_000),
  );

  const priorController = await createLocalController(
    priorPolicy.target,
    lease,
  );
  try {
    // Creates what is missing. Also saves the record of a container that an
    // earlier run created just before it was cut.
    await priorController.reconcileCreatedForUpgrade(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkCurrent,
      { allowStopped: true },
    );
    await priorController.start(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkCurrent,
    );
    const verified = await priorController.inspect(
      signal ?? AbortSignal.timeout(45_000),
    );
    assert(
      verified.resources.every((r) => r.actual?.State.Running === true),
      "web2_upgrade_rollback_prior_not_running",
    );
    if (saved && pastRetirement) {
      const baseline = validatePredecessorBaseline(
        journal.predecessorBaseline, original.draft.enrollment.communityId, priorPolicy.origin,
      );
      await verifyRecreatedPredecessor(saved, priorPolicy, baseline, checkCurrent);
      await recovery?.finish(
        extractRunningContainerInstances(verified.resources, "web2_upgrade_rollback_prior_not_running"),
        async (pin) => {
          rollingBack = { ...rollingBack, rollbackContainers: pin.successorContainers };
          await writeAtomicPrivateJson(journalPath, rollingBack);
        },
        checkCurrent,
      );
    } else {
      await awaitRestartedDanceApplication(priorPolicy, checkCurrent);
      if (pastRetirement && journal.activationPin) {
        await reattestFirstGeneration({
          forwardPin: journal.activationPin,
          resumePin: journal.rollbackContainers && { ...journal.activationPin, successorContainers: journal.rollbackContainers },
          policy: inputs.priorPolicy, trust: inputs.trust, originalPlan: original,
          running: extractRunningContainerInstances(verified.resources, "web2_upgrade_rollback_prior_not_running"),
          persist: async (pin) => {
            rollingBack = { ...rollingBack, rollbackContainers: pin.successorContainers };
            await writeAtomicPrivateJson(journalPath, rollingBack);
          },
        });
      }
    }
  } finally {
    await priorController.dispose();
  }

  // Only remove transient staging/backup files and journal (LAST) AFTER the prior container is confirmed running.
  const rollbackBackupsRoot = join(priorPolicy.target.maintenanceDirectory, "backups");
  await cleanupStaleBackupStagingDirectories(rollbackBackupsRoot);
  let removeStaleRestoreReceipt = false;
  if (saved && pastRetirement) {
    const restoreCompletedPath = join(planDirectory, RESTORE_COMPLETED);
    const existingRestoreBytes = await optionalPrivateBytes(
      restoreCompletedPath,
      Number.POSITIVE_INFINITY,
    );
    if (existingRestoreBytes !== null) {
      const rollbackActiveDiscussion =
        discussionRequest(priorPolicy.graph, { dormant: true }) !== undefined;
      if (rollbackActiveDiscussion) {
        await reattestRestoreReceiptAfterRollback({
          maintenanceDirectory: priorPolicy.target.maintenanceDirectory,
          planDirectory,
          installationId: priorPolicy.installationId,
          durableScope: priorPolicy.graph.durableScope,
          generation: priorPolicy.generation,
          priorPolicyDigest: canonicalDigest(inputs.priorPolicy),
          originalPlanDigest: canonicalDigest(original),
          saved,
          rollbackContainers: rollingBack.rollbackContainers,
          priorRestoreReceiptSha256: journal.priorRestoreReceiptSha256,
          existingRestoreBytes,
        });
      } else {
        await archiveRestoreCompletedReceipt(rollbackBackupsRoot, restoreCompletedPath);
        removeStaleRestoreReceipt = true;
      }
    }
  }
  await cleanupStagingFiles(planDirectory, [
    stagedPath,
    stagedBoundPath,
    stagedAdmissionPath,
    priorAdmissionBackupPath,
    priorLaunchBackupPath,
    priorIngressBackupPath,
    ...(removeStaleRestoreReceipt ? [join(planDirectory, RESTORE_COMPLETED)] : []),
    journalPath,
  ]);
  await lease.record("web2-upgrade-rolled-back", {
    installationId: lease.installationId,
    restoredGeneration: priorPolicy.generation,
    abortedTargetGeneration: journal.targetGeneration,
  });
}

/** Verify local durable completion evidence offline (without requiring fresh
 * remote chain authority, live policy expiry, or the managed key agent).
 * Used before opening remote RPC / key-agent channels so lost replies and
 * cleanup-tail retries recover deterministically with zero repeated effects. */
export async function tryRecoverCompletedWeb2Upgrade(
  inputs: CompletedWeb2UpgradeRecoveryInputs,
  signal?: AbortSignal,
) {
  return withDanceRenderer(inputs.openDanceRenderer, (renderer) =>
    recoverCompletedWeb2Upgrade(inputs, renderer, signal),
  );
}

type CompletedWeb2UpgradeRecoveryInputs = Pick<
  Web2StatePreservingUpgradeInputs,
  | "lease"
  | "trust"
  | "priorPolicy"
  | "successorBootstrap"
  | "successorPolicy"
  | "controllerApproval"
  | "serviceConfigurationFile"
  | "serviceSpeech"
  | "ensMirrorAdmissionFile"
  | "allowHeadlessWithoutServiceBoot"
  | "wizardDirectory"
  | "readback"
  | "openDanceRenderer"
> & {
  /** Called before a stopped container starts. Its launcher needs the socket. */
  openTelegram?: () => Promise<void>;
};

async function recoverCompletedWeb2Upgrade(
  inputs: CompletedWeb2UpgradeRecoveryInputs,
  danceRenderer: Web2UpgradeDanceRendererCustody,
  signal?: AbortSignal,
): Promise<
  | { recovered: true; outcome: Web2StatePreservingUpgradeOutcome }
  | { recovered: false }
> {
  const { lease } = inputs;
  const checkHeld = async () => {
    assert(!signal?.aborted, "web2_upgrade_cancelled");
    await lease.assertHeld();
  };
  await lease.assertHeld();
  const captured = structuredClone({
    trust: inputs.trust,
    priorPolicy: inputs.priorPolicy,
    successorBootstrap: inputs.successorBootstrap,
    successorPolicy: inputs.successorPolicy,
    controllerApproval: inputs.controllerApproval,
    serviceConfigurationFile: inputs.serviceConfigurationFile,
    serviceSpeech: inputs.serviceSpeech,
    ensMirrorAdmissionFile: inputs.ensMirrorAdmissionFile,
    allowHeadlessWithoutServiceBoot: inputs.allowHeadlessWithoutServiceBoot,
    wizardDirectory: inputs.wizardDirectory,
    readback: inputs.readback,
  });
  const priorPolicy = verifyRecord(captured.priorPolicy, captured.trust);
  const successorPolicy = verifyRecord(
    captured.successorPolicy,
    captured.trust,
  );
  const planDirectory = successorPolicy.bindingDirectory;
  const completedPath = join(planDirectory, "web2-upgrade-completed.json");
  const restoreJournalPath = join(planDirectory, "web2-restore-journal.json");
  insist(
    (await optionalWeb2RestoreRecord<Web2RestoreJournal>(restoreJournalPath)) === null,
    "web2_restore_in_progress",
    409,
  );
  const existingCompleted =
    await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(completedPath);
  if (!existingCompleted || existingCompleted.generation === priorPolicy.generation)
    return { recovered: false };

  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.successorBootstrap,
    captured.trust,
  );
  const expectedMirrors = await validatePolicyContinuity(
    priorPolicy,
    successorPolicy,
    bootstrap,
    lease.installationId,
  );
  const ingress = publicIngressFrom(successorPolicy.ingress);
  assert(ingress.origin === successorPolicy.origin, "web2_upgrade_origin_mismatch");
  const targetDigest = web2TargetDigest(
    successorPolicy.target,
    ingress,
    successorPolicy.nativeRuntimeDirectory,
  );

  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const transientPaths = [
    join(planDirectory, "web2-upgrade-staged.json"),
    join(planDirectory, "web2-upgrade-bound-runtime.json"),
    join(planDirectory, "web2-upgrade-admission.json"),
    join(planDirectory, "web2-upgrade-prior-admission.json"),
    join(planDirectory, "web2-upgrade-prior-launch.json"),
    join(planDirectory, "web2-upgrade-prior-ingress.caddyfile"),
    journalPath,
  ];

  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, captured.trust);
  const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath,
    16 * 1024 ** 2,
  );
  const running = verifyRecord(existingLaunch.release, captured.trust);
  requireMaintenanceGraph(successorPolicy, running.graph);
  requireLiveGraph(successorPolicy, running.graph);
  let originalNative =
    await optionalWeb2Record<Web2NativeOriginal>(originalNativePath);
  if (!originalNative) {
    insist(
      existingLaunch.upgradeDigest === undefined,
      "web2_upgrade_original_native_missing",
      409,
    );
    originalNative = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
  }
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);

  const priorMigrationPlan = await readVerifiedMigrationPlan(
    priorPolicy.graph.migrationPlanFile,
  );
  if (successorPolicy.live?.enabled) await requireLiveLedger(bootstrap);
  const successorMigrationPlan = await readVerifiedMigrationPlan(
    successorPolicy.graph.migrationPlanFile,
    bootstrap.files["migration-plan.json"],
  );
  const migrationTransition = await validateAppendOnlyMigrationTransition(
    priorMigrationPlan.migrations,
    successorMigrationPlan.migrations,
  );
  const appendedMigrationRefs = migrationTransition.appended.map((m) => ({
    name: m.name,
    sha256: m.sha256,
  }));
  const appendJournalFields =
    migrationTransition.mode === "append_only"
      ? {
          schemaMigrationMode: "append_only" as const,
          appendProfileId: migrationTransition.profileId!,
          appendedMigrations: appendedMigrationRefs,
        }
      : {};
  if (
    captured.serviceConfigurationFile &&
    captured.allowHeadlessWithoutServiceBoot === true
  ) {
    insist(false, "web2_upgrade_conflicting_headless_flag", 400);
  }
  if (
    bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    !captured.serviceConfigurationFile &&
    (captured.allowHeadlessWithoutServiceBoot !== true || priorPolicy.ingress.tls.kind === "hns-primary")
  ) {
    insist(false, "web2_upgrade_service_boot_entry_required", 409);
  }
  if (
    captured.serviceSpeech !== undefined &&
    !captured.serviceConfigurationFile
  ) {
    insist(false, "web2_upgrade_service_speech_requires_service_boot_entry", 400);
  }
  const normalizedServiceSpeech =
    captured.serviceSpeech !== undefined
      ? parseServiceSpeechKeyReference(
          captured.serviceSpeech,
          "web2_upgrade_service_speech_invalid",
        )
      : undefined;
  const serviceBootPromotion = captured.serviceConfigurationFile
    ? await validateAndPlanServiceBootPromotion({
        originalPlan,
        serviceConfigurationFile: captured.serviceConfigurationFile,
        lease,
        trust: captured.trust,
        priorPolicy: captured.priorPolicy,
        successorBootstrap: captured.successorBootstrap,
        successorPolicy: captured.successorPolicy,
        ...(normalizedServiceSpeech
          ? { serviceSpeech: normalizedServiceSpeech }
          : {}),
        ensMirrorAdmissionFile: captured.ensMirrorAdmissionFile,
        allowCompletedLegacy17KeyReplay:
          existingCompleted.serviceSpeechDigest === undefined &&
          normalizedServiceSpeech === undefined,
      })
    : undefined;
  const effectiveServiceSpeech =
    serviceBootPromotion?.effectiveServiceSpeech ?? normalizedServiceSpeech;
  const serviceSpeechJournalField = effectiveServiceSpeech
    ? { serviceSpeechDigest: canonicalDigest(effectiveServiceSpeech) }
    : {};
  const expectedReceiptBase: Omit<
    CompletedWeb2UpgradeReceipt,
    | "schema"
    | "upgradeDigest"
    | "predecessorBaseline"
    | "backupManifestPath"
    | "backupManifestSha256"
  > = {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
    ...serviceSpeechJournalField,
    ...appendJournalFields,
  };
  if (
    !matchesCompletedReceiptForRecovery(
      existingCompleted,
      expectedReceiptBase,
      normalizedServiceSpeech !== undefined,
    )
  ) {
    if (existingCompleted.generation >= successorPolicy.generation) {
      insist(false, "web2_upgrade_completed_conflict", 409);
    }
    return { recovered: false };
  }

  const committedUpgrade =
    await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  insist(
    committedUpgrade !== null,
    "web2_upgrade_completed_record_missing",
    409,
  );
  const verifiedCommitted = await web2NativeUpgrade(
    nativeCanonical(committedUpgrade),
    nativeCanonical(originalNative),
  );
  requireCollectorLaunch(successorPolicy, existingLaunch, undefined, verifiedCommitted.upgrade, captured.trust, running);
  insist(
    verifiedCommitted.upgradeDigest === existingCompleted.upgradeDigest,
    "web2_upgrade_completed_digest_mismatch",
    409,
  );

  await verifyCompletedPredecessor(planDirectory, existingCompleted, committedUpgrade, originalNative);
  const enrollment = verifiedCommitted.upgrade.record.body.enrollment;
  if (enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") serviceBootPromotion?.checkCollector?.(enrollment);
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  if (priorPolicy.generation !== originalPlan.generation)
    currentOperationReceipt(captured, journal, existingCompleted);
  if (journal) {
    const baseJournal: Omit<
      Web2UpgradeJournal,
      | "phase"
      | "upgradeDigest"
      | "rollbackFromPhase"
      | "rollbackEffectsApplied"
      | "predecessorBaseline"
      | "activationPin"
      | "backupManifestPath"
      | "backupManifestSha256"
      | "priorRestoreReceiptSha256"
    > = {
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      installationId: lease.installationId,
      durableScope: successorPolicy.graph.durableScope,
      originalPlanDigest: canonicalDigest(originalPlan),
      originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      targetGeneration: successorPolicy.generation,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      targetReleaseSha256: successorMigrationPlan.releaseSha256,
      priorPolicyDigest: canonicalDigest(captured.priorPolicy),
      successorPolicyDigest: canonicalDigest(captured.successorPolicy),
      successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
      controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
      targetDigest,
      ...(captured.serviceConfigurationFile
        ? { serviceConfigurationFile: captured.serviceConfigurationFile }
        : {}),
      ...serviceSpeechJournalField,
      ...appendJournalFields,
    };
    const {
      phase: _p,
      upgradeDigest: _u,
      rollbackFromPhase: _r,
      rollbackEffectsApplied: _e,
      predecessorDigest: _pd,
      predecessorBaseline: savedJournalBaseline,
      activationPin: _ap,
      backupManifestPath: _bp,
      backupManifestSha256: _bs,
      priorRestoreReceiptSha256: _pr,
      ...savedBase
    } = journal;
    const expectedJournalForCompleted =
      normalizedServiceSpeech === undefined &&
      existingCompleted.serviceSpeechDigest === undefined &&
      savedBase.serviceSpeechDigest === undefined
        ? (() => {
            const { serviceSpeechDigest: _ignored, ...legacyBase } = baseJournal;
            return legacyBase;
          })()
        : baseJournal;
    insist(
      canonical(savedBase) === canonical(expectedJournalForCompleted),
      "web2_upgrade_journal_conflict",
      409,
    );
    if (
      savedJournalBaseline !== undefined &&
      existingCompleted.predecessorBaseline !== undefined
    ) {
      insist(
        canonical(savedJournalBaseline) ===
          canonical(existingCompleted.predecessorBaseline),
        "web2_upgrade_baseline_mismatch",
        409,
      );
    }
  }
  const completedBaseline = existingCompleted.predecessorBaseline
    ? validatePredecessorBaseline(
        existingCompleted.predecessorBaseline,
        originalPlan.draft.enrollment.communityId,
        successorPolicy.origin,
      )
    : undefined;

  const successorController = await createLocalController(
    successorPolicy.target,
    lease,
  );
  let completedRunning: ContainerInstance[] = [];
  try {
    completedRunning = await runningStartedContainers(
      successorController,
      async () => {
        await inputs.openTelegram?.();
        await danceRenderer.require(captured.successorPolicy, captured.trust);
      },
      checkHeld,
      signal,
    );
  } finally {
    await successorController.dispose();
  }
  const recoveryPubFile = join(
    dirname(successorPolicy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  let recoveryPubDigest: string | undefined;
  try {
    const rawPub = await readPrivateText(recoveryPubFile);
    if (rawPub.length > 0) {
      recoveryPubDigest = canonicalDigest(
        web2PublishingActivationBody(
          verifyRecord(
            JSON.parse(rawPub) as SignedRecord<unknown>,
            captured.trust,
          ),
          originalPlan,
        ),
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let recoveryPractice:
    | { digest: string; body: Web2PrivatePracticeActivation }
    | undefined;
  const recoveryTemplate =
    successorPolicy.privatePracticeTemplate ?? priorPolicy.privatePracticeTemplate;
  if (recoveryTemplate) {
    const recoveryPpFile = join(
      dirname(successorPolicy.currentAdmissionFile),
      "web2-private-practice-activation.json",
    );
    try {
      const rawPp = await readPrivateText(recoveryPpFile);
      if (rawPp.length > 0) {
        const verifiedPp = web2PrivatePracticeActivationBody(
          verifyRecord(
            JSON.parse(rawPp) as SignedRecord<unknown>,
            captured.trust,
          ),
          originalPlan,
          recoveryTemplate,
        );
        recoveryPractice = {
          digest: canonicalDigest(verifiedPp),
          body: verifiedPp,
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const resolvedRecoveryWizardDir =
    captured.wizardDirectory ?? serviceBootPromotion?.wizardDirectory;
  await assertNoInProgressRenewalOrActivationRestart(
    planDirectory,
    resolvedRecoveryWizardDir,
  );
  if (existingCompleted.activationPin) {
    await verifyCompletedActivationReattestation({
      pin: existingCompleted.activationPin,
      planDirectory,
      wizardDirectory: resolvedRecoveryWizardDir,
      trust: captured.trust,
      policy: captured.successorPolicy,
      originalPlan,
      currentPublishingActivationDigest: recoveryPubDigest,
      activePrivatePractice: recoveryPractice,
      currentRunning: completedRunning,
    });
  } else if (
    recoveryPractice ||
    (await hasAppliedActivationReceipts(planDirectory))
  ) {
    insist(false, "web2_upgrade_activation_receipt_unsettled", 409);
  }

  await verifyStartedUpstreamReadback({
    containerStates: () => startedContainerStates(successorPolicy.target, lease),
    ingress,
    readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    releaseSha256: successorMigrationPlan.releaseSha256,
    originalDigest: originalNativeDigest,
    upgradeDigest: existingCompleted.upgradeDigest,
    expectedOrigin: successorPolicy.origin,
    expectedCommunityId: originalPlan.draft.enrollment.communityId,
    expectedMirrors,
    predecessorBaseline: completedBaseline,
    expectedPostId: captured.readback?.expectedPostId,
    expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
    expectedPostAudioRangeSha256:
      captured.readback?.expectedPostAudioRangeSha256,
    sessionCookieFile: captured.readback?.sessionCookieFile,
    expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
    expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
    timeoutMs: captured.readback?.timeoutMs ?? SUCCESSOR_READBACK_TIMEOUT_MS,
    checkLive: checkHeld,
  });
  const recoveryActiveDiscussion =
    discussionRequest(priorPolicy.graph, { dormant: true }) !== undefined;
  const recoveryBackupsRoot = join(priorPolicy.target.maintenanceDirectory, "backups");
  await archiveAndClearPriorRestoreReceipt({
    backupsRoot: recoveryBackupsRoot,
    planDirectory,
    completedGeneration: successorPolicy.generation,
    upgradeDigest: existingCompleted.upgradeDigest,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalDigest: originalNativeDigest,
    activeDiscussion: recoveryActiveDiscussion,
    journal,
  });
  if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
  await recordUpgradeOpenedBoundary(recoveryBackupsRoot, {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    upgradeDigest: existingCompleted.upgradeDigest,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
  });
  await cleanupStagingFiles(planDirectory, transientPaths);
  return {
    recovered: true,
    outcome: {
      installationId: lease.installationId,
      previousGeneration: priorPolicy.generation,
      generation: successorPolicy.generation,
      originalDigest: originalNativeDigest,
      upgradeDigest: existingCompleted.upgradeDigest,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: successorMigrationPlan.releaseSha256,
      ...(existingCompleted.schemaMigrationMode === "append_only"
        ? {
            schemaMigrationMode: "append_only" as const,
            ...(existingCompleted.appendedMigrations
              ? { appendedMigrations: existingCompleted.appendedMigrations }
              : {}),
          }
        : {}),
      ...(existingCompleted.backupManifestPath
        ? { backupManifestPath: existingCompleted.backupManifestPath }
        : {}),
      ...(existingCompleted.backupManifestSha256
        ? { backupManifestSha256: existingCompleted.backupManifestSha256 }
        : {}),
    },
  };
}

export interface Web2QueueStatusSummary {
  compatible: boolean;
  reason: string | null;
  sqliteFilesChecked: number;
  pendingMessages: number;
  deadMessages: number;
  pendingAlarms: number;
  unknownEntries: number;
}

export interface Web2UpgradeOfflineStatus {
  schema: "pirate.web2-state-preserving-upgrade-status/1";
  installationId: string;
  offline: true;
  state: "completed" | "in_progress" | "rolling_back" | "restoring" | "idle";
  forwardOnlyBoundaryCrossed: boolean;
  journalPhase: Web2UpgradePhase | null;
  restoreJournalPhase?: Web2RestorePhase | null;
  rollbackFromPhase: Web2UpgradePhase | null;
  rollbackEffectsApplied: boolean | null;
  backupManifestPath?: string | null;
  backupManifestSha256?: string | null;
  queueState: Web2QueueStatusSummary;
  pinJournalState: PinJournalStatus;
  completedOutcome: Web2StatePreservingUpgradeOutcome | null;
  activeGeneration: number | null;
  activeUpgradeDigest: string | null;
  initializeReceipt: {
    generation: number;
    releaseSha256: string;
    upgradeDigest: string | null;
    upgraded: boolean | null;
  } | null;
}

/** Strictly read-only offline status inspection over local durable state.
 * Requires no remote RPC, no managed key agent, and performs zero mutations. */
export async function inspectWeb2UpgradeStatus(inputs: {
  trust: TrustAnchor;
  serviceConfigurationFile?: string;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
}): Promise<Web2UpgradeOfflineStatus> {
  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const successorPolicy = inputs.successorPolicy
    ? verifyRecord(inputs.successorPolicy, inputs.trust)
    : undefined;
  const planDirectory =
    successorPolicy?.bindingDirectory ?? priorPolicy.bindingDirectory;
  const readinessDirectory =
    successorPolicy?.graph.stateRoots.readiness ??
    priorPolicy.graph.stateRoots.readiness!;
  const jobsDirectory =
    successorPolicy?.graph.stateRoots.jobs ?? priorPolicy.graph.stateRoots.jobs!;
  const queueReport = await readQueueStateSummary(jobsDirectory);
  const queueState: Web2QueueStatusSummary = {
    compatible: queueReport.compatible,
    reason: queueReport.reason,
    sqliteFilesChecked: queueReport.sqliteFilesChecked,
    pendingMessages: queueReport.pendingMessages,
    deadMessages: queueReport.deadMessages,
    pendingAlarms: queueReport.pendingAlarms,
    unknownEntries: queueReport.unknownEntries,
  };

  const storedReceipt = await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(
    join(planDirectory, "web2-upgrade-completed.json"),
  );
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(
    join(planDirectory, "web2-upgrade-journal.json"),
  );
  const restoreJournal = await optionalWeb2RestoreRecord<Web2RestoreJournal>(
    join(planDirectory, "web2-restore-journal.json"),
  );
  const launch = await optionalWeb2Record<Web2LaunchConfiguration>(
    join(planDirectory, "web2-launch.json"),
  );
  const initReceipt = await optionalWeb2Record<Web2InitializeReceipt>(
    join(readinessDirectory, "web2-initialize-receipt.json"),
  );

  const completed = currentOperationReceipt(inputs, journal, storedReceipt);
  if (restoreJournal) {
    insist(
      restoreJournal.installationId === priorPolicy.installationId &&
        restoreJournal.durableScope === priorPolicy.graph.durableScope &&
        restoreJournal.restoredGeneration === priorPolicy.generation &&
        restoreJournal.priorPolicyDigest === canonicalDigest(inputs.priorPolicy),
      "web2_restore_journal_conflict", 409,
    );
    if (priorPolicy.generation > 1 || restoreJournal.predecessorDigest) {
      const active = journal ?? completed;
      const conflict = "web2_restore_journal_conflict";
      insist(restoreJournal.predecessorDigest &&
        (!active || (active.predecessorDigest === restoreJournal.predecessorDigest &&
          active.upgradeDigest === restoreJournal.upgradeDigest &&
          active.backupManifestSha256 === restoreJournal.backupManifestSha256 &&
          active.backupManifestPath === restoreJournal.backupManifestPath)) &&
        (!successorPolicy || (restoreJournal.targetGeneration === successorPolicy.generation &&
          restoreJournal.successorPolicyDigest === canonicalDigest(inputs.successorPolicy))),
        conflict, 409);
      const bytes = await backupManifestBytes(restoreJournal.backupManifestPath);
      insist(bytes && hash(bytes) === restoreJournal.backupManifestSha256, conflict, 409);
      const manifest = JSON.parse(bytes.toString("utf8")) as Web2PreMigrationBackupManifest;
      insist(manifest.previousGeneration === priorPolicy.generation &&
        manifest.priorPolicyDigest === restoreJournal.priorPolicyDigest &&
        manifest.targetGeneration === restoreJournal.targetGeneration &&
        manifest.successorPolicyDigest === restoreJournal.successorPolicyDigest &&
        manifest.predecessor && canonicalDigest(manifest.predecessor) === restoreJournal.predecessorDigest,
        conflict, 409);
      verifyHopArchive(manifest, restoreJournal.predecessorDigest, restoreJournal.upgradeDigest);
      await readPredecessor(planDirectory, restoreJournal.predecessorDigest);
    }
  }
  const forwardOnlyBoundaryCrossed =
    journal?.phase === "starting" ||
    journal?.phase === "completed" ||
    completed !== null ||
    (initReceipt !== null &&
      initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
      initReceipt.generation > priorPolicy.generation);

  let state: Web2UpgradeOfflineStatus["state"] = "idle";
  if (restoreJournal !== null) state = "restoring";
  else if (journal?.phase === "rolling_back") state = "rolling_back";
  else if (completed !== null && (!journal || journal.phase === "completed"))
    state = "completed";
  else if (journal !== null) state = "in_progress";

  const active = restoreJournal ?? journal ?? completed;
  const backupManifestPath = active?.backupManifestPath;
  const backupManifestSha256 = active?.backupManifestSha256;

  return {
    schema: "pirate.web2-state-preserving-upgrade-status/1",
    installationId: priorPolicy.installationId,
    offline: true,
    state,
    forwardOnlyBoundaryCrossed,
    journalPhase: journal?.phase ?? null,
    ...(restoreJournal ? { restoreJournalPhase: restoreJournal.phase } : {}),
    rollbackFromPhase: journal?.rollbackFromPhase ?? null,
    rollbackEffectsApplied:
      journal?.phase === "rolling_back"
        ? (journal.rollbackEffectsApplied ?? true)
        : null,
    ...(backupManifestPath ? { backupManifestPath } : {}),
    ...(backupManifestSha256 ? { backupManifestSha256 } : {}),
    queueState,
    pinJournalState: await inspectPinJournal(
      inputs.serviceConfigurationFile,
      priorPolicy.installationId,
      inputs.trust,
    ),
    completedOutcome: completed
      ? {
          installationId: completed.installationId,
          previousGeneration: completed.previousGeneration,
          generation: completed.generation,
          originalDigest: completed.originalDigest,
          upgradeDigest: completed.upgradeDigest,
          previousReleaseSha256: completed.previousReleaseSha256,
          releaseSha256: completed.releaseSha256,
          ...(completed.schemaMigrationMode === "append_only"
            ? {
                schemaMigrationMode: "append_only" as const,
                ...(completed.appendedMigrations
                  ? { appendedMigrations: completed.appendedMigrations }
                  : {}),
              }
            : {}),
          ...(completed.backupManifestPath
            ? { backupManifestPath: completed.backupManifestPath }
            : {}),
          ...(completed.backupManifestSha256
            ? { backupManifestSha256: completed.backupManifestSha256 }
            : {}),
        }
      : null,
    activeGeneration: launch?.minimumGeneration ?? null,
    activeUpgradeDigest: launch?.upgradeDigest ?? null,
    initializeReceipt:
      initReceipt && initReceipt.schema === "pirate.web2-initialize-receipt/1"
        ? {
            generation: initReceipt.generation,
            releaseSha256: initReceipt.releaseSha256,
            upgradeDigest: initReceipt.upgradeDigest,
            upgraded: initReceipt.reply?.upgraded ?? null,
          }
        : null,
  };
}

export type Web2RestorePhase =
  | "validating"
  | "stopping_successor"
  | "preserving_successor"
  | "swapping_database"
  | "removing_successor"
  | "restoring_control_files"
  | "starting_predecessor"
  | "verifying_predecessor"
  | "completed";

const RESTORE_PHASE_ORDER: Record<Web2RestorePhase, number> = {
  validating: 0,
  stopping_successor: 1,
  preserving_successor: 2,
  swapping_database: 3,
  removing_successor: 4,
  restoring_control_files: 5,
  starting_predecessor: 6,
  verifying_predecessor: 7,
  completed: 8,
};

export interface ObservedRestoreSuccessor {
  key: string;
  name: string;
  id: string | null;
  status: string | null;
  exitCode: number | null;
  pid: number;
  oomKilled: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Web2RestoreJournal {
  schema: "pirate.web2-pre-migration-restore-journal/1";
  restoreId: string;
  phase: Web2RestorePhase;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  restoredGeneration: number;
  priorPolicyDigest: string;
  backupManifestPath: string;
  backupManifestSha256: string;
  predecessorDigest?: string;
  upgradeDigest?: string;
  targetGeneration?: number;
  successorPolicyDigest?: string;
  successorNeverOpened?: true;
  recoveryPin?: Web2UpgradeActivationPin;
  observedSuccessors?: ObservedRestoreSuccessor[];
  boundSuccessorIds?: Record<string, string | null>;
  reobserveCount?: number;
  queueState?: {
    sqliteFilesChecked: number;
    pendingMessages: number;
    deadMessages: number;
    pendingAlarms: number;
  };
  preservedSuccessorDir?: string;
  preservedSuccessorManifestSha256?: string;
  preUpgradeObjectsVerified?: number;
  postUpgradeAddedObjects?: ObjectInventoryRecord[];
}

export interface Web2RestoreCompletedReceipt {
  schema: "pirate.web2-pre-migration-restore-completed/1";
  predecessorDigest?: string;
  upgradeDigest?: string;
  targetGeneration?: number;
  successorPolicyDigest?: string;
  restoredReceiptDigest?: string;
  successorNeverOpened?: true;
  restoredLaunchDigest?: string;
  failedUpgrade?: Web2NativeUpgrade;
  restoredAt: string;
  restoreId: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  restoredGeneration: number;
  priorPolicyDigest: string;
  backupManifestPath: string;
  backupManifestSha256: string;
  preservedSuccessorDir: string;
  preservedSuccessorManifestSha256: string;
  preUpgradeObjectsVerified: number;
  postUpgradeAddedObjects: ObjectInventoryRecord[];
  postUpgradeObjectsRetainedOnDisk: true;
  queueState: {
    sqliteFilesChecked: number;
    pendingMessages: number;
    deadMessages: number;
    pendingAlarms: number;
  };
  rewoundDatabaseNote: string;
}

export interface Web2RestoreOutcome {
  restored: true;
  idempotentReplay: boolean;
  restoreId: string;
  installationId: string;
  restoredGeneration: number;
  backupManifestPath: string;
  backupManifestSha256: string;
  preservedSuccessorDir: string;
  preservedSuccessorManifestSha256: string;
  preUpgradeObjectsVerified: number;
  postUpgradeAddedObjectsCount: number;
  queueState: {
    sqliteFilesChecked: number;
    pendingMessages: number;
    deadMessages: number;
    pendingAlarms: number;
  };
}

async function verifyRestoredPredecessorReadback(input: {
  ingress: PublicIngress;
  expectedOrigin: string;
  expectedCommunityId: string;
  expectedMirrors: string[];
  predecessorBaseline: Web2UpgradePredecessorBaseline;
  sessionCookieFile?: string;
  expectedSessionAuthorId?: Hex;
  expectedProfileDisplayName?: string;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}) {
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_restore_upstream_ca_digest_changed",
  );
  let sessionCookieBytes: Buffer | undefined;
  let sessionCookieHeader: string | undefined;
  if (input.sessionCookieFile !== undefined) {
    const file = await privateFile(input.sessionCookieFile, 16 * 1024);
    try {
      sessionCookieBytes = await file.readFile();
    } finally {
      await file.close();
    }
    sessionCookieHeader = sessionCookieBytes.toString("utf8").trim();
    insist(
      sessionCookieHeader.length > 0 && !/[\r\n]/.test(sessionCookieHeader),
      "web2_restore_readback_session_cookie_invalid",
      400,
    );
  }
  const deadline = Date.now() + input.timeoutMs;
  let lastError: unknown;
  try {
    while (Date.now() <= deadline) {
      await input.checkLive();
      try {
        const clientRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/.well-known/pirate-client.json",
          {},
        );
        insist(
          clientRes.status === 200,
          "web2_restore_readback_client_unavailable",
          503,
        );
        const clientJson = JSON.parse(clientRes.body.toString("utf8")) as {
          canonicalOrigin?: string;
          communityId?: string;
          mirrors?: string[];
        };
        insist(
          clientJson.canonicalOrigin === input.expectedOrigin &&
            clientJson.communityId === input.expectedCommunityId &&
            Array.isArray(clientJson.mirrors) &&
            canonical(clientJson.mirrors) === canonical(input.expectedMirrors),
          "web2_restore_readback_client_mismatch",
          503,
        );

        const communityRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/public/community",
          {},
        );
        insist(
          communityRes.status === 200,
          "web2_restore_readback_community_unavailable",
          503,
        );
        const communityJson = JSON.parse(
          communityRes.body.toString("utf8"),
        ) as { communityId?: string };
        insist(
          communityJson.communityId === input.expectedCommunityId,
          "web2_restore_readback_community_mismatch",
          503,
        );

        const feedRes = await fetchUpstreamHttps(input.ingress, ca, "/api/feed", {});
        insist(
          feedRes.status === 200,
          "web2_restore_readback_feed_unavailable",
          503,
        );
        const feedJson = JSON.parse(feedRes.body.toString("utf8")) as {
          posts?: Array<{ manifest?: { postId?: string } }>;
        };
        insist(Array.isArray(feedJson.posts), "web2_restore_readback_feed_invalid", 503);

        if (input.predecessorBaseline.samplePost) {
          const sample = input.predecessorBaseline.samplePost;
          insist(
            feedJson.posts.length > 0,
            "web2_restore_readback_baseline_post_missing",
            503,
          );
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${sample.postId}/proof`,
            {},
          );
          insist(
            proofRes.status === 200 && hash(proofRes.body) === sample.proofSha256,
            "web2_restore_readback_baseline_proof_mismatch",
            503,
          );
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${sample.postId}/audio`,
            { range: sample.audioRange },
          );
          insist(
            audioRes.status === 206 &&
              audioRes.body.byteLength === sample.audioByteLength &&
              hash(audioRes.body) === sample.audioRangeSha256,
            "web2_restore_readback_baseline_audio_mismatch",
            503,
          );
        }

        if (sessionCookieHeader !== undefined) {
          const sessionRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/session",
            { cookie: sessionCookieHeader },
          );
          insist(
            sessionRes.status === 200,
            "web2_restore_readback_session_unavailable",
            503,
          );
          const sessionJson = JSON.parse(sessionRes.body.toString("utf8")) as {
            authenticated?: boolean;
            authorId?: string;
          };
          insist(
            sessionJson.authenticated === true &&
              typeof sessionJson.authorId === "string" &&
              (input.expectedSessionAuthorId === undefined ||
                sessionJson.authorId.toLowerCase() ===
                  input.expectedSessionAuthorId.toLowerCase()),
            "web2_restore_readback_session_mismatch",
            503,
          );

          const profileRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/profile/owner",
            { cookie: sessionCookieHeader },
          );
          insist(
            profileRes.status === 200,
            "web2_restore_readback_profile_unavailable",
            503,
          );
          const profileJson = JSON.parse(profileRes.body.toString("utf8")) as {
            accountId?: string;
            profile?: { displayName?: string };
          };
          insist(
            typeof profileJson.accountId === "string" &&
              profileJson.accountId.length > 0 &&
              (input.expectedProfileDisplayName === undefined ||
                profileJson.profile?.displayName ===
                  input.expectedProfileDisplayName),
            "web2_restore_readback_profile_mismatch",
            503,
          );
        }
        return;
      } catch (err) {
        lastError = err;
        if (Date.now() + 250 > deadline) break;
        await delay(250);
      }
    }
    throw lastError ?? new CommunityError("web2_restore_readback_timeout", 503);
  } finally {
    sessionCookieBytes?.fill(0);
    sessionCookieHeader = undefined;
  }
}

export interface Web2RestoreInputs {
  lease: OperationLease;
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  backupManifestPath?: string;
  expectedBackupManifestSha256?: string;
  readback?: Pick<
    Web2UpgradeReadbackExpectation,
    | "sessionCookieFile"
    | "expectedSessionAuthorId"
    | "expectedProfileDisplayName"
    | "timeoutMs"
  >;
  now: () => number;
  /** Optional explicit opt-in acknowledging that a stopped successor
   * container was removed/pruned BEFORE the database swap began. Permitted
   * ONLY when durable on-disk swap evidence proves swap has not started,
   * every successor container is absent (never for foreign/changed IDs),
   * maintenance guard is held, and queue state is compatible. */
  allowAbsentPreSwapSuccessor?: boolean;
  /** The caller kept the site closed since the predecessor stopped. Jobs in the
   * queue are then the predecessor's own, and it takes them over. Accepted only
   * for an upgrade that never passed its check. */
  successorNeverOpened?: boolean;
  /** Optional programmatic test hooks for interruption testing (never exposed in CLI config). */
  onRestorePhasePersisted?: (
    phase: Web2RestorePhase,
    journal: Web2RestoreJournal,
  ) => Promise<void> | void;
  injectCrashDuringDatabaseSwap?: boolean;
  openDanceRenderer?: OpenWeb2UpgradeDanceRenderer;
}

/** Explicitly restore a verified pre-migration SQLite backup, rewinding an
 * upgraded (or failed post-start) schema-migrating installation back to its
 * prior generation. Preserves the successor state before replacing the database,
 * drives every step through a resumable restore journal, and removes recovery
 * records ONLY AFTER confirming the restored predecessor serves the original
 * session, profile, song, proof, and audio ranges. */
export async function restoreWeb2PreMigrationBackup(
  inputs: Web2RestoreInputs,
  signal?: AbortSignal,
): Promise<Web2RestoreOutcome> {
  return withDanceRenderer(inputs.openDanceRenderer, (renderer) =>
    runWeb2BackupRestore(inputs, renderer, signal),
  );
}

async function runWeb2BackupRestore(
  inputs: Web2RestoreInputs,
  danceRenderer: Web2UpgradeDanceRendererCustody,
  signal?: AbortSignal,
): Promise<Web2RestoreOutcome> {
  const { lease, now } = inputs;
  await lease.assertHeld();
  const checkLive = async () => {
    assert(!signal?.aborted, "web2_restore_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_restore_clock_invalid");
  };

  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const successorPolicy = inputs.successorPolicy
    ? verifyRecord(inputs.successorPolicy, inputs.trust)
    : undefined;
  insist(
    priorPolicy.installationId === lease.installationId,
    "web2_restore_installation_mismatch",
    409,
  );
  // The database archive cannot rewind the separate scheduler namespace.
  // Never swap a database beneath a worker expecting a different identity.
  if (successorPolicy) {
    requireMaintenanceContinuity(priorPolicy, successorPolicy);
    requireDockerBinaryContinuity(priorPolicy, successorPolicy);
    requireLiveContinuity(priorPolicy, successorPolicy);
    insist(!successorPolicy.target.maintenanceTransition,
      "web2_restore_maintenance_transition_forward_only", 409);
  }
  // Restore ends at the predecessor, whose service accepts only its own Docker
  // client. The operator puts that back first, and it then serves both.
  const dockerSha256 = priorPolicy.target.dockerSha256;
  if (successorPolicy && policyDockerBinary(successorPolicy)) {
    await requireInstalledDockerBinary(
      priorPolicy.target, dockerSha256, "web2_restore_prior_docker_binary_required",
    );
  }
  const priorPolicyDigest = canonicalDigest(inputs.priorPolicy);
  const planDirectory = priorPolicy.bindingDirectory;
  // The upgrade removed the predecessor's containers, so one that has run was
  // started by this restore. After a cut the jobs that wait are then its own.
  const predecessorRan = async () => {
    if (restoreJournal?.phase !== "starting_predecessor") return false;
    const controller = await createLocalController(priorPolicy.target, lease);
    try {
      const states = await controller.inspectRollbackSafety(
        signal ?? AbortSignal.timeout(45_000),
      );
      return states.some(({ actual }) => actual !== null && actual.State.Status !== "created");
    } finally {
      await controller.dispose();
    }
  };
  const inspectQueue = async () =>
    inspectQueueStateForRestore(
      priorPolicy.graph.stateRoots.jobs!, neverOpened() || await predecessorRan(),
    );
  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const upgradeCompletedPath = join(planDirectory, "web2-upgrade-completed.json");
  const upgradeJournalPath = join(planDirectory, "web2-upgrade-journal.json");
  const restoreJournalPath = join(planDirectory, "web2-restore-journal.json");
  const restoreCompletedPath = join(planDirectory, "web2-restore-completed.json");
  const initReceiptPath = join(
    priorPolicy.graph.stateRoots.readiness!,
    "web2-initialize-receipt.json",
  );
  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, inputs.trust);
  const originalNative = await optionalWeb2Record<Web2NativeOriginal>(
    originalNativePath,
  );
  let effectiveOriginalNative: Web2NativeOriginal;
  let originalDigest: string;
  if (originalNative) {
    await web2NativeOriginal(nativeCanonical(originalNative));
    effectiveOriginalNative = originalNative;
    originalDigest = nativeDigest(originalNative);
  } else {
    const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
      launchPath,
      16 * 1024 ** 2,
    );
    const derivedNative: Web2NativeOriginal = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: inputs.trust,
      durableScope: priorPolicy.graph.durableScope,
    };
    await web2NativeOriginal(nativeCanonical(derivedNative));
    effectiveOriginalNative = derivedNative;
    originalDigest = nativeDigest(derivedNative);
  }

  const storedReceipt =
    await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(upgradeCompletedPath);
  const upgradeJournal =
    await optionalWeb2Record<Web2UpgradeJournal>(upgradeJournalPath);
  // The archive below independently authenticates the supplied successor.
  const upgradeCompleted = currentOperationReceipt(
    { priorPolicy: inputs.priorPolicy }, upgradeJournal, storedReceipt,
  );
  let restoreJournal =
    await optionalWeb2RestoreRecord<Web2RestoreJournal>(restoreJournalPath);
  const existingRestoreCompleted =
    await optionalWeb2RestoreRecord<Web2RestoreCompletedReceipt>(restoreCompletedPath);
  const restoreBackupsRoot = join(priorPolicy.target.maintenanceDirectory, "backups");
  // Durable operation-specific opening-boundary check: once an upgrade has crossed
  // journal removal, reintroducing a saved upgrade journal cannot make it unopened.
  const candidateUpgradeDigests = new Set<string>(
    [
      upgradeJournal?.upgradeDigest,
      upgradeCompleted?.upgradeDigest,
      restoreJournal?.upgradeDigest,
    ].filter((d): d is string => typeof d === "string" && UPGRADE_HEX64.test(d)),
  );
  let alreadyOpened = false;
  for (const digest of candidateUpgradeDigests) {
    if (await hasUpgradeOpenedMarker(restoreBackupsRoot, digest)) {
      alreadyOpened = true;
      break;
    }
  }
  // The service refuses to open the site while the journal exists. A person who
  // finished the upgrade and opened it has removed that journal. It is also gone
  // when only the cleanup of a finished restore is left. A receipt beside a
  // journal is an upgrade cut before its last step, which removes that journal.
  const unopened =
    !alreadyOpened &&
    (upgradeJournal?.phase === "starting" || upgradeJournal?.phase === "completed");
  const opened = alreadyOpened || Boolean(upgradeCompleted && !unopened);
  insist(!inputs.successorNeverOpened || !opened, "web2_restore_successor_was_opened", 409);
  const neverOpened = () => inputs.successorNeverOpened === true && !alreadyOpened &&
    (upgradeJournal ? unopened : restoreJournal?.phase === "completed");
  // An archive would rewind order pins and consumed batches that remain spent on
  // chain. Decide from the installed policy, even without a successor's. Only an
  // upgrade whose journal is still there may go back, to the backup it made after
  // its stop: the service refuses to open the site while the journal exists, so
  // no order can be newer. A restore that began under this rule may finish.
  insist(!selectsPaidLive(priorPolicy.live) || (!opened &&
    (upgradeJournal ? unopened : Boolean(restoreJournal ?? existingRestoreCompleted))),
    "web2_restore_paid_live_forward_only", 409);
  const activeDiscussion =
    discussionRequest(priorPolicy.graph, { dormant: true }) !== undefined;
  // Without an active unopened upgrade journal, a restore journal may ONLY finish
  // verified Phase-8 completion cleanup (never re-enter successor stop or DB swap).
  const journalFreeCompletionCleanup =
    restoreJournal !== null &&
    upgradeJournal === null &&
    restoreJournal.phase === "completed" &&
    restoreJournal.successorNeverOpened === true &&
    existingRestoreCompleted !== null &&
    existingRestoreCompleted.successorNeverOpened === true &&
    existingRestoreCompleted.restoreId === restoreJournal.restoreId &&
    existingRestoreCompleted.upgradeDigest === restoreJournal.upgradeDigest &&
    existingRestoreCompleted.backupManifestPath === restoreJournal.backupManifestPath &&
    existingRestoreCompleted.backupManifestSha256 === restoreJournal.backupManifestSha256 &&
    existingRestoreCompleted.preservedSuccessorDir === restoreJournal.preservedSuccessorDir &&
    existingRestoreCompleted.preservedSuccessorManifestSha256 ===
      restoreJournal.preservedSuccessorManifestSha256 &&
    existingRestoreCompleted.predecessorDigest === restoreJournal.predecessorDigest;
  if (restoreJournal !== null && upgradeJournal === null && (activeDiscussion || inputs.successorNeverOpened === true)) {
    insist(
      journalFreeCompletionCleanup && !opened,
      activeDiscussion ? "web2_restore_discussion_forward_only" : "web2_restore_successor_was_opened",
      409,
    );
  }
  const restoreProvesUnopened = !alreadyOpened && (upgradeJournal
    ? unopened && (!restoreJournal || restoreJournal.successorNeverOpened === true)
    : restoreJournal
      ? journalFreeCompletionCleanup
      : existingRestoreCompleted?.successorNeverOpened === true);
  insist(
    !activeDiscussion || (!opened && restoreProvesUnopened),
    "web2_restore_discussion_forward_only",
    409,
  );

  // Never take a path from one operation and a digest from another. An
  // active upgrade without a verified backup cannot borrow an older one.
  const operation = restoreJournal ?? upgradeJournal ?? upgradeCompleted ?? existingRestoreCompleted;
  const trustedFromState = operation && {
    path: operation.backupManifestPath,
    sha256: operation.backupManifestSha256,
  };
  if (operation) {
    insist(trustedFromState?.path && trustedFromState.sha256,
      "web2_restore_trusted_backup_binding_required", 409);
  }

  const backupManifestPath =
    inputs.backupManifestPath ?? trustedFromState?.path;
  const expectedBackupManifestSha256 =
    inputs.expectedBackupManifestSha256 ?? trustedFromState?.sha256;

  insist(
    typeof backupManifestPath === "string" &&
      backupManifestPath.startsWith("/") &&
      typeof expectedBackupManifestSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(expectedBackupManifestSha256),
    "web2_restore_trusted_backup_binding_required",
    409,
  );
  if (trustedFromState) {
    insist(
      backupManifestPath === trustedFromState.path &&
        expectedBackupManifestSha256 === trustedFromState.sha256,
      "web2_restore_backup_binding_mismatch",
      409,
    );
  }

  const priorIngress = publicIngressFrom(priorPolicy.ingress);
  const priorMirrors = extractConfiguredMirrors(priorPolicy.graph);

  const predecessorDigest = operation?.predecessorDigest;
  const saved = priorPolicy.generation === originalPlan.generation
    ? undefined : await readPredecessor(planDirectory, predecessorDigest);
  const verifyArchiveLineage = async (
    archive: Awaited<ReturnType<typeof verifyPreMigrationBackupArchive>>,
  ) => {
    const m = archive.manifest;
    insist(
      m.previousGeneration === priorPolicy.generation &&
        m.targetGeneration > priorPolicy.generation &&
        (!successorPolicy || (m.targetGeneration === successorPolicy.generation &&
          m.successorPolicyDigest === canonicalDigest(inputs.successorPolicy))) &&
        (!upgradeJournal || (m.targetGeneration === upgradeJournal.targetGeneration &&
          m.successorPolicyDigest === upgradeJournal.successorPolicyDigest &&
          m.previousReleaseSha256 === upgradeJournal.previousReleaseSha256 &&
          m.targetReleaseSha256 === upgradeJournal.targetReleaseSha256 &&
          predecessorDigest === upgradeJournal.predecessorDigest &&
          expectedBackupManifestSha256 === upgradeJournal.backupManifestSha256)) &&
        (!upgradeCompleted || (m.targetGeneration === upgradeCompleted.generation &&
          m.successorPolicyDigest === upgradeCompleted.successorPolicyDigest &&
          m.previousReleaseSha256 === upgradeCompleted.previousReleaseSha256 &&
          m.targetReleaseSha256 === upgradeCompleted.releaseSha256 &&
          predecessorDigest === upgradeCompleted.predecessorDigest &&
          expectedBackupManifestSha256 === upgradeCompleted.backupManifestSha256)),
      "web2_restore_successor_policy_mismatch", 409,
    );
    const restore = restoreJournal ?? (!upgradeJournal && !upgradeCompleted ? existingRestoreCompleted : null);
    if (m.upgradeDigest !== undefined && (activeDiscussion || inputs.successorNeverOpened === true || restore?.successorNeverOpened === true)) {
      insist(
        !(await hasUpgradeOpenedMarker(restoreBackupsRoot, m.upgradeDigest)),
        activeDiscussion ? "web2_restore_discussion_forward_only" : "web2_restore_successor_was_opened",
        409,
      );
    }
    const ctrl = m.preservedControlFiles.find((entry) => entry.key === "web2Launch");
    insist(ctrl?.originalPath === launchPath, "web2_restore_backup_binding_mismatch", 409);
    const launch = await readPrivateJSON<Web2LaunchConfiguration>(
      join(archive.backupDir, ctrl.backupRelPath), 16 * 1024 ** 2,
    );
    if (!saved) {
      requireCollectorLaunch(priorPolicy, launch, originalPlan, undefined, inputs.trust);
      const requireGen1UpgradeBinding =
        activeDiscussion || inputs.successorNeverOpened === true || restore?.successorNeverOpened === true;
      if (requireGen1UpgradeBinding) {
        insist(
          typeof m.upgradeDigest === "string" && UPGRADE_HEX64.test(m.upgradeDigest) &&
            (!upgradeJournal || m.upgradeDigest === upgradeJournal.upgradeDigest) &&
            (!upgradeCompleted || m.upgradeDigest === upgradeCompleted.upgradeDigest) &&
            (!restore || restore.upgradeDigest === m.upgradeDigest),
          "web2_restore_backup_binding_mismatch",
          409,
        );
      }
      if (restore) {
        insist(
          (restore.targetGeneration === undefined || restore.targetGeneration === m.targetGeneration) &&
            (restore.successorPolicyDigest === undefined ||
              restore.successorPolicyDigest === m.successorPolicyDigest) &&
            (restore.upgradeDigest === undefined ||
              ((m.upgradeDigest === undefined || restore.upgradeDigest === m.upgradeDigest) &&
                (!upgradeJournal || restore.upgradeDigest === upgradeJournal.upgradeDigest) &&
                (!upgradeCompleted || restore.upgradeDigest === upgradeCompleted.upgradeDigest))),
          "web2_restore_backup_binding_mismatch",
          409,
        );
      }
      return;
    }
    verifyHopArchive(m, predecessorDigest!, operation?.upgradeDigest);
    insist((!restore || (restore.targetGeneration === m.targetGeneration &&
      restore.successorPolicyDigest === m.successorPolicyDigest)) &&
      (!upgradeJournal || m.upgradeDigest === upgradeJournal.upgradeDigest) &&
      (!upgradeCompleted || m.upgradeDigest === upgradeCompleted.upgradeDigest),
      "web2_restore_backup_binding_mismatch", 409);
    insist(originalNative && canonicalDigest(originalPlan) === saved.receipt.originalPlanDigest,
      "web2_restore_backup_binding_mismatch", 409);
    await verifyPredecessor(
      saved, originalNative, inputs.priorPolicy, m.successorPolicyDigest,
      m.previousReleaseSha256, inputs.trust, launch,
    );
  };

  // Repeated idempotent restore: if restore already completed for this exact
  // trusted backup and no restore/upgrade journal is open, verify the predecessor is
  // running and passes live readback, then return with zero mutations.
  if (
    existingRestoreCompleted &&
    !restoreJournal &&
    !upgradeCompleted &&
    !upgradeJournal
  ) {
    insist(
      !inputs.successorNeverOpened || existingRestoreCompleted.successorNeverOpened === true,
      "web2_restore_successor_was_opened",
      409,
    );
    const replayedLaunch = await readPrivateJSON<Web2LaunchConfiguration>(launchPath, 16 * 1024 ** 2);
    requireCollectorLaunch(priorPolicy, replayedLaunch, originalPlan, saved?.upgrade, inputs.trust);
    const replayedLaunchDigest = canonicalDigest(replayedLaunch);
    const strictUnopenedReplay =
      activeDiscussion ||
      inputs.successorNeverOpened === true ||
      existingRestoreCompleted.successorNeverOpened === true;
    insist(
      existingRestoreCompleted.installationId === lease.installationId &&
        existingRestoreCompleted.durableScope === priorPolicy.graph.durableScope &&
        existingRestoreCompleted.originalDigest === originalDigest &&
        existingRestoreCompleted.restoredGeneration === priorPolicy.generation &&
        existingRestoreCompleted.priorPolicyDigest === priorPolicyDigest &&
        existingRestoreCompleted.backupManifestPath === backupManifestPath &&
        existingRestoreCompleted.backupManifestSha256 ===
          expectedBackupManifestSha256 &&
        (strictUnopenedReplay
          ? existingRestoreCompleted.restoredLaunchDigest === replayedLaunchDigest
          : existingRestoreCompleted.restoredLaunchDigest === undefined ||
            existingRestoreCompleted.restoredLaunchDigest === replayedLaunchDigest),
      "web2_restore_completed_conflict",
      409,
    );
    const existingReceiptBytes = await readPrivateBytes(
      restoreCompletedPath,
      Number.POSITIVE_INFINITY,
    );
    const currentPin = await readRestorePin(restoreBackupsRoot);
    if (currentPin) {
      insist(
        currentPin.schema === "pirate.web2-restore-pin/1" &&
          currentPin.state === "active" &&
          currentPin.restoreId === existingRestoreCompleted.restoreId &&
          currentPin.receiptSha256 === hash(existingReceiptBytes),
        "web2_restore_completed_conflict",
        409,
      );
    } else if (strictUnopenedReplay) {
      insist(false, "web2_restore_completed_conflict", 409);
    }
    if (strictUnopenedReplay) {
      const verifiedReplay = await verifyUnopenedRestoreReceipt(
        existingReceiptBytes.toString("utf8"),
        {
          installationId: lease.installationId,
          durableScope: priorPolicy.graph.durableScope,
          original: effectiveOriginalNative,
          originalDigest,
          originalPlanDigest: canonicalDigest(originalPlan),
          generation: priorPolicy.generation,
          launchDigest: replayedLaunchDigest,
          ...(saved && storedReceipt
            ? {
                currentReceipt: storedReceipt as unknown as Record<string, unknown>,
                currentUpgradeDigest: storedReceipt.upgradeDigest,
                loadPredecessor: async (digest) => {
                  try {
                    return await readPrivateText(
                      join(planDirectory, "web2-upgrade-predecessor-" + digest + ".json"),
                      16 * 1024 ** 2,
                    );
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
                    throw error;
                  }
                },
              }
            : {}),
          code: "web2_restore_completed_conflict",
          status: 409,
        },
      );
      insist(
        verifiedReplay.priorPolicyDigest === priorPolicyDigest,
        "web2_restore_completed_conflict",
        409,
      );
      await verifyHostRestoreEvidenceOnHost({
        maintenanceDirectory: priorPolicy.target.maintenanceDirectory,
        planDirectory,
        verified: verifiedReplay,
        rawReceiptBytes: existingReceiptBytes,
        errorCode: "web2_restore_completed_conflict",
      });
    }
    const verifiedArchive = await verifyPreMigrationBackupArchive({
      manifestPath: backupManifestPath,
      expectedManifestSha256: expectedBackupManifestSha256,
      installationId: lease.installationId,
      durableScope: priorPolicy.graph.durableScope,
      originalDigest,
      priorPolicyDigest,
      objectsRoot: priorPolicy.graph.stateRoots.objects!,
      trialVerifyRoot: join(priorPolicy.target.maintenanceDirectory, "backups"),
    });
    await verifyArchiveLineage(verifiedArchive);
    const baseline = validatePredecessorBaseline(
      verifiedArchive.manifest.predecessorBaseline,
      originalPlan.draft.enrollment.communityId,
      priorPolicy.origin,
    );
    const priorController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      const inspected = await priorController.inspect(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        inspected.resources.every((r) => r.actual?.State.Running === true),
        "web2_restore_completed_predecessor_not_running",
      );
      if (saved) {
        const currentRunning = extractRunningContainerInstances(inspected.resources);
        insist(storedReceipt && existingRestoreCompleted.restoredReceiptDigest === canonicalDigest(storedReceipt) &&
          (!storedReceipt.activationPin ||
            recordedLifetime(storedReceipt.activationPin.successorContainers, currentRunning) !== null),
          "web2_restore_completed_conflict", 409);
        await predecessorRecovery({
          saved, policy: inputs.priorPolicy, trust: inputs.trust, now, originalPlan,
          forwardPin: storedReceipt.activationPin,
          currentRunning,
        });
      }
    } finally {
      await priorController.dispose();
    }
    if (saved) {
      insist(storedReceipt?.upgradeDigest === saved.receipt.upgradeDigest &&
        canonicalDigest(await readPrivateJSON<Web2LaunchConfiguration>(
          launchPath, 16 * 1024 ** 2,
        )) === saved.launchDigest &&
        nativeDigest(await readPrivateJSON<Web2NativeUpgrade>(upgradePath)) === saved.receipt.upgradeDigest,
        "web2_restore_completed_conflict", 409);
      await verifyRecreatedPredecessor(saved, priorPolicy, baseline, checkLive);
    }
    await verifyRestoredPredecessorReadback({
      ingress: priorIngress,
      expectedOrigin: priorPolicy.origin,
      expectedCommunityId: originalPlan.draft.enrollment.communityId,
      expectedMirrors: priorMirrors,
      predecessorBaseline: baseline,
      sessionCookieFile: inputs.readback?.sessionCookieFile,
      expectedSessionAuthorId: inputs.readback?.expectedSessionAuthorId,
      expectedProfileDisplayName: inputs.readback?.expectedProfileDisplayName,
      timeoutMs: inputs.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
      checkLive,
    });
    if (activeDiscussion && baseline.samplePost !== undefined) {
      await verifyRestoredDiscussionReadback({
        ingress: priorIngress,
        expectedOrigin: priorPolicy.origin,
        samplePostId: baseline.samplePost.postId,
        timeoutMs: inputs.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
        checkLive,
      });
    }
    return {
      restored: true,
      idempotentReplay: true,
      restoreId: existingRestoreCompleted.restoreId,
      installationId: lease.installationId,
      restoredGeneration: existingRestoreCompleted.restoredGeneration,
      backupManifestPath: existingRestoreCompleted.backupManifestPath,
      backupManifestSha256: existingRestoreCompleted.backupManifestSha256,
      preservedSuccessorDir: existingRestoreCompleted.preservedSuccessorDir,
      preservedSuccessorManifestSha256:
        existingRestoreCompleted.preservedSuccessorManifestSha256,
      preUpgradeObjectsVerified:
        existingRestoreCompleted.preUpgradeObjectsVerified,
      postUpgradeAddedObjectsCount:
        existingRestoreCompleted.postUpgradeAddedObjects.length,
      queueState: existingRestoreCompleted.queueState ?? {
        sqliteFilesChecked: 0,
        pendingMessages: 0,
        deadMessages: 0,
        pendingAlarms: 0,
      },
    };
  }

  // Validate backup archive BEFORE touching any container or file!
  const verifiedBackup = await verifyPreMigrationBackupArchive({
    manifestPath: backupManifestPath,
    expectedManifestSha256: expectedBackupManifestSha256,
    installationId: lease.installationId,
    durableScope: priorPolicy.graph.durableScope,
    originalDigest,
    priorPolicyDigest,
    objectsRoot: priorPolicy.graph.stateRoots.objects!,
    trialVerifyRoot: join(priorPolicy.target.maintenanceDirectory, "backups"),
    predecessorOwnsObjects: restoreJournal !== null &&
      RESTORE_PHASE_ORDER[restoreJournal.phase] >= RESTORE_PHASE_ORDER.starting_predecessor,
  });
  const baseline = validatePredecessorBaseline(
    verifiedBackup.manifest.predecessorBaseline,
    originalPlan.draft.enrollment.communityId,
    priorPolicy.origin,
  );

  // Require and authenticate exact successor custody BEFORE any restore
  // mutation whenever the backup or durable upgrade state names a successor
  // generation. A missing or mismatched successorPolicy MUST fail closed with
  // zero changes to DB, control files, restore journal, or containers.
  const upgradeRecord = await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  const successorExpected =
    verifiedBackup.manifest.targetGeneration >
      verifiedBackup.manifest.previousGeneration ||
    upgradeCompleted !== null ||
    upgradeJournal !== null ||
    upgradeRecord !== null;
  if (successorExpected) {
    insist(
      inputs.successorPolicy !== undefined && successorPolicy !== undefined,
      "web2_restore_successor_policy_required",
      409,
    );
    const successorPolicyDigest = canonicalDigest(inputs.successorPolicy);
    insist(
      successorPolicyDigest === verifiedBackup.manifest.successorPolicyDigest &&
        successorPolicy.installationId === priorPolicy.installationId &&
        successorPolicy.graph.durableScope === priorPolicy.graph.durableScope &&
        successorPolicy.generation === verifiedBackup.manifest.targetGeneration,
      "web2_restore_successor_policy_mismatch",
      409,
    );
  }

  await verifyArchiveLineage(verifiedBackup);
  if (saved) {
    insist(upgradeRecord && storedReceipt && (
      (nativeDigest(upgradeRecord) === saved.receipt.upgradeDigest &&
        (restoreJournal || upgradeNotCommitted(upgradeJournal))) ||
      nativeDigest(upgradeRecord) === (upgradeJournal ?? upgradeCompleted)?.upgradeDigest
    ), "web2_restore_backup_binding_mismatch", 409);
    if (!restoreJournal && !upgradeCompleted) {
      insist(canonicalDigest(storedReceipt) === canonicalDigest(saved.receipt),
        "web2_upgrade_prior_receipt_mismatch", 409);
    }
  }
  const recovery = saved ? await predecessorRecovery({
    saved, policy: inputs.priorPolicy, trust: inputs.trust, now, originalPlan,
    forwardPin: (upgradeCompleted ?? upgradeJournal)?.activationPin,
    interruptedStart: !upgradeCompleted && upgradeJournal?.phase === "starting",
    resumePin: restoreJournal?.recoveryPin,
  }) : undefined;

  // Inspect ALL writers of stateRoots and verify cross-generation queue
  // compatibility BEFORE writing web2-restore-journal.json or mutating any
  // file, database, or container, and revalidate at swap and start boundaries.
  const priorContainerNames = new Set(
    priorPolicy.target.containers.map((c) => "/" + c.name),
  );
  const successorContainerNames = new Set(
    (successorPolicy?.target.containers ?? []).map((c) => "/" + c.name),
  );
  const isStoppedWithPidGone = (actual: any): boolean =>
    actual === null ||
    (actual.State?.Running !== true &&
      actual.State?.Restarting !== true &&
      actual.State?.Paused !== true &&
      Number(actual.State?.Pid ?? 0) === 0);

  const assertObservedSuccessorUnchanged = (
    succStates: Array<{ spec: { key: string; name: string }; actual: any }>,
    observedSuccessors: ObservedRestoreSuccessor[] | undefined,
    allowAlreadyRemoved: boolean,
  ) => {
    insist(
      Array.isArray(observedSuccessors),
      "web2_restore_successor_custody_missing",
      409,
    );
    const byKey = new Map(observedSuccessors.map((o) => [o.key, o]));
    for (const row of succStates) {
      const obs = byKey.get(row.spec.key);
      insist(obs !== undefined, "web2_restore_successor_custody_missing", 409);
      if (row.actual === null) {
        if (obs.id !== null && !allowAlreadyRemoved) {
          insist(false, "web2_restore_successor_custody_changed", 409);
        }
        continue;
      }
      insist(
        isStoppedWithPidGone(row.actual),
        "web2_restore_writer_still_running",
        409,
      );
      insist(
        obs.id !== null &&
          String(row.actual.Id) === obs.id &&
          String(row.actual.State?.StartedAt ?? "") ===
            String(obs.startedAt ?? "") &&
          String(row.actual.State?.FinishedAt ?? "") ===
            String(obs.finishedAt ?? "") &&
          Number(row.actual.State?.ExitCode ?? 0) ===
            Number(obs.exitCode ?? 0) &&
          (String(row.actual.State?.Status ?? "") === String(obs.status ?? "") ||
            // Its removal had begun and was cut.
            (allowAlreadyRemoved && row.actual.State?.Dead === true)),
        "web2_restore_successor_custody_changed",
        409,
      );
    }
  };

  const assertRestoreWriters = async (
    boundary: "preflight" | "before_swap" | "before_remove" | "before_start",
    observedSuccessors?: ObservedRestoreSuccessor[],
  ) => {
    const priorController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      const writers = await priorController.inspectStateRootWriters(
        signal ?? AbortSignal.timeout(45_000),
      );
      for (const writer of writers) {
        const allowed =
          priorContainerNames.has(writer.name) ||
          (boundary !== "before_start" &&
            successorContainerNames.has(writer.name));
        insist(allowed, "unregistered_state_writer", 409);
      }
      const priorStates = await priorController.inspectRollbackSafety(
        signal ?? AbortSignal.timeout(45_000),
      );
      if (boundary === "before_swap" || boundary === "before_remove") {
        insist(
          priorStates.every((r) => isStoppedWithPidGone(r.actual)),
          "web2_restore_writer_still_running",
          409,
        );
      }
    } finally {
      await priorController.dispose();
    }
    if (successorPolicy) {
      const succController = await createLocalController(
        withDockerBinary(successorPolicy.target, dockerSha256),
        lease,
      );
      try {
        const succWriters = await succController.inspectStateRootWriters(
          signal ?? AbortSignal.timeout(45_000),
        );
        for (const writer of succWriters) {
          const allowed =
            priorContainerNames.has(writer.name) ||
            (boundary !== "before_start" &&
              successorContainerNames.has(writer.name));
          insist(allowed, "unregistered_state_writer", 409);
        }
        const succStates = await succController.inspectRollbackSafety(
          signal ?? AbortSignal.timeout(45_000),
        );
        if (boundary === "before_swap") {
          insist(
            succStates.every((r) => isStoppedWithPidGone(r.actual)),
            "web2_restore_writer_still_running",
            409,
          );
          assertObservedSuccessorUnchanged(
            succStates,
            observedSuccessors,
            false,
          );
        }
        if (boundary === "before_remove") {
          insist(
            succStates.every((r) => isStoppedWithPidGone(r.actual)),
            "web2_restore_writer_still_running",
            409,
          );
          assertObservedSuccessorUnchanged(
            succStates,
            observedSuccessors,
            true,
          );
        }
        if (boundary === "before_start") {
          insist(
            succStates.every((r) => r.actual === null),
            "web2_restore_successor_still_present",
            409,
          );
        }
      } finally {
        await succController.dispose();
      }
    }
  };

  if (
    !restoreJournal ||
    RESTORE_PHASE_ORDER[restoreJournal.phase] <=
      RESTORE_PHASE_ORDER.starting_predecessor
  ) {
    await inspectQueue();
  }
  await assertRestoreWriters(
    restoreJournal &&
      RESTORE_PHASE_ORDER[restoreJournal.phase] >=
        RESTORE_PHASE_ORDER.starting_predecessor
      ? "before_start"
      : "preflight",
  );
  // The restored predecessor needs its renderer; refuse before any mutation.
  if (
    !restoreJournal ||
    RESTORE_PHASE_ORDER[restoreJournal.phase] <
      RESTORE_PHASE_ORDER.verifying_predecessor
  )
    await danceRenderer.require(inputs.priorPolicy, inputs.trust);

  if (restoreJournal) {
    insist(
      restoreJournal.schema === "pirate.web2-pre-migration-restore-journal/1" &&
        restoreJournal.installationId === lease.installationId &&
        restoreJournal.durableScope === priorPolicy.graph.durableScope &&
        restoreJournal.originalDigest === originalDigest &&
        restoreJournal.restoredGeneration === priorPolicy.generation &&
        restoreJournal.priorPolicyDigest === priorPolicyDigest &&
        restoreJournal.backupManifestPath === backupManifestPath &&
        restoreJournal.backupManifestSha256 === expectedBackupManifestSha256 &&
        (restoreJournal.successorNeverOpened === undefined ||
          (restoreJournal.successorNeverOpened === true &&
            !opened &&
            (upgradeJournal ? unopened : journalFreeCompletionCleanup))) &&
        (restoreJournal.targetGeneration === undefined ||
          restoreJournal.targetGeneration === verifiedBackup.manifest.targetGeneration) &&
        (restoreJournal.successorPolicyDigest === undefined ||
          restoreJournal.successorPolicyDigest === verifiedBackup.manifest.successorPolicyDigest) &&
        (restoreJournal.upgradeDigest === undefined ||
          ((verifiedBackup.manifest.upgradeDigest === undefined && !activeDiscussion && restoreJournal.successorNeverOpened !== true) ||
            restoreJournal.upgradeDigest === verifiedBackup.manifest.upgradeDigest)) &&
        Object.hasOwn(RESTORE_PHASE_ORDER, restoreJournal.phase),
      "web2_restore_journal_conflict",
      409,
    );
  } else {
    const journalUnopened =
      unopened &&
      !opened &&
      !alreadyOpened &&
      upgradeJournal !== null &&
      upgradeJournal.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
      upgradeJournal.installationId === lease.installationId &&
      upgradeJournal.durableScope === priorPolicy.graph.durableScope &&
      upgradeJournal.originalNativeDigest === originalDigest &&
      upgradeJournal.originalPlanDigest === canonicalDigest(originalPlan) &&
      upgradeJournal.previousGeneration === priorPolicy.generation &&
      upgradeJournal.backupManifestPath === backupManifestPath &&
      upgradeJournal.backupManifestSha256 === expectedBackupManifestSha256 &&
      typeof upgradeJournal.upgradeDigest === "string" &&
      UPGRADE_HEX64.test(upgradeJournal.upgradeDigest) &&
      verifiedBackup.manifest.upgradeDigest === upgradeJournal.upgradeDigest;
    insist(
      !activeDiscussion || journalUnopened,
      "web2_restore_discussion_forward_only",
      409,
    );
    const restoreUpgradeDigest =
      verifiedBackup.manifest.upgradeDigest ??
      upgradeJournal?.upgradeDigest ??
      upgradeCompleted?.upgradeDigest;
    const restoreId = `restore-${expectedBackupManifestSha256.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
    restoreJournal = {
      schema: "pirate.web2-pre-migration-restore-journal/1",
      restoreId,
      phase: "validating",
      ...(predecessorDigest ? { predecessorDigest } : {}),
      ...(restoreUpgradeDigest ? { upgradeDigest: restoreUpgradeDigest } : {}),
      targetGeneration: verifiedBackup.manifest.targetGeneration,
      successorPolicyDigest: verifiedBackup.manifest.successorPolicyDigest,
      ...(journalUnopened ? { successorNeverOpened: true as const } : {}),
      ...(recovery ? { recoveryPin: recovery.pin } : {}),
      installationId: lease.installationId,
      durableScope: priorPolicy.graph.durableScope,
      originalDigest,
      restoredGeneration: priorPolicy.generation,
      priorPolicyDigest,
      backupManifestPath,
      backupManifestSha256: expectedBackupManifestSha256,
    };
    await writeAtomicPrivateJson(restoreJournalPath, restoreJournal);
    await lease.record("web2-restore-started", {
      restoreId,
      installationId: lease.installationId,
      restoredGeneration: priorPolicy.generation,
      backupManifestSha256: expectedBackupManifestSha256,
    });
    if (inputs.onRestorePhasePersisted) {
      await inputs.onRestorePhasePersisted("validating", restoreJournal);
    }
  }

  const advanceRestore = async (
    phase: Web2RestorePhase,
    extra?: Partial<
      Pick<
        Web2RestoreJournal,
        | "observedSuccessors"
        | "boundSuccessorIds"
        | "reobserveCount"
        | "queueState"
        | "preservedSuccessorDir"
        | "preservedSuccessorManifestSha256"
        | "preUpgradeObjectsVerified"
        | "postUpgradeAddedObjects"
      >
    >,
  ) => {
    restoreJournal = {
      ...restoreJournal!,
      ...extra,
      phase,
    };
    await writeAtomicPrivateJson(restoreJournalPath, restoreJournal);
    if (inputs.onRestorePhasePersisted) {
      await inputs.onRestorePhasePersisted(phase, restoreJournal);
    }
  };

  const maintenanceGuard = await createMaintenanceGuard(
    priorPolicy.target.maintenanceDirectory,
    lease,
  );
  let maintenanceGuardEntered = false;
  const ensureRestoreStopFenceHeld = async () => {
    if (!maintenanceGuardEntered) {
      await reclaimMaintenanceGuardForRetry(
        priorPolicy.target.maintenanceDirectory,
        lease,
      );
      await maintenanceGuard.enterMaintenance();
      maintenanceGuardEntered = true;
    }
    await maintenanceGuard.assertMaintenanceHeld();
  };

  // Helper validating observed live/stopped successor container IDs against
  // immutable boundSuccessorIds persisted across retries and pre-swap rewinds.
  const assertBoundSuccessorIdsMatch = (
    boundIds: Record<string, string | null>,
    rows: ReadonlyArray<{ key: string; id: string | null }>,
  ) => {
    const boundKeys = Object.keys(boundIds);
    insist(
      boundKeys.length === rows.length,
      "web2_restore_successor_custody_missing",
      409,
    );
    for (const row of rows) {
      insist(
        Object.prototype.hasOwnProperty.call(boundIds, row.key),
        "web2_restore_successor_custody_missing",
        409,
      );
      const expectedId = boundIds[row.key]!;
      if (expectedId !== null) {
        insist(
          row.id !== null && row.id === expectedId,
          "web2_restore_successor_custody_changed",
          409,
        );
      } else {
        insist(row.id === null, "web2_restore_successor_custody_changed", 409);
      }
    }
  };

  // Pre-swap W1 recovery: if restore was interrupted after Phase 1 and BEFORE
  // the database swap actually started, and the SAME authenticated successor
  // container (exact same container Id) restarted or changed lifetime before swap, determine whether
  // the database swap actually started from durable on-disk evidence (never the
  // journal phase label alone). Only when swapEvidence.state === "not_started"
  // may we re-fence, rewind to stopping_successor, stop and re-verify the
  // successor, and preserve its current state afresh. Foreign container Id,
  // mid-swap/swapped/ambiguous database state, or post-swap drift still refuse.
  if (
    successorPolicy &&
    RESTORE_PHASE_ORDER[restoreJournal.phase] >=
      RESTORE_PHASE_ORDER.preserving_successor &&
    RESTORE_PHASE_ORDER[restoreJournal.phase] <=
      RESTORE_PHASE_ORDER.swapping_database
  ) {
    const succController = await createLocalController(
      withDockerBinary(successorPolicy.target, dockerSha256),
      lease,
    );
    let succStates: Array<{ spec: { key: string; name: string }; actual: any }>;
    try {
      succStates = await succController.inspectRollbackSafety(
        signal ?? AbortSignal.timeout(45_000),
      );
    } finally {
      await succController.dispose();
    }
    let needsPreSwapReobserve = false;
    try {
      insist(
        succStates.every((r) => isStoppedWithPidGone(r.actual)),
        "web2_restore_writer_still_running",
        409,
      );
      assertObservedSuccessorUnchanged(
        succStates,
        restoreJournal.observedSuccessors,
        false,
      );
    } catch (custodyErr) {
      // Only consider W1 recovery when observedSuccessors was bound and EVERY
      // successor container has the exact same container Id (never foreign/new/vanished).
      insist(
        Array.isArray(restoreJournal.observedSuccessors),
        "web2_restore_successor_custody_missing",
        409,
      );
      const byKey = new Map(
        restoreJournal.observedSuccessors.map((o) => [o.key, o]),
      );
      const boundIds: Record<string, string | null> =
        restoreJournal.boundSuccessorIds
          ? { ...restoreJournal.boundSuccessorIds }
          : Object.fromEntries(
              restoreJournal.observedSuccessors.map((o) => [o.key, o.id]),
            );
      const allAbsentNow = succStates.every((row) => row.actual === null);
      const hadPresentBoundId = Object.values(boundIds).some(
        (id) => id !== null,
      );
      const allowAbsentExit =
        inputs.allowAbsentPreSwapSuccessor === true &&
        allAbsentNow &&
        hadPresentBoundId;
      if (!allowAbsentExit) {
        assertBoundSuccessorIdsMatch(
          boundIds,
          succStates.map((row) => ({
            key: row.spec.key,
            id: row.actual !== null ? String(row.actual.Id) : null,
          })),
        );
        for (const row of succStates) {
          const obs = byKey.get(row.spec.key);
          insist(
            obs !== undefined,
            "web2_restore_successor_custody_missing",
            409,
          );
          insist(
            obs.id !== null &&
              row.actual !== null &&
              String(row.actual.Id) === obs.id,
            "web2_restore_successor_custody_changed",
            409,
          );
        }
      }
      const swapEvidence = await inspectRestoreSwapEvidence({
        databaseRoot: priorPolicy.graph.stateRoots.database!,
        restoreId: restoreJournal.restoreId,
        manifest: verifiedBackup.manifest,
      });
      insist(
        swapEvidence.state === "not_started",
        "web2_restore_swap_state_ambiguous",
        409,
      );
      needsPreSwapReobserve = true;
      void custodyErr;
      await checkLive();
      await ensureRestoreStopFenceHeld();
      if (allowAbsentExit) {
        await inspectQueue();
      }
      const stageDir = join(
        dirname(priorPolicy.graph.stateRoots.database!),
        `.restore-db-stage-${restoreJournal.restoreId}`,
      );
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      const nextReobserveCount = (restoreJournal.reobserveCount ?? 0) + 1;
      const nextBoundIds: Record<string, string | null> = allowAbsentExit
        ? Object.fromEntries(succStates.map((row) => [row.spec.key, null]))
        : boundIds;
      await lease.record(
        allowAbsentExit
          ? "web2-restore-absent-pre-swap-successor-acknowledged"
          : "web2-restore-pre-swap-custody-reobserve",
        {
          restoreId: restoreJournal.restoreId,
          fromPhase: restoreJournal.phase,
          reobserveCount: nextReobserveCount,
          priorBoundIds: boundIds,
          swapEvidence,
        },
      );
      await advanceRestore("stopping_successor", {
        boundSuccessorIds: nextBoundIds,
        reobserveCount: nextReobserveCount,
        preservedSuccessorDir: undefined,
        preservedSuccessorManifestSha256: undefined,
      });
    }
    void needsPreSwapReobserve;
  }

  // Phase 1: enter persistent stop fence, stop any running successor (or prior)
  // container, accept crashed/OOM stopped successors (!Running, !Restarting, Pid=0),
  // and bind exact observed successor identity/lifetime into the restore journal.
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.preserving_successor) {
    await checkLive();
    let priorBoundIds: Record<string, string | null> | undefined =
      restoreJournal.boundSuccessorIds ??
      (Array.isArray(restoreJournal.observedSuccessors)
        ? Object.fromEntries(
            restoreJournal.observedSuccessors.map((o) => [o.key, o.id]),
          )
        : undefined);
    if (restoreJournal.phase !== "stopping_successor") {
      await advanceRestore("stopping_successor");
    }
    await ensureRestoreStopFenceHeld();
    let observedSuccessors: ObservedRestoreSuccessor[] = [];
    if (successorPolicy) {
      const succController = await createLocalController(
        withDockerBinary(successorPolicy.target, dockerSha256),
        lease,
      );
      try {
        if (priorBoundIds !== undefined) {
          const liveStates = await succController.inspectRollbackSafety(
            signal ?? AbortSignal.timeout(45_000),
          );
          const allAbsentLive = liveStates.every((row) => row.actual === null);
          const hadPresentPrior = Object.values(priorBoundIds).some(
            (id) => id !== null,
          );
          if (
            inputs.allowAbsentPreSwapSuccessor === true &&
            allAbsentLive &&
            hadPresentPrior
          ) {
            const swapEvidence = await inspectRestoreSwapEvidence({
              databaseRoot: priorPolicy.graph.stateRoots.database!,
              restoreId: restoreJournal.restoreId,
              manifest: verifiedBackup.manifest,
            });
            insist(
              swapEvidence.state === "not_started",
              "web2_restore_swap_state_ambiguous",
              409,
            );
            await inspectQueue();
            const nextBoundIds = Object.fromEntries(
              liveStates.map((row) => [row.spec.key, null]),
            );
            const nextReobserveCount = (restoreJournal.reobserveCount ?? 0) + 1;
            await lease.record(
              "web2-restore-absent-pre-swap-successor-acknowledged",
              {
                restoreId: restoreJournal.restoreId,
                fromPhase: restoreJournal.phase,
                reobserveCount: nextReobserveCount,
                priorBoundIds,
                swapEvidence,
              },
            );
            priorBoundIds = nextBoundIds;
            await advanceRestore("stopping_successor", {
              boundSuccessorIds: nextBoundIds,
              reobserveCount: nextReobserveCount,
              preservedSuccessorDir: undefined,
              preservedSuccessorManifestSha256: undefined,
            });
          } else {
            assertBoundSuccessorIdsMatch(
              priorBoundIds,
              liveStates.map((row) => ({
                key: row.spec.key,
                id: row.actual !== null ? String(row.actual.Id) : null,
              })),
            );
          }
        }
        const stopResult = await succController.stopForRestore(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * 2),
          checkLive,
        );
        observedSuccessors = stopResult.observed;
        if (priorBoundIds !== undefined) {
          assertBoundSuccessorIdsMatch(
            priorBoundIds,
            observedSuccessors.map((obs) => ({
              key: obs.key,
              id: obs.id,
            })),
          );
        }
      } finally {
        await succController.dispose();
      }
    }
    {
      const priorController = await createLocalController(
        priorPolicy.target,
        lease,
      );
      try {
        await priorController.stopForRestore(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * 2),
          checkLive,
        );
      } finally {
        await priorController.dispose();
      }
    }
    await assertRestoreWriters("before_swap", observedSuccessors);
    const queueBeforePreserve = await inspectQueue();
    const boundSuccessorIds: Record<string, string | null> =
      priorBoundIds ??
      Object.fromEntries(observedSuccessors.map((obs) => [obs.key, obs.id]));
    await advanceRestore("preserving_successor", {
      observedSuccessors,
      boundSuccessorIds,
      queueState: {
        sqliteFilesChecked: queueBeforePreserve.sqliteFilesChecked,
        pendingMessages: queueBeforePreserve.pendingMessages,
        deadMessages: queueBeforePreserve.deadMessages,
        pendingAlarms: queueBeforePreserve.pendingAlarms,
      },
    });
  }

  // Phase 2: preserve successor database, control files, upgrade receipts, and
  // object-storage diff BEFORE replacing stateRoots.database.
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.swapping_database) {
    await checkLive();
    await ensureRestoreStopFenceHeld();
    await assertRestoreWriters("before_swap", restoreJournal.observedSuccessors);
    await inspectQueue();
    const controlFilesToSnapshot: Array<{ label: string; path: string }> = [
      { label: "host-admission", path: priorPolicy.currentAdmissionFile },
      { label: "web2-launch", path: launchPath },
      {
        label: "web2-bound-runtime",
        path: join(planDirectory, "web2-bound-runtime.json"),
      },
      { label: "web2-upgrade", path: upgradePath },
      { label: "web2-upgrade-completed", path: upgradeCompletedPath },
      { label: "web2-upgrade-journal", path: upgradeJournalPath },
      { label: "web2-initialize-receipt", path: initReceiptPath },
    ];
    for (const ctrl of verifiedBackup.manifest.preservedControlFiles) {
      if (
        ctrl.key === "ingressCaddyfile" ||
        ctrl.key === "serviceBackend" ||
        ctrl.key === "serviceRuntimeProfile" ||
        ctrl.key === "serviceLocalInstallation"
      ) {
        controlFilesToSnapshot.push({
          label: ctrl.key,
          path: ctrl.originalPath,
        });
      }
    }
    const freshObjectDiff =
      (restoreJournal.reobserveCount ?? 0) > 0
        ? (
            await verifyPreMigrationBackupArchive({
              manifestPath: backupManifestPath,
              expectedManifestSha256: expectedBackupManifestSha256,
              installationId: lease.installationId,
              durableScope: priorPolicy.graph.durableScope,
              originalDigest,
              priorPolicyDigest,
              objectsRoot: priorPolicy.graph.stateRoots.objects!,
              trialVerifyRoot: join(
                priorPolicy.target.maintenanceDirectory,
                "backups",
              ),
            })
          ).objectDiff
        : verifiedBackup.objectDiff;
    const snapshotSubdir =
      (restoreJournal.reobserveCount ?? 0) > 0
        ? `${restoreJournal.restoreId}-reobserve-${restoreJournal.reobserveCount}`
        : restoreJournal.restoreId;
    const preserved = await preserveSuccessorStateForRestore({
      preservedRoot: join(
        priorPolicy.target.maintenanceDirectory,
        "restore-preserved",
      ),
      restoreId: restoreJournal.restoreId,
      snapshotSubdir,
      installationId: lease.installationId,
      backupManifestSha256: expectedBackupManifestSha256,
      databaseRoot: priorPolicy.graph.stateRoots.database!,
      controlFilesToSnapshot,
      objectDiff: freshObjectDiff,
    });
    await advanceRestore("swapping_database", {
      preservedSuccessorDir: preserved.preservedDir,
      preservedSuccessorManifestSha256: preserved.manifestSha256,
      preUpgradeObjectsVerified: freshObjectDiff.preUpgradeObjectsVerified,
      postUpgradeAddedObjects: freshObjectDiff.postUpgradeAddedObjects,
    });
  }

  // Phase 3: revalidate stop fence, state-root writers, observed successor custody,
  // and queue state, then atomically swap stateRoots.database from verified backup.
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.removing_successor) {
    await checkLive();
    await ensureRestoreStopFenceHeld();
    await assertRestoreWriters("before_swap", restoreJournal.observedSuccessors);
    await inspectQueue();
    await swapDatabaseDirectoryAtomically({
      backupDir: verifiedBackup.backupDir,
      manifest: verifiedBackup.manifest,
      databaseRoot: priorPolicy.graph.stateRoots.database!,
      restoreId: restoreJournal.restoreId,
      injectCrashAfterMoveOld: inputs.injectCrashDuringDatabaseSwap,
    });
    await advanceRestore("removing_successor");
  }

  // Phase 4: remove stopped/crashed successor container and always reconcile
  // its controller resource record idempotently (even if Docker rm completed
  // before a prior crash or lost reply).
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.restoring_control_files) {
    await checkLive();
    await ensureRestoreStopFenceHeld();
    await assertRestoreWriters("before_remove", restoreJournal.observedSuccessors);
    if (successorPolicy) {
      const succController = await createLocalController(
        withDockerBinary(successorPolicy.target, dockerSha256),
        lease,
      );
      try {
        await succController.retireStoppedForRestore(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
          checkLive,
        );
      } finally {
        await succController.dispose();
      }
    }
    await advanceRestore("restoring_control_files");
  }

  // Phase 5: restore actual preserved predecessor host & service boot control
  // files bottom-up while RETAINING recovery/upgrade records until readback passes!
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.starting_predecessor) {
    await checkLive();
    await ensureRestoreStopFenceHeld();
    await assertRestoreWriters("before_start");
    const restoreOrder: Array<PreservedControlFileRecord["key"]> = [
      "hostAdmission",
      "web2Launch",
      "web2BoundRuntime",
      "ingressCaddyfile",
      "serviceBackend",
      "serviceRuntimeProfile",
      "serviceLocalInstallation",
    ];
    const byKey = new Map(
      verifiedBackup.manifest.preservedControlFiles.map((c) => [c.key, c]),
    );
    for (const key of restoreOrder) {
      const ctrl = byKey.get(key);
      if (!ctrl) continue;
      const src = join(verifiedBackup.backupDir, ctrl.backupRelPath);
      const rawBytes = await readFile(src);
      insist(
        rawBytes.byteLength === ctrl.size && hash(rawBytes) === ctrl.sha256,
        "web2_restore_backup_control_file_corrupt",
        409,
      );
      await privateDirectory(dirname(ctrl.originalPath));
      const tmp = ctrl.originalPath + ".tmp-" + randomBytes(8).toString("hex");
      const fh = await open(tmp, "wx", 0o600);
      try {
        try {
          await fh.writeFile(rawBytes);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await rename(tmp, ctrl.originalPath);
        await syncDirectory(dirname(ctrl.originalPath));
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      const verifyBack = await readFile(ctrl.originalPath);
      assert.equal(
        hash(verifyBack),
        ctrl.sha256,
        "web2_restore_control_file_verify_failed",
      );
    }
    if (saved) {
      await writeAtomicPrivateJson(upgradePath, saved.upgrade);
      await writeAtomicPrivateJson(upgradeCompletedPath, saved.receipt);
    }
    await advanceRestore("starting_predecessor");
  }

  requireCollectorLaunch(priorPolicy, await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath, 16 * 1024 ** 2,
  ), originalPlan, saved?.upgrade, inputs.trust);

  // Phase 6: revalidate writer exclusion, queue safety, and restored control
  // files, then release maintenance guard and recreate/start the predecessor container.
  if (RESTORE_PHASE_ORDER[restoreJournal.phase] < RESTORE_PHASE_ORDER.verifying_predecessor) {
    await checkLive();
    await assertRestoreWriters("before_start");
    const queueBeforeStart = await inspectQueue();
    if (saved) {
      insist(nativeDigest(await readPrivateJSON<Web2NativeUpgrade>(upgradePath)) === saved.receipt.upgradeDigest &&
        canonicalDigest(await readPrivateJSON<CompletedWeb2UpgradeReceipt>(upgradeCompletedPath)) ===
          canonicalDigest(saved.receipt), "web2_restore_control_file_verify_failed", 409);
    }
    for (const ctrl of verifiedBackup.manifest.preservedControlFiles) {
      const onDisk = await readFile(ctrl.originalPath);
      insist(
        onDisk.byteLength === ctrl.size && hash(onDisk) === ctrl.sha256,
        "web2_restore_control_file_verify_failed",
        409,
      );
    }
    await releaseMaintenanceGuard(
      priorPolicy.target.maintenanceDirectory,
      signal ?? AbortSignal.timeout(15_000),
    );
    const priorController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      // Creates what is missing. Also saves the record of a container that an
      // earlier run created just before it was cut.
      await priorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
        { allowStopped: true },
      );
      await priorController.start(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
      const after = await priorController.inspect(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        after.resources.every((r) => r.actual?.State.Running === true),
        "web2_restore_predecessor_not_running",
      );
    } finally {
      await priorController.dispose();
    }
    await advanceRestore("verifying_predecessor", {
      queueState: {
        sqliteFilesChecked: queueBeforeStart.sqliteFilesChecked,
        pendingMessages: queueBeforeStart.pendingMessages,
        deadMessages: queueBeforeStart.deadMessages,
        pendingAlarms: queueBeforeStart.pendingAlarms,
      },
    });
  } else {
    // An earlier run started the predecessor and was cut before it could finish.
    const priorController = await createLocalController(priorPolicy.target, lease);
    try {
      await runningStartedContainers(
        priorController,
        () => danceRenderer.require(inputs.priorPolicy, inputs.trust),
        checkLive,
        signal,
        "web2_restore_predecessor_not_running",
      );
    } finally {
      await priorController.dispose();
    }
  }

  // Phase 7: verify the restored predecessor serves the original session,
  // profile, published song, proof, and byte-matched audio ranges BEFORE
  // deleting any upgrade or restore recovery records!
  await verifyRestoredPredecessorReadback({
    ingress: priorIngress,
    expectedOrigin: priorPolicy.origin,
    expectedCommunityId: originalPlan.draft.enrollment.communityId,
    expectedMirrors: priorMirrors,
    predecessorBaseline: baseline,
    sessionCookieFile: inputs.readback?.sessionCookieFile,
    expectedSessionAuthorId: inputs.readback?.expectedSessionAuthorId,
    expectedProfileDisplayName: inputs.readback?.expectedProfileDisplayName,
    timeoutMs: inputs.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
    checkLive,
  });

  if (saved) {
    await verifyRecreatedPredecessor(saved, priorPolicy, baseline, checkLive);
    if (recovery) {
      const controller = await createLocalController(priorPolicy.target, lease);
      try {
        const state = await controller.inspect(signal ?? AbortSignal.timeout(45_000));
        await recovery.finish(
          extractRunningContainerInstances(state.resources, "web2_restore_predecessor_not_running"),
          async (pin) => {
            restoreJournal = { ...restoreJournal!, recoveryPin: pin };
            await writeAtomicPrivateJson(restoreJournalPath, restoreJournal);
          },
          checkLive,
        );
      } finally {
        await controller.dispose();
      }
    }
  }

  // Its journal or its receipt stays until the end.
  const undonePin = (upgradeCompleted ?? upgradeJournal)?.activationPin;
  if (!saved && undonePin) {
    const controller = await createLocalController(priorPolicy.target, lease);
    try {
      const state = await controller.inspect(signal ?? AbortSignal.timeout(45_000));
      await reattestFirstGeneration({
        forwardPin: undonePin, resumePin: restoreJournal.recoveryPin,
        policy: inputs.priorPolicy, trust: inputs.trust, originalPlan,
        running: extractRunningContainerInstances(state.resources, "web2_restore_predecessor_not_running"),
        persist: async (pin) => {
          restoreJournal = { ...restoreJournal!, recoveryPin: pin };
          await writeAtomicPrivateJson(restoreJournalPath, restoreJournal);
        },
      });
    } finally {
      await controller.dispose();
    }
  }

  // Phase 8: persist durable restore receipt FIRST, then delete upgrade and
  // restore recovery records ONLY AFTER readback is verified!
  const preservedSuccessorDir = restoreJournal.preservedSuccessorDir!;
  const preservedSuccessorManifestSha256 =
    restoreJournal.preservedSuccessorManifestSha256!;
  const preUpgradeObjectsVerified =
    restoreJournal.preUpgradeObjectsVerified ??
    verifiedBackup.objectDiff.preUpgradeObjectsVerified;
  const postUpgradeAddedObjects =
    restoreJournal.postUpgradeAddedObjects ??
    verifiedBackup.objectDiff.postUpgradeAddedObjects;

  const finalQueueState = restoreJournal.queueState ?? {
    sqliteFilesChecked: 0,
    pendingMessages: 0,
    deadMessages: 0,
    pendingAlarms: 0,
  };
  const restoredLaunchDigest = canonicalDigest(
    await readPrivateJSON<Web2LaunchConfiguration>(launchPath, 16 * 1024 ** 2),
  );
  const completedUpgradeDigest =
    verifiedBackup.manifest.upgradeDigest ??
    restoreJournal.upgradeDigest ??
    upgradeJournal?.upgradeDigest ??
    upgradeCompleted?.upgradeDigest;
  const restoredReceiptDigest = predecessorDigest
    ? canonicalDigest(
        await readPrivateJSON<CompletedWeb2UpgradeReceipt>(upgradeCompletedPath),
      )
    : undefined;

  // Authenticate the failed signed Web2NativeUpgrade from the preserved successor snapshot
  // so every consumer independently authenticates the failed operation under trust.
  let failedUpgrade: Web2NativeUpgrade | undefined;
  const preservedManifestPath = join(preservedSuccessorDir, "web2-preserved-successor.json");
  const preservedManifestBytes = await optionalPrivateBytes(
    preservedManifestPath,
    Number.POSITIVE_INFINITY,
  );
  if (preservedManifestBytes !== null) {
    insist(
      hash(preservedManifestBytes) === preservedSuccessorManifestSha256,
      "web2_restore_completed_conflict",
      409,
    );
    const preservedManifest = JSON.parse(
      preservedManifestBytes.toString("utf8"),
    ) as PreservedSuccessorManifest;
    const upgradeCtrl = preservedManifest.controlFiles.find((c) => c.label === "web2-upgrade");
    if (upgradeCtrl) {
      const preservedUpgradeBytes = await readPrivateBytes(
        join(preservedSuccessorDir, upgradeCtrl.backupRelPath),
        16 * 1024 ** 2,
      );
      insist(
        preservedUpgradeBytes.byteLength === upgradeCtrl.size &&
          hash(preservedUpgradeBytes) === upgradeCtrl.sha256,
        "web2_restore_completed_conflict",
        409,
      );
      const parsedFailed = JSON.parse(
        preservedUpgradeBytes.toString("utf8"),
      ) as Web2NativeUpgrade;
      if (saved && nativeDigest(parsedFailed) === saved.receipt.upgradeDigest) {
        // Stage 4 never wrote the failed upgrade. Its preserved journal must prove
        // that. The receipt then names no failed upgrade, which the check below
        // still refuses for active discussion and for an unopened restore.
        const journalCtrl = preservedManifest.controlFiles.find(
          (c) => c.label === "web2-upgrade-journal",
        );
        insist(journalCtrl !== undefined, "web2_restore_completed_conflict", 409);
        const preservedJournalBytes = await readPrivateBytes(
          join(preservedSuccessorDir, journalCtrl.backupRelPath),
          16 * 1024 ** 2,
        );
        insist(
          preservedJournalBytes.byteLength === journalCtrl.size &&
            hash(preservedJournalBytes) === journalCtrl.sha256,
          "web2_restore_completed_conflict",
          409,
        );
        const preservedJournal = JSON.parse(
          preservedJournalBytes.toString("utf8"),
        ) as Web2UpgradeJournal;
        insist(
          preservedJournal.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
            upgradeNotCommitted(preservedJournal) &&
            preservedJournal.installationId === lease.installationId &&
            preservedJournal.durableScope === priorPolicy.graph.durableScope &&
            preservedJournal.previousGeneration === priorPolicy.generation &&
            preservedJournal.targetGeneration === verifiedBackup.manifest.targetGeneration &&
            preservedJournal.priorPolicyDigest === priorPolicyDigest &&
            preservedJournal.successorPolicyDigest ===
              verifiedBackup.manifest.successorPolicyDigest &&
            preservedJournal.predecessorDigest === predecessorDigest &&
            preservedJournal.upgradeDigest === completedUpgradeDigest &&
            preservedJournal.backupManifestPath === backupManifestPath &&
            preservedJournal.backupManifestSha256 === expectedBackupManifestSha256,
          "web2_restore_completed_conflict",
          409,
        );
      } else {
        const verifiedFailed = await web2NativeUpgrade(
          nativeCanonical(parsedFailed),
          nativeCanonical(effectiveOriginalNative),
        );
        insist(
          verifiedFailed.originalDigest === originalDigest &&
            (completedUpgradeDigest === undefined ||
              verifiedFailed.upgradeDigest === completedUpgradeDigest) &&
            verifiedFailed.upgrade.previousGeneration === priorPolicy.generation &&
            verifiedFailed.upgrade.record.body.generation === verifiedBackup.manifest.targetGeneration,
          "web2_restore_completed_conflict",
          409,
        );
        failedUpgrade = verifiedFailed.upgrade;
      }
    }
  }
  if (activeDiscussion || restoreJournal.successorNeverOpened === true) {
    insist(
      failedUpgrade !== undefined &&
        completedUpgradeDigest !== undefined &&
        nativeDigest(failedUpgrade) === completedUpgradeDigest,
      "web2_restore_completed_conflict",
      409,
    );
  }

  let restoreReceipt: Web2RestoreCompletedReceipt;
  if (
    existingRestoreCompleted &&
    existingRestoreCompleted.restoreId === restoreJournal.restoreId
  ) {
    // Crash recovery after receipt publication and before journal cleanup:
    // verify exact match and preserve one durable completion identity without rewriting restoredAt.
    insist(
      existingRestoreCompleted.schema === "pirate.web2-pre-migration-restore-completed/1" &&
        existingRestoreCompleted.installationId === lease.installationId &&
        existingRestoreCompleted.durableScope === priorPolicy.graph.durableScope &&
        existingRestoreCompleted.originalDigest === originalDigest &&
        existingRestoreCompleted.restoredGeneration === priorPolicy.generation &&
        existingRestoreCompleted.priorPolicyDigest === priorPolicyDigest &&
        existingRestoreCompleted.backupManifestPath === backupManifestPath &&
        existingRestoreCompleted.backupManifestSha256 === expectedBackupManifestSha256 &&
        existingRestoreCompleted.preservedSuccessorDir === preservedSuccessorDir &&
        existingRestoreCompleted.preservedSuccessorManifestSha256 ===
          preservedSuccessorManifestSha256 &&
        existingRestoreCompleted.preUpgradeObjectsVerified === preUpgradeObjectsVerified &&
        canonicalDigest(existingRestoreCompleted.postUpgradeAddedObjects) ===
          canonicalDigest(postUpgradeAddedObjects) &&
        existingRestoreCompleted.postUpgradeObjectsRetainedOnDisk === true &&
        canonicalDigest(existingRestoreCompleted.queueState) === canonicalDigest(finalQueueState) &&
        existingRestoreCompleted.predecessorDigest === predecessorDigest &&
        existingRestoreCompleted.restoredReceiptDigest === restoredReceiptDigest &&
        existingRestoreCompleted.upgradeDigest === completedUpgradeDigest &&
        existingRestoreCompleted.targetGeneration === verifiedBackup.manifest.targetGeneration &&
        existingRestoreCompleted.successorPolicyDigest ===
          verifiedBackup.manifest.successorPolicyDigest &&
        existingRestoreCompleted.successorNeverOpened ===
          (restoreJournal.successorNeverOpened === true ? true : undefined) &&
        existingRestoreCompleted.restoredLaunchDigest === restoredLaunchDigest &&
        (failedUpgrade === undefined
          ? existingRestoreCompleted.failedUpgrade === undefined
          : existingRestoreCompleted.failedUpgrade !== undefined &&
            nativeDigest(existingRestoreCompleted.failedUpgrade) === nativeDigest(failedUpgrade)),
      "web2_restore_completed_conflict",
      409,
    );
    restoreReceipt = existingRestoreCompleted;
  } else {
    restoreReceipt = {
      schema: "pirate.web2-pre-migration-restore-completed/1",
      restoredAt: new Date(now()).toISOString(),
      ...(predecessorDigest ? {
        predecessorDigest,
        restoredReceiptDigest,
      } : {}),
      ...(completedUpgradeDigest ? { upgradeDigest: completedUpgradeDigest } : {}),
      targetGeneration: verifiedBackup.manifest.targetGeneration,
      successorPolicyDigest: verifiedBackup.manifest.successorPolicyDigest,
      ...(restoreJournal.successorNeverOpened === true ? { successorNeverOpened: true as const } : {}),
      restoredLaunchDigest,
      ...(failedUpgrade ? { failedUpgrade } : {}),
      restoreId: restoreJournal.restoreId,
      installationId: lease.installationId,
      durableScope: priorPolicy.graph.durableScope,
      originalDigest,
      restoredGeneration: priorPolicy.generation,
      priorPolicyDigest,
      backupManifestPath,
      backupManifestSha256: expectedBackupManifestSha256,
      preservedSuccessorDir,
      preservedSuccessorManifestSha256,
      preUpgradeObjectsVerified,
      postUpgradeAddedObjects,
      postUpgradeObjectsRetainedOnDisk: true,
      queueState: finalQueueState,
      rewoundDatabaseNote:
        "Active SQLite database was rewound to the verified pre-migration backup; post-upgrade database writes (including post-upgrade Dance submissions) are preserved in preservedSuccessorDir, inert dead letters in stateRoots.jobs are preserved without redelivery, and post-upgrade object-storage files remain intact on disk as unreferenced post-upgrade artifacts.",
    };
    await archiveRestoreCompletedReceipt(restoreBackupsRoot, restoreCompletedPath);
    await writeAtomicPrivateJson(restoreCompletedPath, restoreReceipt);
  }
  const publishedReceiptBytes = await readPrivateBytes(
    restoreCompletedPath,
    Number.POSITIVE_INFINITY,
  );
  if (completedUpgradeDigest !== undefined) {
    await writeRestorePin(restoreBackupsRoot, {
      schema: "pirate.web2-restore-pin/1",
      installationId: lease.installationId,
      durableScope: priorPolicy.graph.durableScope,
      originalDigest,
      state: "active",
      restoreId: restoreReceipt.restoreId,
      restoredGeneration: restoreReceipt.restoredGeneration,
      targetGeneration: verifiedBackup.manifest.targetGeneration,
      upgradeDigest: completedUpgradeDigest,
      backupManifestPath,
      backupManifestSha256: expectedBackupManifestSha256,
      preservedSuccessorDir,
      preservedSuccessorManifestSha256,
      restoredLaunchDigest,
      receiptSha256: hash(publishedReceiptBytes),
      ...(predecessorDigest !== undefined ? { predecessorDigest } : {}),
      ...(restoredReceiptDigest !== undefined ? { restoredReceiptDigest } : {}),
      ...(restoreReceipt.successorNeverOpened === true ? { successorNeverOpened: true as const } : {}),
    });
  }
  if (restoreJournal.phase !== "completed") {
    await advanceRestore("completed");
  }
  await cleanupStagingFiles(planDirectory, [
    ...(saved ? [] : [upgradeCompletedPath, upgradePath]),
    upgradeJournalPath,
    join(planDirectory, "web2-upgrade-staged.json"),
    join(planDirectory, "web2-upgrade-bound-runtime.json"),
    join(planDirectory, "web2-upgrade-admission.json"),
    join(planDirectory, "web2-upgrade-prior-admission.json"),
    join(planDirectory, "web2-upgrade-prior-launch.json"),
    join(planDirectory, "web2-upgrade-prior-ingress.caddyfile"),
    restoreJournalPath,
  ]);
  if (!saved) {
    await rm(initReceiptPath, { force: true }).catch(() => {});
    await syncDirectory(dirname(initReceiptPath));
  }
  if (activeDiscussion && baseline.samplePost !== undefined) {
    await verifyRestoredDiscussionReadback({
      ingress: priorIngress,
      expectedOrigin: priorPolicy.origin,
      samplePostId: baseline.samplePost.postId,
      timeoutMs: inputs.readback?.timeoutMs ?? READBACK_TIMEOUT_MS,
      checkLive,
    });
  }

  const outcome: Web2RestoreOutcome = {
    restored: true,
    idempotentReplay: false,
    restoreId: restoreReceipt.restoreId,
    installationId: lease.installationId,
    restoredGeneration: restoreReceipt.restoredGeneration,
    backupManifestPath: restoreReceipt.backupManifestPath,
    backupManifestSha256: restoreReceipt.backupManifestSha256,
    preservedSuccessorDir: restoreReceipt.preservedSuccessorDir,
    preservedSuccessorManifestSha256:
      restoreReceipt.preservedSuccessorManifestSha256,
    preUpgradeObjectsVerified: restoreReceipt.preUpgradeObjectsVerified,
    postUpgradeAddedObjectsCount:
      restoreReceipt.postUpgradeAddedObjects.length,
    queueState: restoreReceipt.queueState,
  };
  await lease.record("web2-restore-completed", outcome);
  return outcome;
}

export interface Web2AbortPreSwapRestoreOutcome {
  aborted: true;
  restoreId: string;
  installationId: string;
  fromPhase: Web2RestorePhase;
  restartedGeneration: number;
  queueState: {
    sqliteFilesChecked: number;
    pendingMessages: number;
    deadMessages: number;
    pendingAlarms: number;
  };
}

/** Evidence-bound recovery for an interrupted pre-swap restore (for example,
 * when a pending queue message or alarm arrived between pre-stop preflight and
 * successor stop, leaving web2-restore-journal.json on disk with both
 * generations stopped). Refuses unconditionally unless durable on-disk swap
 * evidence proves swapEvidence.state === "not_started" and host control files
 * remain at the successor generation. Preserves all queue payloads untouched,
 * releases the maintenance guard, restarts the authenticated successor (never
 * generation 1) so PersistentQueue can drain or dead-letter safely, and clears
 * web2-restore-journal.json only after the successor is confirmed running. */
export async function abortPreSwapWeb2Restore(
  inputs: {
    lease: OperationLease;
    trust: TrustAnchor;
    priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
    now: () => number;
    openDanceRenderer?: OpenWeb2UpgradeDanceRenderer;
  },
  signal?: AbortSignal,
): Promise<Web2AbortPreSwapRestoreOutcome> {
  return withDanceRenderer(inputs.openDanceRenderer, (renderer) =>
    runPreSwapWeb2RestoreAbort(inputs, renderer, signal),
  );
}

async function runPreSwapWeb2RestoreAbort(
  inputs: Parameters<typeof abortPreSwapWeb2Restore>[0],
  danceRenderer: Web2UpgradeDanceRendererCustody,
  signal?: AbortSignal,
): Promise<Web2AbortPreSwapRestoreOutcome> {
  const { lease, now } = inputs;
  await lease.assertHeld();
  const checkLive = async () => {
    assert(!signal?.aborted, "web2_restore_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_restore_clock_invalid");
  };

  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  insist(
    inputs.successorPolicy !== undefined,
    "web2_restore_successor_policy_required",
    409,
  );
  const successorPolicy = verifyRecord(inputs.successorPolicy, inputs.trust);
  insist(
    priorPolicy.installationId === lease.installationId &&
      successorPolicy.installationId === lease.installationId &&
      successorPolicy.graph.durableScope === priorPolicy.graph.durableScope &&
      successorPolicy.bindingDirectory === priorPolicy.bindingDirectory &&
      successorPolicy.generation > priorPolicy.generation,
    "web2_restore_successor_policy_mismatch",
    409,
  );
  requireDockerBinaryContinuity(priorPolicy, successorPolicy);
  // An abort ends at the successor, so it needs the successor's Docker client.
  const dockerSha256 = successorPolicy.target.dockerSha256;
  if (policyDockerBinary(successorPolicy)) {
    await requireInstalledDockerBinary(
      successorPolicy.target, dockerSha256, "web2_restore_abort_successor_docker_binary_required",
    );
  }

  const planDirectory = priorPolicy.bindingDirectory;
  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const restoreJournalPath = join(planDirectory, "web2-restore-journal.json");

  const restoreJournal =
    await optionalWeb2RestoreRecord<Web2RestoreJournal>(restoreJournalPath);
  insist(restoreJournal !== null, "web2_restore_journal_missing", 409);

  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, inputs.trust);
  const originalNative =
    await readPrivateJSON<Web2NativeOriginal>(originalNativePath);
  const originalDigest = nativeDigest(originalNative);
  const priorPolicyDigest = canonicalDigest(inputs.priorPolicy);

  insist(
    restoreJournal.schema === "pirate.web2-pre-migration-restore-journal/1" &&
      restoreJournal.installationId === lease.installationId &&
      restoreJournal.durableScope === priorPolicy.graph.durableScope &&
      restoreJournal.originalDigest === originalDigest &&
      restoreJournal.restoredGeneration === priorPolicy.generation &&
      restoreJournal.priorPolicyDigest === priorPolicyDigest &&
      Object.hasOwn(RESTORE_PHASE_ORDER, restoreJournal.phase),
    "web2_restore_journal_conflict",
    409,
  );
  insist(
    RESTORE_PHASE_ORDER[restoreJournal.phase] <=
      RESTORE_PHASE_ORDER.swapping_database,
    "web2_restore_abort_past_swap_boundary",
    409,
  );

  const manifestBytes = await backupManifestBytes(
    restoreJournal.backupManifestPath,
  );
  insist(
    manifestBytes && hash(manifestBytes) === restoreJournal.backupManifestSha256,
    "web2_restore_backup_manifest_mismatch",
    409,
  );
  const manifest = JSON.parse(
    manifestBytes.toString("utf8"),
  ) as Web2PreMigrationBackupManifest;
  insist(
    manifest.schema === "pirate.web2-pre-migration-backup/1" &&
      manifest.installationId === lease.installationId &&
      manifest.durableScope === priorPolicy.graph.durableScope &&
      manifest.originalDigest === originalDigest &&
      manifest.priorPolicyDigest === priorPolicyDigest &&
      manifest.previousGeneration === priorPolicy.generation &&
      manifest.successorPolicyDigest === canonicalDigest(inputs.successorPolicy) &&
      manifest.targetGeneration === successorPolicy.generation,
    "web2_restore_successor_policy_mismatch",
    409,
  );

  const currentUpgrade = priorPolicy.generation !== originalPlan.generation || successorPolicy.ingress?.tls?.kind === "hns-primary"
    ? await readPrivateJSON<Web2NativeUpgrade>(join(planDirectory, "web2-upgrade.json")) : undefined;
  if (priorPolicy.generation !== originalPlan.generation) {
    const { predecessorDigest, upgradeDigest } = restoreJournal;
    insist(predecessorDigest && restoreJournal.targetGeneration === manifest.targetGeneration &&
      restoreJournal.successorPolicyDigest === manifest.successorPolicyDigest,
      "web2_restore_journal_conflict", 409);
    verifyHopArchive(manifest, predecessorDigest, upgradeDigest);
    const saved = await readPredecessor(planDirectory, predecessorDigest);
    const slot = currentUpgrade;
    insist(slot, "web2_restore_backup_binding_mismatch", 409);
    const current = await web2NativeUpgrade(nativeCanonical(slot), nativeCanonical(originalNative));
    insist(current.upgradeDigest === upgradeDigest &&
      current.originalDigest === originalDigest &&
      slot.previousGeneration === priorPolicy.generation &&
      slot.previousUpgradeDigest === saved.receipt.upgradeDigest &&
      slot.previousPlanDigest === nativeDigest(saved.upgrade.record.body) &&
      slot.record.body.generation === successorPolicy.generation &&
      slot.releaseSha256 === manifest.targetReleaseSha256 &&
      slot.record.body.releaseArtifactDigest === successorPolicy.bootstrapArtifactDigest &&
      canonicalDigest(originalNative.trust) === canonicalDigest(inputs.trust) &&
      canonicalDigest(originalNative.record) === canonicalDigest(signedOriginalPlan),
      "web2_restore_backup_binding_mismatch", 409);
  }

  // Never trust the journal phase label alone: prove from durable on-disk DB
  // evidence that zero database swap mutation occurred.
  const swapEvidence = await inspectRestoreSwapEvidence({
    databaseRoot: priorPolicy.graph.stateRoots.database!,
    restoreId: restoreJournal.restoreId,
    manifest,
  });
  insist(
    swapEvidence.state === "not_started",
    "web2_restore_abort_past_swap_boundary",
    409,
  );

  // Confirm host control files are still at the successor generation.
  const currentLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath,
    16 * 1024 ** 2,
  );
  const currentRelease = verifyRecord(currentLaunch.release, inputs.trust);
  requireCollectorLaunch(successorPolicy, currentLaunch, undefined, currentUpgrade, inputs.trust, currentRelease);
  const currentAdmission = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2HostAdmission>>(
      successorPolicy.currentAdmissionFile,
      16 * 1024 ** 2,
    ),
    inputs.trust,
  );
  insist(
    currentLaunch.minimumGeneration === successorPolicy.generation &&
      currentAdmission.generation === successorPolicy.generation &&
      currentAdmission.installationId === lease.installationId,
    "web2_restore_abort_past_swap_boundary",
    409,
  );

  // Inspect queue counts strictly read-only without mutating or exposing payloads.
  const queueSummary = await readQueueStateSummary(
    priorPolicy.graph.stateRoots.jobs!,
  );

  // Confirm no unregistered writer or running prior container holds state roots.
  const allowedContainerNames = new Set([
    ...priorPolicy.target.containers.map((c) => "/" + c.name),
    ...successorPolicy.target.containers.map((c) => "/" + c.name),
  ]);
  const isStoppedWithPidGone = (actual: any): boolean =>
    actual === null ||
    (actual.State?.Running !== true &&
      actual.State?.Restarting !== true &&
      actual.State?.Paused !== true &&
      Number(actual.State?.Pid ?? 0) === 0);
  const priorController = await createLocalController(
    withDockerBinary(priorPolicy.target, dockerSha256),
    lease,
  );
  try {
    const writers = await priorController.inspectStateRootWriters(
      signal ?? AbortSignal.timeout(45_000),
    );
    for (const writer of writers) {
      insist(
        allowedContainerNames.has(writer.name),
        "unregistered_state_writer",
        409,
      );
    }
    const priorStates = await priorController.inspectRollbackSafety(
      signal ?? AbortSignal.timeout(45_000),
    );
    insist(
      priorStates.every((r) => isStoppedWithPidGone(r.actual)),
      "web2_restore_writer_still_running",
      409,
    );
  } finally {
    await priorController.dispose();
  }

  await danceRenderer.require(inputs.successorPolicy, inputs.trust);

  // Clean up any partial pre-swap staging directory (never touches databaseRoot or jobs).
  const stageDir = join(
    dirname(priorPolicy.graph.stateRoots.database!),
    `.restore-db-stage-${restoreJournal.restoreId}`,
  );
  await rm(stageDir, { recursive: true, force: true }).catch(() => {});

  // Release maintenance guard and start the authenticated successor (gen N+1)
  // so PersistentQueue can drain or dead-letter its pending entries safely.
  await releaseMaintenanceGuard(
    priorPolicy.target.maintenanceDirectory,
    signal ?? AbortSignal.timeout(15_000),
  );
  const succController = await createLocalController(
    successorPolicy.target,
    lease,
  );
  try {
    // Also saves the record of a container that an earlier run created just
    // before it was cut.
    await succController.reconcileCreatedForUpgrade(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkLive,
      { allowStopped: true },
    );
    await succController.start(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkLive,
    );
    const after = await succController.inspect(
      signal ?? AbortSignal.timeout(45_000),
    );
    assert(
      after.resources.every((r) => r.actual?.State.Running === true),
      "web2_restore_abort_successor_not_running",
    );
    await awaitRestartedDanceApplication(successorPolicy, checkLive);
  } finally {
    await succController.dispose();
  }

  // Only remove web2-restore-journal.json AFTER gen N+1 is confirmed running.
  await rm(restoreJournalPath, { force: true });
  await syncDirectory(planDirectory);

  const outcome: Web2AbortPreSwapRestoreOutcome = {
    aborted: true,
    restoreId: restoreJournal.restoreId,
    installationId: lease.installationId,
    fromPhase: restoreJournal.phase,
    restartedGeneration: successorPolicy.generation,
    queueState: {
      sqliteFilesChecked: queueSummary.sqliteFilesChecked,
      pendingMessages: queueSummary.pendingMessages,
      deadMessages: queueSummary.deadMessages,
      pendingAlarms: queueSummary.pendingAlarms,
    },
  };
  await lease.record("web2-restore-aborted-pre-swap", {
    ...outcome,
    swapEvidence,
  });
  return outcome;
}

/** Deterministic release-tooling helper that derives the unsigned successor
 * Web2BootstrapRelease, Web2RuntimeBindingPolicy, targetDigest, and controller
 * EIP-712 plan commitment from built-artifacts.json + imageId + prior signed
 * policy + immutable gen-1 web2-original.json. External host-issuer and
 * controller signers sign the derived bodies without hand-editing JSON. */
export function deriveWeb2SuccessorInputs(input: {
  sourceHead: string;
  sourceTree: string;
  installedReleaseRoot: string;
  imageId: string;
  builtArtifacts: {
    files: Record<string, string>;
    sourceHashes: Record<string, string>;
    execution: Web2BootstrapRelease["execution"];
  };
  priorPolicy: Web2RuntimeBindingPolicy;
  originalPlan: Web2InstallPlan;
  successorContainers: ReadonlyArray<{
    key: string;
    name: string;
    configurationDigest: string;
    argv?: string[];
    extraRoles?: readonly string[];
    extraMounts?: InstalledContainer["mounts"];
  }>;
  mirrors?: readonly string[];
  privatePractice?: Web2PrivatePracticePolicySelection;
  extraStateRoots?: Record<string, string>;
  maintenanceIntervalSeconds?: 60;
  /** Reviewed digest of the new Docker client. Omit it to keep the installed one. */
  dockerSha256?: string;
  live?: Web2LiveOptIn;
  /** Only for an installation without Telegram. Omit it to keep the policy. */
  telegram?: Web2TelegramOptIn;
  /** Raised speech units a day. Omit one to keep the policy. */
  speechRaises?: SpeechRaises;
  /** The admission of a new ENS page. Omit it to keep the policy. */
  ensMirrorAdmissionSha256?: string;
  ensPageChange?: Web2RuntimeBindingPolicy["target"]["ensPageChange"];
  /** The redirect of a new Handshake name. Omit it to keep the policy. */
  hnsRedirect?: HnsRedirectTls;
  /** One-attempt owner commitment to give up a blocking Live on a proven-down site. */
  giveUpLive?: Web2GiveUpLiveTransition;
  issuedAt: number;
  expiresAt: number;
}) {
  assert(
    /^[a-f0-9]{40}$/.test(input.sourceHead) &&
      /^[a-f0-9]{40}$/.test(input.sourceTree) &&
      input.installedReleaseRoot.startsWith("/") &&
      /^sha256:[a-f0-9]{64}$/.test(input.imageId),
    "web2_successor_derivation_release_invalid",
  );
  assert(
    Number.isSafeInteger(input.issuedAt) &&
      Number.isSafeInteger(input.expiresAt) &&
      input.expiresAt > input.issuedAt,
    "web2_successor_derivation_window_invalid",
  );
  const files = structuredClone(input.builtArtifacts.files);
  const sourceHashes = structuredClone(input.builtArtifacts.sourceHashes);
  const successorBootstrapBody: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: input.sourceHead,
    sourceTree: input.sourceTree,
    root: input.installedReleaseRoot,
    sourceRoot: join(input.installedReleaseRoot, "source"),
    execution: structuredClone(input.builtArtifacts.execution),
    files,
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(files),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: input.imageId,
  };

  const prior = structuredClone(input.priorPolicy);
  assert(
    !(prior.privatePracticeTemplate && input.privatePractice),
    "web2_private_practice_template_conflict",
  );
  const nextGeneration = prior.generation + 1;
  assert(
    input.successorContainers.length === prior.target.containers.length,
    "web2_successor_derivation_container_count_mismatch",
  );
  const containers = prior.target.containers.map((priorSpec) => {
    const next = input.successorContainers.find((c) => c.key === priorSpec.key);
    assert(next, "web2_successor_derivation_container_missing: " + priorSpec.key);
    assert(
      next.name !== priorSpec.name,
      "web2_successor_derivation_container_name_not_distinct",
    );
    const derivedArgv =
      next.argv ??
      priorSpec.argv.map((arg) =>
        arg.startsWith(prior.graph.releaseRoot + "/")
          ? input.installedReleaseRoot +
            arg.slice(prior.graph.releaseRoot.length)
          : arg,
      );
    const roles = next.extraRoles?.length
      ? Array.from(new Set([...priorSpec.roles, ...next.extraRoles]))
      : priorSpec.roles;
    const mounts = next.extraMounts?.length
      ? [...priorSpec.mounts, ...structuredClone(next.extraMounts)]
      : priorSpec.mounts;
    return {
      ...priorSpec,
      name: next.name,
      imageId: input.imageId,
      configurationDigest: next.configurationDigest,
      argv: derivedArgv,
      roles,
      mounts,
    };
  });

  const nonMirrorBindings = prior.graph.applicationBindings.filter(
    (b) => b.name !== "COMMUNITY_MIRRORS_JSON",
  );
  const applicationBindings =
    input.mirrors !== undefined
      ? [
          ...nonMirrorBindings,
          { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(input.mirrors) },
        ]
      : prior.graph.applicationBindings;

  // Transition authority is for one pair of generations. Later upgrades
  // inherit the new clock but never reissue the prior authorization.
  const {
    maintenanceTransition: _previous,
    dockerBinaryTransition: _rotated,
    giveUpLive: priorGiveUpLive,
    ...target
  } = prior.target;
  if (priorGiveUpLive !== undefined) {
    parseWeb2GiveUpLiveTransition(priorGiveUpLive);
  }
  const giveUpLive = input.giveUpLive === undefined
    ? undefined
    : parseWeb2GiveUpLiveTransition(structuredClone(input.giveUpLive));
  if (giveUpLive !== undefined) {
    insist(
      Boolean(prior.live?.enabled) && giveUpLive.paid === selectsPaidLive(prior.live),
      "web2_live_give_up_invalid",
      409,
    );
    insist(
      giveUpLive.approvalNonce !== priorGiveUpLive?.approvalNonce,
      "web2_live_give_up_nonce_reused",
      409,
    );
  }
  const dockerBinaryTransition = deriveDockerBinaryTransition(
    prior, successorBootstrapBody.artifactDigest, input.dockerSha256,
  );
  const maintenanceTransition = input.maintenanceIntervalSeconds === undefined
    ? undefined : deriveMaintenanceTransition(prior, input.maintenanceIntervalSeconds);
  const live = input.live === undefined ? undefined : structuredClone(input.live);
  // A paid selection is inherited unchanged, and its successor must commit it.
  const committedLive = live ?? (selectsPaidLive(prior.live) ? prior.live : undefined);
  const successorGraph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    ...prior.graph,
    ...(live !== undefined ? { allowedOrigins: liveUpgradeOrigins(prior, live) } : {}),
    ...(maintenanceTransition ? { maintenanceConfiguration: maintenanceTransition.successor } : {}),
    releaseRoot: input.installedReleaseRoot,
    schemaPath: join(input.installedReleaseRoot, "workerd.capnp"),
    migrationPlanFile: join(input.installedReleaseRoot, "migration-plan.json"),
    stateRoots: {
      ...prior.graph.stateRoots,
      ...(input.extraStateRoots ?? {}),
    },
    applicationBindings,
  };
  // Validate mirror syntax immediately during derivation.
  extractConfiguredMirrors(successorGraph);

  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...prior,
    generation: nextGeneration,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    bootstrapArtifactDigest: successorBootstrapBody.artifactDigest,
    bootstrapSourceDigest: successorBootstrapBody.sourceDigest,
    ...(input.privatePractice
      ? { privatePractice: structuredClone(input.privatePractice) }
      : {}),
    ...(live ? { live } : {}),
    ...input.speechRaises,
    ...(input.ensMirrorAdmissionSha256 !== undefined
      ? { ensMirrorAdmissionSha256: input.ensMirrorAdmissionSha256 }
      : {}),
    ...(input.hnsRedirect !== undefined
      ? { ingress: { ...prior.ingress, hnsRedirect: structuredClone(input.hnsRedirect) } }
      : {}),
    target: {
      ...target,
      ...(input.ensPageChange ? { ensPageChange: input.ensPageChange } : {}),
      ...(committedLive ? { livePolicyDigest: canonicalDigest(committedLive) } : {}),
      ...(maintenanceTransition ? { maintenanceTransition } : {}),
      ...(dockerBinaryTransition
        ? { dockerSha256: dockerBinaryTransition.successorSha256, dockerBinaryTransition }
        : {}),
      ...(giveUpLive ? { giveUpLive } : {}),
      containers,
    },
    graph: successorGraph,
  };

  if (input.telegram !== undefined)
    successorPolicyBody.telegram = telegramUpgradeSelection(
      prior,
      successorPolicyBody,
      input.telegram,
    );

  requireMaintenanceContinuity(prior, successorPolicyBody);
  requireDockerBinaryContinuity(prior, successorPolicyBody);
  requireLiveContinuity(prior, successorPolicyBody);
  const ingress = publicIngressFrom(successorPolicyBody.ingress);
  const targetDigest = web2TargetDigest(
    successorPolicyBody.target,
    ingress,
    successorPolicyBody.nativeRuntimeDirectory,
  );
  const unsignedControllerCommitment = unsignedInstallationPlanCommitment({
    enrollmentId: input.originalPlan.draft.enrollment.enrollmentId,
    communityId: input.originalPlan.draft.enrollment.communityId,
    installationId: input.originalPlan.draft.enrollment.installationId,
    generation: nextGeneration,
    planId: input.originalPlan.planId,
    durableScope: successorPolicyBody.graph.durableScope,
    releaseArtifactDigest: successorBootstrapBody.artifactDigest as Hex,
    releaseSourceDigest: successorBootstrapBody.sourceDigest as Hex,
    targetDigest,
    hostFingerprint: successorPolicyBody.hostFingerprint,
  });
  const controllerCommitmentTypedData = installationPlanCommitmentTypedData(
    parseWeb2ProfileDocument(input.originalPlan.draft.enrollment.profile),
    unsignedControllerCommitment,
  );

  return {
    successorBootstrapBody,
    successorPolicyBody,
    targetDigest,
    unsignedControllerCommitment,
    controllerCommitmentTypedData,
  };
}

export interface VerifiedCompletedWeb2Upgrade {
  completed: CompletedWeb2UpgradeReceipt;
  originalPlan: Web2InstallPlan;
  originalNative: Web2NativeOriginal;
  originalNativeDigest: string;
  upgrade: Web2NativeUpgrade;
  upgradePlan: Web2InstallPlan;
  upgradeDigest: string;
  launch: Web2LaunchConfiguration;
}

const RUNTIME_ADDED_OWNER_BINDINGS = new Set([
  "COMMUNITY_NAME",
  "PLAN_ID",
  "OWNER_GRANT_JSON",
  "OWNER_AUTHORIZATION_JSON",
  "WEB2_PUBLISHING_ATTACHMENT_SHA256",
  "WEB2_PUBLISHING_ATTACHMENT_JSON",
  "WEB2_PUBLISHING_SELECTION_SHA256",
  "OWNER_GRANT_ADMISSION_REFERENCE",
  "WEB2_PUBLISHING_ACTIVATION_JSON",
]);

/** Refuse control-service actions while a state-preserving upgrade or rollback
 * journal is still present on disk. Operators must reconcile via web2-upgrade-cli.ts
 * before restarting the control service so no unsafe generation is started. */
export async function assertNoInProgressWeb2Upgrade(
  planDirectory: string,
): Promise<void> {
  const restoreJournal = await optionalWeb2RestoreRecord<Web2RestoreJournal>(
    join(planDirectory, "web2-restore-journal.json"),
  );
  if (restoreJournal) {
    insist(false, "web2_restore_in_progress_control_service_refused", 409);
  }
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(
    join(planDirectory, "web2-upgrade-journal.json"),
  );
  if (journal) {
    insist(
      false,
      journal.phase === "rolling_back"
        ? "web2_upgrade_rollback_in_progress"
        : "web2_upgrade_in_progress_control_service_refused",
      409,
    );
  }
}

/** Verify whether planDirectory holds a cleanly completed state-preserving
 * upgrade matching the installed control service's signed policy and bootstrap.
 * - Returns null on an ordinary generation-1 installation (no upgrade records).
 * - Fails closed if an upgrade/rollback journal is present (in-progress upgrade).
 * - Fails closed if only partial upgrade records exist.
 * - Fails closed if the service's policy is stale (older generation than completed)
 *   or mismatched against the completed successor binding, bootstrap, target,
 *   launch config, or mirrors/graph bindings. */
export async function readVerifiedCompletedWeb2Upgrade(input: {
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  verificationScope?: InstalledArtifactVerificationScope;
}): Promise<VerifiedCompletedWeb2Upgrade | null> {
  const policy = verifyRecord(input.policy, input.trust);
  const planDirectory = policy.bindingDirectory;

  await assertNoInProgressWeb2Upgrade(planDirectory);

  const completed = await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(
    join(planDirectory, "web2-upgrade-completed.json"),
  );
  const committedUpgrade = await optionalWeb2Record<Web2NativeUpgrade>(
    join(planDirectory, "web2-upgrade.json"),
  );
  if (!completed && !committedUpgrade) return null;
  insist(
    completed !== null && committedUpgrade !== null,
    "web2_upgrade_state_incomplete",
    409,
  );
  const bootstrap = verifyRecord(input.bootstrap, input.trust);
  const targetDigest = web2TargetDigest(
    policy.target,
    publicIngressFrom(policy.ingress),
    policy.nativeRuntimeDirectory,
  );
  insist(
    completed.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      completed.installationId === policy.installationId &&
      completed.durableScope === policy.graph.durableScope &&
      Number.isSafeInteger(completed.generation) &&
      completed.generation > 1,
    "web2_service_successor_binding_mismatch",
    409,
  );
  if (policy.generation < completed.generation) {
    insist(false, "web2_service_stale_policy_after_upgrade", 409);
  }
  const policyDigest = canonicalDigest(input.policy);
  const bootstrapDigest = canonicalDigest(input.bootstrap);
  insist(
    policy.generation === completed.generation &&
      completed.successorPolicyDigest === policyDigest &&
      completed.successorBootstrapDigest === bootstrapDigest &&
      completed.targetDigest === targetDigest,
    "web2_service_successor_binding_mismatch",
    409,
  );

  const signedOriginalPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(planDirectory, "web2-original.json"),
  );
  const originalPlan = verifyRecord(signedOriginalPlan, input.trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === policy.installationId &&
      originalPlan.durableScope === policy.graph.durableScope &&
      originalPlan.hostFingerprint === policy.hostFingerprint &&
      originalPlan.draft.origin === policy.origin &&
      canonicalDigest(originalPlan) === completed.originalPlanDigest,
    "web2_service_original_plan_mismatch",
    409,
  );

  const originalNative = await readPrivateJSON<Web2NativeOriginal>(
    join(planDirectory, "web2-original-native.json"),
    16 * 1024 ** 2,
  );
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);
  insist(
    originalNativeDigest === completed.originalDigest &&
      canonicalDigest(originalNative.trust) === canonicalDigest(input.trust),
    "web2_service_original_native_mismatch",
    409,
  );

  const verifiedUpgrade = await web2NativeUpgrade(
    nativeCanonical(committedUpgrade),
    nativeCanonical(originalNative),
  );
  await verifyCompletedPredecessor(planDirectory, completed, committedUpgrade, originalNative);
  const upgradePlan = verifiedUpgrade.upgrade.record.body;
  insist(
    verifiedUpgrade.upgradeDigest === completed.upgradeDigest &&
      upgradePlan.generation === policy.generation &&
      upgradePlan.installationId === policy.installationId &&
      upgradePlan.durableScope === policy.graph.durableScope &&
      upgradePlan.releaseArtifactDigest === bootstrap.artifactDigest &&
      upgradePlan.releaseSourceDigest === bootstrap.sourceDigest &&
      upgradePlan.targetDigest === targetDigest &&
      upgradePlan.hostFingerprint === policy.hostFingerprint,
    "web2_service_upgrade_record_mismatch",
    409,
  );

  const launch = await readPrivateJSON<Web2LaunchConfiguration>(
    join(planDirectory, "web2-launch.json"),
    16 * 1024 ** 2,
  );
  insist(
    launch.schema === "pirate.linux-web2-launch/1" &&
      launch.upgradeDigest === completed.upgradeDigest &&
      launch.minimumGeneration === policy.generation &&
      launch.currentAdmissionFile === policy.currentAdmissionFile &&
      launch.privateRuntimeDirectory === policy.nativeRuntimeDirectory &&
      launch.maintenanceDirectory === policy.target.maintenanceDirectory &&
      canonicalDigest(launch.trust) === canonicalDigest(input.trust),
    "web2_service_launch_policy_mismatch",
    409,
  );

  const launchRelease = await verifyInstalledRelease(launch.release, input.trust, input.verificationScope);
  insist(
    launchRelease.schema === "pirate.complete-linux-web2-release/1" &&
      launchRelease.artifactDigest === bootstrap.artifactDigest &&
      launchRelease.sourceDigest === bootstrap.sourceDigest &&
      launchRelease.imageId === bootstrap.imageId &&
      launchRelease.root === bootstrap.root &&
      canonicalDigest(
        verifyRecord(launch.applicationRelease, input.trust),
      ) === canonicalDigest(web2ApplicationReleaseBody(launchRelease)) &&
      canonicalDigest(launch.applicationRelease) ===
        canonicalDigest(committedUpgrade.release),
    "web2_service_launch_release_mismatch",
    409,
  );

  // Verify the committed launch graph matches the signed successor policy's
  // resolved graph, including every opt-in feature it selects.
  const expectedPolicyGraph = applyWeb2PolicyFeatures(
    {
      ...structuredClone(policy.graph),
      directoryRuntimeBinding: JSON.stringify(originalPlan.draft.deployment),
    },
    policy,
    originalPlan.draft,
  );
  const {
    directoryRuntimeBinding: launchDeploymentJson,
    applicationBindings: launchAppBindings,
    ...launchGraphRest
  } = launchRelease.graph;
  const {
    directoryRuntimeBinding: _expectedDeploymentJson,
    applicationBindings: policyAppBindings,
    ...policyGraphRest
  } = expectedPolicyGraph;
  void _expectedDeploymentJson;
  insist(
    canonical(launchGraphRest) === canonical(policyGraphRest) &&
      canonicalDigest(JSON.parse(launchDeploymentJson)) ===
        canonicalDigest(originalPlan.draft.deployment),
    "web2_service_launch_policy_mismatch",
    409,
  );
  const activationFile = join(
    dirname(policy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  const policySideBindings = launchAppBindings.filter(
    (b) => !RUNTIME_ADDED_OWNER_BINDINGS.has(b.name),
  );
  const nameBinding = launchAppBindings.find((b) => b.name === "COMMUNITY_NAME");
  const planIdBinding = launchAppBindings.find((b) => b.name === "PLAN_ID");
  const activationBinding = launchAppBindings.find(
    (b) => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON",
  );
  insist(
    canonical(policySideBindings) === canonical(policyAppBindings) &&
      nameBinding?.text === originalPlan.draft.name &&
      planIdBinding?.text === originalPlan.draft.deployment.planId &&
      (!activationBinding || activationBinding.file === activationFile),
    "web2_service_launch_policy_mismatch",
    409,
  );

  return {
    completed,
    originalPlan,
    originalNative,
    originalNativeDigest,
    upgrade: committedUpgrade,
    upgradePlan,
    upgradeDigest: verifiedUpgrade.upgradeDigest,
    launch,
  };
}
