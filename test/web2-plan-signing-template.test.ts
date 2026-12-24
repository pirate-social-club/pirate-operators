import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  OWNER_POLICY_HASH,
  OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import {
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  web2PrivatePracticeActivationBodyFor,
} from "../packages/community/web2-private-practice-activation.ts";
import {
  enrollmentDocument,
  parseEnrollment,
  planDocument,
} from "../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../packages/community-setup/linux-web2-profile.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
  type Web2InstallPlanSigningAdmission,
} from "../deploy/linux/managed-key-channel.ts";
import type { CommunityReturn } from "../deploy/linux/community-return-plan.ts";
import { verifyWeb2PlanForSigning } from "../deploy/linux/web2-plan-signing.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
  type CanonicalDanceSourceV2Json,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";

const HEX32 = (byte: string) => (`0x${byte.repeat(64)}`) as Hex;
const ADDR = (hex: string) => (`0x${hex.padStart(40, "0")}`) as Address;

const INSTALLATION_ID = "inst-template-signing-test";
const DURABLE_SCOPE = "a".repeat(64);
const HOST_FINGERPRINT = "b".repeat(64);
const TARGET_DIGEST = "c".repeat(64);
const ORIGIN = "https://community.example.test";
const COMMUNITY_KEY = HEX32("1");
const ENROLLMENT_ID = HEX32("2");
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const DIR_INSTALLATION_ID = HEX32("3");
const LEARNING_CONTRACT = ADDR("1111111111111111111111111111111111111111");
const DANCE_VERIFIER = ADDR("2222222222222222222222222222222222222222");
const DIRECTORY_ADDR = ADDR("3333333333333333333333333333333333333333");
const POSTS_ADDR = ADDR("4444444444444444444444444444444444444444");
const CAPTURE_POLICY_ADDR = ADDR("5555555555555555555555555555555555555555");
const CONTROLLER_ADDR = ADDR("6666666666666666666666666666666666666666");
const PUBLISHER_ADDR = ADDR("7777777777777777777777777777777777777777");
const REGISTRAR_ADDR = ADDR("8888888888888888888888888888888888888888");
const OPERATOR_ADDR = ADDR("9999999999999999999999999999999999999999");
const OWNER_WALLET = ADDR("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const PAYMENT_TOKEN = ADDR("0000000000000000000000000000000000000001");
const REG_TX_HASH = HEX32("4");
const REG_BLOCK_HASH = HEX32("5");
const SAFE_BLOCK_HASH = HEX32("6");
const ACTIVATION_TX_HASH = HEX32("7");
const CONFIG_CID = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const REV2_CONFIG_URI = "ipfs://bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const CONSENT_TEXT = "Private review consent text for template verification tests.";

function makeEd25519Keypair(keyId = "test-issuer-key") {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pkcs8 = pair.privateKey.export({ type: "pkcs8", format: "der" });
  const trust: TrustAnchor = { keyId, spki };
  return { trust, pkcs8 };
}

async function writePrivateJson(path: string, value: unknown) {
  await writeFile(path, canonical(value) + "\n", { mode: 0o600 });
}

interface Fixture {
  root: string;
  admissionDir: string;
  planDir: string;
  secretsDir: string;
  stateDir: string;
  handoffDir: string;
  trust: TrustAnchor;
  pkcs8: Buffer;
  otherTrust: TrustAnchor;
  otherPkcs8: Buffer;
  draft: LinuxWeb2Draft;
  draftUnregistered: LinuxWeb2Draft;
  regAuthority: Web2InstallPlan["registrationAuthority"];
  template: Web2PrivatePracticePolicySelection;
  baseFullRelease: FullRelease;
  staticFullRelease: FullRelease;
  policyBody: Record<string, unknown>;
  signedPolicy: SignedRecord<Record<string, unknown>>;
  policyFile: string;
  boundRuntimeFile: string;
  stagedAdmissionFile: string;
  liveAdmissionFile: string;
  originalPlanFile: string;
  activationFile: string;
  originalPlan: Web2InstallPlan;
  rev2Plan: Web2InstallPlan;
  rev1Plan: Web2InstallPlan;
  rev1AuthPlan: Record<string, unknown>;
  planAdmission: Web2InstallPlanSigningAdmission;
  configRev2: LinuxWeb2Draft["configuration"];
  activationBody: ReturnType<typeof web2PrivatePracticeActivationBodyFor>;
}

async function createFixture(t: TestContext): Promise<Fixture & { cleanup: Array<() => Promise<void> | void> }> {
  const root = await mkdtemp(join(tmpdir(), "w2ps-"));
  const cleanup: Array<() => Promise<void> | void> = [
    () => rm(root, { recursive: true, force: true }),
  ];
  t.after(async () => {
    for (const fn of [...cleanup].reverse()) {
      await fn();
    }
  });
  const admissionDir = join(root, "admission");
  const planDir = join(root, "plan");
  const secretsDir = join(root, "secrets");
  const stateDir = join(root, "state");
  const handoffDir = join(root, "handoff");
  const releaseRoot = join(root, "release");
  const operatorStateRoot = join(stateDir, "operator");
  const rendererStateRoot = join(stateDir, "dance-renderer");
  for (const dir of [
    admissionDir,
    planDir,
    secretsDir,
    stateDir,
    handoffDir,
    releaseRoot,
    operatorStateRoot,
    rendererStateRoot,
    join(stateDir, "database"),
    join(stateDir, "objects"),
    join(stateDir, "jobs"),
    join(stateDir, "scheduler"),
    join(stateDir, "readiness"),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const { trust, pkcs8 } = makeEd25519Keypair("host-issuer-v1");
  const { trust: otherTrust, pkcs8: otherPkcs8 } = makeEd25519Keypair("attacker-key");
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();

  const karaokeSignerKeyFile = join(secretsDir, "karaoke-signer.key");
  const karaokeOperatorKeyFile = join(secretsDir, "karaoke-operator.key");
  const dancePublisherKeyFile = join(secretsDir, "dance-publisher.key");
  await writeFile(karaokeSignerKeyFile, "0x" + "12".repeat(32), { mode: 0o600 });
  await writeFile(karaokeOperatorKeyFile, "0x" + "34".repeat(32), { mode: 0o600 });
  await writeFile(dancePublisherKeyFile, "0x" + "56".repeat(32), { mode: 0o600 });

  const regAuthority: Web2InstallPlan["registrationAuthority"] = {
    registrar: REGISTRAR_ADDR,
    registrarRevision: "1",
    maxSafeBlockAgeSeconds: "600",
  };

  const configRev1: LinuxWeb2Draft["configuration"] = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: DIRECTORY_ADDR,
    postsContract: POSTS_ADDR,
    communityKey: COMMUNITY_KEY,
    communityId: COMMUNITY_ID,
    installationId: DIR_INSTALLATION_ID,
    configurationRevision: 1,
    controller: CONTROLLER_ADDR,
    publisher: PUBLISHER_ADDR,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: {
      label: "Template Verification Community",
      origin: ORIGIN,
    },
    feed: {
      endpoint: `${ORIGIN}/api/feed`,
      signingKeyId: "feed-v1",
    },
    policies: {
      admission: {
        version: OWNER_POLICY_VERSION,
        sha256: OWNER_POLICY_HASH,
      },
      moderationSigner: OWNER_WALLET,
    },
    publisherRevocations: [],
  };

  const profile = {
    schema: "pirate.web2-directory/3" as const,
    chainId: 6343 as const,
    directory: DIRECTORY_ADDR,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: "100",
    communityKey: COMMUNITY_KEY,
    communityId: COMMUNITY_ID,
    installationId: DIR_INSTALLATION_ID,
  };

  const planId = "web2-" + ENROLLMENT_ID.slice(2);
  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    planId: ENROLLMENT_ID.slice(2),
    origin: ORIGIN,
    name: "Template Verification Community",
    postingPeriod: "86400",
    rpcUrl: "http://127.0.0.1:8545",
    ipfsGateways: ["http://127.0.0.1:8080"],
    managedOrigin: "https://managed.example.test",
    directoryProfile: profile,
    posts: {
      address: POSTS_ADDR,
      runtimeCodeHash: HEX32("b"),
      deploymentBlock: "100",
    },
    freshness: {
      maxSafeBlockAgeSeconds: "600",
    },
  };

  const rawDraft: LinuxWeb2Draft = {
    schema: "pirate.linux-web2-draft/1",
    name: "Template Verification Community",
    origin: ORIGIN,
    deployment,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: ENROLLMENT_ID,
      communityId: COMMUNITY_ID,
      installationId: DIR_INSTALLATION_ID,
      profile,
      configurationUri: CONFIG_CID,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: REG_TX_HASH,
          receipt: {
            transactionHash: REG_TX_HASH,
            blockNumber: "105",
            blockHash: REG_BLOCK_HASH,
          },
        },
      ],
    },
    configuration: configRev1,
  };
  const draft = linuxWeb2DraftFrom(rawDraft);

  const expectedReg = prepareWeb2Registration(
    parseWeb2ProfileDocument(draft.enrollment.profile),
    configRev1,
    draft.enrollment.configurationUri,
    REGISTRAR_ADDR,
    1n,
  );
  const enrollmentAuthDoc = enrollmentDocument(
    parseEnrollment({
      schema: "pirate.hosted-enrollment/1",
      id: ENROLLMENT_ID,
      inviteId: null,
      allowanceId: null,
      expiresAt: nowSec + 3600,
      policyHash: HEX32("d"),
      noticeSha256: HEX32("c"),
      plan: planDocument(expectedReg),
    }),
  );
  const draftUnregistered = linuxWeb2DraftFrom({
    ...rawDraft,
    enrollment: {
      ...rawDraft.enrollment,
      operations: [],
    },
    authorization: {
      enrollment: enrollmentAuthDoc,
      controllerSignature: ("0x" + "aa".repeat(65)) as Hex,
    },
  });

  const danceDomain = {
    chainId: 6343n,
    verifier: DANCE_VERIFIER,
    communityId: COMMUNITY_ID,
  };
  const dancePin = {
    directory: DIRECTORY_ADDR,
    directoryRuntimeHash: directoryV3Build.runtimeCodeHash,
    learningRecords: LEARNING_CONTRACT,
    learningRecordsRuntimeHash: HEX32("d"),
    posts: POSTS_ADDR,
    postsRuntimeHash: HEX32("b"),
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    deploymentBlock: 100n,
    runtimeCodeHash: HEX32("f"),
  };
  const danceSource: CanonicalDanceSourceV2Json = {
    schema: "pirate.dance-canonical-source/2",
    domain: {
      chainId: "6343",
      verifier: DANCE_VERIFIER,
      communityId: COMMUNITY_ID,
    },
    pin: {
      ...dancePin,
      deploymentBlock: "100",
    },
    sourceHash: danceSourceHash(danceDomain, dancePin),
    capturePolicy: CAPTURE_POLICY_ADDR,
    capturePolicyRuntimeHash: HEX32("8"),
  };

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: LEARNING_CONTRACT,
      releaseHash: HEX32("7"),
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
        address: OPERATOR_ADDR,
        issuerAddress: PUBLISHER_ADDR,
        communityAddress: OWNER_WALLET,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: PAYMENT_TOKEN,
        rpcUrl: "http://127.0.0.1:8545",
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
          publicityPolicyHash: hashText("template-test-publicity"),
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
      publisherKeyFile: dancePublisherKeyFile,
    },
  };

  const releaseFiles: Record<string, string> = {
    "toolchain/node": "1".repeat(64),
    "operator.mjs": "2".repeat(64),
    "dance-renderer.mjs": "3".repeat(64),
  };
  const sourceHashes: Record<string, string> = {
    "services/community-application.ts": "4".repeat(64),
  };
  const artifactDigest = "0x" + canonicalDigest(releaseFiles);
  const sourceDigest = "0x" + canonicalDigest(sourceHashes);

  const baseGraph: FullRelease["graph"] = {
    installationId: INSTALLATION_ID,
    durableScope: DURABLE_SCOPE,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots: {
      database: join(stateDir, "database"),
      objects: join(stateDir, "objects"),
      jobs: join(stateDir, "jobs"),
      scheduler: join(stateDir, "scheduler"),
      readiness: join(stateDir, "readiness"),
      configuration: planDir,
    },
    socket: join(root, "workerd.sock"),
    applicationBindings: [
      { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: draft.deployment.planId },
    ],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: DURABLE_SCOPE },
    maintenanceConfiguration: { scope: DURABLE_SCOPE },
    directoryRuntimeBinding: JSON.stringify(draft.deployment),
    allowedOrigins: [ORIGIN, "https://renderer.example.test", "http://127.0.0.1:8545"],
    secretBindings: [],
    listenAddress: "127.0.0.1:0",
    tls: {
      keyFile: join(secretsDir, "tls.key"),
      certificateFile: join(secretsDir, "tls.crt"),
    },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(root, "probe-plan.json"),
    readbackKeyFile: join(secretsDir, "readback.key"),
  };

  const baseFullRelease: FullRelease = {
    schema: "pirate.complete-linux-web2-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: "1".repeat(64),
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files: releaseFiles,
    sourceHashes,
    requiredRoles: [...baseGraph.requiredRoles],
    graph: baseGraph,
    artifactDigest,
    sourceDigest,
    imageId: "sha256:" + "d".repeat(64),
  };

  const producedStatic = buildWeb2PrivatePracticeFromPolicy(
    draft.deployment,
    DURABLE_SCOPE,
    template,
  );
  const staticMerged = applyWeb2PrivatePracticeToGraph(baseGraph, producedStatic).graph;
  const staticFullRelease: FullRelease = {
    ...structuredClone(baseFullRelease),
    graph: staticMerged,
    requiredRoles: [...staticMerged.requiredRoles],
  };

  const liveAdmissionFile = join(admissionDir, "web2-host-admission.json");
  const stagedAdmissionFile = join(planDir, "web2-upgrade-admission.json");
  const boundRuntimeFile = join(planDir, "web2-upgrade-bound-runtime.json");
  const policyFile = join(secretsDir, "gen2-policy.json");
  const originalPlanFile = join(planDir, "web2-original.json");
  const activationFile = join(admissionDir, "web2-private-practice-activation.json");

  const policyBody = {
    graph: baseGraph,
    target: { installationId: INSTALLATION_ID },
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId: INSTALLATION_ID,
    generation: 2,
    hostFingerprint: HOST_FINGERPRINT,
    origin: ORIGIN,
    currentAdmissionFile: liveAdmissionFile,
    bindingDirectory: planDir,
    preassignedCommunityKey: COMMUNITY_KEY,
    privatePracticeTemplate: structuredClone(template),
  };
  const signedPolicy = signRecord(policyBody, trust, pkcs8);
  await writePrivateJson(policyFile, signedPolicy);

  const hostAdmissionBody: Web2HostAdmission = {
    schema: "pirate.linux-web2-host-admission/1",
    installationId: INSTALLATION_ID,
    directoryInstallationId: DIR_INSTALLATION_ID,
    communityId: COMMUNITY_ID,
    generation: 2,
    issuedAt: nowMs - 1000,
    expiresAt: nowMs + 3_600_000,
    hostFingerprint: HOST_FINGERPRINT,
    releaseArtifactDigest: artifactDigest,
    targetDigest: TARGET_DIGEST,
    draftDigest: canonicalDigest(draft),
    revokedPlanIds: [],
  };
  await writePrivateJson(stagedAdmissionFile, signRecord(hostAdmissionBody, trust, pkcs8));

  const signedFullRelease = signRecord(baseFullRelease, trust, pkcs8);
  const signedAppRelease = signRecord(
    web2ApplicationReleaseBody(baseFullRelease),
    trust,
    pkcs8,
  );
  await writePrivateJson(boundRuntimeFile, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(signedPolicy) },
    release: signedFullRelease,
    applicationRelease: signedAppRelease,
  });

  const configRev2: LinuxWeb2Draft["configuration"] = {
    ...structuredClone(configRev1),
    configurationRevision: 2,
    learningRecords: LEARNING_CONTRACT,
  };

  const rev1Evidence = {
    schema: "pirate.linux-web2-enrollment-evidence/1" as const,
    transactionHash: REG_TX_HASH,
    registrationBlock: "105",
    registrationBlockHash: REG_BLOCK_HASH,
    safeBlock: "110",
    safeBlockHash: SAFE_BLOCK_HASH,
    observedAt: String(nowSec - 5),
    configurationRevision: 1,
    configurationSha256: canonicalDigest(configRev1),
  };

  const originalPlan: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId,
    installationId: INSTALLATION_ID,
    durableScope: DURABLE_SCOPE,
    generation: 1,
    draft,
    releaseArtifactDigest: artifactDigest,
    releaseSourceDigest: sourceDigest,
    targetDigest: TARGET_DIGEST,
    hostFingerprint: HOST_FINGERPRINT,
    enrollment: rev1Evidence,
    registrationAuthority: regAuthority,
  };
  await writePrivateJson(originalPlanFile, signRecord(originalPlan, trust, pkcs8));

  const activationBody = web2PrivatePracticeActivationBodyFor({
    plan: originalPlan,
    configurationRevision: 2,
    configurationUri: REV2_CONFIG_URI,
    configurationSha256: hashJson(configRev2),
    activationTransactionHash: ACTIVATION_TX_HASH,
    danceOwnerContextExpiresAtSeconds: nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS,
    privatePractice: template,
  });
  await writePrivateJson(activationFile, signRecord(activationBody, trust, pkcs8));

  const rev2Plan: Web2InstallPlan = {
    ...originalPlan,
    generation: 2,
    enrollment: {
      ...rev1Evidence,
      configurationRevision: 2,
      configurationSha256: canonicalDigest(configRev2),
    },
  };
  const rev1Plan: Web2InstallPlan = {
    ...originalPlan,
    generation: 2,
    enrollment: rev1Evidence,
  };
  const rev1AuthPlan = {
    ...originalPlan,
    generation: 2,
    draft: draftUnregistered,
    enrollment: {
      schema: "pirate.linux-web2-installation-authorization/1",
      enrollmentId: ENROLLMENT_ID,
      controller: configRev1.controller,
      enrollmentSha256: canonicalDigest(enrollmentAuthDoc),
      expiresAt: String(enrollmentAuthDoc.expiresAt),
      safeBlock: "110",
      safeBlockHash: SAFE_BLOCK_HASH,
      observedAt: String(nowSec - 5),
      configurationRevision: 1,
      configurationSha256: canonicalDigest(configRev1),
    },
  };

  const planAdmission: Web2InstallPlanSigningAdmission = {
    purpose: "install-plan",
    generation: 2,
    durableScope: DURABLE_SCOPE,
    releaseArtifactDigest: artifactDigest,
    releaseSourceDigest: sourceDigest,
    targetDigest: TARGET_DIGEST,
    hostFingerprint: HOST_FINGERPRINT,
    registeredPlan: {
      currentAdmissionFile: stagedAdmissionFile,
      boundRuntimeFile,
      registrationAuthority: regAuthority,
      bindingPolicyFile: policyFile,
    },
  };

  return {
    root,
    cleanup,
    admissionDir,
    planDir,
    secretsDir,
    stateDir,
    handoffDir,
    trust,
    pkcs8,
    otherTrust,
    otherPkcs8,
    draft,
    draftUnregistered,
    regAuthority,
    template,
    baseFullRelease,
    staticFullRelease,
    policyBody,
    signedPolicy,
    policyFile,
    boundRuntimeFile,
    stagedAdmissionFile,
    liveAdmissionFile,
    originalPlanFile,
    activationFile,
    originalPlan,
    rev2Plan,
    rev1Plan,
    rev1AuthPlan,
    planAdmission,
    configRev2,
    activationBody,
  };
}

test("active template gen-2 upgrade verifies directly and through real managed-key-agent socket", async (t) => {
  const fx = await createFixture(t);

  await verifyWeb2PlanForSigning(
    fx.rev2Plan as unknown as Record<string, unknown>,
    fx.planAdmission,
    fx.trust,
    fx.handoffDir,
  );

  assert("safeBlock" in fx.rev2Plan.enrollment);
  const { safeBlock, safeBlockHash, ...identity } = fx.rev2Plan.enrollment;
  await assert.rejects(verifyWeb2PlanForSigning({
    ...fx.rev2Plan,
    enrollment: { ...identity, includedBlock: safeBlock, includedBlockHash: safeBlockHash },
  }, fx.planAdmission, fx.trust, fx.handoffDir), /included_evidence_requires_first_generation/);

  // Exercise the exact real managed-key-agent Unix socket path.
  const agentDir = join(fx.root, "agent");
  const leaseDir = join(fx.root, "lease");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await mkdir(leaseDir, { recursive: true, mode: 0o700 });
  const signingKeyFile = join(agentDir, "issuer.pkcs8");
  await writeFile(signingKeyFile, fx.pkcs8, { mode: 0o600 });
  const authKey = randomBytes(32);
  const selfIdentity = await processIdentity(process.pid);
  assert(selfIdentity);
  const lease = await acquireOperation(
    leaseDir,
    "template-plan-sign",
    INSTALLATION_ID,
    { kind: "template-plan-sign-test" },
    selfIdentity.pidNamespace,
  );
  fx.cleanup.push(() => lease.release().catch(() => {}));

  const socket = join(agentDir, "agent.sock");
  const agent = await startManagedKeyAgent({
    socket,
    directory: agentDir,
    installationId: INSTALLATION_ID,
    authenticationKey: authKey,
    lease,
    keys: [],
    signingKeyFile,
    trust: fx.trust,
    permittedProfileDigests: new Set(),
    web2Signing: {
      directory: fx.handoffDir,
      admissions: [fx.planAdmission],
    },
    capturedRoots: [],
  });
  fx.cleanup.push(() => agent.close());

  const client = await createManagedKeyClient({
    socket,
    installationId: INSTALLATION_ID,
    authenticationKey: authKey,
    lease,
    web2SigningDirectory: fx.handoffDir,
  });
  fx.cleanup.push(() => client.dispose());

  const signed = (await client.signWeb2Record({
    purpose: "install-plan",
    body: fx.rev2Plan,
    generation: 2,
  })) as SignedRecord<Web2InstallPlan>;
  assert.equal(canonical(verifyRecord(signed, fx.trust)), canonical(fx.rev2Plan));

  // Real socket rejects a changed fresh intent with wrong configuration revision/digest.
  await assert.rejects(
    () =>
      client.signWeb2Record({
        purpose: "install-plan",
        body: {
          ...fx.rev2Plan,
          enrollment: {
            ...fx.rev2Plan.enrollment,
            configurationRevision: 3,
            configurationSha256: canonicalDigest({
              ...fx.configRev2,
              configurationRevision: 3,
            }),
          },
        },
        generation: 2,
      }),
    /^Error: web2_plan_successor_revision_changed$/,
  );
});

test("the first plan of a community that comes back names its activation only with this machine's permit", async (t) => {
  const fx = await createFixture(t);
  // Setup on the new machine: the first generation, no earlier plan, and no activation signed here.
  const policy = signRecord({ ...fx.policyBody, generation: 1 }, fx.trust, fx.pkcs8);
  await writePrivateJson(fx.policyFile, policy);
  const bound = JSON.parse(await readFile(fx.boundRuntimeFile, "utf8"));
  await writePrivateJson(fx.boundRuntimeFile, { ...bound, intent: { policyDigest: canonicalDigest(policy) } });
  const host = verifyRecord(JSON.parse(await readFile(fx.stagedAdmissionFile, "utf8")) as SignedRecord<Web2HostAdmission>, fx.trust);
  await writePrivateJson(fx.stagedAdmissionFile, signRecord({ ...host, generation: 1 }, fx.trust, fx.pkcs8));
  await rm(fx.originalPlanFile);
  await rm(fx.activationFile);
  const plan = { ...fx.rev2Plan, generation: 1 };
  const sign = (body: object = plan) => verifyWeb2PlanForSigning(body as Record<string, unknown>,
    { ...fx.planAdmission, generation: 1 }, fx.trust, fx.handoffDir);
  const permitFile = join(fx.planDir, "web2-return.json");
  const permit: CommunityReturn = { schema: "pirate.web2-community-return/1", installationId: INSTALLATION_ID, durableScope: DURABLE_SCOPE,
    communityId: COMMUNITY_ID, copySha256: "d".repeat(64), originalDigest: "e".repeat(64), hostFingerprint: HOST_FINGERPRINT };
  const permitted = (change: Partial<CommunityReturn> = {}) => writePrivateJson(permitFile, signRecord({ ...permit, ...change }, fx.trust, fx.pkcs8));

  await assert.rejects(sign(), { message: "web2_plan_return_not_permitted" }, "a new community cannot begin with an activation");
  for (const change of [{ hostFingerprint: "f".repeat(64) }, { installationId: "inst-another" }, { durableScope: "f".repeat(64) },
    { communityId: HEX32("9") }]) {
    await permitted(change);
    await assert.rejects(sign(), { message: "web2_plan_return_not_permitted" }, JSON.stringify(change));
  }
  await writePrivateJson(permitFile, signRecord(permit, fx.otherTrust, fx.otherPkcs8));
  await assert.rejects(sign(), "signed by another issuer");

  await permitted();
  await sign();
  const settings = (change: object, revision = 2) => ({ ...plan, enrollment: { ...plan.enrollment, configurationRevision: revision,
    configurationSha256: canonicalDigest({ ...fx.configRev2, configurationRevision: revision, ...change }) } });
  await assert.rejects(sign(settings({ learningRecords: DANCE_VERIFIER })), { message: "web2_plan_successor_configuration_changed" }, "another contract");
  await assert.rejects(sign(settings({ controller: OWNER_WALLET })), { message: "web2_plan_successor_configuration_changed" }, "another owner");
  await assert.rejects(sign(settings({ app: { label: "Another", origin: ORIGIN } })), { message: "web2_plan_successor_configuration_changed" }, "other content");
  await assert.rejects(sign(settings({}, 3)), { message: "web2_plan_successor_revision_changed" }, "a later revision");
  // The activation that the lost machine signed must not be here.
  await writePrivateJson(fx.activationFile, signRecord(fx.activationBody, fx.trust, fx.pkcs8));
  await assert.rejects(sign(), { message: "web2_plan_practice_already_activated" }, "an activation for another plan");
});

test("template negative controls: binding/secret/actor/role/stateRoot drift, mixed/missing representations, downgrade, wrong revision and digest", async (t) => {
  const fx = await createFixture(t);

  let seq = 0;
  const writeBound = async (
    fullRelease: FullRelease | undefined,
    signedPolicyRecord = fx.signedPolicy,
  ) => {
    const path = join(fx.planDir, `bound-${++seq}.json`);
    const appRel = fullRelease
      ? web2ApplicationReleaseBody(fullRelease)
      : web2ApplicationReleaseBody(fx.baseFullRelease);
    await writePrivateJson(path, {
      schema: "pirate.web2-bound-runtime/1",
      intent: { policyDigest: canonicalDigest(signedPolicyRecord) },
      ...(fullRelease ? { release: signRecord(fullRelease, fx.trust, fx.pkcs8) } : {}),
      applicationRelease: signRecord(appRel, fx.trust, fx.pkcs8),
    });
    return path;
  };

  const admissionWith = (
    overrides: Partial<NonNullable<Web2InstallPlanSigningAdmission["registeredPlan"]>>,
  ): Web2InstallPlanSigningAdmission => ({
    ...fx.planAdmission,
    registeredPlan: {
      ...fx.planAdmission.registeredPlan!,
      ...overrides,
    },
  });

  const expectRejected = (
    plan: unknown = fx.rev2Plan,
    admission: Web2InstallPlanSigningAdmission = fx.planAdmission,
  ) =>
    assert.rejects(() =>
      verifyWeb2PlanForSigning(
        plan as Record<string, unknown>,
        admission,
        fx.trust,
        fx.handoffDir,
      ),
    );

  // 1-2. Downgraded rev-1 registered and pre-registration auth refused while active template is nonempty.
  await expectRejected(fx.rev1Plan);
  await expectRejected(fx.rev1AuthPlan);

  // 3. Missing bound.release refused for active template.
  await expectRejected(fx.rev2Plan, admissionWith({ boundRuntimeFile: await writeBound(undefined) }));

  // 4-12. Release graph and artifact negative controls on active template.
  const badReleases: FullRelease[] = [
    // 4. Stray static practice application binding.
    {
      ...structuredClone(fx.baseFullRelease),
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        applicationBindings: [
          ...structuredClone(fx.baseFullRelease.graph.applicationBindings),
          { name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT", text: "123456" },
        ],
      },
    },
    // 5. Mixed static practice graph on template plan.
    fx.staticFullRelease,
    // 6. Stray static secret binding.
    {
      ...structuredClone(fx.baseFullRelease),
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        secretBindings: [
          { name: "KARAOKE_SIGNER_PRIVATE_KEY", path: join(fx.secretsDir, "karaoke-signer.key") },
        ],
      },
    },
    // 7. Stray practice actor module.
    {
      ...structuredClone(fx.baseFullRelease),
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        actors: [
          {
            service: "other-actor",
            module: "operator.mjs",
            role: "other-role",
            namespaces: [],
            bindings: [],
          },
        ],
      },
    },
    // 8. Colliding actor service name (non-practice module).
    {
      ...structuredClone(fx.baseFullRelease),
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        actors: [
          {
            service: "operator",
            module: "custom.mjs",
            role: "custom-role",
            namespaces: [],
            bindings: [],
          },
        ],
      },
    },
    // 9. Colliding requiredRoles.
    {
      ...structuredClone(fx.baseFullRelease),
      requiredRoles: [...fx.baseFullRelease.requiredRoles, "operator"],
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        requiredRoles: [...fx.baseFullRelease.graph.requiredRoles, "operator"],
      },
    },
    // 10. Mismatched fullRelease.requiredRoles vs fullRelease.graph.requiredRoles.
    {
      ...structuredClone(fx.baseFullRelease),
      requiredRoles: ["application"],
    },
    // 11. Colliding stateRoots key.
    {
      ...structuredClone(fx.baseFullRelease),
      graph: {
        ...structuredClone(fx.baseFullRelease.graph),
        stateRoots: {
          ...fx.baseFullRelease.graph.stateRoots,
          operator: join(fx.stateDir, "operator"),
        },
      },
    },
    // 12. Missing required actor module in fullRelease.files.
    (() => {
      const { "operator.mjs": _dropOperator, ...filesWithoutOperator } = fx.baseFullRelease.files;
      return {
        ...structuredClone(fx.baseFullRelease),
        files: filesWithoutOperator,
      };
    })(),
  ];
  for (const badRelease of badReleases) {
    await expectRejected(
      fx.rev2Plan,
      admissionWith({ boundRuntimeFile: await writeBound(badRelease) }),
    );
  }

  // 13. Mixed policy with BOTH privatePractice and privatePracticeTemplate refused.
  const mixedPolicy = signRecord(
    { ...fx.policyBody, privatePractice: structuredClone(fx.template) },
    fx.trust,
    fx.pkcs8,
  );
  const mixedPolicyFile = join(fx.secretsDir, "mixed-policy.json");
  await writePrivateJson(mixedPolicyFile, mixedPolicy);
  await expectRejected(
    fx.rev2Plan,
    admissionWith({
      bindingPolicyFile: mixedPolicyFile,
      boundRuntimeFile: await writeBound(fx.baseFullRelease, mixedPolicy),
    }),
  );

  // 14. Wrong evidence configurationRevision and configurationSha256 refused.
  await expectRejected({
    ...fx.rev2Plan,
    enrollment: {
      ...fx.rev2Plan.enrollment,
      configurationRevision: 3,
      configurationSha256: canonicalDigest({
        ...fx.configRev2,
        configurationRevision: 3,
      }),
    },
  });
  await expectRejected({
    ...fx.rev2Plan,
    enrollment: {
      ...fx.rev2Plan.enrollment,
      configurationSha256: "f".repeat(64),
    },
  });

  // 15-16. Template binding, secret, actor service, and actor role drift in signed activation refused.
  const driftedTemplates: Web2PrivatePracticePolicySelection[] = [
    (() => {
      const t = structuredClone(fx.template);
      t.learning!.speechAdmission.dailyUnits = 99;
      return t;
    })(),
    (() => {
      const t = structuredClone(fx.template);
      t.learning!.karaokeOperator.signerKeyFile = join(fx.secretsDir, "attacker.key");
      return t;
    })(),
    (() => {
      const t = structuredClone(fx.template);
      t.learning!.karaokeOperator.service = "drifted-operator";
      t.learning!.speechBudget.service = "drifted-operator";
      return t;
    })(),
    (() => {
      const t = structuredClone(fx.template);
      t.learning!.karaokeOperator.role = "drifted-role";
      return t;
    })(),
  ];
  for (const drifted of driftedTemplates) {
    const driftedActivation = web2PrivatePracticeActivationBodyFor({
      plan: fx.originalPlan,
      configurationRevision: 2,
      configurationUri: REV2_CONFIG_URI,
      configurationSha256: hashJson(fx.configRev2),
      activationTransactionHash: ACTIVATION_TX_HASH,
      danceOwnerContextExpiresAtSeconds: fx.activationBody.danceOwnerContextExpiresAtSeconds,
      privatePractice: drifted,
    });
    await writePrivateJson(
      fx.activationFile,
      signRecord(driftedActivation, fx.trust, fx.pkcs8),
    );
    await expectRejected();
  }

  // 17. Activation configurationSha256 drift refused.
  const driftedDigestActivation = web2PrivatePracticeActivationBodyFor({
    plan: fx.originalPlan,
    configurationRevision: 2,
    configurationUri: REV2_CONFIG_URI,
    configurationSha256: HEX32("e"),
    activationTransactionHash: ACTIVATION_TX_HASH,
    danceOwnerContextExpiresAtSeconds: fx.activationBody.danceOwnerContextExpiresAtSeconds,
    privatePractice: fx.template,
  });
  await writePrivateJson(
    fx.activationFile,
    signRecord(driftedDigestActivation, fx.trust, fx.pkcs8),
  );
  await expectRejected();

  // 18. Activation signed by wrong issuer key refused.
  await writePrivateJson(
    fx.activationFile,
    signRecord(fx.activationBody, fx.otherTrust, fx.otherPkcs8),
  );
  await expectRejected();

  // Restore valid activation and test originalPlan drift (durableScope, hostFingerprint, generation).
  await writePrivateJson(
    fx.activationFile,
    signRecord(fx.activationBody, fx.trust, fx.pkcs8),
  );

  // 19. originalPlan durableScope mismatch refused.
  await writePrivateJson(
    fx.originalPlanFile,
    signRecord({ ...fx.originalPlan, durableScope: "9".repeat(64) }, fx.trust, fx.pkcs8),
  );
  await expectRejected();

  // 20. originalPlan hostFingerprint mismatch refused.
  await writePrivateJson(
    fx.originalPlanFile,
    signRecord({ ...fx.originalPlan, hostFingerprint: "9".repeat(64) }, fx.trust, fx.pkcs8),
  );
  await expectRejected();

  // 21. originalPlan generation === admission.generation (not strictly <) refused.
  const gen2OriginalPlan = { ...fx.originalPlan, generation: 2 };
  const gen2Activation = web2PrivatePracticeActivationBodyFor({
    plan: gen2OriginalPlan,
    configurationRevision: 2,
    configurationUri: REV2_CONFIG_URI,
    configurationSha256: hashJson(fx.configRev2),
    activationTransactionHash: ACTIVATION_TX_HASH,
    danceOwnerContextExpiresAtSeconds: fx.activationBody.danceOwnerContextExpiresAtSeconds,
    privatePractice: fx.template,
  });
  await writePrivateJson(
    fx.originalPlanFile,
    signRecord(gen2OriginalPlan, fx.trust, fx.pkcs8),
  );
  await writePrivateJson(
    fx.activationFile,
    signRecord(gen2Activation, fx.trust, fx.pkcs8),
  );
  await expectRejected();

  // 22. Missing activation file refused for rev-2 evidence.
  await writePrivateJson(
    fx.originalPlanFile,
    signRecord(fx.originalPlan, fx.trust, fx.pkcs8),
  );
  await rm(fx.activationFile, { force: true });
  await expectRejected();

  // 23. Missing web2-original.json refused for rev-2 evidence.
  await writePrivateJson(
    fx.activationFile,
    signRecord(fx.activationBody, fx.trust, fx.pkcs8),
  );
  await rm(fx.originalPlanFile, { force: true });
  await expectRejected();
});

test("dormant template rev-1, strict static rev-2, and unselected rev-1 paths remain preserved and strict", async (t) => {
  const fx = await createFixture(t);

  // Dormant template (ENOENT activation file): rev-1 registered + pre-registration auth succeed,
  // even when a stripped release leaves roles in place.
  await rm(fx.activationFile, { force: true });
  const strippedWithRolesRelease: FullRelease = {
    ...structuredClone(fx.baseFullRelease),
    requiredRoles: [...fx.baseFullRelease.requiredRoles, "operator"],
    graph: {
      ...structuredClone(fx.baseFullRelease.graph),
      requiredRoles: [...fx.baseFullRelease.graph.requiredRoles, "operator"],
    },
  };
  const dormantBound = join(fx.planDir, "dormant-bound.json");
  await writePrivateJson(dormantBound, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(fx.signedPolicy) },
    release: signRecord(strippedWithRolesRelease, fx.trust, fx.pkcs8),
    applicationRelease: signRecord(
      web2ApplicationReleaseBody(strippedWithRolesRelease),
      fx.trust,
      fx.pkcs8,
    ),
  });
  const dormantAdmission: Web2InstallPlanSigningAdmission = {
    ...fx.planAdmission,
    registeredPlan: {
      ...fx.planAdmission.registeredPlan!,
      boundRuntimeFile: dormantBound,
    },
  };
  await verifyWeb2PlanForSigning(
    fx.rev1Plan as unknown as Record<string, unknown>,
    dormantAdmission,
    fx.trust,
    fx.handoffDir,
  );
  await verifyWeb2PlanForSigning(
    fx.rev1AuthPlan,
    dormantAdmission,
    fx.trust,
    fx.handoffDir,
  );

  // Dormant template with empty 0-byte activation slot also succeeds at rev-1.
  await writeFile(fx.activationFile, "", { mode: 0o600 });
  await verifyWeb2PlanForSigning(
    fx.rev1Plan as unknown as Record<string, unknown>,
    dormantAdmission,
    fx.trust,
    fx.handoffDir,
  );

  // Strict static policy.privatePractice rev-2 succeeds when matching and rejects drift.
  const { privatePracticeTemplate: _dropTpl, ...basePolicy } = fx.policyBody;
  const staticPolicy = signRecord(
    { ...basePolicy, privatePractice: structuredClone(fx.template) },
    fx.trust,
    fx.pkcs8,
  );
  const staticPolicyFile = join(fx.secretsDir, "static-policy.json");
  await writePrivateJson(staticPolicyFile, staticPolicy);
  const staticBound = join(fx.planDir, "static-bound.json");
  await writePrivateJson(staticBound, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(staticPolicy) },
    release: signRecord(fx.staticFullRelease, fx.trust, fx.pkcs8),
    applicationRelease: signRecord(
      web2ApplicationReleaseBody(fx.staticFullRelease),
      fx.trust,
      fx.pkcs8,
    ),
  });
  const staticAdmission: Web2InstallPlanSigningAdmission = {
    ...fx.planAdmission,
    registeredPlan: {
      ...fx.planAdmission.registeredPlan!,
      bindingPolicyFile: staticPolicyFile,
      boundRuntimeFile: staticBound,
    },
  };
  await verifyWeb2PlanForSigning(
    fx.rev2Plan as unknown as Record<string, unknown>,
    staticAdmission,
    fx.trust,
    fx.handoffDir,
  );

  // Static secret drift refused.
  const driftedStaticSecretRelease: FullRelease = {
    ...structuredClone(fx.staticFullRelease),
    graph: {
      ...structuredClone(fx.staticFullRelease.graph),
      secretBindings: fx.staticFullRelease.graph.secretBindings.map((s) =>
        s.name === "KARAOKE_SIGNER_PRIVATE_KEY"
          ? { ...s, path: join(fx.secretsDir, "wrong.key") }
          : s,
      ),
    },
  };
  const driftedStaticBound = join(fx.planDir, "static-drifted-bound.json");
  await writePrivateJson(driftedStaticBound, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(staticPolicy) },
    release: signRecord(driftedStaticSecretRelease, fx.trust, fx.pkcs8),
    applicationRelease: signRecord(
      web2ApplicationReleaseBody(driftedStaticSecretRelease),
      fx.trust,
      fx.pkcs8,
    ),
  });
  await assert.rejects(() =>
    verifyWeb2PlanForSigning(
      fx.rev2Plan as unknown as Record<string, unknown>,
      {
        ...staticAdmission,
        registeredPlan: {
          ...staticAdmission.registeredPlan!,
          boundRuntimeFile: driftedStaticBound,
        },
      },
      fx.trust,
      fx.handoffDir,
    ),
  );

  // Unselected (song-only) rev-1 succeeds cleanly and refuses stray practice binding.
  const unselectedPolicy = signRecord(basePolicy, fx.trust, fx.pkcs8);
  const unselectedPolicyFile = join(fx.secretsDir, "unselected-policy.json");
  await writePrivateJson(unselectedPolicyFile, unselectedPolicy);
  const unselectedBound = join(fx.planDir, "unselected-bound.json");
  await writePrivateJson(unselectedBound, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(unselectedPolicy) },
    release: signRecord(fx.baseFullRelease, fx.trust, fx.pkcs8),
    applicationRelease: signRecord(
      web2ApplicationReleaseBody(fx.baseFullRelease),
      fx.trust,
      fx.pkcs8,
    ),
  });
  const unselectedAdmission: Web2InstallPlanSigningAdmission = {
    ...fx.planAdmission,
    registeredPlan: {
      ...fx.planAdmission.registeredPlan!,
      bindingPolicyFile: unselectedPolicyFile,
      boundRuntimeFile: unselectedBound,
    },
  };
  await verifyWeb2PlanForSigning(
    fx.rev1Plan as unknown as Record<string, unknown>,
    unselectedAdmission,
    fx.trust,
    fx.handoffDir,
  );
  await assert.rejects(() =>
    verifyWeb2PlanForSigning(
      fx.rev2Plan as unknown as Record<string, unknown>,
      unselectedAdmission,
      fx.trust,
      fx.handoffDir,
    ),
  );
  const unselectedStrayBound = join(fx.planDir, "unselected-stray-bound.json");
  await writePrivateJson(unselectedStrayBound, {
    schema: "pirate.web2-bound-runtime/1",
    intent: { policyDigest: canonicalDigest(unselectedPolicy) },
    release: signRecord(fx.staticFullRelease, fx.trust, fx.pkcs8),
    applicationRelease: signRecord(
      web2ApplicationReleaseBody(fx.staticFullRelease),
      fx.trust,
      fx.pkcs8,
    ),
  });
  await assert.rejects(() =>
    verifyWeb2PlanForSigning(
      fx.rev1Plan as unknown as Record<string, unknown>,
      {
        ...unselectedAdmission,
        registeredPlan: {
          ...unselectedAdmission.registeredPlan!,
          boundRuntimeFile: unselectedStrayBound,
        },
      },
      fx.trust,
      fx.handoffDir,
    ),
  );
});
