#!/usr/bin/env node
/** Installed Web2 process owner. No default profile, HNS adapter or shell. */
import assert from "node:assert/strict";
import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { chmod, lstat, open, readdir, readFile, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { initializeWeb2Socket } from "./web2-initialize.ts";
import { randomBytes } from "node:crypto";
import { createPublicClient, http } from "viem";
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
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
} from "./web2-private-practice-release.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyInstalledRelease,
  type FullRelease,
} from "./installed-release.ts";
import { createBootDirectory } from "./local-installation.ts";
import {
  dropUnfinishedName,
  hash,
  privateDirectory,
  processIdentity,
  sameProcess,
  syncDirectory,
} from "./backend-state.ts";
import { communitySpeechSocket } from "./community-release-path.ts";
import {
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
  type PinnedFfmpegObservation,
} from "./community-dance-renderer-service.ts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "./community-dance-renderer-socket.ts";
import { waitForCommunityTelegramSocket } from "./community-telegram-socket.ts";
import {
  RESTORE_COMPLETED,
  RESTORE_JOURNAL,
  classifyUpgradeJournal,
  discussionBlockingRecovery,
  discussionRenewalFiles,
  discussionUpgradeStaging,
  mergeRenewalExpectation,
  renewalCutoverPinFromBytes,
  verifyBootActivationDigest,
  verifyPrivatePracticeRestartIntent,
  verifyPublishingActivationApplied,
  verifyPublishingRestartIntent,
  verifyRenewalPromotion,
  verifyStartupPriorRestoreReceipt,
  verifyUnopenedRestoreJournal,
  verifyUnopenedRestoreReceipt,
  type RenewalExpectation,
} from "../../services/linux-discussion-policy.ts";
import { loadedProof, loadedTexts } from "../../services/linux-collector-loaded.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { collectorCallbackSocket, collectorInputs, discussionBinding, discussionRequest, renderFullNativeConfig, type DiscussionLaunch, type NativeGraph } from "./full-native-config.ts";
import {
  verifyWeb2TelegramSecretCustody,
  web2TelegramIsWizardManaged,
  web2TelegramUsesSpeechService,
} from "./web2-telegram-release.ts";
import { privateKeyToAccount } from "viem/accounts";
import { connectAuthor, openAuthor } from "./private-live-author-launcher.ts";
import { startPrivatePlayback } from "./private-live-launcher.ts";
import { liveRecords, refuseLegacyRight, verifyWeb2LiveSecretCustody } from "./web2-live-release.ts";
import { verifyWeb2DrawingKeyCustody } from "./web2-drawing-key.ts";
import { verifyWeb2PirateNamesSecretCustody } from "./web2-pirate-names-release.ts";
import { assertStartAllowed } from "./maintenance-guard.ts";
import { READ_RETRY_DELAYS_MS, RETRYABLE_READ_METHODS, readBatchingFetch } from "../../packages/community/chain.ts";
import { normalizeBatchRpcResponse } from "../../packages/community/chain-batch-limits.ts";
import { CommunityError, exact, object } from "../../packages/community/common.ts";
import { readBounded } from "../../packages/community/ipfs.ts";
import {
  approvalAcceptedAt,
  authenticateWeb2InstallEnrollment,
  pendingWeb2Setup,
  registrationRecordedOnInclusion,
  createStaleSafeWaitingError,
  isStaleSafeError,
  readWeb2HostAdmission,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  web2NativeOriginal,
  web2NativeUpgrade,
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import {
  communityIpfsTransport,
  type CommunityDeploymentProfile,
} from "../../services/community-deployment-profile.ts";
import { setTimeout as delay } from "node:timers/promises";

const verifiedPostOpenUnlink = Symbol("verified_post_open_unlink");

async function readOptionalTransientPlan(path: string, maxBytes = 2 ** 20): Promise<string | null> {
  const unlimited = maxBytes === Number.POSITIVE_INFINITY;
  assert(unlimited || (Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 16 * 1024 ** 2), "private_record_bound_invalid");
  const uid = process.getuid!();
  const uidBig = BigInt(uid);
  const maxBig = unlimited ? 0n : BigInt(maxBytes);
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: Awaited<ReturnType<typeof dropUnfinishedName>>;
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      const entry = await lstat(path);
      assert(!entry.isSymbolicLink(), "backend_file_not_canonical");
      let resolved: string;
      try { resolved = await realpath(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          const again = await lstat(path).catch((err) => {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw err;
          });
          if (again === null) return null;
          assert(false, "backend_file_not_canonical");
        }
        throw error;
      }
      assert.equal(resolved, path, "backend_file_not_canonical");
      before = await dropUnfinishedName(path);
      assert(before.isFile() && before.nlink === 1 && before.uid === uid && !(before.mode & 0o077),
        "backend_private_file_required");
      assert(Number.isSafeInteger(before.dev) && Number.isSafeInteger(before.ino), "backend_file_changed");
      handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const a = await handle.stat({ bigint: true });
      const sameBefore = a.dev === BigInt(before.dev) && a.ino === BigInt(before.ino) &&
        a.isFile() && (unlimited || a.size <= maxBig) && a.uid === uidBig && (a.mode & 0o077n) === 0n;
      if (sameBefore && a.nlink === 0n) {
        if (attempt === 0) throw verifiedPostOpenUnlink;
        assert(false, "backend_file_changed");
      }
      assert(sameBefore && a.nlink === 1n, "backend_file_changed");
      const bytes = await handle.readFile();
      const b = await handle.stat({ bigint: true });
      const sameRead = a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeNs === b.mtimeNs && b.isFile() && (unlimited || b.size <= maxBig) &&
        b.size === BigInt(bytes.byteLength) && b.uid === uidBig && (b.mode & 0o077n) === 0n;
      if (sameRead && b.nlink === 0n) {
        if (attempt === 0) throw verifiedPostOpenUnlink;
        assert(false, "record_changed");
      }
      assert(sameRead && a.ctimeNs === b.ctimeNs && b.nlink === 1n, "record_changed");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (error) {
      if (error === verifiedPostOpenUnlink) continue;
      throw error;
    } finally {
      await handle.close();
    }
  }
  assert(false, "backend_file_changed");
}

async function readOptionalStrictPlan(path: string, maxBytes = 2 ** 20): Promise<string | null> {
  try {
    const entry = await lstat(path);
    assert(!entry.isSymbolicLink(), "backend_file_not_canonical");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return await readPrivateText(path, maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const again = await lstat(path).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (again === null) return null;
      assert(false, "backend_file_not_canonical");
    }
    throw error;
  }
}

const DISCUSSION_HEX64 = /^[a-f0-9]{64}$/;

async function requirePrivateSubpath(rootDir: string, targetPath: string, expectDirectory: boolean) {
  assert(typeof rootDir === "string" && rootDir.startsWith("/") &&
    typeof targetPath === "string" && targetPath.startsWith("/"));
  const resolvedRoot = await realpath(rootDir);
  await privateDirectory(resolvedRoot);
  const entry = await lstat(targetPath);
  assert(!entry.isSymbolicLink() && (expectDirectory ? entry.isDirectory() : entry.isFile()));
  const resolvedTarget = await realpath(targetPath);
  assert(resolvedTarget === targetPath && resolvedTarget.startsWith(resolvedRoot + "/"));
  if (expectDirectory) {
    await privateDirectory(resolvedTarget);
  } else {
    await privateDirectory(dirname(resolvedTarget));
  }
}

async function assertUpgradeNotOpenedMarker(maintenanceDirectory: string, upgradeDigest: string) {
  assert(DISCUSSION_HEX64.test(upgradeDigest));
  const markerPath = join(
    maintenanceDirectory,
    "backups",
    "upgrade-opened",
    `web2-upgrade-opened-${upgradeDigest}.json`,
  );
  try {
    await lstat(markerPath);
    assert(false, "web2_restore_successor_was_opened");
  } catch (error) {
    assert((error as NodeJS.ErrnoException)?.code === "ENOENT");
  }
}

async function verifyHostRestoreEvidence(options: {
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
    backupManifestPath: string;
    backupManifestSha256: string;
    preservedSuccessorDir: string;
    preservedSuccessorManifestSha256: string;
    restoredLaunchDigest?: string;
    predecessorDigest?: string;
    restoredReceiptDigest?: string;
    preUpgradeObjectsVerified?: number;
    postUpgradeAddedObjects?: unknown[];
    failedUpgrade?: Web2NativeUpgrade;
  };
  rawReceiptBytes?: Buffer;
  rollbackExpectedPinReceiptDigests?: { before: string; after: string };
}) {
  const { maintenanceDirectory, planDirectory, verified, rawReceiptBytes, rollbackExpectedPinReceiptDigests } = options;
  assert(typeof maintenanceDirectory === "string" && maintenanceDirectory.startsWith("/"));
  await privateDirectory(maintenanceDirectory);
  await assertUpgradeNotOpenedMarker(maintenanceDirectory, verified.upgradeDigest);

  // 1. Verify backup manifest strictly inside <maintenanceDirectory>/backups.
  const backupsRoot = join(maintenanceDirectory, "backups");
  await requirePrivateSubpath(backupsRoot, verified.backupManifestPath, false);
  const backupDir = dirname(verified.backupManifestPath);
  // One record for each stored object, so its size has no limit. The digest is pinned.
  const manifestBytes = await readPrivateBytes(verified.backupManifestPath, Number.POSITIVE_INFINITY);
  assert(hash(manifestBytes) === verified.backupManifestSha256);
  const manifest = object(JSON.parse(manifestBytes.toString("utf8")));
  assert(
    manifest.schema === "pirate.web2-pre-migration-backup/1" &&
      manifest.installationId === verified.installationId &&
      manifest.durableScope === verified.durableScope &&
      manifest.originalDigest === verified.originalDigest &&
      manifest.previousGeneration === verified.restoredGeneration &&
      manifest.priorPolicyDigest === verified.priorPolicyDigest &&
      manifest.targetGeneration === verified.targetGeneration &&
      manifest.successorPolicyDigest === verified.successorPolicyDigest &&
      manifest.upgradeDigest === verified.upgradeDigest &&
      (!verified.failedUpgrade ||
        (manifest.previousReleaseSha256 === verified.failedUpgrade.previousReleaseSha256 &&
          manifest.targetReleaseSha256 === verified.failedUpgrade.releaseSha256)),
  );
  const preservedControls = Array.isArray(manifest.preservedControlFiles) ? manifest.preservedControlFiles : [];
  const launchCtrl = preservedControls.find(
    (entry: unknown) => typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).key === "web2Launch",
  ) as Record<string, unknown> | undefined;
  assert(
    launchCtrl !== undefined &&
      launchCtrl.originalPath === join(planDirectory, "web2-launch.json") &&
      launchCtrl.backupRelPath === "control-files/web2Launch.json" &&
      typeof launchCtrl.size === "number" &&
      typeof launchCtrl.sha256 === "string" && DISCUSSION_HEX64.test(launchCtrl.sha256),
  );
  const backupLaunchPath = join(backupDir, "control-files/web2Launch.json");
  await requirePrivateSubpath(backupDir, backupLaunchPath, false);
  const backupLaunchBytes = await readPrivateBytes(backupLaunchPath, 16 * 1024 ** 2);
  assert(backupLaunchBytes.byteLength === launchCtrl.size && hash(backupLaunchBytes) === launchCtrl.sha256);
  if (verified.restoredLaunchDigest !== undefined) {
    assert(canonicalDigest(JSON.parse(backupLaunchBytes.toString("utf8"))) === verified.restoredLaunchDigest);
  }
  if (verified.predecessorDigest !== undefined) {
    assert(manifest.predecessor !== undefined && canonicalDigest(manifest.predecessor) === verified.predecessorDigest);
  }

  // 2. Verify preserved successor manifest strictly inside <maintenanceDirectory>/restore-preserved.
  const preservedRoot = join(maintenanceDirectory, "restore-preserved");
  await requirePrivateSubpath(preservedRoot, verified.preservedSuccessorDir, true);
  const preservedManifestPath = join(verified.preservedSuccessorDir, "web2-preserved-successor.json");
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedManifestPath, false);
  const preservedBytes = await readPrivateBytes(preservedManifestPath, Number.POSITIVE_INFINITY);
  assert(hash(preservedBytes) === verified.preservedSuccessorManifestSha256);
  const preserved = object(JSON.parse(preservedBytes.toString("utf8")));
  assert(
    preserved.schema === "pirate.web2-restore-preserved-successor/1" &&
      preserved.restoreId === verified.restoreId &&
      preserved.installationId === verified.installationId &&
      preserved.backupManifestSha256 === verified.backupManifestSha256,
  );
  const preservedFiles = Array.isArray(preserved.controlFiles) ? preserved.controlFiles : [];
  const upgradeEntry = preservedFiles.find(
    (entry: unknown) => typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).label === "web2-upgrade",
  ) as Record<string, unknown> | undefined;
  assert(
    upgradeEntry !== undefined &&
      upgradeEntry.backupRelPath === "control-files/web2-upgrade.json" &&
      typeof upgradeEntry.size === "number" &&
      typeof upgradeEntry.sha256 === "string" && DISCUSSION_HEX64.test(upgradeEntry.sha256),
  );
  const preservedUpgradePath = join(verified.preservedSuccessorDir, "control-files/web2-upgrade.json");
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedUpgradePath, false);
  const preservedUpgradeBytes = await readPrivateBytes(preservedUpgradePath, 16 * 1024 ** 2);
  assert(
    preservedUpgradeBytes.byteLength === upgradeEntry.size &&
      hash(preservedUpgradeBytes) === upgradeEntry.sha256 &&
      nativeDigest(object(JSON.parse(preservedUpgradeBytes.toString("utf8")))) === verified.upgradeDigest,
  );
  const journalEntry = preservedFiles.find(
    (entry: unknown) => typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).label === "web2-upgrade-journal",
  ) as Record<string, unknown> | undefined;
  assert(
    journalEntry !== undefined &&
      journalEntry.backupRelPath === "control-files/web2-upgrade-journal.json" &&
      typeof journalEntry.size === "number" &&
      typeof journalEntry.sha256 === "string" && DISCUSSION_HEX64.test(journalEntry.sha256),
  );
  const preservedJournalPath = join(verified.preservedSuccessorDir, "control-files/web2-upgrade-journal.json");
  await requirePrivateSubpath(verified.preservedSuccessorDir, preservedJournalPath, false);
  const preservedJournalBytes = await readPrivateBytes(preservedJournalPath, 16 * 1024 ** 2);
  assert(preservedJournalBytes.byteLength === journalEntry.size && hash(preservedJournalBytes) === journalEntry.sha256);
  const preservedJournal = object(JSON.parse(preservedJournalBytes.toString("utf8")));
  assert(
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
  );
  if (rawReceiptBytes !== undefined) {
    const accounting = object(preserved.objectStorageAccounting);
    assert(
      accounting.preUpgradeObjectsVerified === verified.preUpgradeObjectsVerified &&
        accounting.postUpgradeObjectsRetainedOnDisk === true &&
        Array.isArray(accounting.postUpgradeAddedObjects) &&
        canonicalDigest(accounting.postUpgradeAddedObjects) === canonicalDigest(verified.postUpgradeAddedObjects),
    );
    // 3. Verify independently maintained current restore pin (prevents archived receipt replay).
    const pinPath = join(backupsRoot, "restore-pin", "web2-restore-current.json");
    await requirePrivateSubpath(backupsRoot, pinPath, false);
    const pin = object(JSON.parse(await readPrivateText(pinPath, 2 ** 20)));
    const receiptHash = hash(rawReceiptBytes);
    assert(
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
        pin.predecessorDigest === verified.predecessorDigest,
    );
    if (pin.receiptSha256 !== receiptHash) {
      assert(
        rollbackExpectedPinReceiptDigests !== undefined &&
          pin.restoredReceiptDigest === rollbackExpectedPinReceiptDigests.before &&
          verified.restoredReceiptDigest === rollbackExpectedPinReceiptDigests.after,
      );
    } else {
      assert(pin.restoredReceiptDigest === verified.restoredReceiptDigest);
    }
  }
}

async function readVerifiedCurrentUpgradeReceipt(options: {
  planDirectory: string;
  generation: number;
  originalPlan: Web2InstallPlan;
  originalPlanDigest: string;
  originalDigest: string;
  durableScope: string;
  upgradeDigest: string;
  upgradeReleaseSha256?: string;
}) {
  const {
    planDirectory, generation, originalPlan, originalPlanDigest, originalDigest,
    durableScope, upgradeDigest, upgradeReleaseSha256,
  } = options;
  assert(DISCUSSION_HEX64.test(upgradeDigest));
  const receiptRaw = await readPrivateText(join(planDirectory, "web2-upgrade-completed.json"), 16 * 1024 ** 2);
  const receipt = object(JSON.parse(receiptRaw));
  assert(
    receipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      receipt.generation === generation &&
      receipt.previousGeneration === generation - 1 &&
      receipt.installationId === originalPlan.installationId &&
      receipt.durableScope === durableScope &&
      receipt.originalDigest === originalDigest &&
      receipt.originalPlanDigest === originalPlanDigest &&
      receipt.upgradeDigest === upgradeDigest &&
      (upgradeReleaseSha256 === undefined || receipt.releaseSha256 === upgradeReleaseSha256) &&
      [receipt.priorPolicyDigest, receipt.successorPolicyDigest, receipt.successorBootstrapDigest, receipt.controllerApprovalDigest]
        .every(v => typeof v === "string" && DISCUSSION_HEX64.test(v)),
  );
  return receipt;
}

async function verifyPlanDirectoryRestoreReceipt(options: {
  planDirectory: string;
  maintenanceDirectory?: string;
  generation: number;
  original?: Web2NativeOriginal;
  originalPlan: Web2InstallPlan;
  originalPlanDigest: string;
  originalDigest: string;
  durableScope: string;
  trust: TrustAnchor;
  launchCanonicalDigest?: string;
  originalReleaseDigest?: string;
  upgradeDigest?: string;
  upgradeReleaseSha256?: string;
  previousUpgradeDigest?: string;
  startupJournal?: Record<string, unknown>;
  rollbackJournal?: Record<string, unknown>;
  allowStartupRemoval?: boolean;
}) {
  const {
    planDirectory, maintenanceDirectory, generation, original, originalPlan, originalPlanDigest,
    originalDigest, durableScope, trust, launchCanonicalDigest, originalReleaseDigest,
    upgradeDigest, upgradeReleaseSha256, previousUpgradeDigest, startupJournal, rollbackJournal,
    allowStartupRemoval,
  } = options;
  const restorePath = join(planDirectory, RESTORE_COMPLETED);
  const restoreRaw = allowStartupRemoval
    ? await readOptionalTransientPlan(restorePath, Number.POSITIVE_INFINITY)
    : await readPrivateText(restorePath, Number.POSITIVE_INFINITY);
  if (restoreRaw === null) {
    const after = await readdir(planDirectory);
    assert(!discussionBlockingRecovery.some(name => after.includes(name)) && !after.includes(RESTORE_COMPLETED));
    assert(generation > 1 && typeof upgradeDigest === "string" && typeof maintenanceDirectory === "string" && maintenanceDirectory.startsWith("/"));
    await readVerifiedCurrentUpgradeReceipt({
      planDirectory, generation, originalPlan, originalPlanDigest, originalDigest,
      durableScope, upgradeDigest, upgradeReleaseSha256,
    });
    const backupsRoot = join(maintenanceDirectory, "backups");
    const pinPath = join(backupsRoot, "restore-pin", "web2-restore-current.json");
    await requirePrivateSubpath(backupsRoot, pinPath, false);
    const pin = object(JSON.parse(await readPrivateText(pinPath, 2 ** 20)));
    assert(
      pin.schema === "pirate.web2-restore-pin/1" &&
        pin.installationId === originalPlan.installationId &&
        pin.durableScope === durableScope &&
        pin.originalDigest === originalDigest &&
        ((pin.state === "cleared" &&
          pin.clearedAtGeneration === generation &&
          pin.clearedByUpgradeDigest === upgradeDigest) ||
          (pin.state === "active" && pin.restoredGeneration === generation - 1)),
    );
    return;
  }
  assert(original !== undefined && typeof maintenanceDirectory === "string" && maintenanceDirectory.startsWith("/"));
  const loadPredecessor = (digest: string) =>
    readOptionalStrictPlan(join(planDirectory, "web2-upgrade-predecessor-" + digest + ".json"), 16 * 1024 ** 2);

  if (startupJournal) {
    assert(generation > 1 && typeof originalReleaseDigest === "string");
    const priorLaunchRaw = await readOptionalTransientPlan(
      join(planDirectory, "web2-upgrade-prior-launch.json"),
      16 * 1024 ** 2,
    );
    if (priorLaunchRaw === null) {
      assert(allowStartupRemoval === true);
      const after = await readdir(planDirectory);
      assert(!discussionBlockingRecovery.some(name => after.includes(name)) && !after.includes(RESTORE_COMPLETED));
      assert(typeof upgradeDigest === "string");
      await readVerifiedCurrentUpgradeReceipt({
        planDirectory, generation, originalPlan, originalPlanDigest, originalDigest,
        durableScope, upgradeDigest, upgradeReleaseSha256,
      });
      return;
    }
    const verified = await verifyStartupPriorRestoreReceipt(restoreRaw, priorLaunchRaw, {
      installationId: originalPlan.installationId,
      durableScope,
      original,
      originalDigest,
      originalPlanDigest,
      originalReleaseDigest,
      trust,
      generation,
      activeJournalSuccessorPolicyDigest:
        typeof startupJournal.successorPolicyDigest === "string" ? startupJournal.successorPolicyDigest : undefined,
      previousUpgradeDigest,
      activePredecessorDigest: startupJournal.predecessorDigest,
      loadPredecessor,
    });
    await verifyHostRestoreEvidence({
      maintenanceDirectory,
      planDirectory,
      verified,
      rawReceiptBytes: Buffer.from(restoreRaw, "utf8"),
    });
    return;
  }

  assert(typeof launchCanonicalDigest === "string" && DISCUSSION_HEX64.test(launchCanonicalDigest));
  if (generation === 1) {
    const verified = await verifyUnopenedRestoreReceipt(restoreRaw, {
      installationId: originalPlan.installationId,
      durableScope,
      original,
      originalDigest,
      originalPlanDigest,
      generation: 1,
      launchDigest: launchCanonicalDigest,
    });
    await verifyHostRestoreEvidence({
      maintenanceDirectory,
      planDirectory,
      verified,
      rawReceiptBytes: Buffer.from(restoreRaw, "utf8"),
    });
    return;
  }
  assert(typeof upgradeDigest === "string" && DISCUSSION_HEX64.test(upgradeDigest));
  const receipt = await readVerifiedCurrentUpgradeReceipt({
    planDirectory, generation, originalPlan, originalPlanDigest, originalDigest,
    durableScope, upgradeDigest, upgradeReleaseSha256,
  });
  const rollbackPredecessorDigest =
    rollbackJournal && typeof rollbackJournal.predecessorDigest === "string"
      ? rollbackJournal.predecessorDigest
      : undefined;
  const verified = await verifyUnopenedRestoreReceipt(restoreRaw, {
    installationId: originalPlan.installationId,
    durableScope,
    original,
    originalDigest,
    originalPlanDigest,
    generation,
    launchDigest: launchCanonicalDigest,
    currentReceipt: receipt,
    currentUpgradeDigest: upgradeDigest,
    ...(rollbackPredecessorDigest ? { rollbackPredecessorDigest } : {}),
    loadPredecessor,
  });
  let rollbackExpectedPinReceiptDigests: { before: string; after: string } | undefined;
  if (rollbackPredecessorDigest && DISCUSSION_HEX64.test(rollbackPredecessorDigest)) {
    const rawRollbackPred = await loadPredecessor(rollbackPredecessorDigest);
    if (rawRollbackPred !== null) {
      const rollbackSaved = object(JSON.parse(rawRollbackPred));
      if (rollbackSaved.receipt && typeof rollbackSaved.receipt === "object") {
        rollbackExpectedPinReceiptDigests = {
          before: nativeDigest(rollbackSaved.receipt),
          after: nativeDigest(receipt),
        };
      }
    }
  }
  await verifyHostRestoreEvidence({
    maintenanceDirectory,
    planDirectory,
    verified,
    rawReceiptBytes: Buffer.from(restoreRaw, "utf8"),
    rollbackExpectedPinReceiptDigests,
  });
}

async function verifyPlanDirectoryRestoreJournal(options: {
  planDirectory: string;
  maintenanceDirectory?: string;
  generation: number;
  original?: Web2NativeOriginal;
  originalPlan: Web2InstallPlan;
  originalPlanDigest: string;
  originalDigest: string;
  durableScope: string;
  launchCanonicalDigest?: string;
  upgradeDigest?: string;
  upgradeReleaseSha256?: string;
  restoreJournalRaw: string;
  upgradeJournalRaw: string | null;
}) {
  const {
    planDirectory, maintenanceDirectory, generation, original, originalPlan, originalPlanDigest,
    originalDigest, durableScope, launchCanonicalDigest, upgradeDigest, upgradeReleaseSha256,
    restoreJournalRaw, upgradeJournalRaw,
  } = options;
  assert(
    original !== undefined &&
      typeof maintenanceDirectory === "string" && maintenanceDirectory.startsWith("/") &&
      typeof launchCanonicalDigest === "string" && DISCUSSION_HEX64.test(launchCanonicalDigest),
  );
  const loadPredecessor = (digest: string) =>
    readOptionalStrictPlan(join(planDirectory, "web2-upgrade-predecessor-" + digest + ".json"), 16 * 1024 ** 2);
  let currentReceipt: Record<string, unknown> | undefined;
  if (generation > 1) {
    assert(typeof upgradeDigest === "string" && DISCUSSION_HEX64.test(upgradeDigest));
    currentReceipt = await readVerifiedCurrentUpgradeReceipt({
      planDirectory, generation, originalPlan, originalPlanDigest, originalDigest,
      durableScope, upgradeDigest, upgradeReleaseSha256,
    });
  }
  const restoreCompletedRaw = await readOptionalTransientPlan(
    join(planDirectory, RESTORE_COMPLETED),
    Number.POSITIVE_INFINITY,
  );
  const expectation = {
    installationId: originalPlan.installationId,
    durableScope,
    original,
    originalDigest,
    originalPlanDigest,
    generation,
    launchDigest: launchCanonicalDigest,
    ...(currentReceipt && upgradeDigest
      ? { currentReceipt, currentUpgradeDigest: upgradeDigest, loadPredecessor }
      : {}),
  };
  let effectiveRestoreJournalRaw = restoreJournalRaw;
  if (upgradeJournalRaw === null) {
    const again = await readOptionalTransientPlan(join(planDirectory, RESTORE_JOURNAL), Number.POSITIVE_INFINITY);
    if (again === null) {
      assert(restoreCompletedRaw !== null);
      const verifiedCompleted = await verifyUnopenedRestoreReceipt(restoreCompletedRaw, expectation);
      await verifyHostRestoreEvidence({
        maintenanceDirectory,
        planDirectory,
        verified: verifiedCompleted,
        rawReceiptBytes: Buffer.from(restoreCompletedRaw, "utf8"),
      });
      return;
    }
    effectiveRestoreJournalRaw = again;
  }
  const verifiedJournal = await verifyUnopenedRestoreJournal(
    effectiveRestoreJournalRaw,
    upgradeJournalRaw,
    restoreCompletedRaw,
    expectation,
  );
  await verifyHostRestoreEvidence({
    maintenanceDirectory,
    planDirectory,
    verified: {
      ...verifiedJournal,
      restoredLaunchDigest: launchCanonicalDigest,
    },
  });
}

async function verifyGen1OriginalNativeIfPresent(
  planDirectory: string,
  entries: readonly string[],
  generation: number,
  originalDigest: string,
) {
  if (generation !== 1 || !entries.includes("web2-original-native.json")) return;
  const raw = await readPrivateText(join(planDirectory, "web2-original-native.json"), 16 * 1024 ** 2);
  assert(nativeDigest(object(JSON.parse(raw))) === originalDigest);
}

/** Shared boot-time serve-phase recovery gate for web2-launch.ts and test harnesses. */
export async function verifyDiscussionServeRecovery(options: {
  planDirectory: string;
  maintenanceDirectory: string;
  entries: readonly string[];
  generation: number;
  original: Web2NativeOriginal;
  trust: TrustAnchor;
  launchCanonicalDigest: string;
  upgradeDigest?: string;
  upgradeReleaseSha256?: string;
  previousUpgradeDigest?: string;
}): Promise<boolean> {
  const {
    planDirectory, maintenanceDirectory, entries, generation, original, trust,
    launchCanonicalDigest, upgradeDigest, upgradeReleaseSha256, previousUpgradeDigest,
  } = options;
  try {
    await privateDirectory(planDirectory);
    const originalPlan = original.record.body;
    const originalPlanDigest = canonicalDigest(originalPlan);
    const originalDigest = nativeDigest(original);
    await verifyGen1OriginalNativeIfPresent(planDirectory, entries, generation, originalDigest);
    if (entries.includes(RESTORE_JOURNAL)) {
      const restoreJournalRaw = await readOptionalTransientPlan(
        join(planDirectory, RESTORE_JOURNAL),
        Number.POSITIVE_INFINITY,
      );
      if (restoreJournalRaw !== null) {
        const upgradeJournalRaw = await readOptionalTransientPlan(join(planDirectory, "web2-upgrade-journal.json"));
        await verifyPlanDirectoryRestoreJournal({
          planDirectory,
          maintenanceDirectory,
          generation,
          original,
          originalPlan,
          originalPlanDigest,
          originalDigest,
          durableScope: original.durableScope,
          launchCanonicalDigest,
          upgradeDigest,
          upgradeReleaseSha256,
          restoreJournalRaw,
          upgradeJournalRaw,
        });
        return true;
      }
      const after = await readdir(planDirectory);
      if (discussionBlockingRecovery.some(name => after.includes(name))) return false;
      if (after.includes(RESTORE_COMPLETED)) {
        await verifyPlanDirectoryRestoreReceipt({
          planDirectory,
          maintenanceDirectory,
          generation,
          original,
          originalPlan,
          originalPlanDigest,
          originalDigest,
          durableScope: original.durableScope,
          trust,
          launchCanonicalDigest,
          originalReleaseDigest: nativeDigest(original.release),
          upgradeDigest,
          upgradeReleaseSha256,
          previousUpgradeDigest,
        });
      }
      return true;
    }
    if (entries.includes(RESTORE_COMPLETED)) {
      let startupJournal: Record<string, unknown> | undefined;
      let rollbackJournal: Record<string, unknown> | undefined;
      const journalRaw = await readOptionalTransientPlan(join(planDirectory, "web2-upgrade-journal.json"));
      if (journalRaw !== null) {
        const pending = object(JSON.parse(journalRaw));
        const kind = classifyUpgradeJournal(pending, {
          installationId: originalPlan.installationId,
          durableScope: original.durableScope,
          originalPlanDigest,
          originalNativeDigest: originalDigest,
          generation,
          upgradeDigest,
          releaseSha256: upgradeReleaseSha256,
        });
        if (kind === "startup") startupJournal = pending;
        else if (kind === "rollback_startup") rollbackJournal = pending;
      }
      await verifyPlanDirectoryRestoreReceipt({
        planDirectory,
        maintenanceDirectory,
        generation,
        original,
        originalPlan,
        originalPlanDigest,
        originalDigest,
        durableScope: original.durableScope,
        trust,
        launchCanonicalDigest,
        originalReleaseDigest: nativeDigest(original.release),
        upgradeDigest,
        upgradeReleaseSha256,
        previousUpgradeDigest,
        startupJournal,
        rollbackJournal,
        allowStartupRemoval: generation > 1,
      });
    }
    return true;
  } catch {
    return false;
  }
}

export interface DiscussionLaunchHandlerOptions {
  digest: string;
  planDirectory: string;
  maintenanceDirectory?: string;
  generation: number;
  original?: Web2NativeOriginal;
  originalPlan: Web2InstallPlan;
  originalPlanDigest: string;
  originalDigest: string;
  durableScope: string;
  trust: TrustAnchor;
  launchCanonicalDigest?: string;
  originalReleaseDigest?: string;
  upgradeDigest?: string;
  upgradeReleaseSha256?: string;
  previousUpgradeDigest?: string;
  bootActivationBytes?: string;
  ready: () => boolean;
  stopped: () => boolean;
  admission: () => Promise<{ generation: number; expiresAt: number }>;
}

type LaunchDecision =
  | { status: "unready" }
  | { status: 425 }
  | { status: 423 | 200; expiresAt: number; entries: string[] };

// Each consumer owns its queue and renewal history. Keep the final independent
// check inside that queue and mark the boot opened only after it succeeds.
function createLaunchTransition(options: Omit<DiscussionLaunchHandlerOptions, "digest">) {
  const {
    planDirectory, maintenanceDirectory, generation, original, originalPlan,
    originalPlanDigest, originalDigest, durableScope, trust, launchCanonicalDigest,
    originalReleaseDigest, upgradeDigest, upgradeReleaseSha256, previousUpgradeDigest,
    bootActivationBytes, ready, stopped, admission,
  } = options;
  const readTransient = (name: string, limit = 2 ** 20) =>
    readOptionalTransientPlan(join(planDirectory, name), limit);
  let pendingRenewal: RenewalExpectation | undefined;
  let opened = false;
  let queue: Promise<void> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };
  return function decide<T>(consume: (decision: LaunchDecision, opened: boolean) => Promise<T>, signal?: AbortSignal) {
    return serialize(async () => {
      async function inspect(): Promise<LaunchDecision> {
        assert(!stopped());
        if (!ready()) return { status: "unready" };
        const live = await admission();
        assert(ready() && !stopped() && live.generation === generation);
        await privateDirectory(planDirectory);
        const initialEntries = await readdir(planDirectory);
        const restoreJournalRaw = await readTransient(RESTORE_JOURNAL, Number.POSITIVE_INFINITY);
        let journalRaw = await readTransient("web2-upgrade-journal.json");
        const cutoverRaw = await readTransient("web2-renewal-cutover.json", 4096);
        const promotionRaw = await readTransient("web2-renewal-promotion.json", 16 * 1024 ** 2);
        const restartRaw = await readTransient("web2-publishing-activation-restart.json");
        const practiceRestartRaw = await readTransient("web2-private-practice-activation-restart.json");
        if (restoreJournalRaw !== null) {
          assert(
            !opened &&
              cutoverRaw === null && promotionRaw === null &&
              restartRaw === null && practiceRestartRaw === null &&
              pendingRenewal === undefined,
          );
          await verifyGen1OriginalNativeIfPresent(planDirectory, initialEntries, generation, originalDigest);
          await verifyPlanDirectoryRestoreJournal({
            planDirectory,
            maintenanceDirectory,
            generation,
            original,
            originalPlan,
            originalPlanDigest,
            originalDigest,
            durableScope,
            launchCanonicalDigest,
            upgradeDigest,
            upgradeReleaseSha256,
            restoreJournalRaw,
            upgradeJournalRaw: journalRaw,
          });
          assert(!opened && ready() && !stopped());
          return { status: 425 as const };
        }
        if (journalRaw === null) {
          const currentEntries = await readdir(planDirectory);
          assert(!discussionBlockingRecovery.some(name => currentEntries.includes(name)));
          if (discussionUpgradeStaging.some(name => currentEntries.includes(name))) {
            journalRaw = await readTransient("web2-upgrade-journal.json");
            assert(journalRaw !== null);
          }
        }
        let hold = false;
        let nextPendingRenewal = pendingRenewal;
        if (journalRaw !== null) {
          assert(cutoverRaw === null && promotionRaw === null && restartRaw === null &&
            practiceRestartRaw === null && nextPendingRenewal === undefined);
          const pending = object(JSON.parse(journalRaw));
          const kind = classifyUpgradeJournal(pending, {
            installationId: originalPlan.installationId,
            durableScope,
            originalPlanDigest,
            originalNativeDigest: originalDigest,
            generation,
            upgradeDigest,
            releaseSha256: upgradeReleaseSha256,
          });
          if (kind === "startup" || kind === "rollback_startup") {
            const finalEntries = await readdir(planDirectory);
            assert(!discussionBlockingRecovery.some(name => finalEntries.includes(name)));
            await verifyGen1OriginalNativeIfPresent(planDirectory, finalEntries, generation, originalDigest);
            if (finalEntries.includes(RESTORE_COMPLETED)) {
              await verifyPlanDirectoryRestoreReceipt({
                planDirectory,
                maintenanceDirectory,
                generation,
                original,
                originalPlan,
                originalPlanDigest,
                originalDigest,
                durableScope,
                trust,
                launchCanonicalDigest,
                originalReleaseDigest,
                upgradeDigest,
                upgradeReleaseSha256,
                previousUpgradeDigest,
                startupJournal: kind === "startup" ? pending : undefined,
                rollbackJournal: kind === "rollback_startup" ? pending : undefined,
                allowStartupRemoval: kind === "startup",
              });
            }
            assert(!opened && ready() && !stopped());
            return { status: 425 as const };
          }
          assert(kind === "pre_stop");
          hold = true;
        } else if (practiceRestartRaw !== null) {
          assert(cutoverRaw === null && promotionRaw === null && restartRaw === null && nextPendingRenewal === undefined);
          verifyPrivatePracticeRestartIntent(practiceRestartRaw, originalPlan);
          hold = true;
        } else if (cutoverRaw !== null) {
          assert(restartRaw === null);
          const pin = renewalCutoverPinFromBytes(cutoverRaw);
          const archivedRaw = await readPrivateText(
            join(planDirectory, "renewal-archives", pin, "web2-renewal-promotion.json"),
            16 * 1024 ** 2,
          );
          if (promotionRaw !== null) assert(promotionRaw === archivedRaw);
          const expected = await verifyRenewalPromotion(archivedRaw, originalPlan, trust);
          const appliedRaw = await readPrivateText(join(planDirectory, "web2-publishing-activation-applied.json"), 2 ** 20);
          verifyPublishingActivationApplied(appliedRaw, originalPlan, expected);
          assert(bootActivationBytes !== undefined);
          verifyBootActivationDigest(bootActivationBytes, [expected.activationDigest]);
          nextPendingRenewal = mergeRenewalExpectation(nextPendingRenewal, {
            pin,
            activationDigest: expected.activationDigest,
            ...(expected.privatePracticeActivationDigest !== undefined
              ? { privatePracticeActivationDigest: expected.privatePracticeActivationDigest }
              : {}),
          });
          hold = true;
        } else if (restartRaw !== null) {
          const expected = verifyPublishingRestartIntent(restartRaw, originalPlan);
          if (promotionRaw !== null) {
            const promo = await verifyRenewalPromotion(promotionRaw, originalPlan, trust);
            assert(promo.activationDigest === expected.activationDigest &&
              promo.privatePracticeActivationDigest === expected.privatePracticeActivationDigest);
          }
          nextPendingRenewal = mergeRenewalExpectation(nextPendingRenewal, expected);
          hold = true;
        } else if (promotionRaw !== null) {
          const expected = await verifyRenewalPromotion(promotionRaw, originalPlan, trust);
          if (bootActivationBytes !== undefined) {
            verifyBootActivationDigest(bootActivationBytes, [expected.previousActivationDigest, expected.activationDigest]);
          }
          const preRestart = bootActivationBytes !== undefined &&
            nativeDigest(object(JSON.parse(bootActivationBytes)).body) === expected.previousActivationDigest;
          nextPendingRenewal = mergeRenewalExpectation(nextPendingRenewal, {
            activationDigest: expected.activationDigest,
            ...(expected.privatePracticeActivationDigest !== undefined
              ? { privatePracticeActivationDigest: expected.privatePracticeActivationDigest }
              : {}),
            ...(preRestart ? { preRestart: true } : {}),
          });
          hold = true;
        } else if (nextPendingRenewal !== undefined) {
          if (!nextPendingRenewal.preRestart) {
            const appliedRaw = await readPrivateText(join(planDirectory, "web2-publishing-activation-applied.json"), 2 ** 20);
            verifyPublishingActivationApplied(appliedRaw, originalPlan, nextPendingRenewal);
            if (nextPendingRenewal.pin) {
              const archivedRaw = await readPrivateText(
                join(planDirectory, "renewal-archives", nextPendingRenewal.pin, "web2-renewal-promotion.json"),
                16 * 1024 ** 2,
              );
              const verified = await verifyRenewalPromotion(archivedRaw, originalPlan, trust);
              assert(verified.activationDigest === nextPendingRenewal.activationDigest &&
                verified.privatePracticeActivationDigest === nextPendingRenewal.privatePracticeActivationDigest);
            }
            assert(bootActivationBytes !== undefined);
            verifyBootActivationDigest(bootActivationBytes, [nextPendingRenewal.activationDigest]);
          } else {
            const appliedRaw = await readOptionalStrictPlan(join(planDirectory, "web2-publishing-activation-applied.json"));
            if (appliedRaw !== null) {
              assert(object(JSON.parse(appliedRaw)).activationDigest !== nextPendingRenewal.activationDigest);
            }
          }
          nextPendingRenewal = undefined;
        }
        const finalEntries = await readdir(planDirectory);
        assert(!discussionBlockingRecovery.some(name => finalEntries.includes(name)));
        await verifyGen1OriginalNativeIfPresent(planDirectory, finalEntries, generation, originalDigest);
        if (journalRaw === null) {
          assert(!initialEntries.includes(RESTORE_COMPLETED) || finalEntries.includes(RESTORE_COMPLETED));
        }
        if (finalEntries.includes(RESTORE_COMPLETED)) {
          await verifyPlanDirectoryRestoreReceipt({
            planDirectory,
            maintenanceDirectory,
            generation,
            original,
            originalPlan,
            originalPlanDigest,
            originalDigest,
            durableScope,
            trust,
            launchCanonicalDigest,
            originalReleaseDigest,
            upgradeDigest,
            upgradeReleaseSha256,
            previousUpgradeDigest,
          });
        }
        assert(ready() && !stopped());
        pendingRenewal = nextPendingRenewal;
        return { status: hold ? 423 : 200, expiresAt: live.expiresAt, entries: finalEntries };
      }
      const decision = await inspect();
      const result = await consume(decision, opened);
      if (decision.status === 200 && !signal?.aborted) opened = true;
      return result;
    });
  };
}

export function createDiscussionLaunchHandler(options: DiscussionLaunchHandlerOptions) {
  const { digest, stopped } = options;
  const decide = createLaunchTransition(options);
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store");
    try {
      const match = req.method === "GET" ? /^\/current\?nonce=([0-9a-f]{64})$/.exec(req.url ?? "") : null;
      assert(match && !stopped());
      const nonce = match[1]!;
      const outcome = await decide(async decision => decision);
      if (res.destroyed || res.headersSent) return;
      if (outcome.status === "unready" || outcome.status === 425) return void res.writeHead(425).end();
      const body = { digest, expiresAt: outcome.expiresAt, nonce };
      res.writeHead(outcome.status, { "content-type": "application/json" }).end(JSON.stringify(
        outcome.status === 423 ? { status: "cutover", ...body } : body,
      ));
    } catch {
      if (!res.destroyed && !res.headersSent) res.writeHead(503).end();
    }
  };
}

// Private, selected serve boot only. Supply the launcher's verified snapshot,
// including the pre-spawn expectedCollectorLoaded result, independently of
// comments. Readiness includes the matching child reply and post-ready checks.
interface CollectorLaunchOptions extends Pick<DiscussionLaunchHandlerOptions,
  "planDirectory" | "generation" | "upgradeDigest" | "upgradeReleaseSha256" | "previousUpgradeDigest" |
  "ready" | "stopped" | "admission"> {
  bootId: string;
  original: Web2NativeOriginal;
  launchCanonicalDigest: string;
  maintenanceDirectory: string;
  bootActivationBytes: string;
  practiceActivationDigest: string | null;
  expectedLoaded: string;

  // Mandatory independent reconciliation on EVERY attempt, including cold
  // start. Authenticate the actual child and active storage, current signed
  // selection and grant, settled target and recovery, former writer retirement
  // on return and applied bytes against live instances under the host guard.
  // Bound expiry by all authorizations. Revoke on any change through drain.
  // Never derive this result from launch inputs or historical container IDs.
  verifyCurrent(signal: AbortSignal): Promise<{
    bootId: string;
    generation: number;
    launchCanonicalDigest: string;
    loaded: string;
    currentGrantSha256: string;
    activationDigest: string;
    settled: true;
    returnClear: true;
    publishingReceiptSha256: string;
    practice: "unselected" | { activationDigest: string; receiptSha256: string };
    expiresAt: number;
    lost: AbortSignal;
  }>;
}

export function createCollectorLaunchAdmission(options: CollectorLaunchOptions) {
  const { original, bootId, generation, launchCanonicalDigest, expectedLoaded, bootActivationBytes,
    practiceActivationDigest, planDirectory, maintenanceDirectory, ready, stopped, admission, verifyCurrent } = options;
  const originalPlan = original.record.body, trust = original.trust;
  const originalPlanDigest = canonicalDigest(originalPlan);
  const snapshot = { ...options, originalPlan, trust, originalPlanDigest, durableScope: original.durableScope,
    originalDigest: nativeDigest(original), originalReleaseDigest: nativeDigest(original.release) };
  const decide = createLaunchTransition(snapshot);
  const digest = (value: unknown) => typeof value === "string" && DISCUSSION_HEX64.test(value);
  assert(digest(bootId) && digest(launchCanonicalDigest) && Number.isSafeInteger(generation) && generation > 0 &&
    (options.upgradeDigest === undefined ? generation === originalPlan.generation :
      digest(options.upgradeDigest) && generation > originalPlan.generation) &&
    (practiceActivationDigest === null || digest(practiceActivationDigest)));
  const expected = object(JSON.parse(expectedLoaded));
  exact(expected, ["bootId", "digest"]);
  assert(expected.bootId === bootId && digest(expected.digest));

  return (signal: AbortSignal) => decide(async (decision, opened) => {
    // Fulfill without a grant on local shutdown. The lifetime checks this
    // same signal before interpreting the result and latches any rejection.
    const live = () => ready() && !stopped();
    if (signal.aborted) return "pending" as const;
    assert(live() && decision.status !== "unready");
    await assertStartAllowed(maintenanceDirectory);
    if (signal.aborted) return "pending" as const;
    if (decision.status !== 200) {
      assert(!opened && live());
      return "pending" as const;
    }
    assert(live() && Number.isSafeInteger(decision.expiresAt) && decision.expiresAt > Date.now());
    const { loaded, currentGrantSha256, settled, returnClear, activationDigest, publishingReceiptSha256,
      practice, lost, expiresAt, ...identity } = await verifyCurrent(signal);
    assert(identity.bootId === bootId && identity.generation === generation &&
      identity.launchCanonicalDigest === launchCanonicalDigest && loaded === expectedLoaded &&
      settled === true && returnClear === true && digest(activationDigest) &&
      lost instanceof AbortSignal && !lost.aborted);
    if (signal.aborted) return "pending" as const;
    assert(live());
    verifyBootActivationDigest(bootActivationBytes, [activationDigest]);
    const activation = web2PublishingActivationBody(
      verifyRecord(JSON.parse(bootActivationBytes) as SignedRecord<unknown>, trust), originalPlan);
    const grant = activation.attachment.selection.grant;
    assert(currentGrantSha256 === grant.sha256);
    // Compare the exact bytes reconciled independently. A readable or
    // self-consistent row alone says nothing about the current writer.
    const receipt = async (kind: string, pin: string, applied: string) => {
      const bytes = await readPrivateBytes(join(planDirectory, `web2-${kind}-activation-applied.json`));
      assert(hash(bytes) === pin);
      const row = object(JSON.parse(bytes.toString("utf8")));
      assert(row.schema === `pirate.web2-${kind}-activation-applied/1` && row.planId === originalPlan.planId &&
        row.planDigest === originalPlanDigest && row.activationDigest === applied &&
        Array.isArray(row.containers) && row.containers.length > 0);
    };
    await receipt("publishing", publishingReceiptSha256, activationDigest);
    if (practiceActivationDigest === null) assert(practice === "unselected");
    else {
      assert(practice !== "unselected" && practice.activationDigest === practiceActivationDigest);
      await receipt("private-practice", practice.receiptSha256, practiceActivationDigest);
    }

    const { entries } = decision;
    assert(await verifyDiscussionServeRecovery({ ...snapshot, entries }));
    const current = await admission();
    await assertStartAllowed(maintenanceDirectory);
    const final = await readdir(planDirectory);
    const holds = [...discussionBlockingRecovery, ...discussionUpgradeStaging, ...discussionRenewalFiles,
      "web2-upgrade-journal.json"];
    if (practice === "unselected") holds.push("web2-private-practice-activation-applied.json");
    assert(!holds.some(name => entries.includes(name) || final.includes(name)) &&
      entries.includes(RESTORE_COMPLETED) === final.includes(RESTORE_COMPLETED));
    const now = Date.now();
    const bounds = [expiresAt, decision.expiresAt, current.expiresAt, grant.expiresAt * 1000];
    assert(current.generation === generation && grant.validFrom * 1000 <= now &&
      bounds.every(value => Number.isSafeInteger(value) && value > now) && !lost.aborted);
    if (signal.aborted) return "pending" as const;
    assert(live());
    return { applied: true as const, bootId, generation, expiresAt: Math.min(...bounds), lost };
  }, signal);
}

export interface Web2LaunchConfiguration {
  schema: "pirate.linux-web2-launch/1";
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  trust: TrustAnchor;
  currentAdmissionFile: string;
  minimumGeneration: number;
  privateRuntimeDirectory: string;
  maintenanceDirectory: string;
  upgradeDigest?: string;
}
async function writeExclusive(path: string, value: string) {
  const file = await open(
    path,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
}

// Exact labels only. Even a short code or assertion message can contain input.
const launchErrors = new Set([
  "ENOENT", "EACCES", "EPERM", "EEXIST", "ENOSPC", "EIO",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "web2_pirate_names_signing_key_lost_public_key_exists",
  "exact_web2_launch_configuration_required", "backend_private_file_required",
  "record_issuer_mismatch", "record_signature_invalid", "web2_release_required",
  "application_release_identity_changed", "web2_upgrade_digest_invalid",
  "web2_launch_upgrade_binding_changed", "web2_launch_upgrade_release_mismatch",
  "web2_launch_private_practice_learning_contract_mismatch",
  "web2_launch_private_practice_learning_contract_required",
  "deployment_in_maintenance_reconcile_original_operation",
  "web2_host_admission_binding_changed", "web2_host_admission_expired",
  "web2_install_plan_revoked", "install_safe_view_unavailable",
  "web2_safe_block_stale", "web2_waiting_network_confirmation",
  "web2_activation_transaction_pending", "web2_activation_receipt_mismatch", "install_chain_reorganized",
  "install_directory_unavailable",
  "install_authority_expired_during_read",
  "install_current_authority_changed", "install_posts_source_changed",
  "install_enrollment_authorization_changed", "install_enrollment_authorization_expired",
  "install_registration_event_missing", "removed_install_registration_event",
  "ambiguous_install_registration", "registration_not_confirmed", "controller_proof_invalid",
  "original_install_registration_not_safe", "original_install_transaction_mismatch",
  "original_install_transaction_unavailable", "unadmitted_install_deployment",
  "web2_activation_transaction_mismatch", "wrong_application_chain", "public_ipfs_unavailable",
  "directory_binding_changed", "directory_code_changed", "directory_not_confirmed",
  "directory_chain_reorganized", "directory_checkpoint_reorganized",
  "directory_registration_event_missing", "directory_registration_event_mismatch",
  "directory_state_event_mismatch", "directory_verification_snapshot_mismatch",
  "directory_safe_block_unavailable", "directory_receipt_authentication_failed",
  "directory_receipt_status_unknown", "directory_registration_origin_or_registrar_missing",
  "original_directory_transaction_mismatch", "registration_plan_changed",
  "configuration_event_mismatch", "configuration_history_conflict", "configuration_history_missing",
  "configuration_not_canonical", "invalid_directory_configuration",
  "origin_configuration_event_missing", "origin_event_provenance_changed",
  "web2_live_feed_key_invalid", "web2_pirate_names_signing_key_invalid",
  "web2_drawing_key_conflict", "web2_drawing_key_location_refused",
  "web2_drawing_key_private_file_required", "web2_drawing_key_mismatch",
  "web2_telegram_bot_token_invalid", "web2_telegram_webhook_secret_invalid",
  "community_telegram_socket_required",
  "community_dance_renderer_socket_required", "unconfigured_native_fixture_origin",
  "community_dance_renderer_unhealthy", "community_dance_renderer_ffmpeg_unpinned",
  "web2_native_binary_changed", "web2_native_cancelled", "native_child_pid_unavailable",
  "native_birth_unavailable_custody_retained", "native_process_identity_changed",
  "native_spawn_unknown_custody_retained", "native_terminal_unknown_custody_retained",
  "web2_native_lifetime_remains", "web2_native_unclean_exit", "actual_native_process_unavailable",
  "web2_initialize_response_limit", "web2_initialize_request_timeout",
  "web2_initialize_http_non_200", "actual_web2_startup_required",
  "web2_upgrade_initialize_receipt_mismatch", "unexpected_web2_native_exit",
  "discussion_launch_invalid", "discussion_policy_changed",
  "discussion_official_transport_required", "discussion_binding_invalid",
  "reserved_discussion_binding", "discussion_serve_required",
]);

export function launchDiagnostics() {
  const started = performance.now();
  return {
    phase: "preflight",
    step: "configuration",
    reported: false,
    failure(error: unknown) {
      this.reported = true;
      let reason = "unknown";
      try {
        const { code, message } = (error ?? {}) as NodeJS.ErrnoException;
        if (code && launchErrors.has(code)) reason = code;
        else if (launchErrors.has(message)) reason = message;
      } catch {
        // A thrown value can have throwing accessors.
      }
      try {
        console.error(JSON.stringify({
          event: "web2-launch-failed",
          phase: this.phase,
          step: this.step,
          elapsedMs: Math.min(2_147_483_647, Math.floor(performance.now() - started)),
          error: reason,
        }));
      } catch {
        // Diagnostics must never interfere with ownership or replace the failure.
      }
    },
  };
}

export const DEFAULT_STALE_SAFE_POLL_MS = WEB2_STALE_SAFE_POLL_INTERVAL_MS;
export const DEFAULT_STALE_SAFE_MAX_WAIT_MS = WEB2_STALE_SAFE_MAX_WAIT_MS;

export interface Web2StaleSafeWaitOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
  signal?: AbortSignal;
  nowMs?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWait?: (info: {
    attempt: number;
    code: string;
    elapsedMs: number;
    waitMs: number;
  }) => void;
}

export function isTransientStaleSafeLaunchError(error: unknown): boolean {
  // A replaced block can briefly take a first activation off the chain. The
  // signed record names that transaction, so wait for it like a late block.
  return isStaleSafeError(error) ||
    (error instanceof CommunityError && error.code === "web2_activation_transaction_pending");
}

async function defaultStaleSafeSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw error;
  }
}

export async function waitForFreshWeb2Enrollment<T>(
  authenticate: () => Promise<T>,
  options: Web2StaleSafeWaitOptions = {},
): Promise<T> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_STALE_SAFE_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_STALE_SAFE_MAX_WAIT_MS;
  const nowMs = options.nowMs ?? Date.now;
  const sleep = options.sleep ?? defaultStaleSafeSleep;
  const signal = options.signal;
  assert(
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0,
    "invalid_stale_safe_poll_interval",
  );
  assert(
    Number.isFinite(maxWaitMs) && maxWaitMs >= 0,
    "invalid_stale_safe_max_wait",
  );
  const startedAt = nowMs();
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason ?? Error("web2_native_cancelled");
    }
    attempt += 1;
    try {
      return await authenticate();
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? Error("web2_native_cancelled");
      }
      if (!isTransientStaleSafeLaunchError(error)) {
        throw error;
      }
      const elapsedMs = Math.max(0, nowMs() - startedAt);
      const remainingMs = maxWaitMs - elapsedMs;
      if (remainingMs <= 0) {
        throw createStaleSafeWaitingError({
          waitedMs: elapsedMs,
          budgetMs: maxWaitMs,
          ...(typeof (error as { code?: unknown }).code === "string"
            ? { lastCode: (error as { code: string }).code }
            : {}),
        });
      }
      const waitMs = Math.min(pollIntervalMs, remainingMs);
      options.onWait?.({
        attempt,
        code: (error as { code: string }).code,
        elapsedMs,
        waitMs,
      });
      try {
        await sleep(waitMs, signal);
      } catch (sleepError) {
        if (signal?.aborted) {
          throw signal.reason ?? Error("web2_native_cancelled");
        }
        throw sleepError;
      }
    }
  }
}

/** The same wait beside an app that already serves. A slow chain is no reason to
 * stop that one, so this has no limit of its own. It ends with the app, with a
 * cancelled launch, and with every answer other than a safe block that is late. */
export async function waitBesideWeb2App<T>(
  authenticate: () => Promise<T>,
  ended: Promise<unknown>,
  options: Web2StaleSafeWaitOptions = {},
): Promise<T> {
  const app = new AbortController();
  void ended.then(() => app.abort(Error("unexpected_web2_native_exit")));
  return waitForFreshWeb2Enrollment(authenticate, {
    ...options,
    maxWaitMs: Number.MAX_SAFE_INTEGER,
    signal: options.signal ? AbortSignal.any([options.signal, app.signal]) : app.signal,
  });
}

export async function runWeb2Native(
  configPath: string,
  options?: Web2StaleSafeWaitOptions,
) {
  const progress = launchDiagnostics();
  try {
    await launch(configPath, progress, options);
  } catch (error) {
    if (!progress.reported) progress.failure(error);
    throw error;
  }
}

/** The node or a gateway gave no answer. fetch reports a lost connection or
 * body as TypeError and an attempt's own deadline as TimeoutError. */
const unanswered = (error: unknown) => error instanceof TypeError ||
  (error instanceof DOMException && error.name === "TimeoutError");

/** Ask again a bounded number of times when a read got no answer. Any answer,
 * including a revert, a refusal or wrong content, returns on first sight. */
async function readAgain(
  read: () => Promise<Response>,
  sleep: typeof defaultStaleSafeSleep,
  signal?: AbortSignal | null,
) {
  for (let attempt = 0; ; attempt++) {
    const wait = READ_RETRY_DELAYS_MS[attempt];
    try {
      const response = await read();
      if (wait === undefined || !(response.status === 429 || response.status >= 500))
        return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      if (wait === undefined || signal?.aborted || !unanswered(error)) throw error;
    }
    await sleep(wait, signal ?? undefined);
  }
}

const RPC_ATTEMPT_MS = 10_000;
const CONFIGURATION_BYTES = 65_536;

const retryableRpcBody = (body: unknown): boolean => {
  try {
    const parsed: unknown = JSON.parse(String(body));
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    return (
      calls.length > 0 &&
      calls.every((call) =>
        RETRYABLE_READ_METHODS.has(String((call as { method?: unknown })?.method)),
      )
    );
  } catch {
    return false;
  }
};

/** Batched read-only RPC fetch for startup: retries only retryable read methods
 * with a per-attempt deadline, enforces the 10 MiB cap inside each batch
 * attempt, and normalizes whole-batch throttling and batch-size refusals. */
export function startupRpcFetch(
  send: typeof fetch,
  sleep = defaultStaleSafeSleep,
): typeof fetch {
  const once = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const deadline = AbortSignal.timeout(RPC_ATTEMPT_MS);
    const response = await send(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (String(init?.body).startsWith("[")) {
      return normalizeBatchRpcResponse(response, init);
    }
    // Read the body here, so a connection lost halfway is also retried.
    if (!response.ok) return response;
    return new Response(await response.arrayBuffer(), response);
  };
  const retryRead: typeof fetch = (input, init) =>
    retryableRpcBody(init?.body)
      ? readAgain(() => once(input, init), sleep, init?.signal)
      : once(input, init);
  return readBatchingFetch(retryRead);
}

/** Startup reads the chain and the configuration many times, so one lost read
 * must not stop it. Callers still verify every answer. This client only reads. */
export function startupReads(
  deployment: CommunityDeploymentProfile,
  send: typeof fetch,
  sleep = defaultStaleSafeSleep,
) {
  return {
    client: createPublicClient({
      transport: http(deployment.rpcUrl, {
        // viem would also repeat some JSON-RPC errors, which are answers.
        retryCount: 0,
        timeout: 35_000,
        fetchFn: startupRpcFetch(send, sleep),
      }),
    }),
    content: communityIpfsTransport(deployment, (request) => readAgain(async () => {
      const response = await send(request);
      return response.ok
        ? new Response(await readBounded(response, CONFIGURATION_BYTES), response)
        : response;
    }, sleep, request.signal)),
  };
}

/** The installer writes a restart record before it restarts the site for an
 * approval and a receipt afterwards. Both stay with the installed plan. */
async function publishingRestartApproved(planDirectory: string) {
  for (const name of [
    "web2-publishing-activation-applied.json",
    "web2-publishing-activation-restart.json",
  ])
    try {
      await readPrivateText(join(planDirectory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  return false;
}

// Snapshot before spawn. The installed release and native records were
// verified above the render call. Never take inputs from the child's reply.
export async function expectedCollectorLoaded(
  graph: NativeGraph, mode: "initialize" | "serve", bootId: string,
  release: { original: string; upgrade: string | null; generation: number; upgradeDigest: string | undefined },
  practiceActivationDigest: string | null, admissionFile: string,
) {
  try {
    const inputs = collectorInputs(graph, mode, practiceActivationDigest);
    if (!inputs) return;
    const { original, upgrade, generation, upgradeDigest } = release;
    const { file, ...profile } = inputs;
    if (file !== join(dirname(admissionFile), "web2-publishing-activation.json")) throw Error();
    const activation = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readPrivateBytes(file));
    const texts = loadedTexts({ original, upgrade, deployment: graph.directoryRuntimeBinding, activation, ...profile });
    const upgraded = upgrade === null ? undefined : await web2NativeUpgrade(upgrade, original);
    const installed = upgraded?.original ?? await web2NativeOriginal(original);
    if (upgradeDigest !== upgraded?.upgradeDigest || generation !== (upgraded?.upgrade ?? installed).record.body.generation)
      throw Error();
    const signed = object(JSON.parse(activation));
    exact(signed, ["schema", "keyId", "body", "signature"]);
    web2PublishingActivationBody(verifyRecord(signed as unknown as SignedRecord<unknown>, installed.trust), installed.record.body);
    return await loadedProof(bootId, installed.record.body.generation, generation, texts);
  } catch { throw Error("collector_loaded_invalid"); }
}

export async function checkCollectorLoaded(socketPath: string, expected: string, exited: Promise<unknown>) {
  const ended = new AbortController();
  const abort = () => ended.abort();
  void exited.then(abort, abort);
  try {
    await new Promise<void>((resolve, reject) => {
      const req = get({ socketPath, path: "/loaded", agent: false, maxHeaderSize: 4096,
        signal: AbortSignal.any([ended.signal, AbortSignal.timeout(5000)]) }, res => {
        res.once("error", reject);
        if (res.statusCode !== 200) { res.destroy(); reject(); return; }
        let body = "";
        res.on("data", (chunk: Buffer) => {
          if (body.length + chunk.length > 192) { res.destroy(); reject(); return; }
          body += chunk.toString("latin1");
        });
        res.once("end", () => res.complete && body === expected && !ended.signal.aborted ? resolve() : reject());
      });
      req.once("error", reject);
      req.once("upgrade", (_response, socket) => { socket.destroy(); reject(); });
    });
  } catch { throw Error("collector_loaded_mismatch"); }
}

/** The configuration of one boot. `practiceDigest` stands only for a boot whose
 * expected state was read. Only then may the application ask this server's
 * service about collection. */
export function renderWeb2Boot(graph: NativeGraph, { mode, bootId, socket, nativeOriginalFile, nativeUpgradeFile,
  privateLive, discussion, practiceDigest }: {
  mode: "initialize" | "serve"; bootId: string; socket: string; nativeOriginalFile: string; nativeUpgradeFile?: string;
  privateLive?: { generation: number; originalDigest: string; feedOwner: string };
  discussion?: DiscussionLaunch; practiceDigest?: string | null;
}) {
  const speech = graph.applicationBindings.some(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON") ||
    web2TelegramUsesSpeechService(graph) ||
    (!graph.secretBindings.some(b => b.name === "ALIGNMENT_ELEVENLABS_API_KEY") &&
      existsSync(communitySpeechSocket(graph.readbackKeyFile)));
  const danceRenderer = graph.actors.some(a => a.bindings.some(b => b.service === "community-dance-renderer"));
  return renderFullNativeConfig(graph, mode, bootId, nativeOriginalFile, socket, true, speech,
    web2TelegramIsWizardManaged(graph), danceRenderer, nativeUpgradeFile, graph.stateRoots.configuration!,
    privateLive && { ...privateLive, bootLocal: true, author: true }, discussion, practiceDigest,
    practiceDigest === undefined ? undefined : collectorCallbackSocket(graph, socket));
}

// This comparison has no authority over site availability or collection.
function collectorUnavailable() {
  try { console.warn("collector_loaded_unavailable"); } catch { /* keep serving */ }
}

async function launch(
  configPath: string,
  progress: ReturnType<typeof launchDiagnostics>,
  options?: Web2StaleSafeWaitOptions,
) {
  const launchBytes = await readPrivateBytes(configPath, 16 * 1024 ** 2);
  const config: Web2LaunchConfiguration = JSON.parse(launchBytes.toString("utf8"));
  assert(config.schema === "pirate.linux-web2-launch/1");
  assert.deepEqual(Object.keys(config).sort(), [
    "applicationRelease",
    "currentAdmissionFile",
    "maintenanceDirectory",
    "minimumGeneration",
    "privateRuntimeDirectory",
    "release",
    "schema",
    "trust",
    ...(Object.hasOwn(config, "upgradeDigest") ? ["upgradeDigest"] : []),
  ]);
  progress.step = "release";
  const verificationScope = createInstalledArtifactVerificationScope();
  const release = await verifyInstalledRelease(
    config.release,
    config.trust,
    verificationScope,
  );
  assert(
    release.schema === "pirate.complete-linux-web2-release/1",
    "web2_release_required",
  );
  assert(
    canonicalDigest(config.applicationRelease.body) ===
      canonicalDigest(web2ApplicationReleaseBody(release)),
    "application_release_identity_changed",
  );
  progress.step = "original";
  const signed = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(release.graph.stateRoots.configuration!, "web2-original.json"),
  );
  let original: Web2NativeOriginal;
  let upgradeRaw: string | undefined;
  let activePlan: Web2InstallPlan;
  if (config.upgradeDigest !== undefined) {
    progress.step = "upgrade";
    assert(/^[a-f0-9]{64}$/.test(config.upgradeDigest), "web2_upgrade_digest_invalid");
    const originalRecord = await readPrivateJSON<Web2NativeOriginal>(
      join(release.graph.stateRoots.configuration!, "web2-original-native.json"),
    );
    const upgradeRecord = await readPrivateJSON<Web2NativeUpgrade>(
      join(release.graph.stateRoots.configuration!, "web2-upgrade.json"),
    );
    const originalJson = nativeCanonical(originalRecord);
    upgradeRaw = nativeCanonical(upgradeRecord);
    const verified = await web2NativeUpgrade(upgradeRaw, originalJson);
    assert(
      verified.upgradeDigest === config.upgradeDigest &&
        canonicalDigest(verified.original.record) === canonicalDigest(signed) &&
        canonicalDigest(verified.upgrade.release) === canonicalDigest(config.applicationRelease) &&
        verified.upgrade.record.body.releaseArtifactDigest === release.artifactDigest &&
        verified.upgrade.record.body.releaseSourceDigest === release.sourceDigest &&
        canonicalDigest(verified.original.trust) === canonicalDigest(config.trust),
      "web2_launch_upgrade_binding_changed",
    );
    assert(
      (await realpath(release.graph.migrationPlanFile)) === release.graph.migrationPlanFile,
      "web2_launch_upgrade_release_mismatch",
    );
    const migrationBytes = await readFile(release.graph.migrationPlanFile);
    assert.equal(
      hash(migrationBytes),
      release.files["migration-plan.json"],
      "web2_launch_upgrade_release_mismatch",
    );
    const migrationPlan = JSON.parse(migrationBytes.toString("utf8")) as {
      releaseSha256?: string;
    };
    assert(
      migrationPlan.releaseSha256 === verified.upgrade.releaseSha256,
      "web2_launch_upgrade_release_mismatch",
    );
    original = verified.original;
    activePlan = verified.upgrade.record.body;
  } else {
    original = {
      schema: "pirate.web2-native-application-original/1",
      record: signed,
      release: config.applicationRelease,
      trust: config.trust,
      durableScope: release.graph.durableScope,
    };
    await web2NativeOriginal(JSON.stringify(original));
    activePlan = original.record.body;
  }
  const plan = activePlan,
    deployment = plan.draft.deployment;
  const privatePracticeActivationFile = join(
    dirname(config.currentAdmissionFile),
    "web2-private-practice-activation.json",
  );
  const readPrivatePracticeActivation =
    async (): Promise<Web2PrivatePracticeActivation | null> => {
      let raw: string;
      try {
        raw = await readPrivateText(privatePracticeActivationFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (raw.length === 0) return null;
      // The activation binds the immutable original plan, which an upgraded
      // generation's active plan supersedes without replacing.
      return web2PrivatePracticeActivationBody(
        verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, config.trust),
        original.record.body,
      );
    };
  progress.step = "private-practice";
  const activePrivatePractice = await readPrivatePracticeActivation();
  let graph = release.graph;
  // Approval 3 leaves its signed grant beside a running site that still waits
  // for approval 4. A restart in between must not open posting early. Only the
  // installer's restart for an approval, or a signed approval 4, may load it.
  progress.step = "publishing";
  if (!activePrivatePractice && !(await publishingRestartApproved(release.graph.stateRoots.configuration!)))
    graph = {
      ...graph,
      applicationBindings: graph.applicationBindings.filter(
        (binding) => binding.name !== "WEB2_PUBLISHING_ACTIVATION_JSON",
      ),
    };
  if (activePrivatePractice) {
    const produced = buildWeb2PrivatePracticeFromPolicy(
      deployment,
      release.graph.durableScope,
      activePrivatePractice.privatePractice,
    );
    graph = applyWeb2PrivatePracticeToGraph(graph, produced).graph;
    if (activePrivatePractice.danceOwnerContextExpiresAtSeconds !== undefined) {
      graph = {
        ...graph,
        applicationBindings: [
          ...graph.applicationBindings,
          {
            name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT",
            text: String(activePrivatePractice.danceOwnerContextExpiresAtSeconds),
          },
        ],
      };
    }
  }
  const {
    communityId: _id,
    communityKey: _key,
    installationId: _installation,
    ...directory
  } = deployment.directoryProfile;
  // The same explicit signed qualification mapping must reach Node's pre-start
  // RPC/content reads as well as Worker egress. Container loopback is not the
  // host fixture. Production graphs have no mapping and keep normal fetch.
  const send: typeof fetch = (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url);
    if (!graph.fixtureTransport) return fetch(request);
    const route = graph.fixtureTransport.routes.find(
      (row) => row.origin === url.origin,
    );
    assert(
      route && graph.allowedOrigins.includes(url.origin),
      "unconfigured_native_fixture_origin",
    );
    return fetch(
      new Request(route.upstream + url.pathname + url.search, request),
      { redirect: "manual" },
    );
  };
  progress.step = "rpc-client";
  const { client, content } = startupReads(deployment, send);
  const launchAbort = new AbortController();
  const waitSignal = options?.signal
    ? AbortSignal.any([launchAbort.signal, options.signal])
    : launchAbort.signal;
  const admission = () =>
    readWeb2HostAdmission({
      path: config.currentAdmissionFile,
      trust: config.trust,
      now: Date.now,
      installationId: plan.installationId,
      draft: plan.draft,
      releaseArtifactDigest: release.artifactDigest,
      targetDigest: plan.targetDigest,
      hostFingerprint: plan.hostFingerprint,
      minimumGeneration: Math.max(config.minimumGeneration, plan.generation),
      planId: plan.planId,
    });
  const current = async (
    stage: "preflight" | "pre-config" | "pre-spawn" | "post-ready",
    wait: typeof waitForFreshWeb2Enrollment = waitForFreshWeb2Enrollment,
  ) => {
    progress.step = stage + "-maintenance";
    await assertStartAllowed(config.maintenanceDirectory);
    progress.step = stage + "-release";
    await verifyInstalledRelease(config.release, config.trust, verificationScope);
    progress.step = stage + "-admission";
    await admission();
    // The chain is read first of all, right before each process starts, and once
    // more when the application is ready. In between nothing starts or opens
    // before the next of these reads, so one here would only repeat the last.
    if (stage === "pre-config" || (stage === "post-ready" && progress.phase === "initialize")) return;
    progress.step = stage + "-practice-binding";
    const privatePracticeBinding = (() => {
      const hasProfile = graph.applicationBindings.some(
        (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      );
      if (!hasProfile) return undefined;
      const studyText = graph.applicationBindings.find(
        (entry) => entry.name === "STUDY_PRIVATE_V5_PROFILE",
      )?.text;
      const danceSourceText = graph.applicationBindings.find(
        (entry) => entry.name === "DANCE_PRIVATE_V2_SOURCE_JSON",
      )?.text;
      const dancePolicyText = graph.applicationBindings.find(
        (entry) => entry.name === "DANCE_PRIVATE_V2_POLICY_JSON",
      )?.text;
      const studyContract = studyText
        ? (JSON.parse(studyText) as { contract?: string }).contract
        : undefined;
      const danceContract = danceSourceText
        ? (
            JSON.parse(danceSourceText) as {
              pin?: { learningRecords?: string };
            }
          ).pin?.learningRecords
        : undefined;
      if (studyContract && danceContract) {
        assert(
          studyContract.toLowerCase() === danceContract.toLowerCase(),
          "web2_launch_private_practice_learning_contract_mismatch",
        );
      }
      const learningContract = (studyContract ?? danceContract) as
        | `0x${string}`
        | undefined;
      assert(
        learningContract && /^0x[0-9a-fA-F]{40}$/.test(learningContract),
        "web2_launch_private_practice_learning_contract_required",
      );
      const configurationRevision = dancePolicyText
        ? (JSON.parse(dancePolicyText) as { configurationRevision?: number })
            .configurationRevision
        : undefined;
      return {
        learningContract: learningContract.toLowerCase() as `0x${string}`,
        ...(configurationRevision !== undefined
          ? { configurationRevision }
          : {}),
      };
    })();
    progress.step = stage + "-enrollment";
    await wait(
      async () => {
        await assertStartAllowed(config.maintenanceDirectory);
        await admission();
        return authenticateWeb2InstallEnrollment(
          {
            client,
            initialSetup: config.minimumGeneration === 1 && await pendingWeb2Setup(client, plan),
            registrationMayMove: registrationRecordedOnInclusion(plan),
            ...(config.minimumGeneration === 1 && plan.generation === 1 &&
              activePrivatePractice?.configurationRevision === 2
              ? { activationTransaction: activePrivatePractice.activationTransactionHash }
              : {}),
            send: content,
            now: () => BigInt(Math.floor(Date.now() / 1000)),
            maxSafeBlockAgeSeconds: BigInt(
              plan.registrationAuthority.maxSafeBlockAgeSeconds,
            ),
            deployment: directory,
            registrar: plan.registrationAuthority.registrar,
            registrarRevision: BigInt(plan.registrationAuthority.registrarRevision),
            ...(privatePracticeBinding
              ? { privatePracticeRevision: privatePracticeBinding }
              : { unsignedActivation: true }),
          },
          plan.draft,
          undefined,
          approvalAcceptedAt(plan),
        );
      },
      {
        ...options,
        signal: waitSignal,
      },
    );
    progress.step = stage + "-admission-recheck";
    await admission();
  };
  let stopped = false,
    active: { stop(): Promise<void>; absent(): boolean } | undefined,
    custodyCleared: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    launchAbort.abort(Error("web2_native_cancelled"));
    const owner = active;
    void owner?.stop().then(
      () => custodyCleared?.(),
      () => {
        process.exitCode = 1;
        if (owner.absent()) {
          custodyCleared?.();
          return;
        }
        process.stderr.write(
          "Native process custody remains held; correct the failure before signalling cleanup again.\n",
        );
      },
    );
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
  await current("preflight");
  progress.step = "state-roots";
  for (const root of Object.values(graph.stateRoots))
    await privateDirectory(root);
  progress.step = "telegram-custody";
  await verifyWeb2TelegramSecretCustody(graph);
  if (web2TelegramIsWizardManaged(graph)) {
    progress.step = "telegram-socket";
    await waitForCommunityTelegramSocket(graph.readbackKeyFile);
  }
  progress.step = "live-custody";
  await verifyWeb2LiveSecretCustody(graph);
  progress.step = "drawing-custody";
  await verifyWeb2DrawingKeyCustody(graph);
  progress.step = "names-custody";
  await verifyWeb2PirateNamesSecretCustody(
    graph,
    deployment.directoryProfile.communityId,
    deployment.origin,
  );
  const communityDanceRenderer = graph.actors.some((actor) =>
    actor.bindings.some((b) => b.service === "community-dance-renderer"),
  );
  if (communityDanceRenderer) {
    progress.step = "dance-renderer";
    const rendererSocket = await verifyCommunityDanceRendererSocket(
      graph.readbackKeyFile,
    );
    const healthRes = await fetchCommunityDanceRendererSocket(
      rendererSocket,
      new Request("https://community-dance-renderer.internal/health", {
        method: "GET",
      }),
      5_000,
    );
    assert(healthRes.ok, "community_dance_renderer_unhealthy");
    const health = (await healthRes.json()) as {
      ok?: boolean;
      ffmpeg?: PinnedFfmpegObservation;
    };
    assert(
      health.ok === true &&
        health.ffmpeg &&
        health.ffmpeg.major === PINNED_FFMPEG_MAJOR &&
        health.ffmpeg.minor === PINNED_FFMPEG_MINOR &&
        typeof health.ffmpeg.ffmpegVersion === "string" &&
        health.ffmpeg.ffmpegVersion === health.ffmpeg.ffprobeVersion &&
        Array.isArray(health.ffmpeg.encoders) &&
        REQUIRED_FFMPEG_ENCODERS.every((enc) =>
          health.ffmpeg!.encoders.includes(enc),
        ),
      "community_dance_renderer_ffmpeg_unpinned",
    );
    process.stderr.write(
      JSON.stringify({
        event: "web2-launch-dance-renderer-verified",
        socketPath: rendererSocket,
        ffmpegVersion: health.ffmpeg.ffmpegVersion,
        ffprobeVersion: health.ffmpeg.ffprobeVersion,
        encoders: health.ffmpeg.encoders,
        at: Date.now(),
      }) + "\n",
    );
  }
  progress.step = "boot-directory";
  const scratch = await createBootDirectory(config.privateRuntimeDirectory);
  const nativeOriginalFile = join(scratch, "web2-original.json");
  const originalText = JSON.stringify(original) + "\n", upgradeText = upgradeRaw ? upgradeRaw + "\n" : null;
  await writeExclusive(nativeOriginalFile, originalText);
  let nativeUpgradeFile: string | undefined;
  if (upgradeText) {
    nativeUpgradeFile = join(scratch, "web2-upgrade.json");
    await writeExclusive(nativeUpgradeFile, upgradeText);
  }
  await syncDirectory(scratch);
  progress.step = "native-binary";
  const executable = join(release.root, "workerd");
  assert(
    (await realpath(executable)) === executable &&
      hash(await readFile(executable)) === release.files.workerd,
    "web2_native_binary_changed",
  );
  let author: ReturnType<typeof openAuthor> | undefined, liveCustody: (() => Promise<void>) | undefined;
  let playback: Awaited<ReturnType<typeof startPrivatePlayback>> | undefined;
  let discussionOwner: ReturnType<typeof createServer> | undefined;
  let discussionReady = false;
  async function phase(mode: "initialize" | "serve") {
    progress.phase = mode;
    progress.step = "start";
    assert(!stopped, "web2_native_cancelled");
    await current("pre-config");
    progress.step = "native-config";
    const placement = mode === "serve" ? graph.privatePlayback : undefined;
    const privateLive = placement && { generation: plan.generation, originalDigest: nativeDigest(original),
      feedOwner: placement.feedOwner.slice(2) };
    const bootId = randomBytes(32).toString("hex"), socket = join(scratch, mode + ".sock");
    let discussion: DiscussionLaunch | undefined;
    // Setup can request both features before the prize profile has been
    // activated. The activation restart supplies that effective profile.
    const request = mode === "serve" ? discussionRequest(graph) : undefined;
    const plans = request && await readdir(graph.stateRoots.configuration!);
    const parsedUpgradeForDiscussion = upgradeRaw ? (JSON.parse(upgradeRaw) as Web2NativeUpgrade) : undefined;
    const recoveryVerified = Boolean(
      request && plans && await verifyDiscussionServeRecovery({
        planDirectory: graph.stateRoots.configuration!,
        maintenanceDirectory: config.maintenanceDirectory,
        entries: plans,
        generation: plan.generation,
        original,
        trust: config.trust,
        launchCanonicalDigest: canonicalDigest(config),
        upgradeDigest: config.upgradeDigest,
        upgradeReleaseSha256: parsedUpgradeForDiscussion?.releaseSha256,
        previousUpgradeDigest: parsedUpgradeForDiscussion?.previousUpgradeDigest,
      }),
    );
    if (request && plans && recoveryVerified &&
        (JSON.parse(request).rewardsAppId === null ||
          graph.applicationBindings.some(b => b.name === "REWARDS_PROFILE_JSON"))) {
      assert(configPath === join(graph.stateRoots.configuration!, "web2-launch.json") &&
        config.minimumGeneration === plan.generation && original.record.body.generation === 1 &&
        plan.installationId === graph.installationId && (await admission()).generation === plan.generation,
        "discussion_launch_invalid");
      discussion = { generation: plan.generation, communityId: plan.draft.enrollment.communityId,
        originalDigest: nativeDigest(original), launchDigest: hash(launchBytes), upgradeDigest: config.upgradeDigest ?? null };
    }
    if (placement && privateLive) {
      const setting = (name: string) => graph.applicationBindings.find(b => b.name === name)!.text!;
      const feedFile = graph.secretBindings.find(b => b.name === "LIVE_SWARM_FEED_PRIVATE_KEY")!.path;
      const feedIdentity = async () => {
        const { dev, ino, ctimeNs } = await lstat(feedFile, { bigint: true });
        return [dev, ino, ctimeNs];
      };
      const pinned = await feedIdentity();
      const reload = () => liveRecords(configPath, graph.stateRoots.configuration!, config.currentAdmissionFile);
      const records = await reload();
      assert.deepEqual(records.launch, config);
      assert.deepEqual(records.record, signed);
      if (upgradeRaw) {
        assert.equal(nativeCanonical(JSON.parse(records.upgrade!)), upgradeRaw);
        assert.deepEqual(JSON.parse(records.original!), original);
      }
      const custody = async () => {
        await refuseLegacyRight(dirname(feedFile));
        const feed = await readPrivateText(feedFile, 4096);
        assert(privateKeyToAccount(feed as `0x${string}`).address.toLowerCase() === placement.feedOwner, "private_live_custody_changed");
        assert.deepEqual(await feedIdentity(), pinned);
        assert.equal((await admission()).generation, plan.generation, "private_live_generation_changed");
        assert.deepEqual(await reload(), records);
      };
      await custody();
      const identity = {
        ...privateLive, hostInstallationId: plan.installationId, durableScope: plan.durableScope,
        nodeUrl: setting("LIVE_SWARM_NODE_URL"), gatewayUrl: setting("LIVE_SWARM_GATEWAY_URL"),
        paidOwner: setting("LIVE_PAID_OWNER"), hostWallet: setting("LIVE_HOST_WALLET"),
      };
      liveCustody = custody;
      author = openAuthor(() => connectAuthor(plan.installationId), { ...identity, bootId }, records, custody);
      playback = await startPrivatePlayback(scratch, config.privateRuntimeDirectory, bootId, identity, placement, author.custody);
      await author.listen(scratch, playback);
    }
    const file = join(scratch, mode + ".capnp");
    let loaded: { expected: string; practiceDigest: string | null } | undefined;
    if (mode === "serve" && Object.hasOwn(graph, "recognitionCollector") &&
        graph.applicationBindings.some(b => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON")) {
      try {
        const practiceDigest = activePrivatePractice ? nativeDigest(activePrivatePractice) : null;
        const expected = await expectedCollectorLoaded(graph, mode, bootId, {
          original: originalText, upgrade: upgradeText, generation: plan.generation, upgradeDigest: config.upgradeDigest,
        }, practiceDigest, config.currentAdmissionFile);
        if (expected !== undefined) loaded = { expected, practiceDigest };
      } catch { collectorUnavailable(); }
    }
    await writeExclusive(
      file,
      renderWeb2Boot(graph, { mode, bootId, socket, nativeOriginalFile, nativeUpgradeFile,
        privateLive, discussion, practiceDigest: loaded?.practiceDigest }),
    );
    await syncDirectory(scratch);
    await current("pre-spawn");
    if (discussion) {
      // Only this boot can answer. Never expose the admission directory, the
      // signed record or a caller-selected path to the application.
      const digest = hash(discussionBinding(graph, bootId, discussion));
      const planDirectory = graph.stateRoots.configuration!;
      const originalPlan = original.record.body;
      const originalPlanDigest = canonicalDigest(originalPlan);
      const originalDigest = nativeDigest(original);
      const upgradeReleaseSha256 = parsedUpgradeForDiscussion?.releaseSha256;
      const activationBinding = graph.applicationBindings.find(b => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON");
      const bootActivationBytes = activationBinding
        ? (activationBinding.text ?? (activationBinding.file ? await readPrivateText(activationBinding.file, 2 ** 20) : undefined))
        : undefined;
      const handle = createDiscussionLaunchHandler({
        digest,
        planDirectory,
        maintenanceDirectory: config.maintenanceDirectory,
        generation: plan.generation,
        original,
        originalPlan,
        originalPlanDigest,
        originalDigest,
        durableScope: original.durableScope,
        trust: config.trust,
        launchCanonicalDigest: canonicalDigest(config),
        originalReleaseDigest: nativeDigest(original.release),
        upgradeDigest: config.upgradeDigest,
        upgradeReleaseSha256,
        previousUpgradeDigest: parsedUpgradeForDiscussion?.previousUpgradeDigest,
        bootActivationBytes,
        ready: () => discussionReady,
        stopped: () => stopped,
        admission,
      });
      const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
        void handle(req, res).catch(() => res.destroy());
      });
      server.on("checkContinue", (_req, res) => res.writeHead(417, { connection: "close" }).end());
      server.maxConnections = 32;
      server.maxRequestsPerSocket = 1;
      server.setTimeout(10_000);
      discussionOwner = server;
      const songSocket = join(scratch, "song.sock");
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(songSocket, resolve);
      });
      try {
        await chmod(songSocket, 0o600);
        const info = await lstat(songSocket);
        assert(info.isSocket() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o600, "discussion_launch_invalid");
      } catch (error) {
        server.closeAllConnections();
        server.close();
        discussionOwner = undefined;
        throw error;
      }
    }
    progress.step = "spawn";
    assert(!stopped, "web2_native_cancelled");
    // The signed graph uses absolute schema/module paths. Cap'n Proto resolves
    // leading-slash imports against an explicit import root, not the host root.
    // Docker does not inherit the host service's UMask. Both workerd
    // phases create durable namespaces lazily, including D1 and the queue.
    // Limit the process-wide change to the synchronous spawn.
    const previousMask = process.umask(0o077);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, ["serve", "--experimental", "--import-path", "/", file], {
        cwd: release.root,
        env: { PATH: "/usr/bin:/bin", TZ: "UTC" },
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
    } finally {
      process.umask(previousMask);
    }
    const terminal = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (error) =>
        resolve({ code: null, signal: null, error }),
      );
    });
    let birth: { pid: number; start: string; parent: number } | undefined;
    const lifetime = () => {
      assert(child.pid, "native_child_pid_unavailable");
      const raw = readFileSync(`/proc/${child.pid}/stat`, "utf8"),
        fields = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
      return { pid: child.pid, start: fields[19]!, parent: Number(fields[1]) };
    };
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        try {
          birth = lifetime();
          assert.equal(birth.parent, process.pid);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    void spawned.catch(() => undefined);
    const owned = () => {
      assert(
        birth && birth.parent === process.pid,
        "native_birth_unavailable_custody_retained",
      );
      assert.deepEqual(lifetime(), birth, "native_process_identity_changed");
    };
    let stopping: Promise<void> | undefined,
      custodyAbsent = false;
    const owner = {
      absent: () => custodyAbsent,
      stop() {
        if (stopping) return stopping;
        stopping = (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            await Promise.race([
              spawned,
              delay(3000, undefined, { ref: false }).then(() => {
                throw Error("native_spawn_unknown_custody_retained");
              }),
            ]);
            owned();
            child.kill("SIGTERM");
            const graceful = await Promise.race([
              terminal,
              // Docker kills the container after 30 s.
              delay(25_000, null, { ref: false }),
            ]);
            if (!graceful) {
              owned();
              child.kill("SIGKILL");
            }
          }
          const result = await Promise.race([
            terminal,
            delay(3000, null, { ref: false }),
          ]);
          assert(result, "native_terminal_unknown_custody_retained");
          if (!child.pid && result.error) {
            custodyAbsent = true;
            throw result.error;
          }
          assert(
            child.pid && (await processIdentity(child.pid)) === null,
            "web2_native_lifetime_remains",
          );
          custodyAbsent = true;
          if (result.error) throw result.error;
          assert(
            result.code === 0 && result.signal === null,
            "web2_native_unclean_exit",
          );
        })().catch((error) => {
          stopping = undefined;
          throw error;
        });
        return stopping;
      },
    };
    // Ownership is reachable before any asynchronous identity or disk read.
    active = owner;
    let primaryFailed = false;
    try {
      await spawned;
      progress.step = "identity";
      const identity = await processIdentity(child.pid!);
      assert(identity && birth, "actual_native_process_unavailable");
      assert.equal(identity.hostStartTicks, birth.start);
      owned();
      await writeExclusive(
        join(scratch, mode + "-process.json"),
        JSON.stringify(identity) + "\n",
      );
      progress.step = "initialize-request";
      const reply = await initializeWeb2Socket(socket, terminal);
      progress.step = "initialize-reply";
      assert(
        reply.initialized === true &&
          (mode === "initialize" || reply.bootId === bootId),
        "actual_web2_startup_required",
      );
      if (mode === "initialize" && config.upgradeDigest !== undefined) {
        assert(
          reply.upgraded === true &&
            reply.upgradeDigest === config.upgradeDigest &&
            reply.generation === activePlan.generation,
          "web2_upgrade_initialize_receipt_mismatch",
        );
      }
      await current("post-ready", mode === "serve"
        ? (authenticate, wait) => waitBesideWeb2App(authenticate, terminal, wait)
        : undefined);
      // Do not delay readback or stop an otherwise healthy site on a failed
      // comparison. Child exit cancels this one bounded private request.
      if (loaded) void checkCollectorLoaded(socket, loaded.expected, terminal).catch(collectorUnavailable);
      // The site's own records decide its start, never an absent author.
      await liveCustody?.();
      progress.step = "readback";
      await writeExclusive(
        join(scratch, mode + "-readback.json"),
        JSON.stringify({
          installationId: plan.installationId,
          ...(privateLive && { generation: plan.generation, originalDigest: privateLive.originalDigest }),
          planDigest: canonicalDigest(plan),
          artifactDigest: release.artifactDigest,
          ...(activePrivatePractice
            ? {
                privatePracticeActivation: {
                  configurationRevision: activePrivatePractice.configurationRevision,
                  activationTransactionHash:
                    activePrivatePractice.activationTransactionHash,
                  learningRecords: activePrivatePractice.learningRecords,
                  ...(activePrivatePractice.danceVerdicts
                    ? { danceVerdicts: activePrivatePractice.danceVerdicts }
                    : {}),
                  ...(activePrivatePractice.danceOwnerContextExpiresAtSeconds !==
                  undefined
                    ? {
                        danceOwnerContextExpiresAtSeconds:
                          activePrivatePractice.danceOwnerContextExpiresAtSeconds,
                      }
                    : {}),
                },
              }
            : {}),
          reply,
        }) + "\n",
      );
      if (mode === "initialize" && graph.stateRoots.readiness) {
        progress.step = "receipt";
        const receiptPath = join(
          graph.stateRoots.readiness,
          "web2-initialize-receipt.json",
        );
        const receiptTmp = join(
          graph.stateRoots.readiness,
          `.web2-init-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
        );
        const receiptBody =
          JSON.stringify({
            schema: "pirate.web2-initialize-receipt/1",
            installationId: plan.installationId,
            durableScope: graph.durableScope,
            generation: activePlan.generation,
            planDigest: canonicalDigest(activePlan),
            artifactDigest: release.artifactDigest,
            releaseSha256: reply.releaseSha256,
            originalDigest: nativeDigest(original),
            upgradeDigest: config.upgradeDigest ?? null,
            reply,
          }) + "\n";
        await writeExclusive(receiptTmp, receiptBody);
        await rename(receiptTmp, receiptPath);
        await syncDirectory(dirname(receiptPath));
      }
      await syncDirectory(scratch);
      if (mode === "serve") {
        discussionReady = Boolean(discussion) && !stopped;
        playback?.start(launchAbort.signal);
        progress.step = "terminal";
        const result = await terminal;
        assert(
          stopped && result.code === 0 && result.signal === null,
          "unexpected_web2_native_exit",
        );
      }
    } catch (error) {
      primaryFailed = true;
      progress.failure(error);
      throw error;
    } finally {
      try {
        discussionReady = false;
        await owner.stop();
      } catch (error) {
        // Report both before a possible custody hold. Keep the first rejection.
        progress.step = "cleanup";
        progress.failure(error);
        if (!primaryFailed) throw error;
      } finally {
        if (custodyAbsent) active = undefined;
      }
    }
  }
  try {
    // The real idempotent initializer checks the retained ledger/original on every
    // boot before queue/scheduler ingress opens. It does not reset application data.
    await phase("initialize");
    const closeDiscussionOwner = async () => {
      const server = discussionOwner;
      discussionOwner = undefined;
      if (!server) return;
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    };
    try { await phase("serve"); } finally {
      discussionReady = false;
      await Promise.all([closeDiscussionOwner(), author?.close(), playback?.close()]);
    }
  } catch (error) {
    if (active) {
      // Keep the actual owner reachable on uncertain cleanup. No fresh process,
      // adoption, automatic retry or false terminal proof follows this failure.
      process.exitCode = 1;
      process.stderr.write(
        "Native launcher retains unresolved child custody; signal this same owner after correcting the failure.\n",
      );
      const hold = setInterval(() => {}, 60000);
      try {
        await new Promise<void>((resolve) => {
          custodyCleared = resolve;
        });
      } finally {
        clearInterval(hold);
      }
    }
    throw error;
  }
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.length !== 3) {
    launchDiagnostics().failure(Error("exact_web2_launch_configuration_required"));
    process.exitCode = 1;
  } else {
    // The CLI must not let Node print the raw rejection, its stack or its cause.
    try {
      await runWeb2Native(process.argv[2]!);
    } catch {
      process.exitCode = 1;
    }
  }
}
