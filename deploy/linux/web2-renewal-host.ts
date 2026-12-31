import {
  inspectPromotionWitness,
  type PromotionTransition,
} from "./web2-renewal-applied.ts";
import {
  inspectAppliedActivation,
  type RenewalController,
} from "./web2-renewal-installed.ts";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { exact, hashJson, insist, object } from "../../packages/community/common.ts";
import type { HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import { readWeb2RenewalRegistration } from "./web2-renewal-registration.ts";
import type { Web2PublishingRenewal } from "../../apps/community-wizard/server/web2-publishing-renewal.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import { verifyUnopenedRestoreReceipt } from "../../services/linux-discussion-policy.ts";
import {
  hash,
  rawDigest,
  privateDirectory,
  privateFile,
  type OperationLease,
} from "./backend-state.ts";
import { discussionRequest } from "./full-native-config.ts";
import {
  canonicalDigest,
  readPrivateBytes,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { FullRelease, Web2BootstrapRelease } from "./installed-release.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import type { ObjectInventoryRecord } from "./web2-append-only-backup.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import {
  readWeb2HostAdmission,
  verifyWeb2HostAdmission,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import { requiresWeb2RecoveryOriginal } from "./web2-recovery-journal.ts";
import {
  applyWeb2PolicyFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../../packages/community/native-business-binding.ts";
import {
  readVerifiedCompletedWeb2Upgrade,
  verifyHostRestoreEvidenceOnHost,
  type CompletedWeb2UpgradeReceipt,
  type UpgradePredecessor,
  type Web2RestoreCompletedReceipt,
} from "./web2-state-preserving-upgrade.ts";

type Host = Awaited<ReturnType<Web2PublishingRenewal["inspect"]>>["host"];
export interface Web2RenewalHostInputs {
  lease: Pick<OperationLease, "assertHeld" | "installationId">;
  now(): number; // Host clock in milliseconds.
  wizardDirectory: string;
  trust: TrustAnchor;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  /** Exact release already verified by the foreground installation owner.
   * Never select this from the launch file being inspected. */
  runningRelease: SignedRecord<FullRelease>;
  publisherPolicy: Readonly<HostedPolicy>;
  managedInputsTrust: TrustAnchor;
  previous: SignedRecord<InstalledWeb2ManagedServiceInputs>;
}
const unsettled = "web2_renewal_host_unsettled";
const same = (a: unknown, b: unknown) =>
  canonicalDigest(a) === canonicalDigest(b);
const limit = 16 * 1024 ** 2;

// Check directory entries, including null files, broken symlinks and staging
// remnants. The binder deliberately creates one empty activation slot.
export function cutoverFence(digest: string) {
  insist(rawDigest(digest), unsettled, 409);
  return (
    JSON.stringify({
      schema: "pirate.web2-renewal-cutover/1",
      archiveDigest: digest,
    }) + "\n"
  );
}

// Recovery keeps immutable predecessors even when a later attempt rolls back.
// Accept only the current upgrade and its linked ancestors. The installed
// projection separately authenticates the active signed records under lease.
// Returns the receipts of the current upgrade and its ancestors.
export async function checkRecoveryHistory(p: Pick<Web2RuntimeBindingPolicy, "bindingDirectory" | "installationId" | "generation"> &
  { graph: Pick<Web2RuntimeBindingPolicy["graph"], "durableScope"> }, names: string[]) {
  const read = <T>(name: string, max = limit) => readPrivateJSON<T>(join(p.bindingDirectory, name), max);
  const current = await read<CompletedWeb2UpgradeReceipt>("web2-upgrade-completed.json");
  const upgrade = await read<Web2NativeUpgrade>("web2-upgrade.json");
  insist(current.installationId === p.installationId &&
    current.durableScope === p.graph.durableScope && current.generation === p.generation &&
    current.upgradeDigest === nativeDigest(upgrade), unsettled, 409);
  const archives = new Map<string, UpgradePredecessor>();
  const restored = "web2-restore-completed.json";
  for (const name of names) {
    if (name === restored) continue;
    const saved = await read<UpgradePredecessor>(name);
    const digest = canonicalDigest(saved);
    insist(name === "web2-upgrade-predecessor-" + digest + ".json" &&
      rawDigest(saved.launchDigest) && rawDigest(saved.successorPolicyDigest) &&
      saved.receipt.upgradeDigest === nativeDigest(saved.upgrade), unsettled, 409);
    archives.set(digest, saved);
  }
  const lineage = new Map<number, CompletedWeb2UpgradeReceipt>();
  let receipt = current, record = upgrade;
  for (;;) {
    lineage.set(receipt.generation, receipt);
    if (!receipt.predecessorDigest) break;
    const prior = archives.get(receipt.predecessorDigest);
    insist(prior && prior.receipt.generation < receipt.generation &&
      prior.receipt.generation === record.previousGeneration &&
      prior.receipt.upgradeDigest === record.previousUpgradeDigest &&
      prior.receipt.successorPolicyDigest === receipt.priorPolicyDigest &&
      prior.successorPolicyDigest === receipt.successorPolicyDigest, unsettled, 409);
    receipt = prior.receipt;
    record = prior.upgrade;
  }
  // Recreating the same generation changes its applied container lifetimes.
  const identity = ({ activationPin: _, ...rest }: CompletedWeb2UpgradeReceipt) => rest;
  for (const saved of archives.values()) {
    const linked = lineage.get(saved.receipt.generation);
    insist(linked && same(identity(saved.receipt), identity(linked)) &&
      linked.originalDigest === current.originalDigest &&
      linked.originalPlanDigest === current.originalPlanDigest &&
      linked.installationId === p.installationId &&
      linked.durableScope === p.graph.durableScope, unsettled, 409);
  }
  if (names.includes(restored)) {
    // It lists every object stored since the upgrade.
    const done = await read<Web2RestoreCompletedReceipt>(restored, Number.POSITIVE_INFINITY);
    const prior = done.predecessorDigest && archives.get(done.predecessorDigest);
    insist(done.schema === "pirate.web2-pre-migration-restore-completed/1" &&
      prior && prior.receipt.generation === p.generation &&
      done.restoredReceiptDigest === canonicalDigest(current) &&
      done.originalDigest === current.originalDigest &&
      done.installationId === p.installationId && done.durableScope === p.graph.durableScope &&
      done.restoredGeneration === p.generation && done.priorPolicyDigest === current.successorPolicyDigest &&
      done.successorPolicyDigest === prior.successorPolicyDigest &&
      done.targetGeneration !== undefined && done.targetGeneration > p.generation &&
      done.upgradeDigest && rawDigest(done.upgradeDigest) &&
      rawDigest(done.backupManifestSha256), unsettled, 409);
  }
  return [...lineage.values()];
}

interface Gen1RecoveryContext {
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  bootstrap: Web2BootstrapRelease;
  runningRelease: SignedRecord<FullRelease>;
  trust: TrustAnchor;
  targetDigest: string;
  now: () => number;
}

const nonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isoTimestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
    value,
  ) &&
  !Number.isNaN(Date.parse(value));

function validInventoryItem(item: unknown): item is ObjectInventoryRecord {
  if (
    item === null ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    Object.getPrototypeOf(item) !== Object.prototype
  ) {
    return false;
  }
  const row = item as Record<string, unknown>;
  const hasBlob = Object.hasOwn(row, "blobRelPath");
  if (Object.keys(row).length !== (hasBlob ? 4 : 3)) return false;
  return (
    typeof row.relativePath === "string" &&
    row.relativePath.length > 0 &&
    nonNegInt(row.size) &&
    typeof row.sha256 === "string" &&
    rawDigest(row.sha256) &&
    (!hasBlob ||
      (typeof row.blobRelPath === "string" && row.blobRelPath.length > 0))
  );
}

const GEN1_RESTORE_REQUIRED_KEYS = [
  "schema",
  "restoredAt",
  "restoreId",
  "installationId",
  "durableScope",
  "originalDigest",
  "restoredGeneration",
  "priorPolicyDigest",
  "backupManifestPath",
  "backupManifestSha256",
  "preservedSuccessorDir",
  "preservedSuccessorManifestSha256",
  "preUpgradeObjectsVerified",
  "postUpgradeAddedObjects",
  "postUpgradeObjectsRetainedOnDisk",
  "queueState",
  "rewoundDatabaseNote",
] as const;

const GEN1_RESTORE_ALLOWED_KEYS = new Set<string>([
  ...GEN1_RESTORE_REQUIRED_KEYS,
  "upgradeDigest",
  "targetGeneration",
  "successorPolicyDigest",
  "restoredLaunchDigest",
  "successorNeverOpened",
  "failedUpgrade",
]);

const GEN1_BACKUP_REQUIRED_KEYS = [
  "schema",
  "createdAt",
  "installationId",
  "durableScope",
  "originalDigest",
  "previousGeneration",
  "targetGeneration",
  "previousReleaseSha256",
  "targetReleaseSha256",
  "priorPolicyDigest",
  "successorPolicyDigest",
  "priorMigrationCount",
  "priorMigrationLedgerDigest",
  "appendedMigrations",
  "predecessorBaseline",
  "applicationDatabaseRelPath",
  "databaseFiles",
  "preservedControlFiles",
  "objectInventory",
  "trialRestoreVerified",
] as const;

const GEN1_BACKUP_ALLOWED_KEYS = new Set<string>([
  ...GEN1_BACKUP_REQUIRED_KEYS,
  "appendProfileId",
  "upgradeDigest",
]);

// Only the inventory in the independently pinned preserved manifest can
// extend the active receipt budget. Never size the read from the receipt.
async function readActiveRestore(
  path: string,
  inventory: unknown[],
) {
  // Keep the brackets in the fixed budget. Count compact UTF-8 rows and separators.
  let max = limit + Math.max(0, inventory.length - 1);
  for (const item of inventory) {
    insist(validInventoryItem(item), unsettled, 409);
    max += Buffer.byteLength(JSON.stringify(item));
  }
  const file = await privateFile(path, max);
  try {
    const a = await file.stat({ bigint: true });
    insist(a.size <= BigInt(max), unsettled, 409);
    const bytes = Buffer.alloc(Number(a.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      insist(bytesRead > 0, unsettled, 409);
      offset += bytesRead;
    }
    const b = await file.stat({ bigint: true });
    insist(
      a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs,
      unsettled, 409,
    );
    return bytes;
  } finally {
    await file.close();
  }
}

// Installed generation 1 rollback (Stage 4+) retains web2-original-native.json,
// and backup restore retains web2-restore-completed.json (and usually
// web2-original-native.json). Authenticate both against the signed host trust
// anchor, live launch/original records, and backup/preserved custody evidence.
async function checkGen1RecoveryHistory(
  p: Web2RuntimeBindingPolicy,
  context: Gen1RecoveryContext,
  names: string[],
  bindingEntries: string[],
) {
  const { policy, bootstrap, runningRelease, trust, targetDigest, now } =
    context;
  const read = <T>(name: string, max = limit) =>
    readPrivateJSON<T>(join(p.bindingDirectory, name), max);
  const originalRecord = await read<SignedRecord<Web2InstallPlan>>(
    "web2-original.json",
  );
  const plan = verifyRecord(originalRecord, trust);
  const draft = linuxWeb2DraftFrom(plan.draft);
  insist(
    same(plan.draft, draft) &&
      plan.installationId === p.installationId &&
      plan.generation === 1 &&
      plan.hostFingerprint === p.hostFingerprint &&
      plan.targetDigest === targetDigest &&
      plan.enrollment.schema ===
        "pirate.linux-web2-installation-authorization/1" &&
      !Object.hasOwn(plan, "publishingAttachmentDigest"),
    unsettled,
    409,
  );
  const launch = await read<Web2LaunchConfiguration>("web2-launch.json");
  const release = verifyRecord(runningRelease, trust);
  insist(
    release.schema === "pirate.complete-linux-web2-release/1" &&
      release.artifactDigest === bootstrap.artifactDigest &&
      release.sourceDigest === bootstrap.sourceDigest &&
      release.graph.installationId === p.installationId &&
      release.graph.durableScope === p.graph.durableScope &&
      same(launch, {
        schema: "pirate.linux-web2-launch/1",
        release: runningRelease,
        applicationRelease: launch.applicationRelease,
        trust,
        currentAdmissionFile: p.currentAdmissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory: p.nativeRuntimeDirectory,
        maintenanceDirectory: p.target.maintenanceDirectory,
      }) &&
      same(
        verifyRecord(launch.applicationRelease, trust),
        web2ApplicationReleaseBody(release),
      ),
    unsettled,
    409,
  );
  const expectedOriginalNative: Web2NativeOriginal = {
    schema: "pirate.web2-native-application-original/1",
    record: originalRecord,
    release: launch.applicationRelease,
    trust,
    durableScope: p.graph.durableScope,
  };
  await web2NativeOriginal(nativeCanonical(expectedOriginalNative));
  const expectedOriginalDigest = nativeDigest(expectedOriginalNative);
  const expectedPolicyDigest = canonicalDigest(policy);
  const expectedLaunchDigest = canonicalDigest(launch);

  // Refuse a stale gen-2+ initialize receipt if readiness state is present.
  if (p.graph.stateRoots.readiness) {
    const initPath = join(
      p.graph.stateRoots.readiness,
      "web2-initialize-receipt.json",
    );
    let initPresent = true;
    try {
      await lstat(initPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        initPresent = false;
      } else {
        throw error;
      }
    }
    if (initPresent) {
      const initRow = object(await readPrivateJSON<unknown>(initPath, limit));
      insist(
        initRow.schema === "pirate.web2-initialize-receipt/1" &&
          initRow.installationId === p.installationId &&
          initRow.durableScope === p.graph.durableScope &&
          initRow.generation === 1 &&
          initRow.planDigest === canonicalDigest(plan) &&
          initRow.artifactDigest === release.artifactDigest &&
          initRow.originalDigest === expectedOriginalDigest &&
          initRow.upgradeDigest === null,
        unsettled,
        409,
      );
    }
  }

  if (names.includes("web2-original-native.json")) {
    const rawNative = await readPrivateText(
      join(p.bindingDirectory, "web2-original-native.json"),
      1024 ** 2,
    );
    const verifiedNative = await web2NativeOriginal(rawNative);
    insist(
      nativeDigest(verifiedNative) === expectedOriginalDigest &&
        same(verifiedNative, expectedOriginalNative),
      unsettled,
      409,
    );
  }

  if (names.includes("web2-restore-completed.json")) {
    const activeDiscussion =
      discussionRequest(p.graph, { dormant: true }) !== undefined;
    const backupsRoot = join(p.target.maintenanceDirectory, "backups");
    await privateDirectory(backupsRoot);
    const pinDir = join(backupsRoot, "restore-pin");
    let pin: Record<string, unknown> | undefined;
    if ((await readdir(backupsRoot)).includes("restore-pin")) {
      await privateDirectory(pinDir);
      if ((await readdir(pinDir)).includes("web2-restore-current.json")) {
        pin = object(await readPrivateJSON(join(pinDir, "web2-restore-current.json")));
        insist(
          pin.schema === "pirate.web2-restore-pin/1" && pin.state === "active" &&
            pin.installationId === p.installationId && pin.durableScope === p.graph.durableScope &&
            pin.originalDigest === expectedOriginalDigest && pin.restoredGeneration === 1 &&
            pin.restoredLaunchDigest === expectedLaunchDigest &&
            typeof pin.receiptSha256 === "string" && rawDigest(pin.receiptSha256),
          unsettled, 409,
        );
      }
    }
    const readPreserved = async (source: Record<string, unknown>) => {
      const root = join(p.target.maintenanceDirectory, "restore-preserved");
      const dir = source.preservedSuccessorDir;
      insist(typeof dir === "string" && dirname(dir) === root && !basename(dir).startsWith("."), unsettled, 409);
      await privateDirectory(root);
      await privateDirectory(dir);
      const bytes = await readPrivateBytes(join(dir, "web2-preserved-successor.json"), Number.POSITIVE_INFINITY);
      insist(hash(bytes) === source.preservedSuccessorManifestSha256, unsettled, 409);
      return object(JSON.parse(bytes.toString("utf8")));
    };
    const path = join(p.bindingDirectory, "web2-restore-completed.json");
    let pinnedManifest: Record<string, unknown> | undefined;
    let rawRestoreBytes: Buffer;
    if (activeDiscussion) {
      insist(pin?.successorNeverOpened === true && pin.targetGeneration === 2, unsettled, 409);
      pinnedManifest = await readPreserved(pin);
      const inventory = object(pinnedManifest.objectStorageAccounting).postUpgradeAddedObjects;
      insist(Array.isArray(inventory), unsettled, 409);
      rawRestoreBytes = await readActiveRestore(path, inventory);
    } else {
      rawRestoreBytes = await readPrivateBytes(path, Number.POSITIVE_INFINITY);
    }
    if (pin) insist(pin.receiptSha256 === hash(rawRestoreBytes), unsettled, 409);
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawRestoreBytes);
    const done = object(JSON.parse(raw));
    if (pin) {
      insist(
        pin.restoreId === done.restoreId &&
          pin.upgradeDigest === done.upgradeDigest && pin.targetGeneration === done.targetGeneration &&
          pin.backupManifestPath === done.backupManifestPath &&
          pin.backupManifestSha256 === done.backupManifestSha256 &&
          pin.preservedSuccessorDir === done.preservedSuccessorDir &&
          pin.preservedSuccessorManifestSha256 === done.preservedSuccessorManifestSha256 &&
          pin.restoredLaunchDigest === done.restoredLaunchDigest &&
          pin.successorNeverOpened === done.successorNeverOpened &&
          !Object.hasOwn(pin, "predecessorDigest") && !Object.hasOwn(pin, "restoredReceiptDigest"),
        unsettled, 409,
      );
    }
    insist(
      GEN1_RESTORE_REQUIRED_KEYS.every((k) => Object.hasOwn(done, k)) &&
        Object.keys(done).every((k) => GEN1_RESTORE_ALLOWED_KEYS.has(k)) &&
        !Object.hasOwn(done, "predecessorDigest") &&
        !Object.hasOwn(done, "restoredReceiptDigest"),
      unsettled,
      409,
    );
    const queueState = object(done.queueState);
    exact(queueState, [
      "sqliteFilesChecked",
      "pendingMessages",
      "deadMessages",
      "pendingAlarms",
    ]);
    insist(
      done.schema === "pirate.web2-pre-migration-restore-completed/1" &&
        isoTimestamp(done.restoredAt) &&
        typeof done.restoreId === "string" &&
        done.restoreId.length > 0 &&
        done.installationId === p.installationId &&
        done.durableScope === p.graph.durableScope &&
        done.originalDigest === expectedOriginalDigest &&
        done.restoredGeneration === 1 &&
        done.priorPolicyDigest === expectedPolicyDigest &&
        typeof done.backupManifestPath === "string" &&
        isAbsolute(done.backupManifestPath) &&
        typeof done.backupManifestSha256 === "string" &&
        rawDigest(done.backupManifestSha256) &&
        typeof done.preservedSuccessorDir === "string" &&
        isAbsolute(done.preservedSuccessorDir) &&
        typeof done.preservedSuccessorManifestSha256 === "string" &&
        rawDigest(done.preservedSuccessorManifestSha256) &&
        nonNegInt(done.preUpgradeObjectsVerified) &&
        Array.isArray(done.postUpgradeAddedObjects) &&
        done.postUpgradeObjectsRetainedOnDisk === true &&
        nonNegInt(queueState.sqliteFilesChecked) &&
        nonNegInt(queueState.pendingMessages) &&
        nonNegInt(queueState.deadMessages) &&
        nonNegInt(queueState.pendingAlarms) &&
        typeof done.rewoundDatabaseNote === "string" &&
        done.rewoundDatabaseNote.length > 0,
      unsettled,
      409,
    );
    const doneAddedObjects = done.postUpgradeAddedObjects as unknown[];
    for (const item of doneAddedObjects) {
      insist(validInventoryItem(item), unsettled, 409);
    }
    if (Object.hasOwn(done, "restoredLaunchDigest")) {
      insist(done.restoredLaunchDigest === expectedLaunchDigest, unsettled, 409);
    }
    if (Object.hasOwn(done, "targetGeneration")) {
      insist(
        typeof done.targetGeneration === "number" &&
          Number.isSafeInteger(done.targetGeneration) &&
          done.targetGeneration > 1,
        unsettled,
        409,
      );
    }
    if (Object.hasOwn(done, "successorPolicyDigest")) {
      insist(
        typeof done.successorPolicyDigest === "string" &&
          rawDigest(done.successorPolicyDigest) &&
          done.successorPolicyDigest !== expectedPolicyDigest,
        unsettled,
        409,
      );
    }
    if (Object.hasOwn(done, "upgradeDigest")) {
      insist(
        typeof done.upgradeDigest === "string" && rawDigest(done.upgradeDigest),
        unsettled,
        409,
      );
    }
    if (Object.hasOwn(done, "successorNeverOpened")) {
      insist(done.successorNeverOpened === true, unsettled, 409);
    }
    if (activeDiscussion) {
      insist(
        done.successorNeverOpened === true &&
          done.restoredLaunchDigest === expectedLaunchDigest &&
          done.targetGeneration === 2 &&
          typeof done.successorPolicyDigest === "string" &&
          rawDigest(done.successorPolicyDigest) &&
          done.successorPolicyDigest !== expectedPolicyDigest &&
          typeof done.upgradeDigest === "string" &&
          rawDigest(done.upgradeDigest),
        unsettled,
        409,
      );
    }

    const backupManifestPath = done.backupManifestPath as string;
    const backupDir = dirname(backupManifestPath);
    await privateDirectory(backupDir);
    insist(
      dirname(backupDir) === backupsRoot &&
        !basename(backupDir).startsWith(".") &&
        backupManifestPath === join(backupDir, "web2-pre-migration-backup.json"),
      unsettled,
      409,
    );
    const manifestBytes = await readPrivateBytes(
      backupManifestPath,
      Number.POSITIVE_INFINITY,
    );
    insist(hash(manifestBytes) === done.backupManifestSha256, unsettled, 409);
    const manifest = object(JSON.parse(manifestBytes.toString("utf8")));
    insist(
      GEN1_BACKUP_REQUIRED_KEYS.every((k) => Object.hasOwn(manifest, k)) &&
        Object.keys(manifest).every((k) => GEN1_BACKUP_ALLOWED_KEYS.has(k)) &&
        !Object.hasOwn(manifest, "predecessor"),
      unsettled,
      409,
    );
    const trialVerified = object(manifest.trialRestoreVerified);
    exact(trialVerified, [
      "verifiedAt",
      "sqliteFilesChecked",
      "applicationDatabaseVerified",
      "populatedRowCounts",
    ]);
    object(trialVerified.populatedRowCounts);
    insist(
      manifest.schema === "pirate.web2-pre-migration-backup/1" &&
        isoTimestamp(manifest.createdAt) &&
        manifest.installationId === p.installationId &&
        manifest.durableScope === p.graph.durableScope &&
        manifest.originalDigest === expectedOriginalDigest &&
        manifest.previousGeneration === 1 &&
        typeof manifest.targetGeneration === "number" &&
        Number.isSafeInteger(manifest.targetGeneration) &&
        manifest.targetGeneration > 1 &&
        manifest.priorPolicyDigest === expectedPolicyDigest &&
        typeof manifest.successorPolicyDigest === "string" &&
        rawDigest(manifest.successorPolicyDigest) &&
        manifest.successorPolicyDigest !== expectedPolicyDigest &&
        typeof manifest.previousReleaseSha256 === "string" &&
        rawDigest(manifest.previousReleaseSha256) &&
        typeof manifest.targetReleaseSha256 === "string" &&
        rawDigest(manifest.targetReleaseSha256) &&
        nonNegInt(manifest.priorMigrationCount) &&
        typeof manifest.priorMigrationLedgerDigest === "string" &&
        rawDigest(manifest.priorMigrationLedgerDigest) &&
        Array.isArray(manifest.appendedMigrations) &&
        (!Object.hasOwn(manifest, "appendProfileId") ||
          (typeof manifest.appendProfileId === "string" &&
            manifest.appendProfileId.length > 0)) &&
        (!Object.hasOwn(manifest, "upgradeDigest") ||
          (typeof manifest.upgradeDigest === "string" &&
            rawDigest(manifest.upgradeDigest))) &&
        (!Object.hasOwn(done, "targetGeneration") ||
          done.targetGeneration === manifest.targetGeneration) &&
        (!Object.hasOwn(done, "successorPolicyDigest") ||
          done.successorPolicyDigest === manifest.successorPolicyDigest) &&
        (!Object.hasOwn(done, "upgradeDigest") ||
          !Object.hasOwn(manifest, "upgradeDigest") ||
          done.upgradeDigest === manifest.upgradeDigest) &&
        typeof manifest.applicationDatabaseRelPath === "string" &&
        manifest.applicationDatabaseRelPath.length > 0 &&
        Array.isArray(manifest.databaseFiles) &&
        manifest.databaseFiles.length > 0 &&
        manifest.databaseFiles.some((entry) => {
          const row = object(entry);
          return (
            row.relativePath === manifest.applicationDatabaseRelPath &&
            row.kind === "sqlite" &&
            typeof row.backupRelPath === "string" &&
            row.backupRelPath.length > 0 &&
            nonNegInt(row.size) &&
            typeof row.sha256 === "string" &&
            rawDigest(row.sha256)
          );
        }) &&
        Array.isArray(manifest.preservedControlFiles) &&
        Array.isArray(manifest.objectInventory) &&
        isoTimestamp(trialVerified.verifiedAt) &&
        trialVerified.applicationDatabaseVerified === true &&
        nonNegInt(trialVerified.sqliteFilesChecked) &&
        trialVerified.sqliteFilesChecked > 0,
      unsettled,
      409,
    );

    const controlFilesDir = join(backupDir, "control-files");
    await privateDirectory(controlFilesDir);
    const controlEntries = (manifest.preservedControlFiles as unknown[]).map(
      (entry) => {
        const row = object(entry);
        exact(row, ["key", "originalPath", "backupRelPath", "size", "sha256"]);
        insist(
          typeof row.key === "string" &&
            typeof row.originalPath === "string" &&
            typeof row.backupRelPath === "string" &&
            nonNegInt(row.size) &&
            typeof row.sha256 === "string" &&
            rawDigest(row.sha256),
          unsettled,
          409,
        );
        return row as {
          key: string;
          originalPath: string;
          backupRelPath: string;
          size: number;
          sha256: string;
        };
      },
    );
    const readControlFile = async (
      key: string,
      expectedOriginalPath: string,
      expectedRelPath: string,
      required: boolean,
    ): Promise<Buffer | null> => {
      const matches = controlEntries.filter((ctrl) => ctrl.key === key);
      if (!required && matches.length === 0) return null;
      insist(matches.length === 1, unsettled, 409);
      const ctrl = matches[0]!;
      insist(
        ctrl.originalPath === expectedOriginalPath &&
          ctrl.backupRelPath === expectedRelPath,
        unsettled,
        409,
      );
      const bytes = await readPrivateBytes(
        join(backupDir, ctrl.backupRelPath),
        limit,
      );
      insist(
        bytes.byteLength === ctrl.size && hash(bytes) === ctrl.sha256,
        unsettled,
        409,
      );
      return bytes;
    };
    const backupLaunchBytes = (await readControlFile(
      "web2Launch",
      join(p.bindingDirectory, "web2-launch.json"),
      "control-files/web2Launch.json",
      true,
    ))!;
    insist(
      canonicalDigest(JSON.parse(backupLaunchBytes.toString("utf8"))) ===
        expectedLaunchDigest,
      unsettled,
      409,
    );
    const backupAdmissionBytes = (await readControlFile(
      "hostAdmission",
      p.currentAdmissionFile,
      "control-files/hostAdmission.json",
      true,
    ))!;
    const backupAdmission = verifyWeb2HostAdmission(
      {
        trust,
        now,
        installationId: p.installationId,
        draft,
        releaseArtifactDigest: bootstrap.artifactDigest,
        targetDigest,
        hostFingerprint: p.hostFingerprint,
        minimumGeneration: 1,
        planId: plan.planId,
      },
      JSON.parse(
        backupAdmissionBytes.toString("utf8"),
      ) as SignedRecord<Web2HostAdmission>,
    );
    insist(
      backupAdmission.generation === 1 &&
        p.issuedAt <= backupAdmission.issuedAt &&
        p.expiresAt <= backupAdmission.expiresAt,
      unsettled,
      409,
    );
    const backupBoundRuntimeBytes = await readControlFile(
      "web2BoundRuntime",
      join(p.bindingDirectory, "web2-bound-runtime.json"),
      "control-files/web2BoundRuntime.json",
      false,
    );
    if (backupBoundRuntimeBytes !== null) {
      const liveBoundRuntime = await read<unknown>("web2-bound-runtime.json");
      insist(
        canonicalDigest(
          JSON.parse(backupBoundRuntimeBytes.toString("utf8")),
        ) === canonicalDigest(liveBoundRuntime),
        unsettled,
        409,
      );
    }

    const preservedDir = done.preservedSuccessorDir as string;
    const preservedManifest = pinnedManifest ?? await readPreserved(done);
    exact(preservedManifest, [
      "schema",
      "preservedAt",
      "restoreId",
      "installationId",
      "backupManifestSha256",
      "databaseFiles",
      "controlFiles",
      "objectStorageAccounting",
    ]);
    const accounting = object(preservedManifest.objectStorageAccounting);
    exact(accounting, [
      "preUpgradeObjectsVerified",
      "postUpgradeAddedObjects",
      "postUpgradeObjectsRetainedOnDisk",
      "rewoundDatabaseNote",
    ]);
    const preservedAdded = accounting.postUpgradeAddedObjects;
    insist(
      preservedManifest.schema ===
        "pirate.web2-restore-preserved-successor/1" &&
        isoTimestamp(preservedManifest.preservedAt) &&
        preservedManifest.restoreId === done.restoreId &&
        preservedManifest.installationId === p.installationId &&
        preservedManifest.backupManifestSha256 === done.backupManifestSha256 &&
        Array.isArray(preservedManifest.databaseFiles) &&
        Array.isArray(preservedManifest.controlFiles) &&
        accounting.postUpgradeObjectsRetainedOnDisk === true &&
        accounting.preUpgradeObjectsVerified ===
          done.preUpgradeObjectsVerified &&
        typeof accounting.rewoundDatabaseNote === "string" &&
        accounting.rewoundDatabaseNote.length > 0 &&
        Array.isArray(preservedAdded) &&
        preservedAdded.length === doneAddedObjects.length,
      unsettled,
      409,
    );
    for (let i = 0; i < doneAddedObjects.length; i++) {
      const a = doneAddedObjects[i] as ObjectInventoryRecord;
      const b = preservedAdded[i] as unknown;
      insist(
        validInventoryItem(b) &&
          a.relativePath === b.relativePath &&
          a.blobRelPath === b.blobRelPath &&
          a.size === b.size &&
          a.sha256 === b.sha256,
        unsettled,
        409,
      );
    }

    // Legacy non-discussion receipts predate both the gen-1 manifest
    // digest and the current pin. Never downgrade a modern unopened claim.
    const signed = Object.hasOwn(done, "failedUpgrade");
    const modern = signed || pin !== undefined || Object.hasOwn(manifest, "upgradeDigest");
    if (activeDiscussion || (modern && done.successorNeverOpened === true)) {
      insist(pin && signed, unsettled, 409);
      const verified = await verifyUnopenedRestoreReceipt(raw, {
        installationId: p.installationId, durableScope: p.graph.durableScope,
        original: expectedOriginalNative, originalDigest: expectedOriginalDigest,
        originalPlanDigest: canonicalDigest(plan), generation: 1,
        launchDigest: expectedLaunchDigest, code: unsettled, status: 409,
      });
      await verifyHostRestoreEvidenceOnHost({
        maintenanceDirectory: p.target.maintenanceDirectory,
        planDirectory: p.bindingDirectory, verified, rawReceiptBytes: rawRestoreBytes, errorCode: unsettled,
      });
    } else if (modern) {
      // A non-discussion restore can follow an opened successor, or
      // precede publication of the successor's native upgrade.
      insist(pin && typeof done.upgradeDigest === "string" &&
        done.targetGeneration === manifest.targetGeneration &&
        done.successorPolicyDigest === manifest.successorPolicyDigest, unsettled, 409);
      const controls = preservedManifest.controlFiles.map(object)
        .filter((ctrl) => ctrl.label === "web2-upgrade");
      insist(controls.length === (signed ? 1 : 0), unsettled, 409);
      if (!signed) return;
      const failed = await web2NativeUpgrade(
        nativeCanonical(object(done.failedUpgrade)), nativeCanonical(expectedOriginalNative),
      );
      const ctrl = controls[0]!;
      insist(
        failed.originalDigest === expectedOriginalDigest && failed.upgradeDigest === done.upgradeDigest &&
          failed.upgrade.previousGeneration === 1 && failed.upgrade.record.body.generation === done.targetGeneration &&
          failed.upgrade.previousReleaseSha256 === manifest.previousReleaseSha256 &&
          failed.upgrade.releaseSha256 === manifest.targetReleaseSha256 &&
          ctrl.originalPath === join(p.bindingDirectory, "web2-upgrade.json") &&
          ctrl.backupRelPath === "control-files/web2-upgrade.json",
        unsettled, 409,
      );
      await privateDirectory(join(preservedDir, "control-files"));
      const bytes = await readPrivateBytes(join(preservedDir, ctrl.backupRelPath), limit);
      insist(bytes.length === ctrl.size && hash(bytes) === ctrl.sha256 &&
        nativeDigest(JSON.parse(bytes.toString("utf8"))) === failed.upgradeDigest, unsettled, 409);
    }
  }
}

async function checkIdle(
  p: Web2RuntimeBindingPolicy,
  wizard: string,
  installed: boolean,
  gen1Context: Gen1RecoveryContext,
  cutover?: string,
) {
  const admission = dirname(p.currentAdmissionFile);
  const conflicts = [
    "web2-renewal-cutover",
    "web2-upgrade",
    "web2-restore",
    "web2-original-native",
    "web2-publishing-activation",
    "web2-private-practice-activation",
    "web2-activation-sidecar",
    "maintenance-guard.json",
    "web2-signing-sidecar.json.",
  ];
  for (const directory of new Set([
    p.bindingDirectory,
    admission,
    wizard,
    p.target.maintenanceDirectory,
  ])) {
    await privateDirectory(directory);
    const history: string[] = [];
    const gen1History: string[] = [];
    const entries = await readdir(directory);
    for (const name of entries) {
      if (installed && p.generation > 1 && directory === p.bindingDirectory &&
        (name === "web2-restore-completed.json" ||
          /^web2-upgrade-predecessor-[a-f0-9]{64}\.json$/.test(name))) {
        history.push(name);
        continue;
      }
      if (
        installed &&
        p.generation === 1 &&
        directory === p.bindingDirectory &&
        (name === "web2-original-native.json" ||
          name === "web2-restore-completed.json")
      ) {
        gen1History.push(name);
        continue;
      }
      if (
        cutover &&
        directory === p.bindingDirectory &&
        name === "web2-renewal-cutover.json"
      ) {
        insist(
          (await readPrivateText(join(directory, name))) ===
            cutoverFence(cutover),
          unsettled,
          409,
        );
        continue;
      }
      if (
        installed &&
        p.generation > 1 &&
        directory === p.bindingDirectory &&
        (name === "web2-original-native.json" ||
          name === "web2-upgrade.json" ||
          name === "web2-upgrade-completed.json")
      )
        continue;
      if (
        installed &&
        p.privatePracticeTemplate &&
        ((directory === p.bindingDirectory &&
          name === "web2-private-practice-activation-applied.json") ||
          (directory === admission &&
            name === "web2-private-practice-activation.json") ||
          (directory === wizard && name === "web2-activation-sidecar.json"))
      )
        continue;
      if (
        installed &&
        directory === p.bindingDirectory &&
        name === "web2-publishing-activation-applied.json"
      )
        continue;
      if (directory === admission && name === "web2-publishing-activation.json")
        continue;
      insist(
        !conflicts.some((prefix) => name.startsWith(prefix)) &&
          !/^\.web2-.*\.tmp/.test(name),
        unsettled,
        409,
      );
    }
    if (history.length) {
      try {
        await checkRecoveryHistory(p, history);
      } catch {
        insist(false, unsettled, 409);
      }
    }
    if (gen1History.length) {
      try {
        await checkGen1RecoveryHistory(p, gen1Context, gen1History, entries);
      } catch {
        insist(false, unsettled, 409);
      }
    }
  }
  if (!installed)
    insist(
      (await readPrivateText(
        join(admission, "web2-publishing-activation.json"),
      )) === "",
      unsettled,
      409,
    );
}

/** Read-only projection for a registered-before-install gen-1 host. The caller
 * serializes the full action under the foreground lease and Wizard busy guard.
 * No runtime probing, recovery, managed calls or signing. */
export async function inspectWeb2RenewalHost(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
): Promise<Host> {
  return inspectOriginal(input, value, null);
}

/** Install-first only. Hold the foreground lease and Wizard busy guard for
 * the entire action. Never retry with a different plan shape after refusal. */
export async function inspectInstalledWeb2RenewalHost(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
): Promise<Host> {
  insist(typeof controller?.inspect === "function", unsettled, 409);
  return inspectOriginal(input, value, controller);
}

// Reconstruct the historical host fields of an approved intent only after
// verifying the live, restarted successor. Never use as a current host read.
export async function inspectAppliedRenewalWitness(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
  transition: PromotionTransition,
): Promise<Host> {
  insist(
    typeof controller?.inspect === "function" && transition,
    unsettled,
    409,
  );
  return inspectOriginal(input, value, controller, structuredClone(transition));
}

// Only the target signing records come from the pinned archive. Keep
// registration, plan, admission, application and running observations live.
export async function inspectCutoverTarget(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
  pin: string,
) {
  insist(
    rawDigest(pin) && typeof controller?.inspect === "function",
    unsettled,
    409,
  );
  return inspectOriginal(input, value, controller, undefined, pin);
}

async function inspectOriginal(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController | null,
  transition?: PromotionTransition,
  targetPin?: string,
): Promise<Host> {
  const installed = controller !== null;
  const { lease, now, ...records } = input;
  const captured = structuredClone(records);
  const { trust, runningRelease, wizardDirectory } = captured;
  const current = linuxWeb2DraftFrom(value);
  await lease.assertHeld();
  const p = verifyRecord(captured.policy, trust),
    bootstrap = verifyRecord(captured.bootstrap, trust);
  const {
    installationId,
    bindingDirectory: dir,
    currentAdmissionFile,
    hostFingerprint,
    generation,
  } = p;
  const ingress = publicIngressFrom(p.ingress);
  const targetDigest = web2TargetDigest(
    p.target,
    ingress,
    p.nativeRuntimeDirectory,
  );
  insist(
    p.schema === "pirate.web2-runtime-binding-policy/1" &&
      (generation === 1 ||
        (installed && Number.isSafeInteger(generation) && generation > 1)) &&
      !requiresWeb2RecoveryOriginal(p) &&
      !p.privatePractice &&
      (!p.privatePracticeTemplate ||
        (installed &&
          p.publisherCustody &&
          p.preassignedCommunityKey)) &&
      bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
      p.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      p.bootstrapSourceDigest === bootstrap.sourceDigest &&
      installationId === lease.installationId &&
      p.target.installationId === installationId &&
      p.graph.installationId === installationId &&
      p.graph.releaseRoot === bootstrap.root &&
      p.graph.stateRoots.configuration === dir &&
      p.origin === current.origin &&
      ingress.origin === p.origin &&
      basename(currentAdmissionFile) === "web2-host-admission.json",
    unsettled,
    409,
  );
  const gen1Context: Gen1RecoveryContext = {
    policy: captured.policy,
    bootstrap,
    runningRelease,
    trust,
    targetDigest,
    now,
  };
  await checkIdle(
    p,
    wizardDirectory,
    installed,
    gen1Context,
    targetPin ?? transition?.cutoverDigest,
  );
  const read = <T>(name: string) =>
    readPrivateJSON<T>(join(dir, "web2-" + name + ".json"), limit);
  const record = await read<SignedRecord<Web2InstallPlan>>("original");
  const plan = verifyRecord(record, trust);
  const { planId } = plan;
  const draft = linuxWeb2DraftFrom(plan.draft);
  const planDigest = canonicalDigest(plan);
  insist(
    same(plan.draft, draft) &&
      plan.installationId === installationId &&
      plan.generation === 1 &&
      plan.hostFingerprint === hostFingerprint &&
      (generation === 1 ? plan.targetDigest === targetDigest : true) &&
      (installed
        ? plan.enrollment.schema ===
            "pirate.linux-web2-installation-authorization/1" &&
          !Object.hasOwn(plan, "publishingAttachmentDigest") &&
          same(draft, {
            ...current,
            enrollment: { ...current.enrollment, operations: [] },
          })
        : plan.enrollment.schema ===
            "pirate.linux-web2-enrollment-evidence/1" &&
          same(draft, current)) &&
      (p.preassignedCommunityKey === undefined ||
        p.preassignedCommunityKey === draft.configuration.communityKey),
    unsettled,
    409,
  );
  const { attachment, registrationTransaction } =
    await readWeb2RenewalRegistration(
      plan,
      captured,
      current,
      targetPin
        ? join(dir, "renewal-archives", targetPin, "successor")
        : undefined,
    );
  const { selection } = attachment;
  const activationFile = join(
    dirname(currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  let activePlanDigest = planDigest;
  let activeUpgradeDigest: string | null = null;
  let originalAdmission: Web2HostAdmission | undefined;
  if (generation === 1) {
    const launch = await read<Web2LaunchConfiguration>("launch");
    const release = verifyRecord(runningRelease, trust);
    const graph = applyWeb2PolicyFeatures(
      {
        ...p.graph,
        directoryRuntimeBinding: JSON.stringify(draft.deployment),
        applicationBindings: [
          ...p.graph.applicationBindings,
          { name: "COMMUNITY_NAME", text: draft.name },
          { name: "PLAN_ID", text: draft.deployment.planId },
          { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile },
          ...(installed
            ? []
            : [
                {
                  name: "OWNER_GRANT_JSON",
                  text: JSON.stringify(selection.grant),
                },
                {
                  name: "OWNER_AUTHORIZATION_JSON",
                  text: JSON.stringify(attachment.authorization),
                },
                {
                  name: "WEB2_PUBLISHING_ATTACHMENT_SHA256",
                  text: attachment.digest,
                },
                {
                  name: "WEB2_PUBLISHING_ATTACHMENT_JSON",
                  text: JSON.stringify(attachment),
                },
                {
                  name: "WEB2_PUBLISHING_SELECTION_SHA256",
                  text: selection.selectionDigest,
                },
                {
                  name: "OWNER_GRANT_ADMISSION_REFERENCE",
                  text: selection.admissionReference,
                },
              ]),
        ],
      },
      p,
      draft,
    );
    insist(
      same(release, {
        ...bootstrap,
        schema: "pirate.complete-linux-web2-release/1",
        graph,
        requiredRoles: graph.requiredRoles,
      }) &&
        same(launch, {
          schema: "pirate.linux-web2-launch/1",
          release: runningRelease,
          applicationRelease: launch.applicationRelease,
          trust,
          currentAdmissionFile,
          minimumGeneration: generation,
          privateRuntimeDirectory: p.nativeRuntimeDirectory,
          maintenanceDirectory: p.target.maintenanceDirectory,
        }) &&
        same(
          verifyRecord(launch.applicationRelease, trust),
          web2ApplicationReleaseBody(release),
        ),
      unsettled,
      409,
    );
    await web2NativeOriginal(
      JSON.stringify({
        schema: "pirate.web2-native-application-original/1",
        record,
        release: launch.applicationRelease,
        trust,
        durableScope: graph.durableScope,
      }),
    );
    const bound = await read<{ admission: SignedRecord<Web2HostAdmission> }>(
      "bound-runtime",
    );
    originalAdmission = verifyRecord(bound.admission, trust);
    const intent = {
      schema: "pirate.web2-runtime-binding-intent/1",
      bootstrapDigest: canonicalDigest(captured.bootstrap),
      policyDigest: canonicalDigest(captured.policy),
      draft,
      ...(installed ? {} : { publishingAttachment: attachment }),
      release,
      admission: originalAdmission,
    };
    insist(
      same(await read("binding-intent"), intent) &&
        same(bound, {
          schema: "pirate.web2-bound-runtime/1",
          intent,
          release: runningRelease,
          applicationRelease: launch.applicationRelease,
          admission: bound.admission,
        }) &&
        same(await read("start-intent"), {
          planId,
          planDigest,
          installationId,
          targetDigest,
        }),
      unsettled,
      409,
    );
  } else {
    let verifiedUpgrade: Awaited<
      ReturnType<typeof readVerifiedCompletedWeb2Upgrade>
    >;
    try {
      verifiedUpgrade = await readVerifiedCompletedWeb2Upgrade({
        policy: captured.policy,
        bootstrap: captured.bootstrap,
        trust,
      });
    } catch {
      insist(false, unsettled, 409);
    }
    insist(
      verifiedUpgrade !== null &&
        same(verifiedUpgrade.launch.release, runningRelease) &&
        same(verifiedUpgrade.originalPlan, plan) &&
        verifiedUpgrade.upgradePlan.planId === planId &&
        same(verifiedUpgrade.upgradePlan.draft, draft),
      unsettled,
      409,
    );
    activePlanDigest = canonicalDigest(verifiedUpgrade.upgradePlan);
    activeUpgradeDigest = verifiedUpgrade.upgradeDigest;
  }
  let activation: Pick<
    Host,
    "activationDigest" | "privatePracticeActivationDigest"
  > = { activationDigest: null };
  if (controller) {
    await lease.assertHeld();
    activation = transition
      ? await inspectPromotionWitness(
          { ...captured, lease, now },
          current,
          transition,
          record,
          attachment,
          activationFile,
          controller,
        )
      : await inspectAppliedActivation(
          captured,
          record,
          attachment,
          activationFile,
          controller,
        );
    insist(same(await read("original"), record), unsettled, 409);
  }
  await checkIdle(
    p,
    wizardDirectory,
    installed,
    gen1Context,
    targetPin ?? transition?.cutoverDigest,
  );
  const admission = await readWeb2HostAdmission({
    path: currentAdmissionFile,
    trust,
    now,
    installationId,
    draft,
    releaseArtifactDigest: bootstrap.artifactDigest,
    targetDigest,
    hostFingerprint,
    minimumGeneration: generation,
    planId,
  });
  await lease.assertHeld();
  const time = now();
  insist(
    (originalAdmission === undefined
      ? p.issuedAt <= admission.issuedAt
      : // Only the current admission may have been refreshed. Reconstruct
        // the signed original under the unchanged policy and installation.
        same(originalAdmission, {
          ...admission,
          issuedAt: originalAdmission.issuedAt,
          expiresAt: p.expiresAt,
          revokedPlanIds: [],
        }) &&
        Number.isSafeInteger(originalAdmission.issuedAt) &&
        p.issuedAt <= originalAdmission.issuedAt &&
        originalAdmission.issuedAt <= admission.issuedAt) &&
      admission.generation === generation &&
      Number.isSafeInteger(p.issuedAt) &&
      Number.isSafeInteger(p.expiresAt) &&
      p.expiresAt <= admission.expiresAt &&
      Number.isSafeInteger(time) &&
      time < p.expiresAt &&
      admission.issuedAt <= time &&
      time < admission.expiresAt,
    unsettled,
    409,
  );
  return {
    state: "settled",
    installationId,
    planId,
    originalPlanDigest: planDigest,
    activePlanDigest: activePlanDigest,
    upgradeDigest: activeUpgradeDigest,
    ...activation,
    attachmentDigest: attachment.digest,
    draftDigest: hashJson(current),
    registrationTransaction,
  };
}
