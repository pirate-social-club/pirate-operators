/** Failure modes this file covers:
 * - restored predecessor boots during Phase 6/7/8 while web2-restore-journal.json
 *   is still on disk and fails to regain discussion once Phase 8 cleans up;
 * - forged or stubbed priorLaunch lacking signed release / web2ApplicationReleaseBody
 *   passes Stage-5 startup verification, or activePred.successorPolicyDigest is
 *   unbound to the active upgrade journal;
 * - forged gen-1 or gen-2+ restore receipts pass without an authenticated signed
 *   failedUpgrade (verified through web2NativeUpgrade) or with a substituted
 *   backup/preserved-successor manifest digest or missing gen-1 manifest.upgradeDigest;
 * - archived restore receipts replay as current instead of failing against the
 *   independently maintained web2-restore-current.json pin;
 * - reintroduced upgrade journals or journal-free restore journals in validating/
 *   swapping_database bypass the durable web2-upgrade-opened-<digest>.json boundary;
 * - gen-2+ rollback_startup window after recovery.finish updates activationPin
 *   causes 503/isolate retirement instead of holding at 425/starting, or arbitrary
 *   activationPin edits pass without matching saved.activationPin;
 * - Stage-5 completion cleanup races on RESTORE_COMPLETED / prior launch retire
 *   the starting isolate instead of deferring cleanly;
 * - independent web2-private-practice-activation-restart.json fails to hold at
 *   423/cutover or accepts tampered restart intents;
 * - legitimate >16 MiB unopened restore receipts are rejected by discussion readers;
 * - the launcher refuses a >16 MiB backup manifest that the host accepts, or accepts
 *   one whose bytes changed;
 * - a rollback cut between the restore receipt and its pin can never be repeated, or
 *   its repeat accepts a changed receipt, a missing or changed archive, a pin of
 *   another restore, a cleared pin, or an upgrade that was opened;
 * - a site with publishing but no private practice loses discussion after a restore,
 *   because its pin has no restartElapsedMs, or a pin with only one of the two passes;
 * - opened-successor receipts, legacy {} receipts, symlinks, loose permissions,
 *   tampered gen-1 web2-original-native.json, or copy-return markers open discussion. */
import assert from "node:assert/strict";
import crypto, { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { hash } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, signRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import {
  createDiscussionLaunchHandler,
  verifyDiscussionServeRecovery,
  type Web2LaunchConfiguration,
} from "../deploy/linux/web2-launch.ts";
import {
  reattestRestoreReceiptAfterRollback,
  type UpgradePredecessor,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { hashText } from "../packages/community/common.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import {
  initializeWeb2NativeOriginal,
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { web2ApplicationRelease } from "../services/application-native-readback.ts";
import type { LinuxCommunityEnv } from "../services/linux-community.ts";
import {
  RESTORE_COMPLETED,
  RESTORE_JOURNAL,
  verifyStartupPriorRestoreReceipt,
  verifyUnopenedRestoreJournal,
  verifyUnopenedRestoreReceipt,
} from "../services/linux-discussion-policy.ts";
import { linuxDiscussion, type LinuxSongBoot } from "../services/linux-song-engagement.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import type { SongServeAdmission } from "../services/song-engagement-verifier.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const hex = (tag: string) => crypto.createHash("sha256").update(tag).digest("hex");

function makeEd25519Authority(keyId = "test-authority-1") {
  const keys = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, privateKey };
}

function makeSignedFullRelease(opts: {
  trust: TrustAnchor;
  privateKey: Uint8Array;
  installationId: string;
  durableScope: string;
  directoryRuntimeBinding: string;
  artifactDigest: string;
  sourceDigest: string;
  publishingAttachmentDigest?: `0x${string}`;
}) {
  const body = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: opts.artifactDigest,
    sourceDigest: opts.sourceDigest,
    graph: {
      installationId: opts.installationId,
      durableScope: opts.durableScope,
      directoryRuntimeBinding: opts.directoryRuntimeBinding,
      applicationBindings: opts.publishingAttachmentDigest
        ? [{ name: "WEB2_PUBLISHING_ATTACHMENT_SHA256", text: opts.publishingAttachmentDigest }]
        : [],
    },
  };
  const signedRelease = signRecord(body, opts.trust, opts.privateKey);
  const appBody = web2ApplicationReleaseBody(
    body as unknown as Parameters<typeof web2ApplicationReleaseBody>[0],
  );
  const signedAppRelease = signRecord(appBody, opts.trust, opts.privateKey);
  return { signedRelease, signedAppRelease };
}

function buildSignedChainFromTemplate(templateOriginal: Web2NativeOriginal) {
  const { trust, privateKey } = makeEd25519Authority("rollback-recovery-key");
  const origPlanBody = structuredClone(templateOriginal.record.body);
  const durableScope = templateOriginal.durableScope;
  const directoryRuntimeBinding = JSON.stringify(origPlanBody.draft.deployment);
  const attachmentDigest = origPlanBody.publishingAttachmentDigest;

  const rel1 = makeSignedFullRelease({
    trust,
    privateKey,
    installationId: origPlanBody.installationId,
    durableScope,
    directoryRuntimeBinding,
    artifactDigest: origPlanBody.releaseArtifactDigest,
    sourceDigest: origPlanBody.releaseSourceDigest,
    publishingAttachmentDigest: attachmentDigest,
  });
  const signedPlan1 = signRecord(origPlanBody, trust, privateKey);
  const original: Web2NativeOriginal = {
    schema: "pirate.web2-native-application-original/1",
    record: signedPlan1,
    release: rel1.signedAppRelease,
    trust,
    durableScope,
  };
  const originalDigest = nativeDigest(original);
  const originalPlanDigest = nativeDigest(origPlanBody);

  const makeLaunch = (opts: {
    generation: number;
    signedRelease: SignedRecord<unknown>;
    signedAppRelease: Web2NativeOriginal["release"];
    planDir: string;
    maintenanceDir: string;
    upgradeDigest?: string;
  }): Web2LaunchConfiguration =>
    ({
      schema: "pirate.linux-web2-launch/1",
      release: opts.signedRelease,
      applicationRelease: opts.signedAppRelease,
      trust,
      currentAdmissionFile: join(opts.planDir, "web2-host-admission.json"),
      minimumGeneration: opts.generation,
      privateRuntimeDirectory: join(opts.planDir, "runtime"),
      maintenanceDirectory: opts.maintenanceDir,
      ...(opts.upgradeDigest ? { upgradeDigest: opts.upgradeDigest } : {}),
    }) as Web2LaunchConfiguration;

  const makeUpgrade = (opts: {
    generation: number;
    previousGeneration: number;
    previousPlanDigest: string;
    previousReleaseSha256: string;
    releaseSha256: string;
    previousUpgradeDigest?: string;
    tag: string;
  }) => {
    const artifactDigest = "0x" + hex("artifact:" + opts.tag);
    const sourceDigest = "0x" + hex("source:" + opts.tag);
    const planBody: Web2InstallPlan = {
      ...structuredClone(origPlanBody),
      generation: opts.generation,
      releaseArtifactDigest: artifactDigest,
      releaseSourceDigest: sourceDigest,
    };
    const rel = makeSignedFullRelease({
      trust,
      privateKey,
      installationId: planBody.installationId,
      durableScope,
      directoryRuntimeBinding,
      artifactDigest,
      sourceDigest,
      publishingAttachmentDigest: attachmentDigest,
    });
    const upgrade: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest,
      previousGeneration: opts.previousGeneration,
      previousPlanDigest: opts.previousPlanDigest,
      previousReleaseSha256: opts.previousReleaseSha256,
      ...(opts.previousUpgradeDigest ? { previousUpgradeDigest: opts.previousUpgradeDigest } : {}),
      releaseSha256: opts.releaseSha256,
      record: signRecord(planBody, trust, privateKey),
      release: rel.signedAppRelease,
      trust,
      durableScope,
    };
    return { upgrade, upgradeDigest: nativeDigest(upgrade), signedRelease: rel.signedRelease, planBody };
  };

  const rel1Sha = hex("release-sha-gen1");
  const gen2FailedA = makeUpgrade({
    generation: 2,
    previousGeneration: 1,
    previousPlanDigest: originalPlanDigest,
    previousReleaseSha256: rel1Sha,
    releaseSha256: hex("release-sha-gen2-failed-a"),
    tag: "gen2-failed-a",
  });
  const gen2FailedB = makeUpgrade({
    generation: 2,
    previousGeneration: 1,
    previousPlanDigest: originalPlanDigest,
    previousReleaseSha256: rel1Sha,
    releaseSha256: hex("release-sha-gen2-failed-b"),
    tag: "gen2-failed-b",
  });
  const gen2Live = makeUpgrade({
    generation: 2,
    previousGeneration: 1,
    previousPlanDigest: originalPlanDigest,
    previousReleaseSha256: rel1Sha,
    releaseSha256: hex("release-sha-gen2-live"),
    tag: "gen2-live",
  });
  const gen3Failed = makeUpgrade({
    generation: 3,
    previousGeneration: 2,
    previousPlanDigest: nativeDigest(gen2Live.planBody),
    previousReleaseSha256: gen2Live.upgrade.releaseSha256,
    releaseSha256: hex("release-sha-gen3-failed"),
    previousUpgradeDigest: gen2Live.upgradeDigest,
    tag: "gen3-failed",
  });
  const gen3Live = makeUpgrade({
    generation: 3,
    previousGeneration: 2,
    previousPlanDigest: nativeDigest(gen2Live.planBody),
    previousReleaseSha256: gen2Live.upgrade.releaseSha256,
    releaseSha256: hex("release-sha-gen3-live"),
    previousUpgradeDigest: gen2Live.upgradeDigest,
    tag: "gen3-live",
  });

  return {
    trust,
    privateKey,
    original,
    originalDigest,
    originalPlanDigest,
    rel1,
    rel1Sha,
    makeLaunch,
    gen2FailedA,
    gen2FailedB,
    gen2Live,
    gen3Failed,
    gen3Live,
  };
}

async function writePrivateFile(path: string, content: string | Buffer) {
  const dir = join(path, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = path + ".tmp-" + crypto.randomUUID();
  await writeFile(tmp, content, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  return path;
}

async function writeHostRestoreBundle(opts: {
  planDir: string;
  maintenanceDir: string;
  restoreId: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  originalPlanDigest: string;
  restoredGeneration: number;
  targetGeneration: number;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  failedUpgrade: Web2NativeUpgrade;
  failedUpgradeDigest: string;
  restoredLaunch: Web2LaunchConfiguration;
  predecessor?: Record<string, unknown>;
  predecessorDigest?: string;
  restoredReceiptDigest?: string;
  postUpgradeAddedObjects?: unknown[];
  objectInventory?: unknown[];
  omitBackupUpgradeDigest?: boolean;
  writePin?: boolean;
}) {
  const backupsRoot = join(opts.maintenanceDir, "backups");
  const preservedRoot = join(opts.maintenanceDir, "restore-preserved");
  const backupDir = join(
    backupsRoot,
    `${opts.installationId}-gen${opts.restoredGeneration}-to-gen${opts.targetGeneration}-${opts.failedUpgradeDigest.slice(0, 16)}`,
  );
  const backupLaunchRaw = JSON.stringify(opts.restoredLaunch) + "\n";
  const backupLaunchPath = join(backupDir, "control-files", "web2Launch.json");
  await writePrivateFile(backupLaunchPath, backupLaunchRaw);
  const backupLaunchBytes = Buffer.from(backupLaunchRaw, "utf8");

  const backupManifest = {
    schema: "pirate.web2-pre-migration-backup/1",
    createdAt: "2026-12-28T10:00:00.000Z",
    installationId: opts.installationId,
    durableScope: opts.durableScope,
    originalDigest: opts.originalDigest,
    previousGeneration: opts.restoredGeneration,
    targetGeneration: opts.targetGeneration,
    previousReleaseSha256: opts.failedUpgrade.previousReleaseSha256,
    targetReleaseSha256: opts.failedUpgrade.releaseSha256,
    priorPolicyDigest: opts.priorPolicyDigest,
    successorPolicyDigest: opts.successorPolicyDigest,
    priorMigrationCount: 1,
    priorMigrationLedgerDigest: hex("ledger"),
    appendedMigrations: [],
    predecessorBaseline: {},
    ...(opts.predecessor ? { predecessor: opts.predecessor } : {}),
    ...(opts.omitBackupUpgradeDigest ? {} : { upgradeDigest: opts.failedUpgradeDigest }),
    applicationDatabaseRelPath: "app.sqlite",
    databaseFiles: [],
    preservedControlFiles: [
      {
        key: "web2Launch",
        originalPath: join(opts.planDir, "web2-launch.json"),
        backupRelPath: "control-files/web2Launch.json",
        size: backupLaunchBytes.byteLength,
        sha256: hash(backupLaunchBytes),
      },
    ],
    objectInventory: opts.objectInventory ?? [],
    trialRestoreVerified: {
      verifiedAt: "2026-12-28T10:00:00.000Z",
      sqliteFilesChecked: 1,
      applicationDatabaseVerified: true,
      populatedRowCounts: {},
    },
  };
  const backupManifestPath = join(backupDir, "web2-pre-migration-backup.json");
  const backupManifestRaw = JSON.stringify(backupManifest, null, 2) + "\n";
  await writePrivateFile(backupManifestPath, backupManifestRaw);
  const backupManifestSha256 = hash(Buffer.from(backupManifestRaw, "utf8"));

  const preservedDir = join(preservedRoot, opts.restoreId);
  const failedUpgradeRaw = nativeCanonical(opts.failedUpgrade) + "\n";
  await writePrivateFile(join(preservedDir, "control-files", "web2-upgrade.json"), failedUpgradeRaw);
  const failedUpgradeBytes = Buffer.from(failedUpgradeRaw, "utf8");

  const snapshottedUpgradeJournal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "starting",
    installationId: opts.installationId,
    durableScope: opts.durableScope,
    originalPlanDigest: opts.originalPlanDigest,
    originalNativeDigest: opts.originalDigest,
    previousGeneration: opts.restoredGeneration,
    targetGeneration: opts.targetGeneration,
    previousReleaseSha256: opts.failedUpgrade.previousReleaseSha256,
    targetReleaseSha256: opts.failedUpgrade.releaseSha256,
    priorPolicyDigest: opts.priorPolicyDigest,
    successorPolicyDigest: opts.successorPolicyDigest,
    upgradeDigest: opts.failedUpgradeDigest,
    backupManifestPath,
    backupManifestSha256,
    ...(opts.predecessorDigest ? { predecessorDigest: opts.predecessorDigest } : {}),
  };
  const snapshottedJournalRaw = JSON.stringify(snapshottedUpgradeJournal) + "\n";
  await writePrivateFile(
    join(preservedDir, "control-files", "web2-upgrade-journal.json"),
    snapshottedJournalRaw,
  );
  const snapshottedJournalBytes = Buffer.from(snapshottedJournalRaw, "utf8");

  const addedObjects = opts.postUpgradeAddedObjects ?? [];
  const preservedManifest = {
    schema: "pirate.web2-restore-preserved-successor/1",
    preservedAt: "2026-12-28T10:01:00.000Z",
    restoreId: opts.restoreId,
    installationId: opts.installationId,
    backupManifestSha256,
    databaseFiles: [],
    controlFiles: [
      {
        label: "web2-upgrade",
        originalPath: join(opts.planDir, "web2-upgrade.json"),
        backupRelPath: "control-files/web2-upgrade.json",
        size: failedUpgradeBytes.byteLength,
        sha256: hash(failedUpgradeBytes),
      },
      {
        label: "web2-upgrade-journal",
        originalPath: join(opts.planDir, "web2-upgrade-journal.json"),
        backupRelPath: "control-files/web2-upgrade-journal.json",
        size: snapshottedJournalBytes.byteLength,
        sha256: hash(snapshottedJournalBytes),
      },
    ],
    objectStorageAccounting: {
      preUpgradeObjectsVerified: 4,
      postUpgradeAddedObjects: addedObjects,
      postUpgradeObjectsRetainedOnDisk: true,
      rewoundDatabaseNote: "Preserved unopened successor.",
    },
  };
  const preservedManifestRaw = JSON.stringify(preservedManifest, null, 2) + "\n";
  await writePrivateFile(join(preservedDir, "web2-preserved-successor.json"), preservedManifestRaw);
  const preservedSuccessorManifestSha256 = hash(Buffer.from(preservedManifestRaw, "utf8"));

  const restoredLaunchDigest = canonicalDigest(opts.restoredLaunch);
  const receipt = {
    schema: "pirate.web2-pre-migration-restore-completed/1" as const,
    restoredAt: "2026-12-28T10:02:00.000Z",
    ...(opts.predecessorDigest
      ? {
          predecessorDigest: opts.predecessorDigest,
          restoredReceiptDigest: opts.restoredReceiptDigest,
        }
      : {}),
    upgradeDigest: opts.failedUpgradeDigest,
    targetGeneration: opts.targetGeneration,
    successorPolicyDigest: opts.successorPolicyDigest,
    successorNeverOpened: true as const,
    restoredLaunchDigest,
    failedUpgrade: opts.failedUpgrade,
    restoreId: opts.restoreId,
    installationId: opts.installationId,
    durableScope: opts.durableScope,
    originalDigest: opts.originalDigest,
    restoredGeneration: opts.restoredGeneration,
    priorPolicyDigest: opts.priorPolicyDigest,
    backupManifestPath,
    backupManifestSha256,
    preservedSuccessorDir: preservedDir,
    preservedSuccessorManifestSha256,
    preUpgradeObjectsVerified: 4,
    postUpgradeAddedObjects: addedObjects,
    postUpgradeObjectsRetainedOnDisk: true as const,
    queueState: {
      sqliteFilesChecked: 1,
      pendingMessages: 2,
      deadMessages: 1,
      pendingAlarms: 1,
    },
    rewoundDatabaseNote: "Restored pre-migration snapshot.",
  };
  const receiptRaw = JSON.stringify(receipt) + "\n";
  const receiptSha256 = hash(Buffer.from(receiptRaw, "utf8"));

  if (opts.writePin !== false) {
    const pin = {
      schema: "pirate.web2-restore-pin/1",
      installationId: opts.installationId,
      durableScope: opts.durableScope,
      originalDigest: opts.originalDigest,
      state: "active",
      restoreId: opts.restoreId,
      restoredGeneration: opts.restoredGeneration,
      targetGeneration: opts.targetGeneration,
      upgradeDigest: opts.failedUpgradeDigest,
      backupManifestPath,
      backupManifestSha256,
      preservedSuccessorDir: preservedDir,
      preservedSuccessorManifestSha256,
      restoredLaunchDigest,
      receiptSha256,
      ...(opts.predecessorDigest ? { predecessorDigest: opts.predecessorDigest } : {}),
      ...(opts.restoredReceiptDigest ? { restoredReceiptDigest: opts.restoredReceiptDigest } : {}),
      successorNeverOpened: true,
    };
    await writePrivateFile(
      join(backupsRoot, "restore-pin", "web2-restore-current.json"),
      JSON.stringify(pin) + "\n",
    );
  }

  return {
    backupManifestPath,
    backupManifestSha256,
    preservedDir,
    preservedSuccessorManifestSha256,
    snapshottedUpgradeJournal,
    receipt,
    receiptRaw,
    receiptSha256,
    restoredLaunchDigest,
  };
}

test("policy validators authenticate failedUpgrade, signed priorLaunch.release, activationPin, and restore journals", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "discussion-policy-auth-"));
  await chmod(root, 0o700);
  const runtime = new Miniflare({
    modules: true,
    script: "export default { fetch() { throw Error('unused'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    d1Persist: join(root, "db"),
    r2Buckets: ["MEDIA"],
    r2Persist: join(root, "objects"),
  });
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await close?.();
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
  const f = await web2FirstSongFixture({
    runtime,
    http: true,
    localStorage: true,
    nativeOriginal: true,
    authorizationVersion: 2,
    evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const templateOriginal = (await web2ApplicationRelease(f.application.env)).original;
  const chain = buildSignedChainFromTemplate(templateOriginal);
  const planDir = join(root, "plans");
  const maintDir = join(root, "maintenance");
  await mkdir(planDir, { recursive: true, mode: 0o700 });
  await mkdir(maintDir, { recursive: true, mode: 0o700 });

  const launch1 = chain.makeLaunch({
    generation: 1,
    signedRelease: chain.rel1.signedRelease,
    signedAppRelease: chain.rel1.signedAppRelease,
    planDir,
    maintenanceDir: maintDir,
  });
  const launch1Digest = nativeDigest(launch1);
  const policy1Digest = hex("policy-1");
  const policy2FailedDigest = hex("policy-2-failed");

  const gen1Bundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-a",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: policy2FailedDigest,
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
  });

  // 1. Valid gen 1 unopened receipt authenticates failedUpgrade through web2NativeUpgrade.
  const verified1 = await verifyUnopenedRestoreReceipt(gen1Bundle.receiptRaw, {
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    original: chain.original,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    generation: 1,
    launchDigest: launch1Digest,
  });
  assert.equal(verified1.restoredGeneration, 1);
  assert.equal(verified1.upgradeDigest, chain.gen2FailedA.upgradeDigest);

  // Reject missing original, missing/forged failedUpgrade, opened receipt, legacy {}, or gen-1 predecessor fields.
  await assert.rejects(
    verifyUnopenedRestoreReceipt(gen1Bundle.receiptRaw, {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      generation: 1,
      launchDigest: launch1Digest,
    }),
    /verification_unavailable/,
  );
  const foreignAuth = makeEd25519Authority("foreign-key");
  const forgedFailedUpgrade = {
    ...chain.gen2FailedA.upgrade,
    record: signRecord(chain.gen2FailedA.planBody, foreignAuth.trust, foreignAuth.privateKey),
  };
  for (const mutated of [
    {},
    { ...gen1Bundle.receipt, successorNeverOpened: undefined },
    { ...gen1Bundle.receipt, successorNeverOpened: false },
    { ...gen1Bundle.receipt, failedUpgrade: undefined },
    { ...gen1Bundle.receipt, failedUpgrade: forgedFailedUpgrade, upgradeDigest: nativeDigest(forgedFailedUpgrade) },
    { ...gen1Bundle.receipt, upgradeDigest: hex("unauthenticated-digest") },
    { ...gen1Bundle.receipt, predecessorDigest: hex("pred") },
    { ...gen1Bundle.receipt, restoredReceiptDigest: hex("rcpt") },
  ]) {
    await assert.rejects(
      verifyUnopenedRestoreReceipt(JSON.stringify(mutated), {
        installationId: chain.original.record.body.installationId,
        durableScope: chain.original.durableScope,
        original: chain.original,
        originalDigest: chain.originalDigest,
        originalPlanDigest: chain.originalPlanDigest,
        generation: 1,
        launchDigest: launch1Digest,
      }),
      /verification_unavailable/,
    );
  }

  // 2. Gen 2 (saved) with activationPin container recreation verifies ONLY exact pinned activation fields.
  const launch2 = chain.makeLaunch({
    generation: 2,
    signedRelease: chain.gen2Live.signedRelease,
    signedAppRelease: chain.gen2Live.upgrade.release,
    planDir,
    maintenanceDir: maintDir,
    upgradeDigest: chain.gen2Live.upgradeDigest,
  });
  const launch2Digest = nativeDigest(launch2);
  const policy2Digest = hex("policy-2-live");
  const policy3AbortedDigest = hex("policy-3-aborted");
  const baseActivationPin = {
    publishingActivationDigest: hex("pub-act-1"),
    privatePracticeActivationDigest: hex("practice-act-1"),
    restartElapsedMs: 1200,
    priorContainers: [{ key: "app", id: "gen1-cid", startedAt: "2026-12-28T07:00:00Z" }],
    successorContainers: [{ key: "app", id: "gen2-cid-old", startedAt: "2026-12-28T08:00:00Z" }],
  };
  const recreatedActivationPin = {
    ...baseActivationPin,
    successorContainers: [{ key: "app", id: "gen2-cid-recreated", startedAt: "2026-12-28T10:00:00Z" }],
  };
  const baseGen2Receipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    generation: 2,
    previousGeneration: 1,
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    upgradeDigest: chain.gen2Live.upgradeDigest,
    releaseSha256: chain.gen2Live.upgrade.releaseSha256,
    previousReleaseSha256: chain.gen2Live.upgrade.previousReleaseSha256,
    targetDigest: chain.gen2Live.planBody.targetDigest,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: policy2Digest,
    successorBootstrapDigest: hex("boot-2"),
    controllerApprovalDigest: hex("approval-2"),
    activationPin: baseActivationPin,
  };
  const recreatedGen2Receipt = { ...baseGen2Receipt, activationPin: recreatedActivationPin };
  const abortedPred = {
    upgrade: chain.gen2Live.upgrade,
    receipt: baseGen2Receipt,
    launchDigest: launch2Digest,
    successorPolicyDigest: policy3AbortedDigest,
    activationPin: {
      publishingActivationDigest: baseActivationPin.publishingActivationDigest,
      privatePracticeActivationDigest: baseActivationPin.privatePracticeActivationDigest,
      restartElapsedMs: baseActivationPin.restartElapsedMs,
      priorContainers: baseActivationPin.successorContainers,
    },
  };
  const abortedPredDigest = nativeDigest(abortedPred);
  const gen2Bundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen2-a",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 2,
    targetGeneration: 3,
    priorPolicyDigest: policy2Digest,
    successorPolicyDigest: policy3AbortedDigest,
    failedUpgrade: chain.gen3Failed.upgrade,
    failedUpgradeDigest: chain.gen3Failed.upgradeDigest,
    restoredLaunch: launch2,
    predecessor: abortedPred,
    predecessorDigest: abortedPredDigest,
    restoredReceiptDigest: nativeDigest(recreatedGen2Receipt),
  });
  const preds = new Map([[abortedPredDigest, JSON.stringify(abortedPred)]]);

  const verified2 = await verifyUnopenedRestoreReceipt(gen2Bundle.receiptRaw, {
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    original: chain.original,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    generation: 2,
    launchDigest: launch2Digest,
    currentReceipt: recreatedGen2Receipt,
    currentUpgradeDigest: chain.gen2Live.upgradeDigest,
    loadPredecessor: async (d) => preds.get(d) ?? null,
  });
  assert.equal(verified2.predecessorDigest, abortedPredDigest);

  // Tampering publishingActivationDigest on currentReceipt fails closed (activationPin is NOT blindly stripped).
  const tamperedPinReceipt = {
    ...recreatedGen2Receipt,
    activationPin: { ...recreatedActivationPin, publishingActivationDigest: hex("tampered-pub-act") },
  };
  await assert.rejects(
    verifyUnopenedRestoreReceipt(
      JSON.stringify({ ...gen2Bundle.receipt, restoredReceiptDigest: nativeDigest(tamperedPinReceipt) }),
      {
        installationId: chain.original.record.body.installationId,
        durableScope: chain.original.durableScope,
        original: chain.original,
        originalDigest: chain.originalDigest,
        originalPlanDigest: chain.originalPlanDigest,
        generation: 2,
        launchDigest: launch2Digest,
        currentReceipt: tamperedPinReceipt,
        currentUpgradeDigest: chain.gen2Live.upgradeDigest,
        loadPredecessor: async (d) => preds.get(d) ?? null,
      },
    ),
    /verification_unavailable/,
  );

  // restartElapsedMs and private practice come together or not at all. `installed` is what
  // the archived pin says, `completed` what the archived receipt said, and `restored` what
  // the receipt says after the restore recreated the container.
  const verifyRecreated = async (
    installed: Record<string, unknown>,
    completed: Record<string, unknown> = installed,
    restored: Record<string, unknown> = installed,
  ) => {
    const publishingActivationDigest = baseActivationPin.publishingActivationDigest;
    const { priorContainers, successorContainers } = baseActivationPin;
    const receipt = {
      ...baseGen2Receipt,
      activationPin: { publishingActivationDigest, ...completed, priorContainers, successorContainers },
    };
    const saved = {
      ...abortedPred, receipt,
      activationPin: { publishingActivationDigest, ...installed, priorContainers: successorContainers },
    };
    const currentReceipt = {
      ...baseGen2Receipt,
      activationPin: {
        publishingActivationDigest, ...restored,
        priorContainers: completed === installed ? priorContainers : successorContainers,
        successorContainers: recreatedActivationPin.successorContainers,
      },
    };
    const savedDigest = nativeDigest(saved);
    return verifyUnopenedRestoreReceipt(
      JSON.stringify({
        ...gen2Bundle.receipt, predecessorDigest: savedDigest,
        restoredReceiptDigest: nativeDigest(currentReceipt),
      }),
      {
        installationId: chain.original.record.body.installationId,
        durableScope: chain.original.durableScope,
        original: chain.original,
        originalDigest: chain.originalDigest,
        originalPlanDigest: chain.originalPlanDigest,
        generation: 2,
        launchDigest: launch2Digest,
        currentReceipt,
        currentUpgradeDigest: chain.gen2Live.upgradeDigest,
        loadPredecessor: async (d) => d === savedDigest ? JSON.stringify(saved) : null,
      },
    );
  };
  const practice = { privatePracticeActivationDigest: hex("practice-act-1") };
  const publishingOnly = {};
  const bothActivations = { ...practice, restartElapsedMs: 0 };
  assert.equal((await verifyRecreated(publishingOnly)).restoredGeneration, 2);
  assert.equal((await verifyRecreated(bothActivations)).restoredGeneration, 2);
  // Practice was activated after the upgrade had completed with publishing alone.
  assert.equal((await verifyRecreated(bothActivations, publishingOnly)).restoredGeneration, 2);
  for (const pin of [
    { restartElapsedMs: 1200 },
    { restartElapsedMs: null },
    practice,
    { ...practice, restartElapsedMs: null },
    { ...practice, restartElapsedMs: -1 },
    { ...practice, restartElapsedMs: "1200" },
    { privatePracticeActivationDigest: null },
    { privatePracticeActivationDigest: "practice", restartElapsedMs: 1200 },
  ]) {
    await assert.rejects(verifyRecreated(pin), /verification_unavailable/, JSON.stringify(pin));
  }
  // The restored receipt may not gain or lose an activation against the archived pin.
  await assert.rejects(
    verifyRecreated(publishingOnly, publishingOnly, bothActivations), /verification_unavailable/,
  );
  await assert.rejects(
    verifyRecreated(bothActivations, bothActivations, publishingOnly), /verification_unavailable/,
  );

  // 3. Stage-5 verifyStartupPriorRestoreReceipt authenticates signed priorLaunch.release and activePred.successorPolicyDigest.
  const policy3SecondDigest = hex("policy-3-second");
  const activePred = {
    upgrade: chain.gen2Live.upgrade,
    receipt: recreatedGen2Receipt,
    launchDigest: launch2Digest,
    successorPolicyDigest: policy3SecondDigest,
    activationPin: {
      publishingActivationDigest: baseActivationPin.publishingActivationDigest,
      privatePracticeActivationDigest: baseActivationPin.privatePracticeActivationDigest,
      restartElapsedMs: baseActivationPin.restartElapsedMs,
      priorContainers: recreatedActivationPin.successorContainers,
    },
  };
  const activePredDigest = nativeDigest(activePred);
  preds.set(activePredDigest, JSON.stringify(activePred));

  const verifiedStartup = await verifyStartupPriorRestoreReceipt(
    gen2Bundle.receiptRaw,
    JSON.stringify(launch2),
    {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      original: chain.original,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      originalReleaseDigest: nativeDigest(chain.original.release),
      trust: chain.trust,
      generation: 3,
      activeJournalSuccessorPolicyDigest: policy3SecondDigest,
      previousUpgradeDigest: chain.gen2Live.upgradeDigest,
      activePredecessorDigest: activePredDigest,
      loadPredecessor: async (d) => preds.get(d) ?? null,
    },
  );
  assert.equal(verifiedStartup.restoredGeneration, 2);

  // Reject 4-field stub priorLaunch lacking release, foreign-signed release, or mismatched successorPolicyDigest.
  const stubPriorLaunch = {
    schema: "pirate.linux-web2-launch/1",
    minimumGeneration: 1,
    trust: chain.trust,
    applicationRelease: chain.original.release,
  };
  await assert.rejects(
    verifyStartupPriorRestoreReceipt(gen1Bundle.receiptRaw, JSON.stringify(stubPriorLaunch), {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      original: chain.original,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      originalReleaseDigest: nativeDigest(chain.original.release),
      trust: chain.trust,
      generation: 2,
      activeJournalSuccessorPolicyDigest: hex("policy-2-second"),
    }),
    /verification_unavailable/,
  );
  await assert.rejects(
    verifyStartupPriorRestoreReceipt(gen2Bundle.receiptRaw, JSON.stringify(launch2), {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      original: chain.original,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      originalReleaseDigest: nativeDigest(chain.original.release),
      trust: chain.trust,
      generation: 3,
      activeJournalSuccessorPolicyDigest: hex("wrong-policy-3"),
      previousUpgradeDigest: chain.gen2Live.upgradeDigest,
      activePredecessorDigest: activePredDigest,
      loadPredecessor: async (d) => preds.get(d) ?? null,
    }),
    /verification_unavailable/,
  );

  // 4. verifyUnopenedRestoreJournal restricts held startup to post-restore phases and blocks journal-free rewind.
  const restoreJournalObj = {
    schema: "pirate.web2-pre-migration-restore-journal/1",
    restoreId: "restore-gen1-a",
    phase: "starting_predecessor",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: policy2FailedDigest,
    upgradeDigest: chain.gen2FailedA.upgradeDigest,
    successorNeverOpened: true,
    backupManifestPath: gen1Bundle.backupManifestPath,
    backupManifestSha256: gen1Bundle.backupManifestSha256,
    preservedSuccessorDir: gen1Bundle.preservedDir,
    preservedSuccessorManifestSha256: gen1Bundle.preservedSuccessorManifestSha256,
  };
  const verifiedJ = await verifyUnopenedRestoreJournal(
    JSON.stringify(restoreJournalObj),
    JSON.stringify(gen1Bundle.snapshottedUpgradeJournal),
    null,
    {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      original: chain.original,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      generation: 1,
      launchDigest: launch1Digest,
    },
  );
  assert.equal(verifiedJ.phase, "starting_predecessor");

  // Completed phase without upgradeJournal passes ONLY with matching verified restoreCompletedRaw.
  const verifiedJCompleted = await verifyUnopenedRestoreJournal(
    JSON.stringify({ ...restoreJournalObj, phase: "completed" }),
    null,
    gen1Bundle.receiptRaw,
    {
      installationId: chain.original.record.body.installationId,
      durableScope: chain.original.durableScope,
      original: chain.original,
      originalDigest: chain.originalDigest,
      originalPlanDigest: chain.originalPlanDigest,
      generation: 1,
      launchDigest: launch1Digest,
    },
  );
  assert.equal(verifiedJCompleted.phase, "completed");

  // Reject early phases (validating/swapping_database) and journal-free starting_predecessor.
  for (const [rj, uj, rc] of [
    [{ ...restoreJournalObj, phase: "validating" }, JSON.stringify(gen1Bundle.snapshottedUpgradeJournal), null],
    [{ ...restoreJournalObj, phase: "swapping_database" }, JSON.stringify(gen1Bundle.snapshottedUpgradeJournal), null],
    [restoreJournalObj, null, gen1Bundle.receiptRaw],
    [{ ...restoreJournalObj, phase: "completed" }, null, null],
    [{}, JSON.stringify(gen1Bundle.snapshottedUpgradeJournal), null],
  ] as const) {
    await assert.rejects(
      verifyUnopenedRestoreJournal(JSON.stringify(rj), uj, rc, {
        installationId: chain.original.record.body.installationId,
        durableScope: chain.original.durableScope,
        original: chain.original,
        originalDigest: chain.originalDigest,
        originalPlanDigest: chain.originalPlanDigest,
        generation: 1,
        launchDigest: launch1Digest,
      }),
      /verification_unavailable/,
    );
  }
});

test("verifyDiscussionServeRecovery and createDiscussionLaunchHandler enforce held restore boot, pin anti-replay, opening markers, restart holds, and rollback_startup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "discussion-launch-host-"));
  await chmod(root, 0o700);
  const runtime = new Miniflare({
    modules: true,
    script: "export default { fetch() { throw Error('unused'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    d1Persist: join(root, "db"),
    r2Buckets: ["MEDIA"],
    r2Persist: join(root, "objects"),
  });
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await close?.();
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
  const f = await web2FirstSongFixture({
    runtime,
    http: true,
    localStorage: true,
    nativeOriginal: true,
    authorizationVersion: 2,
    evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const templateOriginal = (await web2ApplicationRelease(f.application.env)).original;
  const chain = buildSignedChainFromTemplate(templateOriginal);
  const planDir = join(root, "plans");
  const maintDir = join(root, "maintenance");
  await mkdir(planDir, { recursive: true, mode: 0o700 });
  await mkdir(maintDir, { recursive: true, mode: 0o700 });

  const launch1 = chain.makeLaunch({
    generation: 1,
    signedRelease: chain.rel1.signedRelease,
    signedAppRelease: chain.rel1.signedAppRelease,
    planDir,
    maintenanceDir: maintDir,
  });
  await writePrivateFile(join(planDir, "web2-launch.json"), JSON.stringify(launch1) + "\n");
  await writePrivateFile(join(planDir, "web2-original-native.json"), nativeCanonical(chain.original) + "\n");

  const startHandler = async (opts: {
    generation: number;
    launchCanonicalDigest?: string;
    upgradeDigest?: string;
    upgradeReleaseSha256?: string;
    previousUpgradeDigest?: string;
    maintenanceDirectory?: string;
  }) => {
    const handler = createDiscussionLaunchHandler({
      digest: hex("boot-digest-" + opts.generation),
      planDirectory: planDir,
      maintenanceDirectory: opts.maintenanceDirectory ?? maintDir,
      generation: opts.generation,
      original: chain.original,
      originalPlan: chain.original.record.body,
      originalPlanDigest: chain.originalPlanDigest,
      originalDigest: chain.originalDigest,
      durableScope: chain.original.durableScope,
      trust: chain.trust,
      launchCanonicalDigest: opts.launchCanonicalDigest,
      originalReleaseDigest: nativeDigest(chain.original.release),
      upgradeDigest: opts.upgradeDigest,
      upgradeReleaseSha256: opts.upgradeReleaseSha256,
      previousUpgradeDigest: opts.previousUpgradeDigest,
      ready: () => true,
      stopped: () => false,
      admission: async () => ({ generation: opts.generation, expiresAt: Date.now() + 60_000 }),
    });
    const server = createServer((req, res) => {
      void handler(req, res).catch(() => res.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address();
    assert(addr && typeof addr === "object");
    return async () => {
      const nonce = crypto.randomBytes(32).toString("hex");
      const res = await fetch(`http://127.0.0.1:${addr.port}/current?nonce=${nonce}`, {
        redirect: "manual",
      });
      return res.status;
    };
  };

  const policy1Digest = hex("policy-1");
  const bundleA = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-a",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
    writePin: false,
  });

  // 1. Phase 6/7/8 restore boot: container starts with web2-restore-journal.json on disk,
  // boots discussion in 425 hold, and transitions to 200 on the SAME running handler after Phase 8 cleanup!
  const restoreJournal1 = {
    schema: "pirate.web2-pre-migration-restore-journal/1",
    restoreId: "restore-gen1-a",
    phase: "starting_predecessor",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    upgradeDigest: chain.gen2FailedA.upgradeDigest,
    successorNeverOpened: true,
    backupManifestPath: bundleA.backupManifestPath,
    backupManifestSha256: bundleA.backupManifestSha256,
    preservedSuccessorDir: bundleA.preservedDir,
    preservedSuccessorManifestSha256: bundleA.preservedSuccessorManifestSha256,
  };
  await writePrivateFile(join(planDir, RESTORE_JOURNAL), JSON.stringify(restoreJournal1) + "\n");
  await writePrivateFile(
    join(planDir, "web2-upgrade-journal.json"),
    JSON.stringify(bundleA.snapshottedUpgradeJournal) + "\n",
  );
  assert.equal(
    await verifyDiscussionServeRecovery({
      planDirectory: planDir,
      maintenanceDirectory: maintDir,
      entries: await readdir(planDir),
      generation: 1,
      original: chain.original,
      trust: chain.trust,
      launchCanonicalDigest: canonicalDigest(launch1),
    }),
    true,
  );
  const fetchGen1 = await startHandler({
    generation: 1,
    launchCanonicalDigest: canonicalDigest(launch1),
  });
  assert.equal(await fetchGen1(), 425);

  // Phase 8 publishes receipt + pin, removes upgrade journal and restore journal -> SAME handler opens at 200!
  await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-a",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
    writePin: true,
  });
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), bundleA.receiptRaw);
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  await unlink(join(planDir, RESTORE_JOURNAL));
  assert.equal(await fetchGen1(), 200);

  // 2. Archived receipt replay fails closed: once Restore B is pinned, replaying Restore A returns 503.
  const bundleB = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-b",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-b"),
    failedUpgrade: chain.gen2FailedB.upgrade,
    failedUpgradeDigest: chain.gen2FailedB.upgradeDigest,
    restoredLaunch: launch1,
    writePin: true,
  });
  // Still holding bundleA receipt on disk while pin points to bundleB -> 503!
  assert.equal(await fetchGen1(), 503);
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), bundleB.receiptRaw);
  assert.equal(await fetchGen1(), 200);

  // 3. Durable opening-boundary marker blocks restore receipt even when all other files match.
  const openedMarkerPath = join(
    maintDir,
    "backups",
    "upgrade-opened",
    `web2-upgrade-opened-${chain.gen2FailedB.upgradeDigest}.json`,
  );
  await writePrivateFile(openedMarkerPath, JSON.stringify({ schema: "pirate.web2-upgrade-opened/1" }) + "\n");
  assert.equal(await fetchGen1(), 503);
  await unlink(openedMarkerPath);
  assert.equal(await fetchGen1(), 200);

  // 4. Independent web2-private-practice-activation-restart.json holds at 423 when valid, 503 when tampered.
  const validPracticeRestart = {
    schema: "pirate.web2-private-practice-activation-restart/1",
    planId: chain.original.record.body.planId,
    planDigest: chain.originalPlanDigest,
    activationDigest: hex("practice-act-1"),
    containers: [{ key: "app", id: "cid-1", running: true, startedAt: "2026-12-28T09:00:00Z" }],
  };
  await writePrivateFile(
    join(planDir, "web2-private-practice-activation-restart.json"),
    JSON.stringify(validPracticeRestart) + "\n",
  );
  assert.equal(await fetchGen1(), 423);
  await writePrivateFile(
    join(planDir, "web2-private-practice-activation-restart.json"),
    JSON.stringify({ ...validPracticeRestart, planDigest: hex("wrong-plan") }) + "\n",
  );
  assert.equal(await fetchGen1(), 503);
  await unlink(join(planDir, "web2-private-practice-activation-restart.json"));
  assert.equal(await fetchGen1(), 200);

  // 5. Missing gen-1 backup manifest.upgradeDigest, symlink, loose permissions, or return markers fail closed (503).
  const bundleNoUpgradeDigest = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-no-ud",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
    omitBackupUpgradeDigest: true,
    writePin: true,
  });
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), bundleNoUpgradeDigest.receiptRaw);
  assert.equal(await fetchGen1(), 503);

  // Restore valid bundleB and test symlink / loose mode / return markers.
  await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-b",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-b"),
    failedUpgrade: chain.gen2FailedB.upgrade,
    failedUpgradeDigest: chain.gen2FailedB.upgradeDigest,
    restoredLaunch: launch1,
    writePin: true,
  });
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), bundleB.receiptRaw);
  assert.equal(await fetchGen1(), 200);

  const outsideTarget = await writePrivateFile(join(root, "outside-receipt.json"), bundleB.receiptRaw);
  await unlink(join(planDir, RESTORE_COMPLETED));
  await symlink(outsideTarget, join(planDir, RESTORE_COMPLETED));
  assert.equal(await fetchGen1(), 503);
  await unlink(join(planDir, RESTORE_COMPLETED));
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), bundleB.receiptRaw);
  await chmod(join(planDir, RESTORE_COMPLETED), 0o644);
  assert.equal(await fetchGen1(), 503);
  await chmod(join(planDir, RESTORE_COMPLETED), 0o600);
  // A site that came back keeps these two for good. They hold comments, not the service.
  for (const marker of ["web2-return.json", RETURN_HOLD]) await writePrivateFile(join(planDir, marker), "{}\n");
  assert.equal(await fetchGen1(), 200);
  for (const marker of ["web2-return.json", RETURN_HOLD]) await unlink(join(planDir, marker));

  // 6. Legitimate >16 MiB unopened restore receipt passes discussion verification (no 16 MiB mismatch).
  const largeAddedObjects = Array.from({ length: 120_000 }, (_, i) => ({
    relativePath: `added/${"p".repeat(120)}-${i}`,
    size: 4,
    sha256: "a".repeat(64),
  }));
  const largeBundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-large",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-b"),
    failedUpgrade: chain.gen2FailedB.upgrade,
    failedUpgradeDigest: chain.gen2FailedB.upgradeDigest,
    restoredLaunch: launch1,
    postUpgradeAddedObjects: largeAddedObjects,
    writePin: true,
  });
  assert(Buffer.byteLength(largeBundle.receiptRaw, "utf8") > 16 * 1024 ** 2);
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), largeBundle.receiptRaw);
  assert.equal(await fetchGen1(), 200);

  // 7. A backup manifest that lists many objects from before the upgrade opens too,
  // both at boot and on the running handler, and only with its exact pinned bytes.
  const manyObjectsBundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-gen1-many-objects",
    installationId: chain.original.record.body.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-b"),
    failedUpgrade: chain.gen2FailedB.upgrade,
    failedUpgradeDigest: chain.gen2FailedB.upgradeDigest,
    restoredLaunch: launch1,
    objectInventory: Array.from({ length: 80_000 }, (_, i) => ({
      relativePath: `live/${"p".repeat(120)}-${i}`,
      size: 4,
      sha256: "a".repeat(64),
    })),
    writePin: true,
  });
  const manyObjectsManifest = await readFile(manyObjectsBundle.backupManifestPath);
  assert(manyObjectsManifest.byteLength > 16 * 1024 ** 2);
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), manyObjectsBundle.receiptRaw);
  const serveManyObjects = async () => verifyDiscussionServeRecovery({
    planDirectory: planDir,
    maintenanceDirectory: maintDir,
    entries: await readdir(planDir),
    generation: 1,
    original: chain.original,
    trust: chain.trust,
    launchCanonicalDigest: canonicalDigest(launch1),
  });
  assert.equal(await serveManyObjects(), true);
  assert.equal(await fetchGen1(), 200);
  await writePrivateFile(
    manyObjectsBundle.backupManifestPath,
    manyObjectsManifest.toString("utf8").replace('"size": 4', '"size": 5'),
  );
  assert.equal(await serveManyObjects(), false);
  assert.equal(await fetchGen1(), 503);
  await writePrivateFile(manyObjectsBundle.backupManifestPath, manyObjectsManifest);
  assert.equal(await fetchGen1(), 200);
});

test("wired launcher + linuxDiscussion isolate recovers from Phase 6 restore hold, handles rollback_startup and Stage-5 cleanup races without retirement, and permanently retires on tamper", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "discussion-wired-isolate-"));
  await chmod(root, 0o700);
  const runtime = new Miniflare({
    modules: true,
    script: "export default { fetch() { throw Error('unused'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    d1Persist: join(root, "db"),
    r2Buckets: ["MEDIA"],
    r2Persist: join(root, "objects"),
  });
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await close?.();
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  const f = await web2FirstSongFixture({
    runtime,
    http: true,
    localStorage: true,
    nativeOriginal: true,
    authorizationVersion: 2,
    evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const app = f.application;
  const templateOriginal = (await web2ApplicationRelease(app.env)).original;
  const chain = buildSignedChainFromTemplate(templateOriginal);

  // Re-initialize D1 original identity with our Ed25519-signed chain so all signatures are authentic.
  await app.db.batch([
    app.db.prepare("DELETE FROM native_business_bindings"),
    app.db.prepare("DELETE FROM native_application_original"),
    app.db.prepare("DELETE FROM application_identity"),
    app.db.prepare("DELETE FROM native_binding_guards"),
  ]);
  await initializeWeb2NativeOriginal(app.db, nativeCanonical(chain.original));

  const planDir = join(root, "plans");
  const maintDir = join(root, "maintenance");
  await mkdir(planDir, { recursive: true, mode: 0o700 });
  await mkdir(maintDir, { recursive: true, mode: 0o700 });

  const plan = chain.original.record.body;
  const communityId = app.configuration().communityId;
  const profile = JSON.stringify({
    schema: "pirate.song-engagement/1",
    requested: true,
    purpose: "song-engagement",
    communityId,
    appId: "offline-song",
    scope: songEngagementScope(communityId),
    rewardsAppId: null,
    rewardsScope: null,
  });

  const launch1 = chain.makeLaunch({
    generation: 1,
    signedRelease: chain.rel1.signedRelease,
    signedAppRelease: chain.rel1.signedAppRelease,
    planDir,
    maintenanceDir: maintDir,
  });
  const launch1Raw = JSON.stringify(launch1) + "\n";
  await writePrivateFile(join(planDir, "web2-launch.json"), launch1Raw);
  await writePrivateFile(join(planDir, "web2-original.json"), JSON.stringify(chain.original.record) + "\n");
  await writePrivateFile(
    join(planDir, "web2-start-intent.json"),
    JSON.stringify({
      installationId: plan.installationId,
      planId: plan.planId,
      planDigest: chain.originalPlanDigest,
      targetDigest: plan.targetDigest,
    }) + "\n",
  );
  await writePrivateFile(join(planDir, "web2-original-native.json"), nativeCanonical(chain.original) + "\n");

  // Disk-backed UPGRADE_HOLD Fetcher mirroring real workerd plans mount.
  const plansFetcher = {
    async fetch(input: string) {
      const name = new URL(input).pathname.slice(1);
      try {
        const bytes = await readFile(join(planDir, name));
        return new Response(bytes, { status: 200 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return new Response(null, { status: 404 });
        }
        return new Response(null, { status: 500 });
      }
    },
  } as unknown as Fetcher;

  const makeEnv = (upgradeRaw?: string): LinuxCommunityEnv => ({
    ...app.env,
    NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(chain.original),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(app.deployment),
    NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
    NATIVE_DISCUSSION_JSON: upgradeRaw ? "bound-gen2" : undefined,
    SONG_ENGAGEMENT_PROFILE_JSON: profile,
    UPGRADE_HOLD: plansFetcher,
  });

  const startWiredIsolate = async (opts: {
    generation: number;
    launchRaw: string;
    launchCanonicalDigest: string;
    upgradeRaw?: string;
    upgradeDigest?: string;
    upgradeReleaseSha256?: string;
    previousUpgradeDigest?: string;
  }) => {
    const bootDigest = hex("wired-boot-" + opts.generation + "-" + crypto.randomUUID());
    const handler = createDiscussionLaunchHandler({
      digest: bootDigest,
      planDirectory: planDir,
      maintenanceDirectory: maintDir,
      generation: opts.generation,
      original: chain.original,
      originalPlan: plan,
      originalPlanDigest: chain.originalPlanDigest,
      originalDigest: chain.originalDigest,
      durableScope: chain.original.durableScope,
      trust: chain.trust,
      launchCanonicalDigest: opts.launchCanonicalDigest,
      originalReleaseDigest: nativeDigest(chain.original.release),
      upgradeDigest: opts.upgradeDigest,
      upgradeReleaseSha256: opts.upgradeReleaseSha256,
      previousUpgradeDigest: opts.previousUpgradeDigest,
      ready: () => true,
      stopped: () => false,
      admission: async () => ({ generation: opts.generation, expiresAt: Date.now() + 120_000 }),
    });
    const server = createServer((req, res) => {
      void handler(req, res).catch(() => res.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address();
    assert(addr && typeof addr === "object");

    let lost = false;
    let epoch = 0;
    const retire = () => {
      lost = true;
    };
    const suspend = () => {
      epoch++;
    };
    const admission: SongServeAdmission = Object.freeze({
      mode: "serve",
      installationId: plan.installationId,
      generation: opts.generation,
      bootId: hex("boot-id-" + opts.generation + "-" + crypto.randomUUID()),
      database: app.db,
      communityId,
      purpose: "song-engagement",
      appId: "offline-song",
      scope: songEngagementScope(communityId),
      current: () => !lost,
      enabled: () => !lost,
      revocationsCurrent: () => !lost,
      restoreClear: () => !lost,
      fetcher: (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    });
    const boot: LinuxSongBoot = Object.freeze({
      admission,
      originalDigest: chain.originalDigest,
      launchDigest: hashText(opts.launchRaw).slice(2),
      profile,
      plans: plansFetcher,
      ...(opts.upgradeRaw ? { binding: "bound-gen2", upgrade: opts.upgradeRaw } : {}),
      epoch: () => epoch,
      suspend,
      retire,
      async acquire() {
        if (lost) return undefined;
        const nonce = crypto.randomBytes(32).toString("hex");
        const res = await fetch(`http://127.0.0.1:${addr.port}/current?nonce=${nonce}`, {
          redirect: "manual",
        });
        if (res.status === 425) return "starting" as const;
        if (res.status === 423) {
          suspend();
          return "cutover" as const;
        }
        if (res.status !== 200) {
          retire();
          return undefined;
        }
        return { admission, release() {} };
      },
    });
    const discussion = linuxDiscussion(boot);
    const probe = async (env: LinuxCommunityEnv, rel: Awaited<ReturnType<typeof web2ApplicationRelease>>) => {
      const dispatch = discussion.bind(env, rel);
      let sawVerifier = false;
      await dispatch(Date.now, async (verify) => {
        sawVerifier = verify !== undefined;
        return new Response(null, { status: 204 });
      });
      return sawVerifier;
    };
    return { probe, isRetired: () => lost };
  };

  // 1. Gen 1 restore Phase 6 -> Phase 8 transition on ONE wired isolate (NO restart, NO retirement).
  const policy1Digest = hex("policy-1");
  const gen1Bundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-wired-gen1",
    installationId: plan.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
    writePin: false,
  });
  await writePrivateFile(
    join(planDir, RESTORE_JOURNAL),
    JSON.stringify({
      schema: "pirate.web2-pre-migration-restore-journal/1",
      restoreId: "restore-wired-gen1",
      phase: "starting_predecessor",
      installationId: plan.installationId,
      durableScope: chain.original.durableScope,
      originalDigest: chain.originalDigest,
      restoredGeneration: 1,
      targetGeneration: 2,
      priorPolicyDigest: policy1Digest,
      successorPolicyDigest: hex("policy-2-failed-a"),
      upgradeDigest: chain.gen2FailedA.upgradeDigest,
      successorNeverOpened: true,
      backupManifestPath: gen1Bundle.backupManifestPath,
      backupManifestSha256: gen1Bundle.backupManifestSha256,
      preservedSuccessorDir: gen1Bundle.preservedDir,
      preservedSuccessorManifestSha256: gen1Bundle.preservedSuccessorManifestSha256,
    }) + "\n",
  );
  await writePrivateFile(
    join(planDir, "web2-upgrade-journal.json"),
    JSON.stringify(gen1Bundle.snapshottedUpgradeJournal) + "\n",
  );

  const env1 = makeEnv();
  const rel1 = await web2ApplicationRelease(env1);
  const iso1 = await startWiredIsolate({
    generation: 1,
    launchRaw: launch1Raw,
    launchCanonicalDigest: canonicalDigest(launch1),
  });
  // Held during Phase 6/7 without retiring!
  assert.equal(await iso1.probe(env1, rel1), false);
  assert.equal(iso1.isRetired(), false);

  // Phase 8 writes receipt + active pin and deletes upgrade & restore journals -> SAME isolate opens!
  await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-wired-gen1",
    installationId: plan.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 1,
    targetGeneration: 2,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: hex("policy-2-failed-a"),
    failedUpgrade: chain.gen2FailedA.upgrade,
    failedUpgradeDigest: chain.gen2FailedA.upgradeDigest,
    restoredLaunch: launch1,
    writePin: true,
  });
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), gen1Bundle.receiptRaw);
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  await unlink(join(planDir, RESTORE_JOURNAL));
  assert.equal(await iso1.probe(env1, rel1), true);
  assert.equal(iso1.isRetired(), false);

  // 2. Independent private-practice restart marker holds WITHOUT retiring and reopens on the SAME isolate.
  await writePrivateFile(
    join(planDir, "web2-private-practice-activation-restart.json"),
    JSON.stringify({
      schema: "pirate.web2-private-practice-activation-restart/1",
      planId: plan.planId,
      planDigest: chain.originalPlanDigest,
      activationDigest: hex("pp-act-1"),
      containers: [{ key: "app", id: "cid-1", running: true, startedAt: "2026-12-28T09:00:00Z" }],
    }) + "\n",
  );
  assert.equal(await iso1.probe(env1, rel1), false);
  assert.equal(iso1.isRetired(), false);
  await unlink(join(planDir, "web2-private-practice-activation-restart.json"));
  assert.equal(await iso1.probe(env1, rel1), true);

  // 3. Tampered web2-original-native.json fails closed AND permanently retires iso1 (never reopens).
  await writePrivateFile(
    join(planDir, "web2-original-native.json"),
    JSON.stringify({ ...chain.original, durableScope: "tampered" }) + "\n",
  );
  assert.equal(await iso1.probe(env1, rel1), false);
  assert.equal(iso1.isRetired(), true);
  await writePrivateFile(join(planDir, "web2-original-native.json"), nativeCanonical(chain.original) + "\n");
  assert.equal(await iso1.probe(env1, rel1), false);

  // 4. Gen 2 Stage-5 startup + rollback_startup window on ONE wired isolate (NO retirement).
  const upgrade2Raw = nativeCanonical(chain.gen2Live.upgrade);
  await app.db
    .prepare(
      "CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)",
    )
    .run();
  await app.db
    .prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
    .bind(
      chain.originalDigest,
      2,
      chain.gen2Live.upgradeDigest,
      chain.gen2Live.upgrade.releaseSha256,
      upgrade2Raw,
    )
    .run();

  const launch2 = chain.makeLaunch({
    generation: 2,
    signedRelease: chain.gen2Live.signedRelease,
    signedAppRelease: chain.gen2Live.upgrade.release,
    planDir,
    maintenanceDir: maintDir,
    upgradeDigest: chain.gen2Live.upgradeDigest,
  });
  const launch2Raw = JSON.stringify(launch2) + "\n";
  await writePrivateFile(join(planDir, "web2-launch.json"), launch2Raw);
  await writePrivateFile(join(planDir, "web2-upgrade.json"), upgrade2Raw + "\n");
  await writePrivateFile(join(planDir, "web2-upgrade-prior-launch.json"), launch1Raw);
  const policy2Digest = hex("policy-2-live");
  await writePrivateFile(
    join(planDir, "web2-upgrade-journal.json"),
    JSON.stringify({
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      phase: "starting",
      installationId: plan.installationId,
      durableScope: chain.original.durableScope,
      originalPlanDigest: chain.originalPlanDigest,
      originalNativeDigest: chain.originalDigest,
      previousGeneration: 1,
      targetGeneration: 2,
      previousReleaseSha256: chain.gen2Live.upgrade.previousReleaseSha256,
      targetReleaseSha256: chain.gen2Live.upgrade.releaseSha256,
      priorPolicyDigest: policy1Digest,
      successorPolicyDigest: policy2Digest,
      upgradeDigest: chain.gen2Live.upgradeDigest,
    }) + "\n",
  );
  const env2 = makeEnv(upgrade2Raw);
  const rel2 = await web2ApplicationRelease(env2);
  const iso2 = await startWiredIsolate({
    generation: 2,
    launchRaw: launch2Raw,
    launchCanonicalDigest: canonicalDigest(launch2),
    upgradeRaw: upgrade2Raw,
    upgradeDigest: chain.gen2Live.upgradeDigest,
    upgradeReleaseSha256: chain.gen2Live.upgrade.releaseSha256,
  });
  // Held at 425/starting while gen-1 restore receipt stays on disk -> NO retirement!
  assert.equal(await iso2.probe(env2, rel2), false);
  assert.equal(iso2.isRetired(), false);

  // Stage-5 completion writes gen-2 receipt, clears restore receipt & journal -> SAME isolate opens!
  // This site has publishing and no private practice, so its pin has no restartElapsedMs.
  const baseActivationPin = {
    publishingActivationDigest: hex("pub-act-live"),
    priorContainers: [{ key: "app", id: "gen1-cid", startedAt: "2026-12-28T07:00:00Z" }],
    successorContainers: [{ key: "app", id: "gen2-cid-1", startedAt: "2026-12-28T08:00:00Z" }],
  };
  const gen2Receipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    generation: 2,
    previousGeneration: 1,
    installationId: plan.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    targetDigest: chain.gen2Live.planBody.targetDigest,
    previousReleaseSha256: chain.gen2Live.upgrade.previousReleaseSha256,
    releaseSha256: chain.gen2Live.upgrade.releaseSha256,
    upgradeDigest: chain.gen2Live.upgradeDigest,
    priorPolicyDigest: policy1Digest,
    successorPolicyDigest: policy2Digest,
    successorBootstrapDigest: hex("boot-2"),
    controllerApprovalDigest: hex("approval-2"),
    activationPin: baseActivationPin,
  };
  await writePrivateFile(join(planDir, "web2-upgrade-completed.json"), JSON.stringify(gen2Receipt) + "\n");
  await unlink(join(planDir, RESTORE_COMPLETED));
  await unlink(join(planDir, "web2-upgrade-prior-launch.json"));
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  assert.equal(await iso2.probe(env2, rel2), true);
  assert.equal(iso2.isRetired(), false);

  // 5. Gen 2 rollback_startup window after recovery.finish updates activationPin.successorContainers
  // before rollback re-attests web2-restore-completed.json -> fresh gen-2 isolate holds WITHOUT retiring,
  // then opens once rollback updates web2-restore-completed.json and pin and removes upgrade journal!
  const abortedPred = {
    upgrade: chain.gen2Live.upgrade,
    receipt: gen2Receipt,
    launchDigest: canonicalDigest(launch2),
    successorPolicyDigest: hex("policy-3-failed"),
    activationPin: {
      publishingActivationDigest: baseActivationPin.publishingActivationDigest,
      priorContainers: baseActivationPin.successorContainers,
    },
  };
  const abortedPredDigest = nativeDigest(abortedPred);
  await writePrivateFile(
    join(planDir, `web2-upgrade-predecessor-${abortedPredDigest}.json`),
    JSON.stringify(abortedPred) + "\n",
  );
  const gen2RestoreBundle = await writeHostRestoreBundle({
    planDir,
    maintenanceDir: maintDir,
    restoreId: "restore-wired-gen2",
    installationId: plan.installationId,
    durableScope: chain.original.durableScope,
    originalDigest: chain.originalDigest,
    originalPlanDigest: chain.originalPlanDigest,
    restoredGeneration: 2,
    targetGeneration: 3,
    priorPolicyDigest: policy2Digest,
    successorPolicyDigest: hex("policy-3-failed"),
    failedUpgrade: chain.gen3Failed.upgrade,
    failedUpgradeDigest: chain.gen3Failed.upgradeDigest,
    restoredLaunch: launch2,
    predecessor: abortedPred,
    predecessorDigest: abortedPredDigest,
    restoredReceiptDigest: nativeDigest(gen2Receipt),
    writePin: true,
  });
  await writePrivateFile(join(planDir, RESTORE_COMPLETED), gen2RestoreBundle.receiptRaw);

  // Simulate post-retirement rollback of a second gen2->gen3 attempt after recovery.finish updated
  // web2-upgrade-completed.json with recreated containers while web2-restore-completed.json still has pre-rollback digest.
  const rollbackPred = {
    upgrade: chain.gen2Live.upgrade,
    receipt: gen2Receipt,
    launchDigest: canonicalDigest(launch2),
    successorPolicyDigest: hex("policy-3-live"),
    activationPin: {
      publishingActivationDigest: baseActivationPin.publishingActivationDigest,
      priorContainers: baseActivationPin.successorContainers,
    },
  };
  const rollbackPredDigest = nativeDigest(rollbackPred);
  await writePrivateFile(
    join(planDir, `web2-upgrade-predecessor-${rollbackPredDigest}.json`),
    JSON.stringify(rollbackPred) + "\n",
  );
  const recreatedGen2Receipt = {
    ...gen2Receipt,
    activationPin: {
      ...baseActivationPin,
      successorContainers: [{ key: "app", id: "gen2-cid-recreated", startedAt: "2026-12-28T11:00:00Z" }],
    },
  };
  await writePrivateFile(join(planDir, "web2-upgrade-completed.json"), JSON.stringify(recreatedGen2Receipt) + "\n");
  await writePrivateFile(
    join(planDir, "web2-upgrade-journal.json"),
    JSON.stringify({
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      phase: "rolling_back",
      rollbackFromPhase: "created",
      rollbackEffectsApplied: true,
      installationId: plan.installationId,
      durableScope: chain.original.durableScope,
      originalPlanDigest: chain.originalPlanDigest,
      originalNativeDigest: chain.originalDigest,
      previousGeneration: 2,
      targetGeneration: 3,
      previousReleaseSha256: chain.gen2Live.upgrade.releaseSha256,
      targetReleaseSha256: chain.gen3Live.upgrade.releaseSha256,
      priorPolicyDigest: policy2Digest,
      successorPolicyDigest: hex("policy-3-live"),
      predecessorDigest: rollbackPredDigest,
      upgradeDigest: chain.gen3Live.upgradeDigest,
    }) + "\n",
  );

  // Boot check during rollback_startup succeeds, and fresh gen-2 isolate holds without retiring!
  assert.equal(
    await verifyDiscussionServeRecovery({
      planDirectory: planDir,
      maintenanceDirectory: maintDir,
      entries: await readdir(planDir),
      generation: 2,
      original: chain.original,
      trust: chain.trust,
      launchCanonicalDigest: canonicalDigest(launch2),
      upgradeDigest: chain.gen2Live.upgradeDigest,
      upgradeReleaseSha256: chain.gen2Live.upgrade.releaseSha256,
    }),
    true,
  );
  const iso2Rollback = await startWiredIsolate({
    generation: 2,
    launchRaw: launch2Raw,
    launchCanonicalDigest: canonicalDigest(launch2),
    upgradeRaw: upgrade2Raw,
    upgradeDigest: chain.gen2Live.upgradeDigest,
    upgradeReleaseSha256: chain.gen2Live.upgrade.releaseSha256,
  });
  assert.equal(await iso2Rollback.probe(env2, rel2), false);
  assert.equal(iso2Rollback.isRetired(), false);

  // The real rollback step moves web2-restore-completed.json and then its pin.
  const receiptPath = join(planDir, RESTORE_COMPLETED);
  const pinPath = join(maintDir, "backups", "restore-pin", "web2-restore-current.json");
  const archivePath = (sha256: string) =>
    join(maintDir, "backups", "restore-receipts", `web2-restore-completed-${sha256}.json`);
  const reattest = async (priorRestoreReceiptSha256: string | null = gen2RestoreBundle.receiptSha256) =>
    reattestRestoreReceiptAfterRollback({
      maintenanceDirectory: maintDir,
      planDirectory: planDir,
      installationId: plan.installationId,
      durableScope: chain.original.durableScope,
      generation: 2,
      priorPolicyDigest: policy2Digest,
      originalPlanDigest: chain.originalPlanDigest,
      saved: rollbackPred as unknown as UpgradePredecessor,
      rollbackContainers: recreatedGen2Receipt.activationPin.successorContainers,
      priorRestoreReceiptSha256,
      existingRestoreBytes: await readFile(receiptPath),
    });
  const conflict = { code: "web2_restore_completed_conflict" };
  const pinBefore = await readFile(pinPath);
  await reattest();
  const movedReceipt = await readFile(receiptPath);
  const movedPin = await readFile(pinPath);
  assert.deepEqual(JSON.parse(movedReceipt.toString("utf8")), {
    ...gen2RestoreBundle.receipt,
    restoredReceiptDigest: nativeDigest(recreatedGen2Receipt),
  });
  assert.equal(JSON.parse(movedPin.toString("utf8")).receiptSha256, hash(movedReceipt));
  const archive = archivePath(gen2RestoreBundle.receiptSha256);
  const archivedReceipt = await readFile(archive);
  assert.equal(archivedReceipt.toString("utf8"), gen2RestoreBundle.receiptRaw);

  // 6. A cut between those two writes leaves the new receipt beside the old pin. The
  // isolate still holds, and a repeat refuses every other state without writing.
  await writePrivateFile(pinPath, pinBefore);
  assert.equal(await iso2Rollback.probe(env2, rel2), false);
  assert.equal(iso2Rollback.isRetired(), false);
  await writePrivateFile(archivePath(gen1Bundle.receiptSha256), gen1Bundle.receiptRaw);
  const oldPin = JSON.parse(pinBefore.toString("utf8"));
  const openedMarker = join(
    maintDir, "backups", "upgrade-opened",
    `web2-upgrade-opened-${chain.gen3Failed.upgradeDigest}.json`,
  );
  const refusals: Array<{ name: string; path: string; content: string | null }> = [
    { name: "changed receipt", path: receiptPath, content: JSON.stringify({
      ...JSON.parse(movedReceipt.toString("utf8")), restoredAt: "2026-12-28T12:00:00.000Z",
    }) + "\n" },
    { name: "missing archive", path: archive, content: null },
    { name: "changed archive", path: archive, content: gen2RestoreBundle.receiptRaw + "\n" },
    { name: "pin of another restore", path: pinPath, content: JSON.stringify({
      ...oldPin, receiptSha256: gen1Bundle.receiptSha256,
    }) + "\n" },
    { name: "cleared pin", path: pinPath, content: JSON.stringify({ ...oldPin, state: "cleared" }) + "\n" },
    { name: "opened upgrade", path: openedMarker, content: "{}\n" },
  ];
  for (const { name, path, content } of refusals) {
    const original = await readFile(path).catch(() => null);
    if (content === null) await unlink(path);
    else await writePrivateFile(path, content);
    const [receiptNow, pinNow] = [await readFile(receiptPath), await readFile(pinPath)];
    await assert.rejects(reattest(), conflict, name);
    assert.deepEqual(await readFile(receiptPath), receiptNow, name);
    assert.deepEqual(await readFile(pinPath), pinNow, name);
    if (original === null) await unlink(path);
    else await writePrivateFile(path, original);
  }
  // The receipt that the upgrade pinned before it began must be the archived one.
  await assert.rejects(reattest(gen1Bundle.receiptSha256), conflict);
  await assert.rejects(reattest(null), conflict);
  assert.deepEqual(await readFile(pinPath), pinBefore);

  // The repeat finishes the pin and keeps the receipt. One more run changes nothing.
  for (let run = 0; run < 2; run++) {
    await reattest();
    assert.deepEqual(await readFile(receiptPath), movedReceipt);
    assert.deepEqual(await readFile(pinPath), movedPin);
  }
  // Rollback then removes the upgrade journal, and the SAME isolate opens.
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  assert.equal(await iso2Rollback.probe(env2, rel2), true);
  assert.equal(iso2Rollback.isRetired(), false);
});
