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
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
  deriveWeb2SuccessorInputs,
  executeWeb2StatePreservingUpgrade,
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
  const outcome = await runUpgrade();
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
});
