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

const STUDY_RELEASE_HASH = ("0x" + "5".repeat(64)) as Hex;
const CONSENT_TEXT =
  "I consent to private Dance review for this community only.";
const FIXTURE_RENDERER_ORIGIN = "https://dance-renderer.test";
const FIXTURE_RENDERER_TRANSPORT = {
  schema: "pirate.linux-local-fixture-transport/1" as const,
  peer: "10.255.0.2",
  routes: [
    {
      origin: FIXTURE_RENDERER_ORIGIN,
      upstream: "http://10.255.0.2:18080/fixture/dance-renderer",
    },
  ],
};

async function writeCanonicalPrivate(path: string, value: unknown) {
  await writeFile(path, canonical(value) + "\n", { mode: 0o600 });
}

async function waitForUpstreamOrSurfaceStartupCode(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  stage: string,
) {
  try {
    await waitForUpstreamReady(
      f.upstreamPort,
      f.upstreamCa,
      f.upstreamServerName,
      f.originHost,
    );
  } catch (error) {
    const rawLog = await readFile(f.containerLogFile, "utf8").catch(() => "");
    const safeToken =
      rawLog.match(
        /\b(?:dance_renderer_upstream_url_fixture_only|community_speech_service_required|community_dance_renderer_service_required|web2_private_practice_activation_changed|web2_launch_upgrade_binding_changed|web2_upgrade_initialize_receipt_mismatch|disposable_container_bootstrap_failed:[0-9]{3}|duplicate_application_binding:[A-Z0-9_]+|duplicate_actor_service:[a-z0-9-]+|ERR_ASSERTION)\b/,
      )?.[0] ?? "no_allowlisted_startup_code";
    throw new Error(
      `upstream_not_ready:${stage}:startup=${safeToken}:${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

test("post-G4 state-preserving upgrade preserves populated state and both activations across gen-1 and gen-2 ordinary restarts", async (t) => {
  const f = await createDisposableInstallationFixture(t, {
    fixtureTransport: FIXTURE_RENDERER_TRANSPORT,
  });

  // Advance the local community on-chain to configurationRevision 2 with
  // synthetic activation contract addresses (matching post-G4 rev-2 shape
  // without requiring compiled Solidity artifacts in out/).
  const controller = f.hosted.accounts.controller;
  const operatorKey = ("0x" + "4".padStart(64, "0")) as Hex;
  const operatorAccount = privateKeyToAccount(operatorKey);
  const signerKey = ("0x" + "5".padStart(64, "0")) as Hex;
  const learningRecords = ("0x" + "11".repeat(20)) as Address;
  const danceVerdicts = ("0x" + "22".repeat(20)) as Address;
  const capturePolicy = ("0x" + "33".repeat(20)) as Address;
  await f.hosted.rpc("anvil_setCode", [learningRecords, "0x6001"]);
  const danceDomain = {
    chainId: 6343n,
    verifier: danceVerdicts,
    communityId: f.input.config.communityId,
  };
  const dancePin = {
    directory: f.hosted.directory,
    directoryRuntimeHash: hashText("directory"),
    learningRecords,
    learningRecordsRuntimeHash: hashText("lr-runtime"),
    posts: f.hosted.posts.address,
    postsRuntimeHash: hashText("posts"),
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    deploymentBlock: 10n,
    runtimeCodeHash: hashText("dv-runtime"),
  };
  const danceSource = {
    schema: "pirate.dance-canonical-source/2" as const,
    domain: {
      chainId: "6343",
      verifier: danceVerdicts,
      communityId: f.input.config.communityId,
    },
    pin: {
      ...dancePin,
      deploymentBlock: "10",
    },
    sourceHash: danceSourceHash(danceDomain, dancePin),
    capturePolicy,
    capturePolicyRuntimeHash: hashText("cp-runtime"),
  };
  const rev2Config = validateWeb2Configuration(
    { ...f.input.config, configurationRevision: 2, learningRecords },
    parseWeb2ProfileDocument(f.deployment.directoryProfile),
  ) as CommunityConfig;
  const rev2Bytes = new TextEncoder().encode(canonical(rev2Config));
  const rev2Pin = await preparePin(rev2Bytes, "application/json");
  f.hosted.pins.set(rev2Pin.uri, rev2Bytes);

  const controllerClient = createWalletClient({
    account: controller,
    chain: { ...foundry, id: 6343 },
    transport: http(f.hosted.proxyUrl, { retryCount: 0 }),
  });
  const activationTx = await controllerClient.writeContract({
    address: f.hosted.directory,
    abi: directoryV3Abi,
    functionName: "configureHostedCommunity",
    args: [
      f.input.config.communityId,
      1n,
      {
        controller: rev2Config.controller,
        publisher: rev2Config.publisher,
        operatorPayments: rev2Config.operatorPayments,
        learningRecords,
        sha256Digest: hashJson(rev2Config) as Hex,
        uri: rev2Pin.uri,
      },
      hashText(f.origin) as Hex,
    ],
  });
  await f.hosted.mine();
  assert.equal(
    (await f.hosted.client.getTransactionReceipt({ hash: activationTx }))
      .status,
    "success",
  );

  // Build privatePracticeTemplate (learning + dance with remote renderer URL
  // so no local ffmpeg daemon is required) and pin it on both policies.
  const operatorStateRoot = join(f.dirs.state, "operator");
  const rendererStateRoot = join(f.dirs.state, "dance-renderer");
  const wizardDir = join(f.root, "wizard");
  for (const dir of [operatorStateRoot, rendererStateRoot, wizardDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const karaokeSignerKeyFile = join(f.dirs.secrets, "karaoke-signer.key");
  const karaokeOperatorKeyFile = join(f.dirs.secrets, "karaoke-operator.key");
  const dancePublisherKeyFile = join(f.dirs.secrets, "dance-publisher.key");
  await writeFile(karaokeSignerKeyFile, signerKey, { mode: 0o600 });
  await writeFile(karaokeOperatorKeyFile, operatorKey, { mode: 0o600 });
  await writeFile(dancePublisherKeyFile, signerKey, { mode: 0o600 });

  const nowSec = Math.floor(Date.now() / 1000);
  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningRecords,
      releaseHash: STUDY_RELEASE_HASH,
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: operatorStateRoot,
        address: operatorAccount.address,
        issuerAddress: f.input.config.publisher,
        communityAddress: f.ownerWallet,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x0000000000000000000000000000000000000001",
        rpcUrl: f.hosted.proxyUrl,
        signerKeyFile: karaokeSignerKeyFile,
        operatorKeyFile: karaokeOperatorKeyFile,
        quoteValidFrom: nowSec - 600,
        quoteValidUntil: nowSec + 86_400,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText(CONSENT_TEXT),
          publicityPolicyHash: hashText("post-g4-fixture-publicity"),
          text: CONSENT_TEXT,
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: danceSource,
      rendererService: "dance-renderer",
      rendererStateRoot,
      rendererUpstreamUrl: FIXTURE_RENDERER_ORIGIN,
      publisherKeyFile: dancePublisherKeyFile,
    },
  };

  const gen2ActorModules: Record<string, string> = {
    "operator.mjs": "// fixture operator gen2\n",
    "dance-renderer.mjs": "// fixture dance-renderer gen2\n",
  };
  const gen2BootstrapFiles = { ...f.gen2Bootstrap.body.files };
  await chmod(f.dirs.gen2Release, 0o700);
  try {
    for (const [rel, content] of Object.entries(gen2ActorModules)) {
      const abs = join(f.dirs.gen2Release, rel);
      await writeFile(abs, content, { mode: 0o444 });
      gen2BootstrapFiles[rel] = hash(content);
    }
  } finally {
    await chmod(f.dirs.gen2Release, 0o555);
  }
  const gen2BootstrapBody = {
    ...structuredClone(f.gen2Bootstrap.body),
    files: gen2BootstrapFiles,
    artifactDigest: "0x" + canonicalDigest(gen2BootstrapFiles),
  };
  const gen2Bootstrap = signRecord(gen2BootstrapBody, f.trust, f.signingKey);

  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.priorPolicy.body),
    preassignedCommunityKey: f.input.profile.communityKey,
    privatePracticeTemplate: structuredClone(template),
  };
  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.successorPolicy.body),
    bootstrapArtifactDigest: gen2BootstrapBody.artifactDigest,
    preassignedCommunityKey: f.input.profile.communityKey,
    privatePracticeTemplate: structuredClone(template),
  };
  const priorPolicy = signRecord(priorPolicyBody, f.trust, f.signingKey);
  const successorPolicy = signRecord(successorPolicyBody, f.trust, f.signingKey);
  const gen2Approval = await f.signControllerApproval(
    2,
    gen2BootstrapBody.artifactDigest as Hex,
    gen2BootstrapBody.sourceDigest as Hex,
    f.gen2TargetDigest,
  );

  const containerKey = f.priorPolicy.body.target.containers[0]!.key;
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

  // Write signed private-practice activation, sidecar, and BOTH applied
  // receipts for gen-1 (publishing first at T1, practice second at T2 > T1).
  const { sidecar } = await web2ActivationProposal(
    f.gen1OriginalPlanBody.draft,
    {
      directoryAddress: f.gen1OriginalPlanBody.draft.configuration.directory,
      communityId: f.input.config.communityId,
      learningRecords,
      danceVerdicts,
    },
    nowSec - 60,
  );
  assert.equal(sidecar.configurationSha256, rev2Pin.sha256);
  assert.equal(sidecar.configurationUri, rev2Pin.uri);

  const restartElapsedMs = 345;
  const sidecarPath = join(wizardDir, "web2-activation-sidecar.json");
  const confirmedSidecar = {
    ...sidecar,
    transactionHash: activationTx,
    confirmedOnChain: true,
    live: true,
    restartElapsedMs,
  };
  await writeCanonicalPrivate(sidecarPath, confirmedSidecar);

  const ppBody = web2PrivatePracticeActivationBodyFor({
    plan: f.gen1OriginalPlanBody,
    configurationRevision: 2,
    configurationUri: confirmedSidecar.configurationUri,
    configurationSha256: confirmedSidecar.configurationSha256,
    activationTransactionHash: activationTx,
    danceOwnerContextExpiresAtSeconds: confirmedSidecar.expiresAtSeconds,
    privatePractice: template,
  });
  const ppDigest = canonicalDigest(ppBody);
  const ppActivationFile = join(
    dirname(f.activationFile),
    "web2-private-practice-activation.json",
  );
  await writeCanonicalPrivate(
    ppActivationFile,
    signRecord(ppBody, f.trust, f.signingKey),
  );

  const rawPubActivation = JSON.parse(
    await readFile(f.activationFile, "utf8"),
  ) as SignedRecord<{ schema: string }>;
  const pubDigest = canonicalDigest(rawPubActivation.body);

  const gen1StateInitial = await f.docker.readState();
  const t1 = gen1StateInitial.containers[0]!.State.StartedAt;

  const pubAppliedPath = join(
    f.dirs.plan,
    "web2-publishing-activation-applied.json",
  );
  const ppAppliedPath = join(
    f.dirs.plan,
    "web2-private-practice-activation-applied.json",
  );
  const planDigest = canonicalDigest(f.gen1OriginalPlanBody);
  const gen1PubApplied = {
    schema: "pirate.web2-publishing-activation-applied/1",
    planId: f.gen1OriginalPlanBody.planId,
    planDigest,
    activationDigest: pubDigest,
    containers: [{ key: containerKey, id: f.gen1ContainerId, startedAt: t1 }],
  };
  await writeCanonicalPrivate(pubAppliedPath, gen1PubApplied);

  // Restart gen-1 to apply private-practice activation (real StartedAt t2 > t1).
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    f.gen1ContainerId,
  ]);
  await execFileAsync(f.docker.docker, [
    "container",
    "start",
    f.gen1ContainerId,
  ]);
  await waitForUpstreamOrSurfaceStartupCode(f, "gen1-practice-restart");
  const t2 = (await f.docker.readState()).containers[0]!.State.StartedAt;
  assert(Date.parse(t2) > Date.parse(t1));

  const gen1PpApplied = {
    schema: "pirate.web2-private-practice-activation-applied/1",
    planId: f.gen1OriginalPlanBody.planId,
    planDigest,
    activationDigest: ppDigest,
    configurationRevision: 2,
    activationTransactionHash: activationTx,
    learningRecords: ppBody.learningRecords,
    danceVerdicts: ppBody.danceVerdicts,
    danceOwnerContextExpiresAtSeconds: ppBody.danceOwnerContextExpiresAtSeconds,
    restartElapsedMs,
    publishingActivationDigest: pubDigest,
    containers: [{ key: containerKey, id: f.gen1ContainerId, startedAt: t2 }],
  };
  await writeCanonicalPrivate(ppAppliedPath, gen1PpApplied);

  // Perform a REAL ordinary container restart on gen-1 so State.StartedAt
  // advances past BOTH applied receipts (exact post-G4 e9f390b6 state!).
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    f.gen1ContainerId,
  ]);
  await execFileAsync(f.docker.docker, [
    "container",
    "start",
    f.gen1ContainerId,
  ]);
  await waitForUpstreamOrSurfaceStartupCode(f, "gen1-post-g4-restart");
  const dockerPostGen1Restart = await f.docker.readState();
  const gen1PostRestartStartedAt =
    dockerPostGen1Restart.containers[0]!.State.StartedAt;
  assert.equal(dockerPostGen1Restart.containers[0]!.Id, f.gen1ContainerId);
  assert(Date.parse(gen1PostRestartStartedAt) > Date.parse(t2));
  const countsBeforeUpgrade = structuredClone(dockerPostGen1Restart.counts);

  // Capture exact pre-upgrade immutable files for byte-for-byte evidence.
  const originalBefore = await readFile(
    join(f.dirs.plan, "web2-original.json"),
    "utf8",
  );
  const pubActivationBefore = await readFile(f.activationFile, "utf8");
  const ppActivationBefore = await readFile(ppActivationFile, "utf8");
  const sidecarBefore = await readFile(sidecarPath, "utf8");

  const runUpgrade = async (overrides: {
    priorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  } = {}) => {
    const control = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
    );
    try {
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
        signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
        signApplicationRelease: async (body) =>
          signRecord(body, f.trust, f.signingKey),
        signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
        signProfile: async (body) => signRecord(body, f.trust, f.signingKey),
      });
    } finally {
      await control.closeControl();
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
  const outcome = await runUpgrade();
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
