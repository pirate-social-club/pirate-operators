// Offline post-G4 state-preserving upgrade qualification:
// 1. Starts from a populated generation-1 installation with BOTH publishing and
//    private-practice template activations applied and an ordinary container
//    restart advancing State.StartedAt past both applied receipts (reproducing
//    the post-G4 e9f390b6 state).
// 2. Executes the real state-preserving upgrade to generation-2 (creating a new
//    container ID), verifies accounts, sessions, published songs, and both
//    activation commitments survive, then performs a second ordinary restart on
//    generation-2 and verifies replay + negative controls.
// 3. Exercises the real installed renewal inspection and review entrypoints
//    (inspectInstalledWeb2RenewalHost, reviewInstalledRenewal, and staged
//    inspectAppliedActivation) on an upgraded generation-2 installation with
//    both activations after a second ordinary restart, plus negative controls.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createWalletClient,
  http,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { hash } from "../deploy/linux/backend-state.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import {
  canonicalDigest,
  evidenceId,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  abortPreSwapWeb2Restore,
  deriveWeb2SuccessorInputs,
  executeWeb2StatePreservingUpgrade,
  inspectWeb2UpgradeStatus,
  restoreWeb2PreMigrationBackup,
  rollbackStoppedWeb2Upgrade,
  type Web2RestoreCompletedReceipt,
  type Web2RestoreJournal,
  type Web2RestorePhase,
  type Web2UpgradePhase,
  readVerifiedCompletedWeb2Upgrade,
  tryRecoverCompletedWeb2Upgrade,
  type CompletedWeb2UpgradeReceipt,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { inspectInstalledWeb2RenewalHost } from "../deploy/linux/web2-renewal-host.ts";
import { inspectAppliedActivation } from "../deploy/linux/web2-renewal-installed.ts";
import { reviewInstalledRenewal } from "../deploy/linux/web2-renewal-activation.ts";
import {
  assertNoInProgressRenewalOrActivationRestart,
  reattestAppliedActivationReceipts,
  verifyCompletedActivationReattestation,
} from "../deploy/linux/web2-renewal-upgrade.ts";
import type { Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import { web2ActivationProposal } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../packages/community/native-business-binding.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import {
  FIXTURE_RENDERER_TRANSPORT,
  setupDualActivePostG4Gen1,
  waitForUpstreamOrSurfaceStartupCode,
  writeCanonicalPrivate,
} from "./fixtures/web2-post-g4-activation.ts";
import {
  GEN2_SOURCE_HEAD,
  createDisposableInstallationFixture,
  createImmutableReleaseTree,
  loadMigrationAndSchemaPlan,
  makeContainerSpec,
  execFileAsync,
  httpsCall,
  releaseSafeTempRoot,
  restoreWritable,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";
import {
  activatedHost,
  activatedPractice,
} from "./fixtures/web2-renewal-observation.ts";
import { h } from "./fixtures/web2-directory.ts";
import { openFixtureUpgradeSigner } from "./fixtures/web2-upgrade-signer.ts";

test("post-G4 state-preserving upgrade preserves populated state and both activations across gen-1 and gen-2 ordinary restarts", async (t) => {
  const f = await createDisposableInstallationFixture(t, {
    fixtureTransport: FIXTURE_RENDERER_TRANSPORT,
  });

  // Configure gen-1 to dual-active rev-2 state with both activations, sidecar,
  // companion applied receipts, and an ordinary gen-1 container restart.
  const {
    rev2Config,
    activationTx,
    learningRecords,
    danceVerdicts,
    template,
    gen2Bootstrap,
    priorPolicyBody,
    priorPolicy,
    successorPolicyBody,
    successorPolicy,
    gen2Approval,
    containerKey,
    wizardDir,
    sidecarPath,
    confirmedSidecar,
    restartElapsedMs,
    ppBody,
    ppDigest,
    ppActivationFile,
    rawPubActivation,
    pubDigest,
    pubAppliedPath,
    ppAppliedPath,
    gen1PubApplied,
    gen1PpApplied,
    t2,
    countsBeforeUpgrade,
  } = await setupDualActivePostG4Gen1(f);

  // Confirm deriveWeb2SuccessorInputs refuses simultaneous template + static privatePractice.
  assert.throws(
    () =>
      deriveWeb2SuccessorInputs({
        sourceHead: f.gen2Bootstrap.body.sourceHead,
        sourceTree: f.gen2Bootstrap.body.sourceTree,
        installedReleaseRoot: f.gen2Bootstrap.body.root,
        imageId: f.gen2Bootstrap.body.imageId,
        builtArtifacts: {
          files: f.gen2Bootstrap.body.files,
          sourceHashes: f.gen2Bootstrap.body.sourceHashes,
          execution: f.gen2Bootstrap.body.execution,
        },
        priorPolicy: priorPolicyBody,
        originalPlan: f.gen1OriginalPlanBody,
        successorContainers: [
          {
            key: containerKey,
            name: "pirate-web2-gen2",
            configurationDigest:
              successorPolicyBody.target.containers[0]!.configurationDigest,
          },
        ],
        privatePractice: template,
        issuedAt: successorPolicyBody.issuedAt,
        expiresAt: successorPolicyBody.expiresAt,
      }),
    /web2_private_practice_template_conflict/,
  );

  // Capture exact pre-upgrade immutable files for byte-for-byte evidence.
  const originalBefore = await readFile(
    join(f.dirs.plan, "web2-original.json"),
    "utf8",
  );
  const pubActivationBefore = await readFile(f.activationFile, "utf8");
  const ppActivationBefore = await readFile(ppActivationFile, "utf8");
  const sidecarBefore = await readFile(sidecarPath, "utf8");

  const signedPurposes: string[] = [];
  const runUpgrade = async (overrides: {
    priorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  } = {}) => {
    const control = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
    );
    let signer: Awaited<ReturnType<typeof openFixtureUpgradeSigner>> | undefined;
    try {
      signer = await openFixtureUpgradeSigner(f, {
        lease: control.lease, priorPolicy, successorPolicy, successorBootstrap: gen2Bootstrap,
        controllerApproval: gen2Approval,
      }, signedPurposes);
      return await executeWeb2StatePreservingUpgrade({
        lease: control.lease,
        trust: f.trust,
        chain: f.chain,
        now: Date.now,
        priorPolicy: overrides.priorPolicy ?? priorPolicy,
        successorBootstrap: gen2Bootstrap,
        successorPolicy: overrides.successorPolicy ?? successorPolicy,
        controllerApproval: gen2Approval,
        allowHeadlessWithoutServiceBoot: true,
        wizardDirectory: wizardDir,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
        ...signer.callbacks,
      });
    } finally {
      try { await signer?.close(); }
      finally { await control.closeControl(); }
    }
  };

  const runCliOfflineReplay = async (overrides: {
    wizardDirectory?: string | null;
  } = {}) => {
    const control = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
    );
    try {
      const effectiveWizardDir =
        overrides.wizardDirectory === null
          ? undefined
          : (overrides.wizardDirectory ?? wizardDir);
      return await tryRecoverCompletedWeb2Upgrade({
        lease: control.lease,
        trust: f.trust,
        priorPolicy,
        successorBootstrap: gen2Bootstrap,
        successorPolicy,
        controllerApproval: gen2Approval,
        allowHeadlessWithoutServiceBoot: true,
        ...(effectiveWizardDir ? { wizardDirectory: effectiveWizardDir } : {}),
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
      });
    } finally {
      await control.closeControl();
    }
  };

  // --- Pre-stop negative controls (zero container mutations!) ---
  // 0. #216 regressions: active private-practice activation configurationSha256
  // and configurationRevision mismatches against fresh on-chain rev-2 evidence
  // must fail pre-stop with 409 web2_upgrade_private_practice_activation_changed.
  try {
    const wrongDigestBody = {
      ...structuredClone(ppBody),
      configurationSha256: hashText("post-g4-wrong-config-sha256") as Hex,
    };
    await writeCanonicalPrivate(
      ppActivationFile,
      signRecord(wrongDigestBody, f.trust, f.signingKey),
    );
    await assert.rejects(() => runUpgrade(), {
      code: "web2_upgrade_private_practice_activation_changed",
      status: 409,
    });

    const learningOnlyTemplate: Web2PrivatePracticePolicySelection = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: structuredClone(template.learning),
    };
    const learningOnlyPriorPolicy = signRecord(
      {
        ...structuredClone(priorPolicyBody),
        privatePracticeTemplate: structuredClone(learningOnlyTemplate),
      },
      f.trust,
      f.signingKey,
    );
    const learningOnlySuccessorPolicy = signRecord(
      {
        ...structuredClone(successorPolicyBody),
        privatePracticeTemplate: structuredClone(learningOnlyTemplate),
      },
      f.trust,
      f.signingKey,
    );
    const wrongRevisionBody = web2PrivatePracticeActivationBodyFor({
      plan: f.gen1OriginalPlanBody,
      configurationRevision: 3,
      configurationUri: confirmedSidecar.configurationUri,
      configurationSha256: confirmedSidecar.configurationSha256,
      activationTransactionHash: activationTx,
      privatePractice: learningOnlyTemplate,
    });
    await writeCanonicalPrivate(
      ppActivationFile,
      signRecord(wrongRevisionBody, f.trust, f.signingKey),
    );
    await assert.rejects(
      () =>
        runUpgrade({
          priorPolicy: learningOnlyPriorPolicy,
          successorPolicy: learningOnlySuccessorPolicy,
        }),
      {
        code: "web2_upgrade_private_practice_activation_changed",
        status: 409,
      },
    );
  } finally {
    await writeFile(ppActivationFile, ppActivationBefore, { mode: 0o600 });
  }

  // 1. Tampered applied receipt digest.
  await writeCanonicalPrivate(pubAppliedPath, {
    ...gen1PubApplied,
    activationDigest: "0".repeat(64),
  });
  await assert.rejects(() => runUpgrade(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeCanonicalPrivate(pubAppliedPath, gen1PubApplied);

  // 2. Tampered restartElapsedMs mismatching web2-activation-sidecar.json.
  await writeCanonicalPrivate(ppAppliedPath, {
    ...gen1PpApplied,
    restartElapsedMs: restartElapsedMs + 1,
  });
  await assert.rejects(() => runUpgrade(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeCanonicalPrivate(ppAppliedPath, gen1PpApplied);

  // 3. Staged renewal promotion / cutover / activation restart intents in planDirectory.
  for (const stagedName of [
    "web2-renewal-promotion.json",
    "web2-renewal-cutover.json",
    "web2-publishing-activation-restart.json",
    "web2-private-practice-activation-restart.json",
  ]) {
    const stagedFile = join(f.dirs.plan, stagedName);
    await writeFile(stagedFile, "{}\n", { mode: 0o600 });
    await assert.rejects(() => runUpgrade(), {
      code: "web2_upgrade_activation_receipt_unsettled",
    });
    await rm(stagedFile);
  }

  // 4. Recreated gen-1 container outside upgrade (container ID mismatch).
  await writeCanonicalPrivate(ppAppliedPath, {
    ...gen1PpApplied,
    containers: [{ key: containerKey, id: "f".repeat(64), startedAt: t2 }],
  });
  await assert.rejects(() => runUpgrade(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeCanonicalPrivate(ppAppliedPath, gen1PpApplied);

  // 5. Template drift in successorPolicy.
  const driftedSuccessor = signRecord(
    {
      ...structuredClone(successorPolicyBody),
      privatePracticeTemplate: {
        ...structuredClone(template),
        dance: {
          ...structuredClone(template.dance!),
          policy: {
            ...structuredClone(template.dance!.policy),
            rubricText: "Drifted rubric.",
          },
        },
      },
    },
    f.trust,
    f.signingKey,
  );
  await assert.rejects(
    () => runUpgrade({ successorPolicy: driftedSuccessor }),
    { code: "web2_upgrade_private_practice_template_changed" },
  );

  assert.deepEqual((await f.docker.readState()).counts, countsBeforeUpgrade);

  // --- Execute REAL state-preserving upgrade from post-G4 gen-1 -> gen-2 ---
  assert.deepEqual(signedPurposes, []);
  const { logFile } = await f.docker.readState(),
    logged = (await readFile(logFile, "utf8")).length,
    outcome = await runUpgrade(),
    asked = [...(await readFile(logFile, "utf8")).slice(logged).matchAll(/capabilities asked with setup nonce: (.*)/g)];
  // What the new site keeps for its pages never decides that it is complete.
  assert.ok(asked.length > 0);
  for (const [, nonce] of asked) assert.match(nonce!, /^[a-f0-9]{64}$/);
  assert.deepEqual(signedPurposes, ["full-release", "application-release", "host-admission", "install-plan"]);
  assert.equal(outcome.installationId, f.installationId);
  assert.equal(outcome.previousGeneration, 1);
  assert.equal(outcome.generation, 2);

  // Immutable files remain untouched byte-for-byte.
  assert.equal(
    await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"),
    originalBefore,
  );
  assert.equal(await readFile(f.activationFile, "utf8"), pubActivationBefore);
  assert.equal(await readFile(ppActivationFile, "utf8"), ppActivationBefore);
  assert.equal(await readFile(sidecarPath, "utf8"), sidecarBefore);

  // New gen-2 container has a DISTINCT container ID.
  const dockerAfterUpgrade = await f.docker.readState();
  assert.equal(dockerAfterUpgrade.containers.length, 1);
  const gen2Row = dockerAfterUpgrade.containers[0]!;
  assert.equal(gen2Row.Name, "/pirate-web2-gen2");
  assert.equal(gen2Row.State.Running, true);
  assert.notEqual(gen2Row.Id, f.gen1ContainerId);

  // Both applied receipts are re-attested to gen-2's new container ID & StartedAt,
  // cross-pinned to both activation digests, preserving sidecar restartElapsedMs.
  const reattestedPub = await readPrivateJSON<{
    activationDigest: string;
    privatePracticeActivationDigest?: string;
    containers: Array<{ key: string; id: string; startedAt: string }>;
  }>(pubAppliedPath);
  const reattestedPp = await readPrivateJSON<{
    activationDigest: string;
    publishingActivationDigest?: string;
    restartElapsedMs: number;
    containers: Array<{ key: string; id: string; startedAt: string }>;
  }>(ppAppliedPath);
  assert.equal(reattestedPub.activationDigest, pubDigest);
  assert.equal(reattestedPub.privatePracticeActivationDigest, ppDigest);
  assert.deepEqual(reattestedPub.containers, [
    { key: containerKey, id: gen2Row.Id, startedAt: gen2Row.State.StartedAt },
  ]);
  assert.equal(reattestedPp.activationDigest, ppDigest);
  assert.equal(reattestedPp.publishingActivationDigest, pubDigest);
  assert.equal(reattestedPp.restartElapsedMs, restartElapsedMs);
  assert.deepEqual(reattestedPp.containers, [
    { key: containerKey, id: gen2Row.Id, startedAt: gen2Row.State.StartedAt },
  ]);

  // Completed receipt pins both prior (gen-1) and successor (gen-2) container IDs.
  const completedReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(f.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(completedReceipt.activationPin?.priorContainers[0]?.id, f.gen1ContainerId);
  assert.equal(completedReceipt.activationPin?.successorContainers?.[0]?.id, gen2Row.Id);

  // --- Perform a SUBSEQUENT ordinary container restart on gen-2 ---
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2Row.Id,
  ]);
  await execFileAsync(f.docker.docker, ["container", "start", gen2Row.Id]);
  await waitForUpstreamOrSurfaceStartupCode(f, "gen2-second-restart");
  const dockerAfterGen2Restart = await f.docker.readState();
  const gen2Restarted = dockerAfterGen2Restart.containers[0]!;
  assert.equal(gen2Restarted.Id, gen2Row.Id);
  assert(
    Date.parse(gen2Restarted.State.StartedAt) >
      Date.parse(gen2Row.State.StartedAt),
  );

  // Verify accounts, pre-upgrade session, published song, and capabilities survive!
  const feedRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/feed",
  });
  assert.equal(feedRes.status, 200);
  const feedBody = JSON.parse(feedRes.body.toString("utf8")) as {
    posts: Array<{ manifest: { postId: string } }>;
  };
  assert.equal(feedBody.posts[0]?.manifest.postId, f.postId);

  const sessionRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(sessionRes.status, 200);
  const sessionBody = JSON.parse(sessionRes.body.toString("utf8")) as {
    authenticated: boolean;
    authorId: string;
  };
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.authorId, f.gen1Session.authorId);

  const profileRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(profileRes.status, 200);
  const profileBody = JSON.parse(profileRes.body.toString("utf8")) as {
    accountId: string;
    profile: { displayName: string };
  };
  assert.equal(profileBody.accountId, f.gen1Profile.accountId);
  assert.equal(profileBody.profile.displayName, "Harbor Steward");

  const audioRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/audio`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(audioRes.status, 206);
  assert.deepEqual(
    new Uint8Array(audioRes.body),
    f.audioBytes.subarray(0, 1024),
  );

  const capsRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/capabilities",
  });
  assert.equal(capsRes.status, 200);
  const capsBody = JSON.parse(capsRes.body.toString("utf8")) as {
    publication: boolean;
    upload: boolean;
    study: boolean;
    studyRuntime?: string;
    learningServiceMode?: string;
  };
  assert.equal(capsBody.publication, true);
  assert.equal(capsBody.upload, true);
  assert.equal(capsBody.study, true);
  assert.equal(capsBody.studyRuntime, "private-v5");
  assert.equal(capsBody.learningServiceMode, "internal");

  // Prove same-host link via inspectAppliedActivation on the ACTUAL restarted gen-2 container!
  const gen1PubAttachment = (
    rawPubActivation.body as unknown as {
      attachment: Parameters<typeof inspectAppliedActivation>[2];
      managedProfileHash?: string;
      managedProfileGeneration?: number;
    }
  ).attachment;
  const pubActivationBody = rawPubActivation.body as unknown as {
    managedProfileHash?: string;
    managedProfileGeneration?: number;
  };
  const actualGen2Applied = await inspectAppliedActivation(
    {
      policy: successorPolicy,
      trust: f.trust,
      wizardDirectory: wizardDir,
      previous: signRecord(
        {
          schema: "pirate.web2-managed-service-inputs/1",
          installationId: f.installationId,
          managedProfileHash: pubActivationBody.managedProfileHash ?? h("b"),
          managedProfileGeneration:
            pubActivationBody.managedProfileGeneration ?? 1,
        } as unknown as Parameters<typeof inspectAppliedActivation>[0]["previous"]["body"],
        f.trust,
        f.signingKey,
      ),
    },
    f.signedOriginalPlan,
    gen1PubAttachment,
    f.activationFile,
    {
      inspect: async () => ({
        fingerprint: successorPolicyBody.hostFingerprint,
        resources: [
          {
            spec: { ...successorPolicyBody.target.containers[0]! },
            actual: {
              Id: gen2Restarted.Id,
              State: { ...gen2Restarted.State },
            } as unknown as Awaited<
              ReturnType<Parameters<typeof inspectAppliedActivation>[4]["inspect"]>
            >["resources"][number]["actual"],
          },
        ],
      }),
    },
  );
  assert.equal(actualGen2Applied.activationDigest, pubDigest);
  assert.equal(actualGen2Applied.privatePracticeActivationDigest, ppDigest);

  // Idempotent upgrade replay (both CLI fast-path tryRecoverCompletedWeb2Upgrade
  // and executeWeb2StatePreservingUpgrade) succeeds after gen-2 ordinary restart
  // with ZERO container mutations!
  const countsAfterGen2Restart = structuredClone(dockerAfterGen2Restart.counts);
  const cliRecovery = await runCliOfflineReplay();
  assert.equal(cliRecovery.recovered, true);
  assert.deepEqual(cliRecovery.outcome, outcome);
  const replayOutcome = await runUpgrade();
  assert.deepEqual(replayOutcome, outcome);
  assert.equal(signedPurposes.length, 4);
  assert.deepEqual((await f.docker.readState()).counts, countsAfterGen2Restart);

  // Post-upgrade negative controls on replay (both CLI recovery and execute):
  // (a) Partially rewritten / tampered applied receipt on gen-2 is refused!
  const savedPubText = await readFile(pubAppliedPath, "utf8");
  await writeCanonicalPrivate(pubAppliedPath, {
    ...reattestedPub,
    activationDigest: "1".repeat(64),
  });
  await assert.rejects(() => runCliOfflineReplay(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await assert.rejects(() => runUpgrade(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeFile(pubAppliedPath, savedPubText, { mode: 0o600 });

  // (b) Unrelated replacement container ID on gen-2 is refused by replay!
  // First: Docker ID drift alone is caught by controller resource ownership
  // (original_resource_binding_changed). Second: even if local resource
  // evidence is also rewritten to match the fake container ID, both replay
  // paths still refuse via the pinned successor container lineage
  // (web2_upgrade_activation_receipt_unsettled).
  const tamperedDocker = await f.docker.readState();
  const realGen2Id = tamperedDocker.containers[0]!.Id;
  const fakeGen2Id = "e".repeat(64);
  const resourceEvidencePath = join(
    f.dirs.resources,
    `${evidenceId(containerKey)}.json`,
  );
  const savedResourceEvidence = await readFile(resourceEvidencePath);
  try {
    tamperedDocker.containers[0]!.Id = fakeGen2Id;
    await f.docker.writeState(tamperedDocker);
    await assert.rejects(() => runCliOfflineReplay(), {
      code: "ERR_ASSERTION",
      message: "original_resource_binding_changed",
    });
    await assert.rejects(() => runUpgrade(), {
      code: "ERR_ASSERTION",
      message: "original_resource_binding_changed",
    });

    const parsedResourceEvidence = JSON.parse(
      savedResourceEvidence.toString("utf8"),
    ) as Record<string, unknown>;
    await writeFile(
      resourceEvidencePath,
      JSON.stringify({ ...parsedResourceEvidence, id: fakeGen2Id }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(() => runCliOfflineReplay(), {
      code: "web2_upgrade_activation_receipt_unsettled",
    });
    await assert.rejects(() => runUpgrade(), {
      code: "web2_upgrade_activation_receipt_unsettled",
    });
    assert.deepEqual(
      (await f.docker.readState()).counts,
      countsAfterGen2Restart,
    );
  } finally {
    await writeFile(resourceEvidencePath, savedResourceEvidence, {
      mode: 0o600,
    });
    tamperedDocker.containers[0]!.Id = realGen2Id;
    await f.docker.writeState(tamperedDocker);
  }

  // (c) Missing / deleted activationPin in completed receipt is refused for dual-active!
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  const savedCompletedText = await readFile(completedPath, "utf8");
  const strippedCompleted = { ...completedReceipt };
  delete strippedCompleted.activationPin;
  await writeFile(completedPath, JSON.stringify(strippedCompleted) + "\n", {
    mode: 0o600,
  });
  await assert.rejects(() => runCliOfflineReplay(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await assert.rejects(() => runUpgrade(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeFile(completedPath, savedCompletedText, { mode: 0o600 });

  // (d) Headless CLI replay without wizardDirectory, with tampered sidecar, or
  //     with an inflight Wizard renewal fence is refused!
  await assert.rejects(
    () => runCliOfflineReplay({ wizardDirectory: null }),
    { code: "web2_upgrade_activation_receipt_unsettled" },
  );
  await writeCanonicalPrivate(sidecarPath, {
    ...confirmedSidecar,
    confirmedOnChain: false,
  });
  await assert.rejects(() => runCliOfflineReplay(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await writeFile(sidecarPath, sidecarBefore, { mode: 0o600 });

  const wizardRenewalFence = join(wizardDir, "web2-renewal-inflight.json");
  await writeFile(wizardRenewalFence, "{}\n", { mode: 0o600 });
  await assert.rejects(() => runCliOfflineReplay(), {
    code: "web2_upgrade_activation_receipt_unsettled",
  });
  await rm(wizardRenewalFence);
});

test("upgraded generation-2 host with both activations passes normal installed renewal after second restart and refuses negative controls", async (t) => {
  const host = await activatedHost(t, { practice: true, beforeExpiry: true });
  const {
    inputs,
    draft,
    dir,
    activation,
    attachment,
    f,
    original,
    activationDigest,
    applied,
    file: pubAppliedPath,
    observation,
    put,
  } = host;
  const {
    ppFile,
    receipt: ppAppliedPath,
    approval: sidecarPath,
    signed: signedPp,
    pp,
    ppDigest,
    practice: gen1PracticeReceipt,
    confirmed: confirmedSidecar,
    roll,
  } = await activatedPractice(host);

  await put(ppFile, signedPp);
  await put(ppAppliedPath, gen1PracticeReceipt);
  await put(sidecarPath, confirmedSidecar);

  // Advance gen-1 container StartedAt past BOTH applied receipts (post-G4 state).
  const gen1PostRestart = roll();
  const gen1Controller = {
    inspect: async () => structuredClone(observation),
  };
  const gen1Settled = await inspectInstalledWeb2RenewalHost(
    inputs,
    draft,
    gen1Controller,
  );
  assert.equal(gen1Settled.state, "settled");
  assert.equal(gen1Settled.upgradeDigest, null);
  assert.equal(gen1Settled.activationDigest, activationDigest);
  assert.equal(gen1Settled.privatePracticeActivationDigest, ppDigest);

  // Construct a verified completed generation-2 upgrade with NEW container IDs.
  const gen1Launch = await readPrivateJSON<{
    schema: "pirate.linux-web2-launch/1";
    release: typeof inputs.runningRelease;
    applicationRelease: SignedRecord<ReturnType<typeof web2ApplicationReleaseBody>>;
    trust: typeof inputs.trust;
    currentAdmissionFile: string;
    minimumGeneration: number;
    privateRuntimeDirectory: string;
    maintenanceDirectory: string;
  }>(join(dir, "web2-launch.json"), 16 * 1024 ** 2);

  const gen2ReleaseRoot = join(
    await releaseSafeTempRoot(),
    `pirate-post-g4-gen2-rel-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  await mkdir(gen2ReleaseRoot, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await restoreWritable(gen2ReleaseRoot);
    await rm(gen2ReleaseRoot, { recursive: true, force: true });
  });
  const disposablePair = generateKeyPairSync("ed25519");
  const disposableKey = disposablePair.privateKey.export({
    format: "der",
    type: "pkcs8",
  });
  const disposableTrust = {
    keyId: "disposable-gen2-tree",
    spki: disposablePair.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const gen2TreeSigned = await createImmutableReleaseTree(
    gen2ReleaseRoot,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    "sha256:" + "d".repeat(64),
    {
      schema: "pirate.linux-migration-plan/1",
      qualificationOnly: true,
      releaseSha256: "b".repeat(64),
      migrations: [],
      web2Schema: { schema: "pirate.linux-web2-schema/1", overlays: [] },
    },
    "gen2",
    disposableTrust,
    disposableKey,
  );
  const gen2Bootstrap = f.host.sign(gen2TreeSigned.body);
  const gen2Tree = { bootstrap: gen2Bootstrap.body };
  const gen2BaseGraph = {
    ...structuredClone(inputs.policy.body.graph),
    releaseRoot: gen2Tree.bootstrap.root,
    socket: join(dir, "runtime.sock"),
    listenAddress: "127.0.0.1:4443",
    tls: {
      keyFile: join(dir, "tls.key"),
      certificateFile: join(dir, "tls.crt"),
    },
    schemaPath: join(gen2Tree.bootstrap.root, "workerd.capnp"),
    migrationPlanFile: join(gen2Tree.bootstrap.root, "migration-plan.json"),
    readbackKeyFile: join(dir, "readback.key"),
    allowedOrigins: [],
    stateRoots: {
      configuration: dir,
      database: join(dir, "database"),
      objects: join(dir, "objects"),
      jobs: join(dir, "jobs"),
      scheduler: join(dir, "scheduler"),
      readiness: join(dir, "readiness"),
    },
    queueConfiguration: { scope: inputs.policy.body.graph.durableScope },
    maintenanceConfiguration: { scope: inputs.policy.body.graph.durableScope },
  };
  const gen2ExpiresAt = inputs.now() + 3_600_000;
  const gen2PolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(inputs.policy.body),
    generation: 2,
    expiresAt: gen2ExpiresAt,
    bootstrapArtifactDigest: gen2Tree.bootstrap.artifactDigest,
    bootstrapSourceDigest: gen2Tree.bootstrap.sourceDigest,
    graph: gen2BaseGraph,
    target: {
      ...structuredClone(inputs.policy.body.target),
      containers: inputs.policy.body.target.containers.map((c) => ({
        ...structuredClone(c),
        name: c.name + "-gen2",
        imageId: gen2Tree.bootstrap.imageId,
      })),
    },
  };
  const gen2Policy = f.host.sign(gen2PolicyBody);
  const gen2TargetDigest = web2TargetDigest(
    gen2PolicyBody.target,
    gen2PolicyBody.ingress,
    gen2PolicyBody.nativeRuntimeDirectory,
  );
  const gen2ReleaseBody = {
    ...gen2Tree.bootstrap,
    schema: "pirate.complete-linux-web2-release/1" as const,
    graph: {
      ...structuredClone(gen2BaseGraph),
      directoryRuntimeBinding: gen1Launch.release.body.graph.directoryRuntimeBinding,
      applicationBindings: structuredClone(
        gen1Launch.release.body.graph.applicationBindings,
      ),
    },
    requiredRoles: gen2BaseGraph.requiredRoles,
  };
  const gen2Release = f.host.sign(gen2ReleaseBody);
  const gen2AppRelease = f.host.sign(web2ApplicationReleaseBody(gen2ReleaseBody));

  const originalNative: Web2NativeOriginal = {
    schema: "pirate.web2-native-application-original/1",
    record: original,
    release: gen1Launch.applicationRelease,
    trust: inputs.trust,
    durableScope: gen2PolicyBody.graph.durableScope,
  };
  const originalNativeDigest = nativeDigest(originalNative);

  const regOp = draft.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  assert(regOp?.transactionHash && regOp.receipt);
  const regReceipt = regOp.receipt as {
    blockNumber: string;
    blockHash: Hex;
  };
  const gen2PlanBody = {
    ...structuredClone(original.body),
    generation: 2,
    releaseArtifactDigest: gen2Tree.bootstrap.artifactDigest,
    releaseSourceDigest: gen2Tree.bootstrap.sourceDigest,
    targetDigest: gen2TargetDigest,
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: regOp.transactionHash,
      registrationBlock: regReceipt.blockNumber,
      registrationBlockHash: regReceipt.blockHash,
      safeBlock: regReceipt.blockNumber,
      safeBlockHash: regReceipt.blockHash,
      observedAt: String(Math.floor(inputs.now() / 1000)),
      configurationRevision: 2,
      configurationSha256: pp.configurationSha256,
    },
  };
  const gen2PlanRecord = f.host.sign(gen2PlanBody);
  const gen2Upgrade: Web2NativeUpgrade = {
    schema: "pirate.web2-native-application-upgrade/1",
    originalDigest: originalNativeDigest,
    previousGeneration: 1,
    previousPlanDigest: nativeDigest(original.body),
    previousReleaseSha256: "a".repeat(64),
    record: gen2PlanRecord,
    release: gen2AppRelease,
    trust: inputs.trust,
    releaseSha256: "b".repeat(64),
    durableScope: gen2PolicyBody.graph.durableScope,
  };
  const upgradeDigest = nativeDigest(gen2Upgrade);

  const gen1Admission = await readPrivateJSON<{
    body: Record<string, unknown>;
  }>(gen2PolicyBody.currentAdmissionFile);
  const gen2Admission = f.host.sign({
    ...gen1Admission.body,
    generation: 2,
    expiresAt: gen2ExpiresAt,
    releaseArtifactDigest: gen2Tree.bootstrap.artifactDigest,
    targetDigest: gen2TargetDigest,
  });

  await writeFile(
    join(dir, "web2-original-native.json"),
    nativeCanonical(originalNative) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(dir, "web2-upgrade.json"),
    nativeCanonical(gen2Upgrade) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    gen2PolicyBody.currentAdmissionFile,
    JSON.stringify(gen2Admission) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(dir, "web2-launch.json"),
    JSON.stringify({
      ...gen1Launch,
      release: gen2Release,
      applicationRelease: gen2AppRelease,
      minimumGeneration: 2,
      upgradeDigest,
    }) + "\n",
    { mode: 0o600 },
  );
  const completedReceipt: CompletedWeb2UpgradeReceipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    installationId: gen2PolicyBody.installationId,
    durableScope: gen2PolicyBody.graph.durableScope,
    originalPlanDigest: canonicalDigest(original.body),
    originalDigest: originalNativeDigest,
    previousGeneration: 1,
    generation: 2,
    previousReleaseSha256: "a".repeat(64),
    releaseSha256: "b".repeat(64),
    priorPolicyDigest: canonicalDigest(inputs.policy),
    successorPolicyDigest: canonicalDigest(gen2Policy),
    successorBootstrapDigest: canonicalDigest(gen2Bootstrap),
    controllerApprovalDigest: "c".repeat(64),
    targetDigest: gen2TargetDigest,
    upgradeDigest,
  };
  await writeFile(
    join(dir, "web2-upgrade-completed.json"),
    JSON.stringify(completedReceipt) + "\n",
    { mode: 0o600 },
  );

  // Gen-2 containers have BRAND NEW container IDs!
  const gen2Running = [
    {
      key: "app",
      id: "c".repeat(64),
      startedAt: "2026-12-10T12:05:00.000000001Z",
    },
    {
      key: "jobs",
      id: "d".repeat(64),
      startedAt: "2026-12-10T12:05:01.000000001Z",
    },
  ];
  await reattestAppliedActivationReceipts({
    pin: {
      publishingActivationDigest: activationDigest,
      priorPublishingReceiptSha256: hash(await readFile(pubAppliedPath, "utf8")),
      privatePracticeActivationDigest: ppDigest,
      priorPrivatePracticeReceiptSha256: hash(
        await readFile(ppAppliedPath, "utf8"),
      ),
      restartElapsedMs: confirmedSidecar.restartElapsedMs,
      priorContainers: gen1PostRestart,
    },
    planDirectory: dir,
    originalPlan: original.body,
    activePrivatePractice: { digest: ppDigest, body: pp },
    successorRunning: gen2Running,
  });

  // Perform a SECOND ordinary restart on gen-2 (same new IDs, later StartedAt!).
  const gen2AfterSecondRestart = {
    fingerprint: gen2PolicyBody.hostFingerprint,
    resources: gen2PolicyBody.target.containers.map((spec, i) => ({
      spec: { ...spec },
      actual: {
        Id: gen2Running[i]!.id,
        State: {
          Running: true,
          Dead: false,
          Paused: false,
          Restarting: false,
          Status: "running",
          StartedAt: i
            ? "2026-12-10T12:10:01.000000001Z"
            : "2026-12-10T12:10:00.000000001Z",
        },
      },
    })),
  };
  const gen2Inputs = {
    ...inputs,
    bootstrap: gen2Bootstrap,
    policy: gen2Policy,
    runningRelease: gen2Release,
  };
  const gen2Controller = {
    inspect: async () => structuredClone(gen2AfterSecondRestart),
  };

  // 1. Real installed renewal host inspection succeeds on gen-2 after second restart!
  assert(
    await readVerifiedCompletedWeb2Upgrade({
      policy: gen2Policy,
      bootstrap: gen2Bootstrap,
      trust: inputs.trust,
    }),
  );
  const gen2Settled = await inspectInstalledWeb2RenewalHost(
    gen2Inputs,
    draft,
    gen2Controller,
  );
  assert.equal(gen2Settled.state, "settled");
  assert.equal(gen2Settled.originalPlanDigest, canonicalDigest(original.body));
  assert.equal(gen2Settled.activePlanDigest, canonicalDigest(gen2PlanBody));
  assert.notEqual(gen2Settled.activePlanDigest, gen2Settled.originalPlanDigest);
  assert.equal(gen2Settled.upgradeDigest, upgradeDigest);
  assert.equal(gen2Settled.activationDigest, activationDigest);
  assert.equal(gen2Settled.privatePracticeActivationDigest, ppDigest);

  // Preparing a second hop leaves a private archive even on rollback.
  // Renewal must still verify the active signed lineage and reject impostors.
  const archived = {
    upgrade: gen2Upgrade,
    receipt: completedReceipt,
    launchDigest: canonicalDigest(await readPrivateJSON(join(dir, "web2-launch.json"), 16 * 1024 ** 2)),
    successorPolicyDigest: hash("next-policy"),
  };
  const archivePath = (value: unknown) =>
    join(dir, "web2-upgrade-predecessor-" + canonicalDigest(value) + ".json");
  const inspectAgain = () => inspectInstalledWeb2RenewalHost(gen2Inputs, draft, gen2Controller);
  const archive = archivePath(archived);
  await writeCanonicalPrivate(archive, archived);
  assert.deepEqual(await inspectAgain(), gen2Settled);
  const altered = { ...archived, receipt: { ...completedReceipt, originalDigest: hash("different") } };
  await writeCanonicalPrivate(archive, altered);
  await assert.rejects(inspectAgain(), { code: "web2_renewal_host_unsettled" });
  await writeCanonicalPrivate(archive, archived);
  const unrelated = archivePath(altered);
  await writeCanonicalPrivate(unrelated, altered);
  await assert.rejects(inspectAgain(), { code: "web2_renewal_host_unsettled" });
  await rm(unrelated);
  await writeCanonicalPrivate(archive + ".tmp", archived);
  await assert.rejects(inspectAgain(), { code: "web2_renewal_host_unsettled" });
  await rm(archive + ".tmp");
  await rm(archive);
  assert.deepEqual(await inspectAgain(), gen2Settled);

  // 2. Real production renewal review entrypoint (reviewInstalledRenewal)
  //    accepts the upgraded host with upgradeDigest and a fresh renewed grant!
  const renewalStartSec = Math.floor(inputs.now() / 1000) - 60;
  const renewalEndSec = renewalStartSec + 86_400;
  const renewedCfg = f.config("admit-gen2-renewal", renewalStartSec, renewalEndSec);
  const renewedReg = renewedCfg.registrations[0]!.body;
  const renewedSelection = selectionFor(renewedReg);
  const renewedAuth = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: draft.configuration.communityId,
    ownerWallet: renewedSelection.grant.ownerWallet,
    policy: renewedSelection.grant.policy,
    validFrom: renewedSelection.grant.validFrom,
    expiresAt: renewedSelection.grant.expiresAt,
  };
  const renewedAttachmentBody = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection: renewedSelection,
    authorization: {
      authorization: renewedAuth,
      signature: await f.controller.signTypedData(
        ownerAuthorizationTypedData(renewedAuth, draft.configuration),
      ),
    },
    custodyBindingDigest: attachment.custodyBindingDigest,
  };
  const renewedAttachment = publishingAttachment({
    ...renewedAttachmentBody,
    digest: hashJson(renewedAttachmentBody),
  });
  const successorManaged = f.service.sign({
    ...inputs.previous.body,
    registration: renewedCfg.registrations[0]!,
    managedProfileHash: h("9"),
    managedProfileGeneration: 2,
  });
  const renewalReview = await reviewInstalledRenewal(
    gen2Inputs,
    {
      confirmedRenewal: async () => ({
        host: gen2Settled,
        reviewDigest: h("8"),
        attachment: renewedAttachment,
        previous: inputs.previous,
        successor: successorManaged,
      }),
    },
    draft,
  );
  assert.equal(renewalReview.previousActivationDigest, activationDigest);
  assert.equal(renewalReview.privatePracticeActivationDigest, ppDigest);
  assert.equal(renewalReview.planDigest, canonicalDigest(original.body));

  // 3. Negative controls on gen-2 post-restart:
  // (a) Tampered applied receipt is refused!
  const savedPub = await readFile(pubAppliedPath, "utf8");
  await put(pubAppliedPath, { ...applied, containers: gen2Running });
  await assert.rejects(
    () => inspectInstalledWeb2RenewalHost(gen2Inputs, draft, gen2Controller),
    { code: "web2_renewal_host_unsettled" },
  );
  await writeFile(pubAppliedPath, savedPub, { mode: 0o600 });

  // (b) Recreated container outside upgrade (new ID) is refused!
  await assert.rejects(
    () =>
      inspectInstalledWeb2RenewalHost(gen2Inputs, draft, {
        inspect: async () => ({
          ...structuredClone(gen2AfterSecondRestart),
          resources: [
            {
              ...structuredClone(gen2AfterSecondRestart.resources[0]!),
              actual: {
                ...structuredClone(gen2AfterSecondRestart.resources[0]!.actual),
                Id: "9".repeat(64),
              },
            },
            structuredClone(gen2AfterSecondRestart.resources[1]!),
          ],
        }),
      }),
    { code: "web2_renewal_host_unsettled" },
  );

  // (c) Staged renewal successor after ordinary restart (exactLifetime=true) is refused!
  const currentPubEnvelope = JSON.parse(
    await readFile(activation, "utf8"),
  ) as SignedRecord<unknown>;
  await assert.rejects(
    () =>
      inspectAppliedActivation(
        gen2Inputs,
        original,
        attachment,
        activation,
        gen2Controller,
        { previous: currentPubEnvelope, successor: currentPubEnvelope },
      ),
    { code: "web2_renewal_host_unsettled" },
  );

  // (d) In-progress upgrade journal is still refused by checkIdle on gen-2!
  const journalFile = join(dir, "web2-upgrade-journal.json");
  await writeFile(journalFile, "{}\n", { mode: 0o600 });
  await assert.rejects(
    () => inspectInstalledWeb2RenewalHost(gen2Inputs, draft, gen2Controller),
    { code: "web2_renewal_host_unsettled" },
  );
  await rm(journalFile);

  // (e) Completed-replay activation verification requires wizardDirectory,
  //     full verified sidecar, and clean Wizard renewal fences!
  const completedPin = {
    publishingActivationDigest: activationDigest,
    priorPublishingReceiptSha256: hash(savedPub),
    privatePracticeActivationDigest: ppDigest,
    priorPrivatePracticeReceiptSha256: hash(await readFile(ppAppliedPath, "utf8")),
    restartElapsedMs: confirmedSidecar.restartElapsedMs,
    priorContainers: gen1PostRestart,
    successorContainers: gen2Running,
  };
  const restartedGen2Instances = gen2AfterSecondRestart.resources.map(
    ({ spec, actual }) => ({
      key: spec.key,
      id: actual.Id,
      startedAt: actual.State.StartedAt,
    }),
  );
  await verifyCompletedActivationReattestation({
    pin: completedPin,
    planDirectory: dir,
    wizardDirectory: inputs.wizardDirectory,
    trust: inputs.trust,
    policy: gen2Policy,
    originalPlan: original.body,
    currentPublishingActivationDigest: activationDigest,
    activePrivatePractice: { digest: ppDigest, body: pp },
    currentRunning: restartedGen2Instances,
  });
  await assert.rejects(
    () =>
      verifyCompletedActivationReattestation({
        pin: completedPin,
        planDirectory: dir,
        trust: inputs.trust,
        policy: gen2Policy,
        originalPlan: original.body,
        currentPublishingActivationDigest: activationDigest,
        activePrivatePractice: { digest: ppDigest, body: pp },
        currentRunning: restartedGen2Instances,
      }),
    { code: "web2_upgrade_activation_receipt_unsettled" },
  );
  const savedSidecar = await readFile(sidecarPath, "utf8");
  await put(sidecarPath, { ...confirmedSidecar, confirmedOnChain: false });
  await assert.rejects(
    () =>
      verifyCompletedActivationReattestation({
        pin: completedPin,
        planDirectory: dir,
        wizardDirectory: inputs.wizardDirectory,
        trust: inputs.trust,
        policy: gen2Policy,
        originalPlan: original.body,
        currentPublishingActivationDigest: activationDigest,
        activePrivatePractice: { digest: ppDigest, body: pp },
        currentRunning: restartedGen2Instances,
      }),
    { code: "web2_upgrade_activation_receipt_unsettled" },
  );
  await rm(sidecarPath);
  await assert.rejects(
    () =>
      verifyCompletedActivationReattestation({
        pin: completedPin,
        planDirectory: dir,
        wizardDirectory: inputs.wizardDirectory,
        trust: inputs.trust,
        policy: gen2Policy,
        originalPlan: original.body,
        currentPublishingActivationDigest: activationDigest,
        activePrivatePractice: { digest: ppDigest, body: pp },
        currentRunning: restartedGen2Instances,
      }),
    { code: "web2_upgrade_activation_receipt_unsettled" },
  );
  await writeFile(sidecarPath, savedSidecar, { mode: 0o600 });

  const wizardFence = join(inputs.wizardDirectory, "web2-renewal-inflight.json");
  await writeFile(wizardFence, "{}\n", { mode: 0o600 });
  await assert.rejects(
    () => assertNoInProgressRenewalOrActivationRestart(dir, inputs.wizardDirectory),
    { code: "web2_upgrade_activation_receipt_unsettled" },
  );
  await rm(wizardFence);

  await t.test("a publishing-only upgrade accepts a later verified practice pair after publishing renewal", async () => {
    const rotated = canonicalDigest(renewalReview.body);
    assert.notEqual(rotated, activationDigest);
    const pin = {
      publishingActivationDigest: activationDigest,
      priorPublishingReceiptSha256: completedPin.priorPublishingReceiptSha256,
      priorContainers: gen1PostRestart,
      successorContainers: gen2Running,
    };
    const verify = () => verifyCompletedActivationReattestation({
      pin, planDirectory: dir, wizardDirectory: inputs.wizardDirectory,
      trust: inputs.trust, policy: gen2Policy, originalPlan: original.body,
      currentPublishingActivationDigest: rotated,
      activePrivatePractice: { digest: ppDigest, body: pp },
      currentRunning: restartedGen2Instances,
    });
    const previous = await readFile(pubAppliedPath);
    const applied = {
      ...JSON.parse(previous.toString()), activationDigest: rotated,
      privatePracticeActivationDigest: ppDigest, containers: restartedGen2Instances,
    };
    await writeCanonicalPrivate(pubAppliedPath, applied);
    await verify();
    await writeCanonicalPrivate(pubAppliedPath, {
      ...applied, privatePracticeActivationDigest: hash("unrelated practice"),
    });
    await assert.rejects(verify, { code: "web2_upgrade_activation_receipt_unsettled" });
    await writeCanonicalPrivate(pubAppliedPath, applied);
    await put(sidecarPath, { ...confirmedSidecar, confirmedOnChain: false });
    await assert.rejects(verify, { code: "web2_upgrade_activation_receipt_unsettled" });
    await writeFile(sidecarPath, savedSidecar);
    await verify();
    await writeFile(pubAppliedPath, previous);
  });

  await t.test("installed renewal follows the second upgrade to gen-3 and restore to gen-2", async (t) => {
    const path = (name: string) => join(dir, "web2-" + name + ".json");
    const gen2Launch = await readFile(path("launch"), "utf8");
    const pinFor = async (priorContainers: typeof restartedGen2Instances) => ({
      priorContainers, publishingActivationDigest: activationDigest,
      privatePracticeActivationDigest: ppDigest, restartElapsedMs: confirmedSidecar.restartElapsedMs,
      priorPublishingReceiptSha256: hash(await readFile(pubAppliedPath)),
      priorPrivatePracticeReceiptSha256: hash(await readFile(ppAppliedPath)),
    });
    const observe = (p: Web2RuntimeBindingPolicy, stage: string, startedAt: string) => {
      const state = structuredClone(gen2AfterSecondRestart);
      const instances = state.resources.map((resource, i) => {
        resource.spec = { ...p.target.containers[i]! };
        const { key } = resource.spec;
        const id = hash(stage + ":" + key);
        resource.actual.Id = id;
        resource.actual.State.StartedAt = startedAt;
        return { key, id, startedAt };
      });
      return { instances, controller: { inspect: async () => structuredClone(state) } };
    };
    const transition = {
      planDirectory: dir, originalPlan: original.body, activePrivatePractice: { digest: ppDigest, body: pp },
    };
    // Leave the host as one more completed upgrade leaves it, with its predecessor archived.
    const upgradeTo = async (
      generation: 3 | 4,
      prior: {
        policy: typeof gen2Policy; planBody: typeof gen2PlanBody; upgrade: Web2NativeUpgrade;
        receipt: CompletedWeb2UpgradeReceipt; instances: typeof restartedGen2Instances;
      },
      startedAt: string,
    ) => {
      const name = "gen" + generation;
      const root = gen2ReleaseRoot + "-" + name;
      await mkdir(root, { mode: 0o700 });
      t.after(async () => {
        await restoreWritable(root);
        await rm(root, { recursive: true, force: true });
      });
      const imageId = "sha256:" + hash("image:" + name);
      const releaseSha256 = hash("release-tree:" + name);
      const tree = await createImmutableReleaseTree(
        root, String(generation).repeat(40), String(generation + 1).repeat(40), imageId,
        {
          schema: "pirate.linux-migration-plan/1", qualificationOnly: true, releaseSha256,
          migrations: [], web2Schema: { schema: "pirate.linux-web2-schema/1", overlays: [] },
        },
        name, disposableTrust, disposableKey,
      );
      const bootstrap = f.host.sign(tree.body);
      const body = structuredClone(gen2PolicyBody);
      body.generation = generation;
      body.bootstrapArtifactDigest = tree.body.artifactDigest;
      body.bootstrapSourceDigest = tree.body.sourceDigest;
      body.graph.releaseRoot = root;
      body.graph.schemaPath = join(root, "workerd.capnp");
      body.graph.migrationPlanFile = join(root, "migration-plan.json");
      body.target.containers = body.target.containers.map((spec) => ({
        ...spec, name: spec.name.replace(/-gen2$/, "-" + name), imageId,
      }));
      const policy = f.host.sign(body);
      const targetDigest = web2TargetDigest(body.target, body.ingress, body.nativeRuntimeDirectory);
      const release = f.host.sign({
        ...tree.body, schema: "pirate.complete-linux-web2-release/1" as const,
        graph: {
          ...body.graph,
          directoryRuntimeBinding: gen2ReleaseBody.graph.directoryRuntimeBinding,
          applicationBindings: gen2ReleaseBody.graph.applicationBindings,
        },
        requiredRoles: body.graph.requiredRoles,
      });
      const applicationRelease = f.host.sign(web2ApplicationReleaseBody(release.body));
      const planBody = {
        ...gen2PlanBody, generation, targetDigest,
        releaseArtifactDigest: tree.body.artifactDigest, releaseSourceDigest: tree.body.sourceDigest,
      };
      const upgrade: Web2NativeUpgrade = {
        ...gen2Upgrade, record: f.host.sign(planBody), release: applicationRelease, releaseSha256,
        previousGeneration: generation - 1, previousPlanDigest: nativeDigest(prior.planBody),
        previousReleaseSha256: prior.upgrade.releaseSha256, previousUpgradeDigest: nativeDigest(prior.upgrade),
      };
      const digest = nativeDigest(upgrade);
      const predecessor = {
        upgrade: prior.upgrade, receipt: prior.receipt,
        launchDigest: canonicalDigest(await readPrivateJSON(path("launch"), 16 * 1024 ** 2)),
        successorPolicyDigest: canonicalDigest(policy),
        wizardDirectory: inputs.wizardDirectory, activationPin: await pinFor(prior.instances),
      };
      await writeCanonicalPrivate(archivePath(predecessor), predecessor);
      const observed = observe(body, name, startedAt);
      const receipt: CompletedWeb2UpgradeReceipt = {
        ...completedReceipt, generation, previousGeneration: generation - 1,
        predecessorDigest: canonicalDigest(predecessor),
        previousReleaseSha256: prior.upgrade.releaseSha256, releaseSha256, targetDigest,
        priorPolicyDigest: canonicalDigest(prior.policy), successorPolicyDigest: canonicalDigest(policy),
        successorBootstrapDigest: canonicalDigest(bootstrap), controllerApprovalDigest: hash("approval:" + name),
        upgradeDigest: digest,
        activationPin: await reattestAppliedActivationReceipts({
          ...transition, pin: predecessor.activationPin, successorRunning: observed.instances,
        }),
      };
      await writeFile(path("upgrade"), nativeCanonical(upgrade) + "\n");
      await writeCanonicalPrivate(path("upgrade-completed"), receipt);
      await writeCanonicalPrivate(body.currentAdmissionFile, f.host.sign({
        ...gen2Admission.body, generation, targetDigest, releaseArtifactDigest: tree.body.artifactDigest,
      }));
      await writeCanonicalPrivate(path("launch"), {
        ...gen1Launch, release, applicationRelease, minimumGeneration: generation, upgradeDigest: digest,
      });
      return {
        policy, planBody, upgrade, receipt, predecessor, instances: observed.instances,
        inspect: () => inspectInstalledWeb2RenewalHost(
          { ...inputs, bootstrap, policy, runningRelease: release }, draft, observed.controller,
        ),
        settled: { ...gen2Settled, activePlanDigest: canonicalDigest(planBody), upgradeDigest: digest },
      };
    };

    const gen3 = await upgradeTo(3, {
      policy: gen2Policy, planBody: gen2PlanBody, upgrade: gen2Upgrade,
      receipt: completedReceipt, instances: restartedGen2Instances,
    }, "2026-12-10T12:15:00.000000001Z");
    const { receipt, predecessor, policy: { body } } = gen3;
    const digest = receipt.upgradeDigest;
    const predecessorDigest = canonicalDigest(predecessor);
    assert.deepEqual(await gen3.inspect(), gen3.settled);

    await t.test("a third upgrade to gen-4 keeps both earlier receipts linked", async () => {
      const files = [
        path("upgrade"), path("upgrade-completed"), path("launch"),
        body.currentAdmissionFile, pubAppliedPath, ppAppliedPath,
      ];
      const saved = await Promise.all(files.map((file) => readFile(file)));
      const gen4 = await upgradeTo(4, gen3, "2026-12-10T12:16:00.000000001Z");
      const refused = () => assert.rejects(gen4.inspect(), { code: "web2_renewal_host_unsettled" });
      assert.deepEqual(await gen4.inspect(), gen4.settled);

      // The oldest link is gone.
      await rm(archivePath(predecessor));
      await refused();

      // The oldest link names another successor, and every later digest follows it.
      const oldest = { ...predecessor, successorPolicyDigest: hash("another gen3 policy") };
      const newest = {
        ...gen4.predecessor, receipt: { ...receipt, predecessorDigest: canonicalDigest(oldest) },
      };
      await rm(archivePath(gen4.predecessor));
      await writeCanonicalPrivate(archivePath(oldest), oldest);
      await writeCanonicalPrivate(archivePath(newest), newest);
      await writeCanonicalPrivate(path("upgrade-completed"), {
        ...gen4.receipt, predecessorDigest: canonicalDigest(newest),
      });
      await refused();

      await rm(archivePath(oldest));
      await rm(archivePath(newest));
      await writeCanonicalPrivate(archivePath(predecessor), predecessor);
      await writeCanonicalPrivate(archivePath(gen4.predecessor), gen4.predecessor);
      await writeCanonicalPrivate(path("upgrade-completed"), gen4.receipt);
      assert.deepEqual(await gen4.inspect(), gen4.settled);

      await rm(archivePath(gen4.predecessor));
      await Promise.all(files.map((file, i) => writeFile(file, saved[i]!)));
      assert.deepEqual(await gen3.inspect(), gen3.settled);
    });

    // Model the completed restore with the archived upgrade and recreated containers.
    const restored = observe(gen2PolicyBody, "restored-gen2", "2026-12-10T12:20:00.000000001Z");
    await reattestAppliedActivationReceipts({
      ...transition, pin: await pinFor(gen3.instances), successorRunning: restored.instances,
    });
    const restoredReceipt = {
      ...completedReceipt,
      activationPin: { ...predecessor.activationPin, successorContainers: restored.instances },
    };
    await writeFile(path("upgrade"), nativeCanonical(gen2Upgrade) + "\n");
    await writeCanonicalPrivate(path("upgrade-completed"), restoredReceipt);
    await writeFile(path("launch"), gen2Launch);
    await writeCanonicalPrivate(body.currentAdmissionFile, gen2Admission);
    const done: Web2RestoreCompletedReceipt = {
      schema: "pirate.web2-pre-migration-restore-completed/1",
      predecessorDigest, upgradeDigest: digest, targetGeneration: 3, restoredGeneration: 2,
      restoredReceiptDigest: canonicalDigest(restoredReceipt),
      priorPolicyDigest: receipt.priorPolicyDigest, successorPolicyDigest: receipt.successorPolicyDigest,
      installationId: receipt.installationId, durableScope: receipt.durableScope,
      originalDigest: originalNativeDigest, restoreId: "restore-gen2", restoredAt: new Date(inputs.now()).toISOString(),
      backupManifestPath: join(dir, "backup.json"), backupManifestSha256: hash("backup:gen2"),
      preservedSuccessorDir: join(dir, "preserved"), preservedSuccessorManifestSha256: hash("preserved:gen3"),
      preUpgradeObjectsVerified: 0, postUpgradeAddedObjects: [], postUpgradeObjectsRetainedOnDisk: true,
      queueState: { sqliteFilesChecked: 0, pendingMessages: 0, deadMessages: 0, pendingAlarms: 0 },
      rewoundDatabaseNote: "Restored the generation-2 snapshot.",
    };
    await writeCanonicalPrivate(path("restore-completed"), done);
    const inspectRestored = () => inspectInstalledWeb2RenewalHost(
      gen2Inputs, draft, restored.controller,
    );
    assert.deepEqual(await inspectRestored(), gen2Settled);
    // A community that stored many files after the upgrade has a receipt above 16 MiB.
    await writeCanonicalPrivate(path("restore-completed"), {
      ...done, postUpgradeAddedObjects: Array.from({ length: 48_000 }, (_, i) => ({
        relativePath: `r2:live/${"c".repeat(64)}/broadcast/${"b".repeat(64)}/media/segment-${i}.m4s`,
        blobRelPath: `objects-site/blobs/${"d".repeat(80)}`, size: 1, sha256: "e".repeat(64),
      })),
    });
    assert((await lstat(path("restore-completed"))).size > 16 * 1024 ** 2);
    assert.deepEqual(await inspectRestored(), gen2Settled);
    await writeCanonicalPrivate(path("restore-completed"), {
      ...done, restoredReceiptDigest: canonicalDigest(completedReceipt),
    });
    await assert.rejects(inspectRestored(), { code: "web2_renewal_host_unsettled" });
    await writeCanonicalPrivate(path("restore-completed"), done);
  });
});

for (const scenario of [
  "retired_prior", "committed", "forward", "restore", "split_receipts", "abort_pre_swap",
  "rollback_tail", "rollback_tail_late_activation",
  "restore_late_practice", "rollback_tail_late_practice",
  "restore_backed_up", "restore_retired_prior",
] as const) {
  test(`second hop with both activations, generation 1 to 2 to 3, ${scenario}`, async (t) => {
    const f = await createDisposableInstallationFixture(t, {
      fixtureTransport: FIXTURE_RENDERER_TRANSPORT,
    });
    const first = await setupDualActivePostG4Gen1(f);
    const path = (name: string) => join(f.dirs.plan, `web2-${name}.json`);
    const immutable = [path("original"), f.activationFile, first.ppActivationFile, first.sidecarPath];
    const snapshot = () => Promise.all(immutable.map((file) => readFile(file)));
    const before = await snapshot();
    const sessionCookieFile = join(f.root, "second-hop-cookie");
    await writeFile(sessionCookieFile, f.sessionCookie + "\n", { mode: 0o600 });
    const readback = {
      expectedPostId: f.postId,
      expectedPostAudioRange: "bytes=0-1023",
      expectedPostAudioRangeSha256: hash(f.audioBytes.subarray(0, 1024)),
      sessionCookieFile,
      expectedSessionAuthorId: f.gen1Session.authorId,
      expectedProfileDisplayName: f.gen1Profile.profile.displayName,
      timeoutMs: 30_000,
    };
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    const root = join(f.root, "release3");
    try {
      const common = { lease: control.lease, trust: f.trust, now: Date.now, readback };
      const expectedPurposes = ["full-release", "application-release", "host-admission", "install-plan"];
      const gen2Purposes: string[] = [];
      const gen3Purposes: string[] = [];
      const assertSignedOnce = () => {
        assert.deepEqual(gen2Purposes, expectedPurposes);
        assert.deepEqual(gen3Purposes, expectedPurposes);
      };
      const hop1 = {
        priorPolicy: first.priorPolicy, successorPolicy: first.successorPolicy,
        successorBootstrap: first.gen2Bootstrap, controllerApproval: first.gen2Approval,
      };
      const run = async (hop: typeof hop1, purposes: string[], stop?: Web2UpgradePhase) => {
        const signer = await openFixtureUpgradeSigner(f, { lease: control.lease, ...hop }, purposes);
        try {
          return await executeWeb2StatePreservingUpgrade({
            ...common, ...hop, chain: f.chain, allowHeadlessWithoutServiceBoot: true,
            wizardDirectory: first.wizardDir,
            ...signer.callbacks,
            onPhasePersisted(phase) {
              if (phase === stop) throw new Error("interrupt_" + phase);
            },
          });
        } finally {
          await signer.close();
        }
      };
      const prior = await run(hop1, gen2Purposes);
      assert.equal(prior.generation, 2);
      assert.deepEqual(gen2Purposes, expectedPurposes);
      const record = () => readPrivateJSON<Web2NativeUpgrade>(path("upgrade"));
      const receipt = () => readPrivateJSON<CompletedWeb2UpgradeReceipt>(path("upgrade-completed"));
      const gen2 = await record();
      const gen2Receipt = await receipt();
      const state = await f.docker.readState();
      const oldId = state.containers[0]!.Id;
      const latePractice =
        scenario === "restore_late_practice" || scenario === "rollback_tail_late_practice";
      if (latePractice) {
        // The fixture enrolls both together. Model the local Hop 1 completion
        // with publishing alone, keeping its real gen-1 and gen-2 lifetimes.
        const pin = gen2Receipt.activationPin;
        assert(pin?.successorContainers);
        assert.equal(pin.publishingActivationDigest, first.pubDigest);
        assert.equal(pin.successorContainers[0]?.id, oldId);
        const publishing: Record<string, unknown> = { ...first.gen1PubApplied };
        delete publishing.privatePracticeActivationDigest;
        gen2Receipt.activationPin = {
          publishingActivationDigest: first.pubDigest,
          priorPublishingReceiptSha256: hash(canonical(publishing) + "\n"),
          priorContainers: pin.priorContainers,
          successorContainers: pin.successorContainers,
        };
        await writeCanonicalPrivate(path("upgrade-completed"), gen2Receipt);
        await writeCanonicalPrivate(first.pubAppliedPath, {
          ...publishing, containers: pin.successorContainers,
        });
        const activation = await readFile(first.ppActivationFile);
        const sidecar = await readFile(first.sidecarPath);
        await rm(first.ppActivationFile);
        await rm(first.ppAppliedPath);
        await rm(first.sidecarPath);
        assert.deepEqual(await run(hop1, gen2Purposes), prior);
        assert.deepEqual((await f.docker.readState()).counts, state.counts);
        await writeFile(first.ppActivationFile, activation, { mode: 0o600 });
        await writeFile(first.sidecarPath, sidecar, { mode: 0o600 });
      }
      if (scenario === "committed" || latePractice) {
        await execFileAsync(f.docker.docker, ["container", "stop", "--time", "30", oldId]);
        await execFileAsync(f.docker.docker, ["container", "start", oldId]);
        await waitForUpstreamOrSurfaceStartupCode(f, "gen2-restart");
        const restarted = await f.docker.readState();
        assert.equal(restarted.containers[0]!.Id, oldId);
        assert.notEqual(restarted.containers[0]!.State.StartedAt, state.containers[0]!.State.StartedAt);
        Object.assign(state, restarted);
      }
      let latePin: CompletedWeb2UpgradeReceipt["activationPin"];
      if (latePractice) {
        // Practice is newer and binds publishing. Its arrival does not rewrite
        // the earlier publishing receipt or the completed Hop 1 pin.
        const containers = [{
          key: first.containerKey, id: oldId, startedAt: state.containers[0]!.State.StartedAt,
        }];
        const publishingStart = gen2Receipt.activationPin?.successorContainers?.[0]?.startedAt;
        assert(publishingStart && Date.parse(containers[0]!.startedAt) > Date.parse(publishingStart));
        await writeCanonicalPrivate(first.ppAppliedPath, {
          ...first.gen1PpApplied, publishingActivationDigest: first.pubDigest, containers,
        });
        assert.deepEqual(await receipt(), gen2Receipt);
        assert.deepEqual(await snapshot(), before);
        latePin = {
          publishingActivationDigest: first.pubDigest,
          priorPublishingReceiptSha256: hash(await readFile(first.pubAppliedPath)),
          privatePracticeActivationDigest: first.ppDigest,
          priorPrivatePracticeReceiptSha256: hash(await readFile(first.ppAppliedPath)),
          restartElapsedMs: first.restartElapsedMs,
          priorContainers: containers,
        };
      }
      const image = "sha256:" + hash("image:gen3");
      state.availableImages.push(image);
      await f.docker.writeState(state);
      const bootstrap = await createImmutableReleaseTree(
        root, "3".repeat(40), "4".repeat(40), image,
        await loadMigrationAndSchemaPlan(hash("release-tree:gen3")),
        "gen3", f.trust, f.signingKey, undefined,
        {
          "operator.mjs": "// fixture operator\n",
          "dance-renderer.mjs": "// fixture renderer\n",
          // The first release with the ENS page, on a site with an ENS name. A
          // planned upgrade may not take the page away from such a site again,
          // but the return after a failed switch must always be possible.
          ...(scenario === "committed" ? {
            "listener/inventory.json": "{}\n", "listener/pack-listener.mjs": "// pack\n",
          } : {}),
        },
      );
      const body = structuredClone(first.successorPolicyBody);
      if (scenario === "committed") {
        assert.ok(bootstrap.body.files["listener/pack-listener.mjs"]);
        await assert.rejects(readFile(join(body.graph.releaseRoot, "listener/pack-listener.mjs")), { code: "ENOENT" });
        body.ensMirrorAdmissionSha256 = hash("ens-mirror-admission:gen3");
      }
      body.generation = 3;
      body.bootstrapArtifactDigest = bootstrap.body.artifactDigest;
      body.bootstrapSourceDigest = bootstrap.body.sourceDigest;
      body.graph.releaseRoot = root;
      body.graph.schemaPath = join(root, "workerd.capnp");
      body.graph.migrationPlanFile = join(root, "migration-plan.json");
      body.target.containers = [makeContainerSpec(
        f.installationId, root, image, f.dirs.plan, state.networkId,
        body.graph.stateRoots, f.dirs.runtime, "pirate-web2-gen3", f.upstreamPort,
      )];
      const policies = {
        priorPolicy: first.successorPolicy,
        successorPolicy: signRecord(body, f.trust, f.signingKey),
      };
      const controllerApproval = await f.signControllerApproval(
        3, bootstrap.body.artifactDigest as Hex, bootstrap.body.sourceDigest as Hex,
        web2TargetDigest(body.target, f.ingress, f.dirs.runtime),
      );
      const hop2 = { ...policies, successorBootstrap: bootstrap, controllerApproval };
      const upgrade = (stop?: Web2UpgradePhase) => run(hop2, gen3Purposes, stop);
      const interrupt = (phase: Web2UpgradePhase) =>
        assert.rejects(upgrade(phase), new RegExp("interrupt_" + phase));
      const rollback = () => rollbackStoppedWeb2Upgrade({ ...common, ...policies });
      const status = () => inspectWeb2UpgradeStatus({ ...policies, trust: f.trust });
      const readReceipts = (retainedPath: string) => Promise.all(
        [path("upgrade-completed"), first.pubAppliedPath, first.ppAppliedPath, retainedPath]
          .map((file) => readFile(file)),
      );
      const restorePinPath = join(
        body.target.maintenanceDirectory, "backups", "restore-pin", "web2-restore-current.json",
      );
      const restoreEvidence = () => Promise.all([path("restore-completed"), restorePinPath].map(
        (file) => readFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }),
      ));
      // The upgrade command tries this before it opens a signer or the chain.
      const replayOffline = () => tryRecoverCompletedWeb2Upgrade({
        ...common, ...hop1, allowHeadlessWithoutServiceBoot: true, wizardDirectory: first.wizardDir,
      });
      const checkPrior = async () => {
        await waitForUpstreamOrSurfaceStartupCode(f, "recreated-predecessor");
        assert.deepEqual(await record(), gen2);
        const current = await receipt();
        assert.deepEqual({ ...current, activationPin: gen2Receipt.activationPin }, gen2Receipt);
        const row = (await f.docker.readState()).containers[0]!;
        // Until Stage 3 the stopped predecessor is still there and starts again.
        if (scenario === "restore_backed_up") assert.equal(row.Id, oldId);
        else assert.notEqual(row.Id, oldId);
        assert.equal(row.Name, "/pirate-web2-gen2");
        const instances = [{ key: first.containerKey, id: row.Id, startedAt: row.State.StartedAt }];
        assert.deepEqual(current.activationPin?.successorContainers, instances);
        if (latePin) {
          assert.equal(current.activationPin?.publishingActivationDigest, first.pubDigest);
          assert.equal(current.activationPin?.privatePracticeActivationDigest, first.ppDigest);
          assert.equal(
            current.activationPin?.priorPrivatePracticeReceiptSha256,
            latePin.priorPrivatePracticeReceiptSha256,
          );
          assert.equal(current.activationPin?.restartElapsedMs, first.restartElapsedMs);
          assert.equal(await readFile(first.pubAppliedPath, "utf8"), canonical({
            ...first.gen1PubApplied, privatePracticeActivationDigest: first.ppDigest, containers: instances,
          }) + "\n");
          assert.equal(await readFile(first.ppAppliedPath, "utf8"), canonical({
            ...first.gen1PpApplied, publishingActivationDigest: first.pubDigest, containers: instances,
          }) + "\n");
        }
        for (const file of [first.pubAppliedPath, first.ppAppliedPath]) {
          assert.deepEqual((await readPrivateJSON<{ containers: unknown }>(file)).containers, instances);
        }
        assert.deepEqual(await snapshot(), before);
        // Repeating the finished 1 to 2 upgrade changes nothing. After a restore its
        // receipt and pin describe the running generation, so they stay as they are.
        const evidence = await restoreEvidence();
        const [restoreReceipt, restorePin] = evidence;
        const rolledBack = scenario === "retired_prior" || scenario === "committed" ||
          scenario.startsWith("rollback_tail");
        assert.equal(restoreReceipt === null, rolledBack);
        assert.equal(restorePin === null, rolledBack);
        const { counts } = await f.docker.readState();
        const unchanged = async () => {
          assert.deepEqual(await restoreEvidence(), evidence);
          assert.deepEqual(await receipt(), current);
          assert.deepEqual((await f.docker.readState()).counts, counts);
        };
        assert.deepEqual(await replayOffline(), { recovered: true, outcome: prior });
        await unchanged();
        assert.deepEqual(await run(hop1, gen2Purposes), prior);
        await unchanged();
        if (scenario === "restore") {
          assert(restoreReceipt && restorePin);
          const done = JSON.parse(restoreReceipt.toString("utf8")) as Web2RestoreCompletedReceipt;
          const pin = JSON.parse(restorePin.toString("utf8")) as Record<string, unknown>;
          assert.equal(done.restoredGeneration, 2);
          assert.equal(done.restoredReceiptDigest, canonicalDigest(current));
          const refused = async () => {
            const presented = await restoreEvidence();
            await assert.rejects(replayOffline(), { code: "web2_restore_completed_conflict" });
            await assert.rejects(run(hop1, gen2Purposes), { code: "web2_restore_completed_conflict" });
            assert.deepEqual(await restoreEvidence(), presented);
            await writeFile(path("restore-completed"), restoreReceipt);
            await writeFile(restorePinPath, restorePin);
            await unchanged();
          };
          // Each changed receipt gets a pin that names it, so only its content can refuse it.
          for (const changed of [
            { schema: "pirate.web2-pre-migration-restore-completed/2" },
            { installationId: "another-installation" },
            { durableScope: "another-scope" },
            { originalDigest: hash("another original") },
            { restoredGeneration: 1 },
            { restoredGeneration: 3 },
            { priorPolicyDigest: hash("another generation 2 policy") },
            { restoredReceiptDigest: hash("another generation 2 receipt") },
          ]) {
            await writeCanonicalPrivate(path("restore-completed"), { ...done, ...changed });
            await writeCanonicalPrivate(restorePinPath, {
              ...pin, receiptSha256: hash(await readFile(path("restore-completed"))),
            });
            await refused();
          }
          for (const changed of [
            { state: "cleared" },
            { restoreId: "another-restore" },
            { receiptSha256: hash("another restore receipt") },
          ]) {
            await writeCanonicalPrivate(restorePinPath, { ...pin, ...changed });
            await refused();
          }
          // An earlier release wrote the receipt without a pin. The repeat adds none.
          await rm(restorePinPath);
          assert.deepEqual(await replayOffline(), { recovered: true, outcome: prior });
          assert.deepEqual(await restoreEvidence(), [restoreReceipt, null]);
          await writeFile(restorePinPath, restorePin, { mode: 0o600 });
          await unchanged();
        }
        assert.equal((await status()).state, "idle");
        await interrupt("prepared");
        // Another upgrade is open now, so its journal decides and the repeat is refused.
        await assert.rejects(replayOffline(), { code: "web2_upgrade_journal_conflict" });
        assert.deepEqual(await restoreEvidence(), evidence);
        await rollback();
        assert.deepEqual(await restoreEvidence(), evidence);
        assertSignedOnce();
      };

      assert.equal((await status()).state, "idle");
      if (
        scenario === "rollback_tail" || scenario === "rollback_tail_late_activation" ||
        scenario === "rollback_tail_late_practice"
      ) {
        const completedPath = path("upgrade-completed");
        const journalPath = path("upgrade-journal");
        const predecessor = { ...gen2Receipt };
        assert(predecessor.activationPin);
        if (scenario === "rollback_tail_late_activation") {
          // Model Hop 1 completing before activation. Keep the real gen-2 applied
          // pair so Hop 2 captures its own pin before retiring the predecessor.
          delete predecessor.activationPin;
          await writeCanonicalPrivate(completedPath, predecessor);
        }
        await interrupt("committed");
        assertSignedOnce();
        const committed = await readPrivateJSON<
          import("../deploy/linux/web2-state-preserving-upgrade.ts").Web2UpgradeJournal
        >(journalPath);
        assert.equal(committed.phase, "committed");
        assert(committed.predecessorDigest && committed.activationPin);
        assert.equal(committed.activationPin.priorContainers[0]?.id, oldId);
        assert.equal(committed.activationPin.successorContainers, undefined);
        const retainedPath = path("upgrade-predecessor-" + committed.predecessorDigest);
        const retained = await readPrivateJSON<{
          receipt: CompletedWeb2UpgradeReceipt;
          activationPin: typeof committed.activationPin;
        }>(retainedPath);
        assert.equal(canonicalDigest(retained), committed.predecessorDigest);
        assert.deepEqual(retained.receipt, predecessor);
        assert.deepEqual(retained.activationPin, committed.activationPin);
        if (latePin) assert.deepEqual(committed.activationPin, latePin);

        await rollback();
        const recreated = await f.docker.readState();
        assert.equal(recreated.containers.length, 1);
        const row = recreated.containers[0]!;
        assert.equal(row.State.Running, true);
        assert.notEqual(row.Id, oldId);
        const instances = [{ key: first.containerKey, id: row.Id, startedAt: row.State.StartedAt }];
        assert.deepEqual(await record(), gen2);
        const recovered = await receipt();
        if (latePin) {
          assert.equal(recovered.activationPin?.privatePracticeActivationDigest, first.ppDigest);
          assert.deepEqual(recovered.activationPin?.successorContainers, instances);
        } else {
          assert.deepEqual(recovered, {
            ...predecessor,
            activationPin: {
              ...(predecessor.activationPin ?? committed.activationPin),
              successorContainers: instances,
            },
          });
        }
        for (const file of [first.pubAppliedPath, first.ppAppliedPath]) {
          assert.deepEqual((await readPrivateJSON<{ containers: unknown }>(file)).containers, instances);
        }
        const updated = await readReceipts(retainedPath);

        // Replay a crash just before the last unlink. All other staging files
        // are gone and the real rollback has already written all three receipts.
        await writeCanonicalPrivate(journalPath, {
          ...committed,
          phase: "rolling_back",
          rollbackFromPhase: committed.phase,
          rollbackEffectsApplied: true,
          rollbackContainers: instances,
        });
        const interrupted = await status();
        assert.equal(interrupted.state, "rolling_back");
        assert.equal(interrupted.rollbackFromPhase, "committed");
        assert.equal(interrupted.rollbackEffectsApplied, true);
        assert.equal(interrupted.forwardOnlyBoundaryCrossed, false);
        await rollback();
        await assert.rejects(readFile(journalPath), { code: "ENOENT" });
        const retried = await f.docker.readState();
        assert.deepEqual(retried.counts, recreated.counts);
        assert.deepEqual(retried.containers, recreated.containers);
        assert.deepEqual(await readReceipts(retainedPath), updated);
        await checkPrior();
        return;
      }

      if (scenario === "retired_prior" || scenario === "committed") {
        if (scenario === "retired_prior") {
          await interrupt("prepared");
          const journalPath = path("upgrade-journal");
          const prepared = await readPrivateJSON<
            import("../deploy/linux/web2-state-preserving-upgrade.ts").Web2UpgradeJournal
          >(journalPath);
          assert.equal(prepared.phase, "prepared");
          await assert.rejects(readFile(path("upgrade-prior-launch")), { code: "ENOENT" });
          await writeCanonicalPrivate(journalPath, {
            ...prepared,
            phase: "rolling_back",
            rollbackFromPhase: "prepared",
            rollbackEffectsApplied: false,
          });
        }
        await interrupt(scenario);
        assertSignedOnce();
        assert.equal((await status()).forwardOnlyBoundaryCrossed, false);
        await rollback();
        await checkPrior();
        return;
      }

      if (scenario === "restore_backed_up" || scenario === "restore_retired_prior") {
        // Before Stage 4 web2-upgrade.json is still the predecessor's own, so the
        // restore has no failed upgrade to name. Failures covered: it stops after the
        // database swap and no repeat can finish it; it names the predecessor's
        // upgrade as the failed one; or it finishes without proof of that phase.
        const phase = scenario === "restore_backed_up" ? "backed_up" : "retired_prior";
        await interrupt(phase);
        assertSignedOnce();
        const upgradeJournal = await readPrivateJSON<
          import("../deploy/linux/web2-state-preserving-upgrade.ts").Web2UpgradeJournal
        >(path("upgrade-journal"));
        assert.equal(upgradeJournal.phase, phase);
        assert.deepEqual(await record(), gen2);
        const restore = (stop?: Web2RestorePhase) => restoreWeb2PreMigrationBackup({
          ...common, ...policies,
          onRestorePhasePersisted(at) {
            if (at === stop) throw new Error("restore_" + at);
          },
        });
        await assert.rejects(restore("verifying_predecessor"), /restore_verifying_predecessor/);

        // A preserved journal that does not prove the early phase is refused, even
        // when every digest above it matches. No receipt is published.
        const restorePath = path("restore-journal");
        const interrupted = await readPrivateJSON<Web2RestoreJournal>(restorePath);
        assert.equal(interrupted.successorNeverOpened, undefined);
        const preservedDir = interrupted.preservedSuccessorDir;
        const manifestSha256 = interrupted.preservedSuccessorManifestSha256;
        assert(preservedDir && manifestSha256);
        const manifestPath = join(preservedDir, "web2-preserved-successor.json");
        const snapshotPath = join(preservedDir, "control-files", "web2-upgrade-journal.json");
        const manifestBytes = await readFile(manifestPath);
        const snapshotBytes = await readFile(snapshotPath);
        assert.equal(hash(manifestBytes), manifestSha256);
        const pinManifest = async (sha256: string) => writeCanonicalPrivate(restorePath, {
          ...await readPrivateJSON<Web2RestoreJournal>(restorePath),
          preservedSuccessorManifestSha256: sha256,
        });
        for (const changed of [
          { ...upgradeJournal, phase: "committed" },
          { ...upgradeJournal, upgradeDigest: hash("another upgrade") },
          null,
        ]) {
          const manifest = JSON.parse(manifestBytes.toString("utf8"));
          const isJournal = (row: { label: string }) => row.label === "web2-upgrade-journal";
          if (changed) {
            const bytes = Buffer.from(JSON.stringify(changed) + "\n");
            Object.assign(manifest.controlFiles.find(isJournal), { size: bytes.byteLength, sha256: hash(bytes) });
            await writeFile(snapshotPath, bytes);
          } else {
            manifest.controlFiles = manifest.controlFiles.filter((row: { label: string }) => !isJournal(row));
          }
          const bytes = Buffer.from(JSON.stringify(manifest) + "\n");
          await writeFile(manifestPath, bytes);
          await pinManifest(hash(bytes));
          await assert.rejects(restore(), /web2_restore_completed_conflict/);
          await assert.rejects(readFile(path("restore-completed")), { code: "ENOENT" });
          await writeFile(snapshotPath, snapshotBytes);
        }
        await writeFile(manifestPath, manifestBytes);
        await pinManifest(manifestSha256);

        // Cut after publication, then rewind to the gap between receipt and pin.
        await assert.rejects(restore("completed"), /restore_completed/);
        const published = await readFile(path("restore-completed"));
        const done = JSON.parse(published.toString("utf8")) as Web2RestoreCompletedReceipt;
        assert.equal(done.upgradeDigest, upgradeJournal.upgradeDigest);
        assert.equal(done.targetGeneration, 3);
        assert.equal(Object.hasOwn(done, "failedUpgrade"), false);
        assert.equal(Object.hasOwn(done, "successorNeverOpened"), false);
        const pinPath = join(
          body.target.maintenanceDirectory, "backups", "restore-pin", "web2-restore-current.json",
        );
        const pin = await readFile(pinPath);
        await rm(pinPath);
        assert.equal((await restore()).restoredGeneration, 2);
        assert.deepEqual(await readFile(path("restore-completed")), published);
        assert.deepEqual(await readFile(pinPath), pin);
        for (const name of ["upgrade-journal", "restore-journal"]) {
          await assert.rejects(readFile(path(name)), { code: "ENOENT" });
        }
        assert.equal((await restore()).idempotentReplay, true);
        await checkPrior();
        return;
      }

      await interrupt("committed");
      assertSignedOnce();
      const journal = await readPrivateJSON<
        import("../deploy/linux/web2-state-preserving-upgrade.ts").Web2UpgradeJournal
      >(path("upgrade-journal"));
      const pending = await status();
      assert.equal(pending.completedOutcome, null);
      assert.equal(pending.forwardOnlyBoundaryCrossed, false);
      assert(journal.backupManifestPath && journal.backupManifestSha256);
      assert.notEqual(journal.backupManifestPath, prior.backupManifestPath);
      assert.equal(pending.backupManifestPath, journal.backupManifestPath);
      assert.equal(pending.backupManifestSha256, journal.backupManifestSha256);
      const archiveBytes = await readFile(journal.backupManifestPath);
      assert.equal(hash(archiveBytes), journal.backupManifestSha256);
      const archive = JSON.parse(archiveBytes.toString("utf8"));
      assert.equal(archive.previousGeneration, 2);
      assert.equal(archive.targetGeneration, 3);
      assert.equal(archive.upgradeDigest, journal.upgradeDigest);
      assert.deepEqual(archive.predecessor.upgrade, gen2);
      assert.deepEqual(archive.predecessor.receipt, gen2Receipt);
      if (latePin) {
        assert.deepEqual(journal.activationPin, latePin);
        assert.deepEqual(archive.predecessor.activationPin, latePin);
      }
      assert.equal((await record()).previousUpgradeDigest, prior.upgradeDigest);
      assert.equal((await record()).previousPlanDigest, nativeDigest(gen2.record.body));

      // An altered prior receipt must block retry before creating generation 3.
      const counts = (await f.docker.readState()).counts;
      const retained = path("upgrade-predecessor-" + canonicalDigest(archive.predecessor));
      const retainedBytes = await readFile(retained);
      await writeCanonicalPrivate(retained, { ...archive.predecessor, upgrade: await record() });
      await assert.rejects(upgrade(), /web2_upgrade_prior_record_changed/);
      await assert.rejects(rollback(), /web2_upgrade_prior_record_changed/);
      assert.deepEqual((await f.docker.readState()).counts, counts);
      await writeFile(retained, retainedBytes);
      await writeCanonicalPrivate(path("upgrade-completed"), {
        ...gen2Receipt, successorPolicyDigest: "0".repeat(64),
      });
      await assert.rejects(upgrade(), /web2_upgrade_.*(mismatch|conflict|changed)/);
      assert.deepEqual((await f.docker.readState()).counts, counts);
      await writeCanonicalPrivate(path("upgrade-completed"), gen2Receipt);
      await interrupt("starting");
      await assert.rejects(rollback(), /web2_upgrade_rollback_past_start_boundary/);
      assert.equal((await status()).forwardOnlyBoundaryCrossed, true);
      const lost = await f.docker.readState();
      lost.injectLostReply = "start";
      await f.docker.writeState(lost);
      await assert.rejects(upgrade());
      await waitForUpstreamOrSurfaceStartupCode(f, "lost-gen3-start");
      assert.equal((await f.docker.readState()).injectLostReply, null);
      assert.equal((await receipt()).generation, 2);
      await assert.rejects(rollback(), /web2_upgrade_rollback_past_start_boundary/);
      assertSignedOnce();

      const restore = (stop?: Web2RestorePhase) => restoreWeb2PreMigrationBackup({
        ...common, ...policies, backupManifestPath: journal.backupManifestPath,
        expectedBackupManifestSha256: journal.backupManifestSha256,
        onRestorePhasePersisted(phase) {
          if (phase === stop) throw new Error("restore_" + phase);
        },
      });
      if (scenario === "split_receipts") {
        const practice = await readFile(first.ppAppliedPath);
        // Stop before cleanup, then rewind to the gap between the two applied writes.
        await interrupt("completed");
        const pinned = await readPrivateJSON<typeof journal>(path("upgrade-journal"));
        const row = (await f.docker.readState()).containers[0]!;
        assert.equal(row.Name, "/pirate-web2-gen3");
        const instances = [{ key: first.containerKey, id: row.Id, startedAt: row.State.StartedAt }];
        assert.deepEqual(pinned.activationPin?.successorContainers, instances);
        const publishing = await readPrivateJSON<{ containers: unknown }>(first.pubAppliedPath);
        assert.deepEqual(publishing.containers, instances);
        assert.equal(hash(practice), pinned.activationPin?.priorPrivatePracticeReceiptSha256);
        await writeCanonicalPrivate(path("upgrade-journal"), { ...pinned, phase: "starting" });
        await writeCanonicalPrivate(path("upgrade-completed"), gen2Receipt);
        await writeFile(first.ppAppliedPath, practice);

        // A mixed pair is valid only for the two exact, independently pinned lifetimes.
        await writeFile(first.ppAppliedPath, Buffer.concat([practice, Buffer.from(" ")]));
        await assert.rejects(restore(), /web2_upgrade_activation_receipt_unsettled/);
        await writeFile(first.ppAppliedPath, practice);
        const restored = await restoreWeb2PreMigrationBackup({ ...common, ...policies });
        assert.equal(restored.restoredGeneration, 2);
        assert.equal(restored.backupManifestSha256, journal.backupManifestSha256);
        await checkPrior();
        return;
      }

      if (scenario === "restore" || scenario === "restore_late_practice") {
        await assert.rejects(restoreWeb2PreMigrationBackup({
          ...common, ...policies, backupManifestPath: prior.backupManifestPath,
          expectedBackupManifestSha256: prior.backupManifestSha256,
        }), /web2_restore_backup_binding_mismatch/);
        await assert.rejects(restore("starting_predecessor"), /restore_starting_predecessor/);
        if (latePin) {
          const interrupted = await readPrivateJSON<Web2RestoreJournal>(path("restore-journal"));
          assert.equal(interrupted.phase, "starting_predecessor");
          assert.deepEqual(interrupted.recoveryPin, latePin);
          assert.deepEqual(await receipt(), gen2Receipt);
        }
        assert.deepEqual(await record(), gen2);
        assert.equal((await status()).backupManifestPath, journal.backupManifestPath);
        assert.equal((await restore()).restoredGeneration, 2);
        const restored = await f.docker.readState();
        const updated = await readReceipts(retained);
        assert.equal((await restore()).idempotentReplay, true);
        const replayed = await f.docker.readState();
        assert.deepEqual(replayed.counts, restored.counts);
        assert.deepEqual(replayed.containers, restored.containers);
        assert.deepEqual(await readReceipts(retained), updated);
        const completed = await receipt();
        await writeCanonicalPrivate(path("upgrade-completed"), {
          ...completed, targetDigest: hash("unrelated restored target"),
        });
        await assert.rejects(restore(), /web2_restore_completed_conflict/);
        await writeCanonicalPrivate(path("upgrade-completed"), completed);
        await checkPrior();
        return;
      }

      if (scenario === "abort_pre_swap") {
        const abort = () => abortPreSwapWeb2Restore({ ...common, ...policies });
        const restorePath = path("restore-journal");
        const guard = join(body.target.maintenanceDirectory, "maintenance-guard.json");
        const controls = [
          path("launch"), body.currentAdmissionFile, path("upgrade"), path("upgrade-journal"),
          path("upgrade-completed"), retained, first.pubAppliedPath, first.ppAppliedPath,
        ];
        const readControls = () => Promise.all(controls.map((file) => readFile(file)));
        const successor = await readControls();
        const running = (await f.docker.readState()).containers[0]!;
        assert.equal(running.Name, "/pirate-web2-gen3");
        assert.equal(running.State.Running, true);

        // The phase is persisted after preservation and before the first database move.
        await assert.rejects(restore("swapping_database"), /restore_swapping_database/);
        const original = await readFile(restorePath);
        const interrupted = await readPrivateJSON<Web2RestoreJournal>(restorePath);
        assert.equal(interrupted.phase, "swapping_database");
        assert.equal(interrupted.predecessorDigest, canonicalDigest(archive.predecessor));
        assert.equal(interrupted.boundSuccessorIds?.[first.containerKey], running.Id);
        const stopped = await f.docker.readState();
        assert.equal(stopped.containers[0]!.Id, running.Id);
        assert.equal(stopped.containers[0]!.State.Running, false);
        const fence = await readFile(guard);
        const database = join(body.graph.stateRoots.database!, archive.applicationDatabaseRelPath);
        const databaseHash = hash(await readFile(database));

        // Supply a genuine path and matching hash from the unrelated 1 -> 2 operation.
        assert(prior.backupManifestPath && prior.backupManifestSha256);
        await writeCanonicalPrivate(restorePath, {
          ...interrupted,
          backupManifestPath: prior.backupManifestPath,
          backupManifestSha256: prior.backupManifestSha256,
        });
        const unrelated = await readFile(restorePath);
        await assert.rejects(abort(), /web2_restore_successor_policy_mismatch/);
        assert.deepEqual(await f.docker.readState(), stopped);
        assert.deepEqual(await readFile(restorePath), unrelated);
        assert.deepEqual(await readFile(guard), fence);
        assert.equal(hash(await readFile(database)), databaseHash);
        assert.deepEqual(await readControls(), successor);

        await writeCanonicalPrivate(restorePath, {
          ...interrupted, predecessorDigest: hash("other predecessor"),
        });
        await assert.rejects(status(), /web2_restore_journal_conflict/);
        await assert.rejects(abort(), /web2_restore_(journal_conflict|backup_binding_mismatch)/);
        assert.deepEqual(await f.docker.readState(), stopped);
        assert.deepEqual(await readFile(guard), fence);
        assert.equal(hash(await readFile(database)), databaseHash);
        assert.deepEqual(await readControls(), successor);

        await writeFile(restorePath, original);
        const aborted = await abort();
        assert.equal(aborted.aborted, true);
        assert.equal(aborted.restoreId, interrupted.restoreId);
        assert.equal(aborted.fromPhase, "swapping_database");
        assert.equal(aborted.restartedGeneration, 3);
        assert.deepEqual(aborted.queueState, interrupted.queueState);
        assert(interrupted.preservedSuccessorDir && interrupted.preservedSuccessorManifestSha256);
        const preserved = join(interrupted.preservedSuccessorDir, "web2-preserved-successor.json");
        assert.equal(hash(await readFile(preserved)), interrupted.preservedSuccessorManifestSha256);
        await waitForUpstreamOrSurfaceStartupCode(f, "aborted-restore-gen3");
        const restarted = (await f.docker.readState()).containers;
        assert.equal(restarted.length, 1);
        assert.equal(restarted[0]!.Id, running.Id);
        assert.equal(restarted[0]!.State.Running, true);
        await assert.rejects(readFile(restorePath), { code: "ENOENT" });
        await assert.rejects(readFile(guard), { code: "ENOENT" });
        assert.deepEqual(await readControls(), successor);
        assert.deepEqual(await snapshot(), before);
        const resumed = await status();
        assert.equal(resumed.state, "in_progress");
        assert.equal(resumed.journalPhase, "starting");
        assert.equal(resumed.activeGeneration, 3);
        assert.equal(resumed.activeUpgradeDigest, journal.upgradeDigest);
        // Continue through normal forward recovery, replay and restore below.
      }

      const result = await upgrade();
      assert.equal(result.generation, 3);
      assert.equal(result.upgradeDigest, journal.upgradeDigest);
      assert.equal((await receipt()).previousGeneration, 2);
      assert.equal((await status()).completedOutcome?.upgradeDigest, result.upgradeDigest);
      assert.deepEqual(await snapshot(), before);
      const row = (await f.docker.readState()).containers[0]!;
      await execFileAsync(f.docker.docker, ["container", "stop", "--time", "30", row.Id]);
      await execFileAsync(f.docker.docker, ["container", "start", row.Id]);
      await waitForUpstreamOrSurfaceStartupCode(f, "gen3-restart");
      assert.deepEqual(await upgrade(), result);
      assertSignedOnce();
      // The completed receipt now belongs to generation 3. Its two applied
      // receipts were already moved forward, unlike the lost-start case.
      assert.equal((await restoreWeb2PreMigrationBackup({
        ...common, ...policies,
      })).restoredGeneration, 2);
      await checkPrior();
    } finally {
      await control.closeControl();
      await restoreWritable(root);
    }
  });
}
