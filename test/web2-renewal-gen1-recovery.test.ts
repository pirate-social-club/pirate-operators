import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import type {
  ObjectInventoryRecord,
  PreservedSuccessorManifest,
  Web2PreMigrationBackupManifest,
} from "../deploy/linux/web2-append-only-backup.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  cutoverFence,
  inspectCutoverTarget,
  inspectInstalledWeb2RenewalHost,
  inspectWeb2RenewalHost,
} from "../deploy/linux/web2-renewal-host.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2RestoreCompletedReceipt } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { hashJson } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { populatedHost } from "./fixtures/web2-renewal-host.ts";
import {
  activatedHost,
  activatedPractice,
} from "./fixtures/web2-renewal-observation.ts";

const unsettled = { code: "web2_renewal_host_unsettled" };

type ActiveHost = Awaited<ReturnType<typeof activatedHost>>;

async function writePrivateBytes(path: string, bytes: Buffer | string) {
  await writeFile(path, bytes, { mode: 0o600 });
}

async function snapshotTree(root: string) {
  return Promise.all(
    (await readdir(root, { recursive: true })).sort().map(async (entry) => {
      const file = join(root, entry);
      const stat = await lstat(file, { bigint: true });
      return [
        entry,
        stat.ino,
        stat.ctimeNs,
        stat.isFile() ? await readFile(file) : null,
      ];
    }),
  );
}

function makeNativeOriginal(
  host: Pick<ActiveHost, "original" | "launch" | "inputs">,
): Web2NativeOriginal {
  return {
    schema: "pirate.web2-native-application-original/1",
    record: host.original,
    release: host.launch.applicationRelease,
    trust: host.inputs.trust,
    durableScope: host.inputs.policy.body.graph.durableScope,
  };
}

function signedHostAdmission(
  { admission }: Pick<ActiveHost, "admission">,
): SignedRecord<Web2HostAdmission> {
  const { schema } = admission.body;
  assert(schema === "pirate.linux-web2-host-admission/1");
  return { ...admission, body: { ...admission.body, schema } };
}

interface Gen1RestoreArtifacts {
  originalNative: Web2NativeOriginal;
  originalDigest: string;
  backupsRoot: string;
  backupDir: string;
  controlFilesDir: string;
  backupManifestPath: string;
  backupManifest: Web2PreMigrationBackupManifest;
  backupManifestSha256: string;
  preservedRoot: string;
  preservedDir: string;
  preservedManifestPath: string;
  preservedManifest: PreservedSuccessorManifest;
  preservedManifestSha256: string;
  restoreCompletedPath: string;
  receipt: Web2RestoreCompletedReceipt & {
    successorNeverOpened?: true;
    restoredLaunchDigest?: string;
  };
}

async function writeGen1RestoreArtifacts(
  host: ActiveHost,
  options?: {
    withOriginalNative?: boolean;
    with437Fields?: boolean;
    signedFailure?: "valid" | "forged" | "wrong-journal";
    envelopeBytes?: number;
    unopened?: boolean;
    withBoundRuntimeControl?: boolean;
    addedObjects?: ObjectInventoryRecord[];
    backupAdmission?: SignedRecord<Web2HostAdmission>;
    backupLaunch?: unknown;
    restoreId?: string;
    targetGeneration?: number;
  },
): Promise<Gen1RestoreArtifacts> {
  const { inputs, dir, root, launch } = host;
  const p = inputs.policy.body;
  const originalNative = makeNativeOriginal(host);
  const originalDigest = nativeDigest(originalNative);
  const priorPolicyDigest = canonicalDigest(inputs.policy);
  const restoredLaunchDigest = canonicalDigest(launch);
  const successorPolicyDigest = hash("gen2-successor-policy:" + p.installationId);
  const restoreId = options?.restoreId ?? "restore-gen1-001";
  const targetGeneration = options?.targetGeneration ?? 2;
  const addedObjects = options?.addedObjects ?? [];
  const failedUpgrade: Web2NativeUpgrade | undefined = options?.signedFailure
    ? {
        schema: "pirate.web2-native-application-upgrade/1",
        originalDigest,
        previousGeneration: 1,
        previousPlanDigest: nativeDigest(host.original.body),
        previousReleaseSha256: hash("gen1-release"),
        releaseSha256: hash("gen2-release"),
        trust: inputs.trust,
        durableScope: p.graph.durableScope,
        release: launch.applicationRelease,
        record: host.f.host.sign<Web2InstallPlan>({
          ...host.original.body,
          generation: targetGeneration,
          enrollment: {
            schema: "pirate.linux-web2-enrollment-evidence/1",
            transactionHash: "0x" + hash("registration") as `0x${string}`,
            registrationBlock: "51",
            registrationBlockHash: "0x" + hash("block") as `0x${string}`,
            safeBlock: "61",
            safeBlockHash: "0x" + hash("safe") as `0x${string}`,
            observedAt: String(host.clock.now - 30),
            configurationRevision: 1,
            configurationSha256: canonicalDigest(host.original.body.draft.configuration),
          },
        }),
      }
    : undefined;
  // Corrupt only the signature before deriving every outer hash.
  if (failedUpgrade && options?.signedFailure === "forged") {
    failedUpgrade.record = { ...failedUpgrade.record, signature: host.original.signature };
  }
  const upgradeDigest = failedUpgrade
    ? nativeDigest(failedUpgrade)
    : hash("gen2-upgrade:" + p.installationId);

  if (options?.withOriginalNative !== false) {
    await writePrivateBytes(
      join(dir, "web2-original-native.json"),
      JSON.stringify(originalNative) + "\n",
    );
  }

  const backupsRoot = join(root, "backups");
  const backupDir = join(
    backupsRoot,
    `${p.installationId}-gen1-to-gen${targetGeneration}-${upgradeDigest.slice(0, 16)}`,
  );
  const controlFilesDir = join(backupDir, "control-files");
  await mkdir(controlFilesDir, { recursive: true, mode: 0o700 });

  const launchBytes =
    options?.backupLaunch !== undefined
      ? Buffer.from(JSON.stringify(options.backupLaunch) + "\n")
      : await readFile(join(dir, "web2-launch.json"));
  const admissionBytes = options?.backupAdmission
    ? Buffer.from(JSON.stringify(options.backupAdmission) + "\n")
    : await readFile(p.currentAdmissionFile);
  const boundRuntimeBytes = await readFile(join(dir, "web2-bound-runtime.json"));

  await writePrivateBytes(join(controlFilesDir, "web2Launch.json"), launchBytes);
  await writePrivateBytes(
    join(controlFilesDir, "hostAdmission.json"),
    admissionBytes,
  );
  const preservedControlFiles: Web2PreMigrationBackupManifest["preservedControlFiles"] =
    [
      {
        key: "hostAdmission",
        originalPath: p.currentAdmissionFile,
        backupRelPath: "control-files/hostAdmission.json",
        size: admissionBytes.byteLength,
        sha256: hash(admissionBytes),
      },
      {
        key: "web2Launch",
        originalPath: join(dir, "web2-launch.json"),
        backupRelPath: "control-files/web2Launch.json",
        size: launchBytes.byteLength,
        sha256: hash(launchBytes),
      },
    ];
  if (options?.withBoundRuntimeControl !== false) {
    await writePrivateBytes(
      join(controlFilesDir, "web2BoundRuntime.json"),
      boundRuntimeBytes,
    );
    preservedControlFiles.push({
      key: "web2BoundRuntime",
      originalPath: join(dir, "web2-bound-runtime.json"),
      backupRelPath: "control-files/web2BoundRuntime.json",
      size: boundRuntimeBytes.byteLength,
      sha256: hash(boundRuntimeBytes),
    });
  }

  const createdAt = new Date(inputs.now() - 5000).toISOString();
  const backupManifest: Web2PreMigrationBackupManifest = {
    schema: "pirate.web2-pre-migration-backup/1",
    createdAt,
    installationId: p.installationId,
    durableScope: p.graph.durableScope,
    originalDigest,
    previousGeneration: 1,
    targetGeneration,
    previousReleaseSha256: hash("gen1-release"),
    targetReleaseSha256: hash("gen2-release"),
    priorPolicyDigest,
    successorPolicyDigest,
    ...(failedUpgrade ? { upgradeDigest } : {}),
    priorMigrationCount: 1,
    priorMigrationLedgerDigest: hash("gen1-ledger"),
    appendedMigrations: [],
    predecessorBaseline: { generation: 1 },
    applicationDatabaseRelPath: "app.sqlite",
    databaseFiles: [
      {
        relativePath: "app.sqlite",
        backupRelPath: "database/app.sqlite",
        size: 4096,
        sha256: hash("app-sqlite"),
        kind: "sqlite",
      },
    ],
    preservedControlFiles,
    objectInventory: [],
    trialRestoreVerified: {
      verifiedAt: createdAt,
      sqliteFilesChecked: 1,
      applicationDatabaseVerified: true,
      populatedRowCounts: { native_application_original: 1 },
    },
  };
  const backupManifestRaw = JSON.stringify(backupManifest, null, 2) + "\n";
  const backupManifestPath = join(backupDir, "web2-pre-migration-backup.json");
  await writePrivateBytes(backupManifestPath, backupManifestRaw);
  const backupManifestSha256 = hash(backupManifestRaw);

  const preservedRoot = join(root, "restore-preserved");
  const preservedDir = join(preservedRoot, restoreId);
  await mkdir(preservedDir, { recursive: true, mode: 0o700 });
  const preservedManifest: PreservedSuccessorManifest = {
    schema: "pirate.web2-restore-preserved-successor/1",
    preservedAt: new Date(inputs.now() - 2000).toISOString(),
    restoreId,
    installationId: p.installationId,
    backupManifestSha256,
    databaseFiles: [],
    controlFiles: [],
    objectStorageAccounting: {
      preUpgradeObjectsVerified: 0,
      postUpgradeAddedObjects: addedObjects,
      postUpgradeObjectsRetainedOnDisk: true,
      rewoundDatabaseNote:
        "Active SQLite database was rewound to the verified pre-migration backup.",
    },
  };
  if (failedUpgrade) {
    await mkdir(join(preservedDir, "control-files"), { recursive: true, mode: 0o700 });
    const preserve = async (label: string, value: unknown) => {
      const backupRelPath = `control-files/${label}.json`;
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      await writePrivateBytes(join(preservedDir, backupRelPath), bytes);
      preservedManifest.controlFiles.push({
        label, backupRelPath, originalPath: join(dir, label + ".json"),
        size: bytes.length, sha256: hash(bytes),
      });
    };
    await preserve("web2-upgrade", failedUpgrade);
    if (options?.unopened) {
      await preserve("web2-upgrade-journal", {
        schema: "pirate.web2-state-preserving-upgrade-journal/1",
        phase: "starting",
        installationId: p.installationId,
        durableScope: p.graph.durableScope,
        originalPlanDigest: failedUpgrade.previousPlanDigest,
        originalNativeDigest: originalDigest,
        previousGeneration: 1, targetGeneration, priorPolicyDigest, successorPolicyDigest,
        upgradeDigest: options.signedFailure === "wrong-journal" ? hash("other") : upgradeDigest,
        backupManifestPath, backupManifestSha256,
      });
    }
  }
  const preservedManifestRaw = JSON.stringify(preservedManifest, null, 2) + "\n";
  const preservedManifestPath = join(
    preservedDir,
    "web2-preserved-successor.json",
  );
  await writePrivateBytes(preservedManifestPath, preservedManifestRaw);
  const preservedManifestSha256 = hash(preservedManifestRaw);

  const receipt: Gen1RestoreArtifacts["receipt"] = {
    schema: "pirate.web2-pre-migration-restore-completed/1",
    restoredAt: new Date(inputs.now() - 1000).toISOString(),
    ...(failedUpgrade ? { failedUpgrade } : {}),
    ...(options?.with437Fields || failedUpgrade
      ? {
          upgradeDigest,
          targetGeneration,
          successorPolicyDigest,
          restoredLaunchDigest,
          ...(options?.unopened ? { successorNeverOpened: true as const } : {}),
        }
      : {}),
    restoreId,
    installationId: p.installationId,
    durableScope: p.graph.durableScope,
    originalDigest,
    restoredGeneration: 1,
    priorPolicyDigest,
    backupManifestPath,
    backupManifestSha256,
    preservedSuccessorDir: preservedDir,
    preservedSuccessorManifestSha256: preservedManifestSha256,
    preUpgradeObjectsVerified: 0,
    postUpgradeAddedObjects: addedObjects,
    postUpgradeObjectsRetainedOnDisk: true,
    queueState: {
      sqliteFilesChecked: 1,
      pendingMessages: 0,
      deadMessages: 0,
      pendingAlarms: 0,
    },
    rewoundDatabaseNote:
      "Active SQLite database was rewound to the verified pre-migration backup.",
  };
  const restoreCompletedPath = join(dir, "web2-restore-completed.json");
  if (options?.envelopeBytes) {
    const empty = { ...receipt, postUpgradeAddedObjects: [] };
    receipt.rewoundDatabaseNote += "x".repeat(
      options.envelopeBytes - Buffer.byteLength(JSON.stringify(empty) + "\n"),
    );
  }
  const raw = JSON.stringify(receipt) + "\n";
  await writePrivateBytes(restoreCompletedPath, raw);
  if (failedUpgrade) {
    const pinDir = join(backupsRoot, "restore-pin");
    await mkdir(pinDir, { recursive: true, mode: 0o700 });
    await host.put(join(pinDir, "web2-restore-current.json"), {
      schema: "pirate.web2-restore-pin/1", state: "active",
      installationId: p.installationId, durableScope: p.graph.durableScope,
      originalDigest, restoreId, restoredGeneration: 1, targetGeneration,
      upgradeDigest, backupManifestPath, backupManifestSha256,
      preservedSuccessorDir: preservedDir, preservedSuccessorManifestSha256: preservedManifestSha256,
      restoredLaunchDigest, receiptSha256: hash(raw),
      ...(options?.unopened ? { successorNeverOpened: true } : {}),
    });
  }

  return {
    originalNative,
    originalDigest,
    backupsRoot,
    backupDir,
    controlFilesDir,
    backupManifestPath,
    backupManifest,
    backupManifestSha256,
    preservedRoot,
    preservedDir,
    preservedManifestPath,
    preservedManifest,
    preservedManifestSha256,
    restoreCompletedPath,
    receipt,
  };
}

async function rebindGen1Graph(
  host: ActiveHost,
  patch: {
    readinessDir?: string;
    discussion?: boolean;
  },
) {
  const { inputs, dir, original, admission, f, launch } = host;
  const communityId = original.body.draft.enrollment.communityId;
  const extraBindings = patch.discussion
    ? [
        {
          name: "SONG_ENGAGEMENT_PROFILE_JSON",
          text: JSON.stringify({
            schema: "pirate.song-engagement/1",
            requested: true,
            purpose: "song-engagement",
            communityId,
            appId: "very-app-gen1",
            scope: songEngagementScope(communityId),
            rewardsAppId: null,
            rewardsScope: null,
          }),
        },
      ]
    : [];
  const stateRoots = {
    ...inputs.policy.body.graph.stateRoots,
    ...(patch.readinessDir ? { readiness: patch.readinessDir } : {}),
  };
  const policy = f.host.sign<Web2RuntimeBindingPolicy>({
    ...inputs.policy.body,
    graph: {
      ...inputs.policy.body.graph,
      stateRoots,
      applicationBindings: [
        ...extraBindings,
        ...inputs.policy.body.graph.applicationBindings,
      ],
    },
  });
  const release = f.host.sign<FullRelease>({
    ...inputs.runningRelease.body,
    graph: {
      ...inputs.runningRelease.body.graph,
      stateRoots,
      applicationBindings: [
        ...extraBindings,
        ...inputs.runningRelease.body.graph.applicationBindings,
      ],
    },
  });
  const applicationRelease = f.host.sign(web2ApplicationReleaseBody(release.body));
  const nextLaunch = {
    ...launch,
    release,
    applicationRelease,
  };
  const intent = {
    schema: "pirate.web2-runtime-binding-intent/1",
    bootstrapDigest: canonicalDigest(inputs.bootstrap),
    policyDigest: canonicalDigest(policy),
    draft: original.body.draft,
    release: release.body,
    admission: admission.body,
  };
  const boundRuntime = {
    schema: "pirate.web2-bound-runtime/1",
    intent,
    release,
    applicationRelease,
    admission,
  };
  await writePrivateBytes(
    join(dir, "web2-launch.json"),
    JSON.stringify(nextLaunch) + "\n",
  );
  await writePrivateBytes(
    join(dir, "web2-binding-intent.json"),
    JSON.stringify(intent) + "\n",
  );
  await writePrivateBytes(
    join(dir, "web2-bound-runtime.json"),
    JSON.stringify(boundRuntime) + "\n",
  );
  host.inputs = { ...inputs, policy, runningRelease: release };
  host.launch = nextLaunch;
}

test("installed generation 1 renewal succeeds after Stage-4+ pre-start rollback with re-attested containers and dual practice", async (t) => {
  const host = await activatedHost(t, { practice: true });
  const { ppFile, receipt, approval, signed, ppDigest, practice, confirmed } =
    await activatedPractice(host);
  await host.put(ppFile, signed);
  await host.put(receipt, practice);
  await host.put(approval, confirmed);

  const readinessDir = join(host.root, "readiness");
  await mkdir(readinessDir, { mode: 0o700 });
  await rebindGen1Graph(host, { readinessDir });

  // Simulate Stage-4+ pre-start rollback container recreation and paired re-attestation.
  const recreated = host.observation.resources.map(({ spec, actual }, index) => {
    const id = (index === 0 ? "c" : "d").repeat(64);
    const startedAt = `2026-12-10T12:15:0${index}.000000001Z`;
    actual.Id = id;
    actual.State.StartedAt = startedAt;
    return { key: spec.key, id, startedAt };
  });
  await host.put(host.file, {
    ...host.applied,
    privatePracticeActivationDigest: ppDigest,
    containers: recreated,
  });
  await host.put(receipt, { ...practice, containers: recreated });

  // Ordinary container restart after rollback advances StartedAt on same container IDs.
  for (const row of host.observation.resources) {
    row.actual.State.StartedAt = new Date(
      Date.parse(row.actual.State.StartedAt) + 5000,
    ).toISOString();
  }

  const originalNative = makeNativeOriginal(host);
  const originalDigest = nativeDigest(originalNative);
  await writePrivateBytes(
    join(host.dir, "web2-original-native.json"),
    JSON.stringify(originalNative) + "\n",
  );
  // Valid gen-1 initialize receipt in readiness passes.
  await writePrivateBytes(
    join(readinessDir, "web2-initialize-receipt.json"),
    JSON.stringify({
      schema: "pirate.web2-initialize-receipt/1",
      installationId: host.identity.installationId,
      durableScope: host.inputs.policy.body.graph.durableScope,
      generation: 1,
      planDigest: host.identity.planDigest,
      artifactDigest: host.inputs.runningRelease.body.artifactDigest,
      releaseSha256: hash("gen1-release"),
      originalDigest,
      upgradeDigest: null,
      reply: { ok: true },
    }) + "\n",
  );

  const before = await snapshotTree(host.root);
  const observed = await inspectInstalledWeb2RenewalHost(
    host.inputs,
    host.draft,
    host.controller,
  );
  assert.deepEqual(observed, {
    state: "settled",
    installationId: host.identity.installationId,
    planId: host.identity.planId,
    originalPlanDigest: host.identity.planDigest,
    activePlanDigest: host.identity.planDigest,
    upgradeDigest: null,
    activationDigest: host.activationDigest,
    privatePracticeActivationDigest: ppDigest,
    attachmentDigest: host.attachment.digest,
    draftDigest: hashJson(host.draft),
    registrationTransaction: host.f.transactionHash,
  });
  assert.deepEqual(await snapshotTree(host.root), before);

  // Out-of-band container recreation remains refused fail-closed.
  const priorId = host.observation.resources[0]!.actual.Id;
  host.observation.resources[0]!.actual.Id = "e".repeat(64);
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(host.inputs, host.draft, host.controller),
    unsettled,
  );
  host.observation.resources[0]!.actual.Id = priorId;

  // Embedded/uninstalled gen-1 host still refuses even a valid web2-original-native.json.
  const embedded = await populatedHost(t);
  await writePrivateBytes(
    join(embedded.dir, "web2-original-native.json"),
    JSON.stringify({
      schema: "pirate.web2-native-application-original/1",
      record: embedded.original,
      release: embedded.launch.applicationRelease,
      trust: embedded.inputs.trust,
      durableScope: embedded.inputs.policy.body.graph.durableScope,
    }) + "\n",
  );
  await assert.rejects(
    inspectWeb2RenewalHost(embedded.inputs, embedded.draft),
    unsettled,
  );
});

test("installed generation 1 renewal succeeds after verified backup restore on exact N, 437e9a290 schema, refreshed admission, cutover target, and >16 MiB objects", async (t) => {
  const host = await activatedHost(t);
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(host.inputs, host.draft, host.controller);
  const expectedSettled = await inspect();

  // 1. Exact-N gen-1 backup restore (without 437e9a290 optional fields), with web2-original-native.json.
  const artifacts = await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: false,
  });
  const before = await snapshotTree(host.root);
  assert.deepEqual(await inspect(), expectedSettled);
  assert.deepEqual(await snapshotTree(host.root), before);

  // Cutover inspection with valid cutover fence and pinned archive succeeds end-to-end.
  const cutoverPin = "a".repeat(64);
  const cutoverPath = join(host.dir, "web2-renewal-cutover.json");
  const archiveDir = join(host.dir, "renewal-archives", cutoverPin, "successor");
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  for (const part of ["selection", "accepted", "initialized", "sidecar"]) {
    const fileName = `web2-signing-${part}.json`;
    await writePrivateBytes(
      join(archiveDir, fileName),
      await readFile(join(host.inputs.wizardDirectory, fileName)),
    );
  }
  await writePrivateBytes(cutoverPath, cutoverFence(cutoverPin));
  assert.deepEqual(
    await inspectCutoverTarget(host.inputs, host.draft, host.controller, cutoverPin),
    expectedSettled,
  );
  await assert.rejects(
    inspectCutoverTarget(host.inputs, host.draft, host.controller, "b".repeat(64)),
    unsettled,
  );
  await unlink(cutoverPath);
  await rm(join(host.dir, "renewal-archives"), { recursive: true, force: true });

  // 2. Pre-Stage-4 backup restore (web2-restore-completed.json without web2-original-native.json).
  await unlink(join(host.dir, "web2-original-native.json"));
  assert.deepEqual(await inspect(), expectedSettled);

  // 3. Refreshed live currentAdmissionFile after restore while backup preserves earlier valid admission.
  const earlierAdmission = signedHostAdmission(host);
  const refreshedAdmission = host.f.host.sign({
    ...earlierAdmission.body,
    issuedAt: host.clock.now * 1000,
    expiresAt: earlierAdmission.body.expiresAt + 60_000,
  });
  await writePrivateBytes(
    host.launch.currentAdmissionFile,
    JSON.stringify(refreshedAdmission) + "\n",
  );
  assert.deepEqual(await inspect(), expectedSettled);

  // 4. 437e9a290-compatible receipt fields and >16 MiB postUpgradeAddedObjects on non-discussion site.
  const manyObjects: ObjectInventoryRecord[] = Array.from(
    { length: 48_000 },
    (_, i) => ({
      relativePath: `r2:live/${"c".repeat(64)}/broadcast/${"b".repeat(64)}/media/segment-${i}.m4s`,
      blobRelPath: `objects-site/blobs/${"d".repeat(80)}`,
      size: 1,
      sha256: "e".repeat(64),
    }),
  );
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
    addedObjects: manyObjects,
    backupAdmission: earlierAdmission,
    restoreId: "restore-gen1-large",
  });
  assert((await lstat(artifacts.restoreCompletedPath)).size > 16 * 1024 ** 2);
  assert.deepEqual(await inspect(), expectedSettled);
});

test("active-discussion generation 1 renewal requires current unopened evidence and rejects unverified large receipts", async (t) => {
  const host = await activatedHost(t);
  await rebindGen1Graph(host, { discussion: true });
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(host.inputs, host.draft, host.controller);
  const expectedSettled = await inspect();

  // A complete-looking legacy claim still lacks authenticated evidence.
  await writeGen1RestoreArtifacts(host, { with437Fields: true, unopened: true });
  const refusal = { ...unsettled, status: 409 };
  await assert.rejects(inspect(), refusal);
  for (const signedFailure of ["forged", "wrong-journal"] as const) {
    await writeGen1RestoreArtifacts(host, { signedFailure, unopened: true });
    await assert.rejects(inspect(), refusal);
  }

  await writeGen1RestoreArtifacts(host, { signedFailure: "valid", unopened: false });
  await assert.rejects(inspect(), refusal);
  await writeGen1RestoreArtifacts(host, { signedFailure: "valid", unopened: true, targetGeneration: 3 });
  await assert.rejects(inspect(), refusal);

  const unopened = await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
    signedFailure: "valid",
    restoreId: "restore-disc-unopened",
  });
  const before = await snapshotTree(host.root);
  assert.deepEqual(await inspect(), expectedSettled);
  assert.deepEqual(await snapshotTree(host.root), before);
  const pinPath = join(unopened.backupsRoot, "restore-pin", "web2-restore-current.json");
  const pin = await readFile(pinPath);
  const raw = await readFile(unopened.restoreCompletedPath);
  for (const failedUpgrade of [undefined, null, {}]) {
    const changed = JSON.stringify({ ...unopened.receipt, failedUpgrade }) + "\n";
    await writePrivateBytes(unopened.restoreCompletedPath, changed);
    await host.put(pinPath, { ...JSON.parse(pin.toString()), receiptSha256: hash(changed) });
    await assert.rejects(inspect(), refusal);
  }
  await writePrivateBytes(unopened.restoreCompletedPath, raw);
  await unlink(pinPath);
  await assert.rejects(inspect(), refusal);
  await writePrivateBytes(pinPath, pin);
  const markerDir = join(unopened.backupsRoot, "upgrade-opened");
  await mkdir(markerDir, { mode: 0o700 });
  const marker = join(markerDir, `web2-upgrade-opened-${unopened.receipt.upgradeDigest}.json`);
  await writePrivateBytes(marker, "{}\n");
  await assert.rejects(inspect(), refusal);
  await unlink(marker);
  const saved = join(unopened.preservedDir, "control-files", "web2-upgrade.json");
  const originalBytes = await readFile(saved);
  await writePrivateBytes(saved, Buffer.concat([originalBytes, Buffer.from(" ")]));
  await assert.rejects(inspect(), refusal);
  await writePrivateBytes(saved, originalBytes);
  await host.put(pinPath, { ...JSON.parse(pin.toString()), state: "cleared" });
  await assert.rejects(inspect(), refusal);
  await writePrivateBytes(pinPath, pin);
  assert.deepEqual(await inspect(), expectedSettled);

  // Explicit successorNeverOpened: false refuses fail-closed.
  await writePrivateBytes(
    unopened.restoreCompletedPath,
    JSON.stringify({ ...unopened.receipt, successorNeverOpened: false }) + "\n",
  );
  await assert.rejects(inspect(), unsettled);

  await unlink(pinPath);
  // Exact-N legacy receipt (missing successorNeverOpened/restoredLaunchDigest) refuses fail-closed.
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: false,
    restoreId: "restore-disc-legacy",
  });
  await assert.rejects(inspect(), unsettled);

  // Opened 437e9a290-shape receipt (missing successorNeverOpened: true) refuses fail-closed.
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: false,
    restoreId: "restore-disc-opened",
  });
  await assert.rejects(inspect(), unsettled);

  // targetGeneration !== 2 refuses fail-closed on active-discussion gen-1.
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
    targetGeneration: 3,
    restoreId: "restore-disc-gen3",
  });
  await assert.rejects(inspect(), unsettled);

  // The unpinned >16 MiB receipt must still fail on an active site.
  const manyObjects: ObjectInventoryRecord[] = Array.from(
    { length: 48_000 },
    (_, i) => ({
      relativePath: `r2:live/${"c".repeat(64)}/broadcast/${"b".repeat(64)}/media/segment-${i}.m4s`,
      blobRelPath: `objects-site/blobs/${"d".repeat(80)}`,
      size: 1,
      sha256: "e".repeat(64),
    }),
  );
  const oversize = await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
    addedObjects: manyObjects,
    restoreId: "restore-disc-oversize",
  });
  assert((await lstat(oversize.restoreCompletedPath)).size > 16 * 1024 ** 2);
  await assert.rejects(inspect(), { ...unsettled, status: 409 });

  // A site that came back from a copy has its comments too, so it gets no exception.
  const returnPath = join(host.dir, "web2-return.json");
  await writePrivateBytes(returnPath, "{}\n");
  await assert.rejects(inspect(), { ...unsettled, status: 409 });
  await unlink(returnPath);

  // Same inventory, now with independently pinned current evidence.
  const large = await writeGen1RestoreArtifacts(host, {
    signedFailure: "valid", unopened: true, addedObjects: manyObjects,
    restoreId: "restore-disc-large-current",
  });
  assert((await lstat(large.restoreCompletedPath)).size > 16 * 1024 ** 2);
  assert.deepEqual(await inspect(), expectedSettled);
  const inventory = [{ relativePath: "r2:segment-Ω", size: 1, sha256: "a".repeat(64) }];
  const extraBytes = Buffer.byteLength(JSON.stringify(inventory)) - 2;
  for (const extra of [0, 1]) {
    const boundary = await writeGen1RestoreArtifacts(host, {
      signedFailure: "valid", unopened: true, envelopeBytes: 16 * 1024 ** 2 + extra,
      restoreId: "restore-disc-bound", addedObjects: inventory,
    });
    assert.equal((await lstat(boundary.restoreCompletedPath)).size, 16 * 1024 ** 2 + extra + extraBytes);
    if (extra) await assert.rejects(inspect(), refusal);
    else assert.deepEqual(await inspect(), expectedSettled);
  }
  await unlink(pinPath);

  // Neither does it for a receipt that does not say whether the upgrade ever opened.
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: false,
    restoreId: "restore-disc-returned",
  });
  await assert.rejects(inspect(), unsettled);
  await writePrivateBytes(join(host.dir, "web2-return.json"), "{}\n");
  await assert.rejects(inspect(), unsettled);
});

test("non-discussion renewal authenticates a present failed upgrade without requiring unopened status", async (t) => {
  const host = await activatedHost(t);
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(host.inputs, host.draft, host.controller);
  const expected = await inspect();
  await writeGen1RestoreArtifacts(host, { signedFailure: "valid" });
  assert.deepEqual(await inspect(), expected);
  await writeGen1RestoreArtifacts(host, { signedFailure: "forged" });
  await assert.rejects(inspect(), { ...unsettled, status: 409 });
});

test("explicit refusals for in-progress, stale, malformed, conflicting, replay, and incomplete generation 1 recovery records", async (t) => {
  const host = await activatedHost(t);
  const readinessDir = join(host.root, "readiness");
  await mkdir(readinessDir, { mode: 0o700 });
  await rebindGen1Graph(host, { readinessDir });

  const inspect = () =>
    inspectInstalledWeb2RenewalHost(host.inputs, host.draft, host.controller);
  const valid = await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
  });
  const expectedSettled = await inspect();

  const writeAndReject = async (
    path: string,
    payload: unknown,
    restoreRaw?: Buffer | string,
  ) => {
    const previous = restoreRaw ?? (await readFile(path));
    await writePrivateBytes(
      path,
      typeof payload === "string" ? payload : JSON.stringify(payload) + "\n",
    );
    await assert.rejects(inspect(), unsettled);
    await writePrivateBytes(path, previous);
    assert.deepEqual(await inspect(), expectedSettled);
  };

  // 1. In-progress and conflicting sibling records alongside valid gen-1 recovery files.
  const tmpTail = ".tmp-" + "a1".repeat(12);
  for (const conflictPath of [
    join(host.dir, "web2-upgrade-journal.json"),
    join(host.dir, "web2-restore-journal.json"),
    join(host.dir, "web2-upgrade.json"),
    join(host.dir, "web2-upgrade-completed.json"),
    join(host.dir, `web2-upgrade-predecessor-${"f".repeat(64)}.json`),
    join(host.dir, "web2-upgrade-staged.json"),
    join(host.dir, "web2-upgrade-prior-launch.json"),
    join(host.dir, "web2-upgrade-prior-admission.json"),
    join(host.dir, "web2-upgrade-prior-ingress.caddyfile"),
    join(host.dir, "web2-upgrade-bound-runtime.json"),
    join(host.dir, "web2-upgrade-admission.json"),
    join(host.dir, "web2-renewal-cutover.json"),
    join(host.dir, "web2-publishing-activation-restart.json"),
    join(host.dir, "web2-restore-completed.json" + tmpTail),
    join(host.dir, "web2-original-native.json" + tmpTail),
    join(host.dir, ".web2-restore.tmp"),
    join(host.root, "maintenance-guard.json"),
    join(host.root, "web2-original-native.json"),
    join(host.root, "web2-restore-completed.json"),
    join(host.inputs.wizardDirectory, "web2-original-native.json"),
    join(host.inputs.wizardDirectory, "web2-restore-completed.json"),
  ]) {
    await writePrivateBytes(conflictPath, JSON.stringify(valid.originalNative) + "\n");
    await assert.rejects(inspect(), unsettled);
    await unlink(conflictPath);
  }
  assert.deepEqual(await inspect(), expectedSettled);

  // 2. Malformed, tampered, foreign-signed, symlink, and bad-mode web2-original-native.json.
  const nativePath = join(host.dir, "web2-original-native.json");
  const nativeRaw = await readFile(nativePath);
  const foreignKeys = generateKeyPairSync("ed25519");
  const foreignTrust = {
    keyId: "foreign-host",
    spki: foreignKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const foreignKeyDer = foreignKeys.privateKey.export({ format: "der", type: "pkcs8" });
  for (const badNative of [
    null,
    {},
    { ...valid.originalNative, extra: true },
    { ...valid.originalNative, durableScope: "9".repeat(64) },
    {
      ...valid.originalNative,
      trust: foreignTrust,
      record: signRecord(host.original.body, foreignTrust, foreignKeyDer),
      release: signRecord(
        host.launch.applicationRelease.body,
        foreignTrust,
        foreignKeyDer,
      ),
    },
  ]) {
    await writeAndReject(nativePath, badNative, nativeRaw);
  }
  await chmod(nativePath, 0o644);
  await assert.rejects(inspect(), unsettled);
  await chmod(nativePath, 0o600);
  await unlink(nativePath);
  await symlink(join(host.dir, "web2-original.json"), nativePath);
  await assert.rejects(inspect(), unsettled);
  await unlink(nativePath);
  await writePrivateBytes(nativePath, nativeRaw);
  assert.deepEqual(await inspect(), expectedSettled);

  // 3. Malformed, stale, conflicting, replay, and incomplete web2-restore-completed.json.
  const receiptRaw = await readFile(valid.restoreCompletedPath);
  const { restoreId: _omitRestoreId, ...missingRestoreId } = valid.receipt;
  for (const badReceipt of [
    null,
    {},
    missingRestoreId,
    { ...valid.receipt, extra: true },
    { ...valid.receipt, predecessorDigest: "1".repeat(64) },
    { ...valid.receipt, restoredReceiptDigest: "2".repeat(64) },
    { ...valid.receipt, restoredGeneration: 2 },
    { ...valid.receipt, installationId: "foreign-installation" },
    { ...valid.receipt, durableScope: "8".repeat(64) },
    { ...valid.receipt, originalDigest: "7".repeat(64) },
    { ...valid.receipt, priorPolicyDigest: "6".repeat(64) },
    { ...valid.receipt, restoredLaunchDigest: "5".repeat(64) },
    { ...valid.receipt, targetGeneration: 3 },
    { ...valid.receipt, successorPolicyDigest: valid.receipt.priorPolicyDigest },
    { ...valid.receipt, successorNeverOpened: false },
    { ...valid.receipt, restoredAt: "not-a-timestamp" },
    { ...valid.receipt, backupManifestSha256: "4".repeat(64) },
    { ...valid.receipt, preservedSuccessorManifestSha256: "3".repeat(64) },
    { ...valid.receipt, backupManifestPath: "relative/backup.json" },
    { ...valid.receipt, backupManifestPath: join(host.root, "web2-pre-migration-backup.json") },
    { ...valid.receipt, preservedSuccessorDir: join(host.root, "outside-preserved") },
    { ...valid.receipt, postUpgradeObjectsRetainedOnDisk: false },
    { ...valid.receipt, preUpgradeObjectsVerified: -1 },
    { ...valid.receipt, queueState: { ...valid.receipt.queueState, pendingMessages: -1 } },
    { ...valid.receipt, queueState: { ...valid.receipt.queueState, extra: 0 } },
    {
      ...valid.receipt,
      postUpgradeAddedObjects: [
        { relativePath: "r2:extra", size: 1, sha256: "e".repeat(64) },
      ],
    },
  ]) {
    await writeAndReject(valid.restoreCompletedPath, badReceipt, receiptRaw);
  }
  await chmod(valid.restoreCompletedPath, 0o644);
  await assert.rejects(inspect(), unsettled);
  await chmod(valid.restoreCompletedPath, 0o600);
  assert.deepEqual(await inspect(), expectedSettled);

  // 4. Tampered/incomplete backup manifest and forged/stale signed backup control files.
  const backupLaunchPath = join(valid.controlFilesDir, "web2Launch.json");
  const backupLaunchRaw = await readFile(backupLaunchPath);
  await writeAndReject(
    backupLaunchPath,
    { ...host.launch, upgradeDigest: "a".repeat(64) },
    backupLaunchRaw,
  );

  // Recomputed manifest/receipt hashes with a tampered backup web2Launch still fail closed.
  await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
    backupLaunch: { ...host.launch, upgradeDigest: "a".repeat(64) },
    restoreId: "restore-forged-launch",
  });
  await assert.rejects(inspect(), unsettled);

  // Recomputed manifest/receipt hashes with forged or stale hostAdmission fail closed.
  const admissionBody = signedHostAdmission(host).body;
  const forgedAdmissionCases: SignedRecord<Web2HostAdmission>[] = [
    signRecord(admissionBody, foreignTrust, foreignKeyDer),
    host.f.host.sign({ ...admissionBody, generation: 2 }),
    host.f.host.sign({ ...admissionBody, revokedPlanIds: [host.identity.planId] }),
    host.f.host.sign({ ...admissionBody, targetDigest: "9".repeat(64) }),
  ];
  for (const forgedAdmission of forgedAdmissionCases) {
    await writeGen1RestoreArtifacts(host, {
      withOriginalNative: true,
      with437Fields: true,
      unopened: true,
      backupAdmission: forgedAdmission,
      restoreId: "restore-forged-adm",
    });
    await assert.rejects(inspect(), unsettled);
  }
  const restored = await writeGen1RestoreArtifacts(host, {
    withOriginalNative: true,
    with437Fields: true,
    unopened: true,
  });
  assert.deepEqual(await inspect(), expectedSettled);

  // Tampered control-files/web2BoundRuntime.json refused.
  const backupBoundPath = join(restored.controlFilesDir, "web2BoundRuntime.json");
  const backupBoundRaw = await readFile(backupBoundPath);
  await writeAndReject(backupBoundPath, { schema: "tampered" }, backupBoundRaw);

  // Missing backup manifest or bad directory mode refused.
  await chmod(restored.backupDir, 0o755);
  await assert.rejects(inspect(), unsettled);
  await chmod(restored.backupDir, 0o700);
  const manifestRaw = await readFile(restored.backupManifestPath);
  await unlink(restored.backupManifestPath);
  await assert.rejects(inspect(), unsettled);
  await writePrivateBytes(restored.backupManifestPath, manifestRaw);

  // Missing or tampered web2-preserved-successor.json refused.
  const preservedRaw = await readFile(restored.preservedManifestPath);
  await writeAndReject(
    restored.preservedManifestPath,
    { ...restored.preservedManifest, restoreId: "other-restore" },
    preservedRaw,
  );
  await unlink(restored.preservedManifestPath);
  await assert.rejects(inspect(), unsettled);
  await writePrivateBytes(restored.preservedManifestPath, preservedRaw);

  // Stale gen-2 web2-initialize-receipt.json in readiness refused.
  const initPath = join(readinessDir, "web2-initialize-receipt.json");
  await writePrivateBytes(
    initPath,
    JSON.stringify({
      schema: "pirate.web2-initialize-receipt/1",
      installationId: host.identity.installationId,
      durableScope: host.inputs.policy.body.graph.durableScope,
      generation: 2,
      planDigest: host.identity.planDigest,
      artifactDigest: host.inputs.runningRelease.body.artifactDigest,
      releaseSha256: hash("gen2-release"),
      originalDigest: restored.originalDigest,
      upgradeDigest: hash("gen2-upgrade"),
      reply: { ok: true },
    }) + "\n",
  );
  await assert.rejects(inspect(), unsettled);
  await rm(initPath);
  assert.deepEqual(await inspect(), expectedSettled);
});
