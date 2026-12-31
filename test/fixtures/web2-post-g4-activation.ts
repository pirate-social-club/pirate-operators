// Shared offline dual-active post-G4 (rev-2 publishing + private-practice)
// gen-1 setup helper for state-preserving upgrade tests.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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
import { hash } from "../../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  type SignedRecord,
} from "../../deploy/linux/installed-records.ts";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import { applyWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import type { Web2PrivatePracticePolicySelection } from "../../deploy/linux/web2-private-practice-release.ts";
import { web2ActivationProposal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { validateWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import { web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { danceSourceHash } from "../../packages/dance-chain/v2/wire.ts";
import {
  createDisposableInstallationFixture,
  execFileAsync,
  waitForUpstreamReady,
} from "./web2-upgrade-installation.ts";

export const STUDY_RELEASE_HASH = ("0x" + "5".repeat(64)) as Hex;
export const CONSENT_TEXT =
  "I consent to private Dance review for this community only.";
export const FIXTURE_RENDERER_ORIGIN = "https://dance-renderer.test";
export const FIXTURE_RENDERER_TRANSPORT = {
  schema: "pirate.linux-local-fixture-transport/1" as const,
  peer: "10.255.0.2",
  routes: [
    {
      origin: FIXTURE_RENDERER_ORIGIN,
      upstream: "http://10.255.0.2:18080/fixture/dance-renderer",
    },
  ],
};

export async function writeCanonicalPrivate(path: string, value: unknown) {
  await writeFile(path, canonical(value) + "\n", { mode: 0o600 });
}

export async function waitForUpstreamOrSurfaceStartupCode(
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

/** Configure a disposable gen-1 installation to dual-active rev-2 state:
 * on-chain configurationRevision 2 with learningRecords, signed
 * web2-private-practice-activation.json + confirmed Wizard sidecar, both
 * companion applied receipts (publishing at t1, private-practice at t2 > t1),
 * and an ordinary gen-1 container restart advancing StartedAt past t2. */
export async function setupDualActivePostG4Gen1(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  options: { lowFeeQuote?: boolean; speechDailyUnits?: number; speechGuestDailyUnits?: number } = {},
) {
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
    ...(options.lowFeeQuote
      ? { maxFeePerGas: 30000000n, maxPriorityFeePerGas: 1000000n }
      : {}),
  });
  await f.hosted.mine([activationTx]);
  assert.equal(
    (await f.hosted.client.getTransactionReceipt({ hash: activationTx }))
      .status,
    "success",
  );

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
  // A site on a Handshake name is updated together with its service, and that
  // refuses a renderer's address. It has the host's renderer, here a stand-in.
  const hostRenderer = f.ingress.tls.kind === "hns-primary";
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
      ...(hostRenderer ? {} : { rendererUpstreamUrl: FIXTURE_RENDERER_ORIGIN }),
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
    ...(options.speechDailyUnits === undefined ? {} : { speechDailyUnits: options.speechDailyUnits }),
    ...(options.speechGuestDailyUnits === undefined ? {} : { speechGuestDailyUnits: options.speechGuestDailyUnits }),
  };
  if (f.ingress.tls.kind === "hns-primary") {
    // Such a site is installed with the collector's target in its signed release.
    const launchFile = join(f.dirs.plan, "web2-launch.json"), { gen1FullReleaseBody: body } = f;
    const launch = JSON.parse(await readFile(launchFile, "utf8")) as Web2LaunchConfiguration;
    launch.release = signRecord({ ...body, graph: applyWeb2PolicyFeatures(body.graph, priorPolicyBody, f.gen1OriginalPlanBody.draft) },
      f.trust, f.signingKey);
    await writeFile(launchFile, JSON.stringify(launch, null, 2) + "\n", { mode: 0o600 });
  }
  const priorPolicy = signRecord(priorPolicyBody, f.trust, f.signingKey);
  const successorPolicy = signRecord(successorPolicyBody, f.trust, f.signingKey);
  const gen2Approval = await f.signControllerApproval(
    2,
    gen2BootstrapBody.artifactDigest as Hex,
    gen2BootstrapBody.sourceDigest as Hex,
    f.gen2TargetDigest,
  );

  const containerKey = f.priorPolicy.body.target.containers[0]!.key;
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
  // advances past BOTH applied receipts.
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

  return {
    rev2Config,
    rev2Pin,
    activationTx,
    learningRecords,
    danceVerdicts,
    operatorAccount,
    template,
    gen2BootstrapBody,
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
    planDigest,
    gen1PubApplied,
    gen1PpApplied,
    t1,
    t2,
    gen1PostRestartStartedAt,
    countsBeforeUpgrade,
  };
}
export type DualActivePostG4Gen1 = Awaited<
  ReturnType<typeof setupDualActivePostG4Gen1>
>;
