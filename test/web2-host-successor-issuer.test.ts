// Offline fixture adapted from test/web2-upgrade-prepare.test.ts at 78e09402.
// Both installed trees and the paired tar inputs are disposable. No chain,
// controller, Docker or managed signer is needed for these two records.
import test, { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { hashJson, hashText } from "../packages/community/common.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { OWNER_POLICY } from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build, web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON, signRecord,
  verifyRecord, type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import type { InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import { TEN_YEAR_OWNER_WINDOW_MS } from "../deploy/linux/web2-host-provision.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  prepareWeb2UpgradeCandidate,
  type Web2ApprovedBuilds,
  type Web2ApprovedReleaseRecord,
  type Web2UpgradePrepareConfiguration,
  type Web2UpgradePrepareOutcome,
  type Web2UpgradeSigningRequest,
} from "../deploy/linux/web2-upgrade-prepare.ts";
import {
  createImmutableReleaseTree, hasAmbientCheckoutOrModules, restoreWritable,
  GEN1_SOURCE_HEAD, GEN2_SOURCE_HEAD, loadMigrationAndSchemaPlan,
} from "./fixtures/web2-upgrade-installation.ts";

import { shipmentRoot } from "./fixtures/web2-shipment-root.ts";
import { shipRelease } from "./fixtures/web2-synthetic-shipment.ts";

// A service never runs as root, but the hosted shards do. This gives up root.
const workspace = shipmentRoot();
after(() => rm(workspace, { recursive: true, force: true }));

const execute = promisify(execFile);
const CONTROLLER_ACCOUNT = { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex };
const OPERATOR_ACCOUNT = { address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex };
const PRIOR_TREE = "11".repeat(20);
const CANDIDATE_TREE = "22".repeat(20);
const PRIOR_IMAGE_ID = "sha256:" + "aa".repeat(32);
const CANDIDATE_IMAGE_ID = "sha256:" + "bb".repeat(32);
const INSTALLATION_ID = ("0x" + "44".repeat(32)) as Hex;
const COMMUNITY_KEY = ("0x" + "55".repeat(32)) as Hex;
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const ENROLLMENT_ID = ("0x" + "66".repeat(32)) as Hex;
const DURABLE_SCOPE = "77".repeat(32);
const ORIGIN = "https://community.example.test";
const HOST_FINGERPRINT = "host-fp-linux-x64-1";
const BASE_TIME = Date.now();

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeEd25519Anchor(keyId: string): {
  trust: TrustAnchor;
  privateKey: Uint8Array;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    trust: { keyId, spki: Buffer.from(spki).toString("base64") },
    privateKey: new Uint8Array(pkcs8),
  };
}
async function writePrivateFile(path: string, content: string | Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}


// In the isolated release lab, point this at an independently authenticated
// extracted tool set. Never fall back to source when an installed root is supplied.
async function issuerTools(root: string) {
  const tools = process.env.PIRATE_TEST_SUCCESSOR_TOOLS;
  if (tools === undefined) {
    return {
      prepare: prepareWeb2UpgradeCandidate,
      issue: (args: string[]) => execute(process.execPath, ["deploy/linux/web2-host-successor-issuer.ts", ...args]),
    };
  }
  assert.equal(await realpath(tools), tools);
  assert.equal(await hasAmbientCheckoutOrModules(tools), false);
  const node = join(tools, "toolchain/node");
  const loader = join(tools, "toolchain/node_modules/tsx/dist/loader.mjs");
  const prepare = join(tools, "source/deploy/linux/web2-upgrade-prepare-cli.ts");
  const issuer = join(tools, "source/deploy/linux/web2-host-successor-issuer.ts");
  for (const path of [node, loader, prepare, issuer]) assert.equal(await realpath(path), path);
  const run = (entry: string, args: string[]) => execute(node, [
    "--no-global-search-paths", "--import", loader, entry, ...args,
  ], { cwd: root, env: { TMPDIR: root, PATH: "" }, timeout: 120_000 });
  return {
    prepare: async (file: string) => {
      const { outputs } = await readPrivateJSON<Web2UpgradePrepareConfiguration>(file);
      const { stdout } = await run(prepare, ["--config", file]);
      const summary = await readPrivateJSON<Web2UpgradePrepareOutcome>(join(outputs.outputDirectory, "plan-summary.json"));
      assert.equal(JSON.parse(stdout).planDigest, summary.planDigest);
      return summary;
    },
    issue: (args: string[]) => run(issuer, args),
  };
}

async function fixture(t: TestContext, priorGeneration: number) {
  const root = await mkdtemp(join(workspace, "successor-"));
  t.after(async () => { await restoreWritable(root); await rm(root, { recursive: true, force: true }); });
  const originalGeneration = 1;
  const hostIssuer = makeEd25519Anchor("host-issuer");
  const approvalAuthority = makeEd25519Anchor("release-approval");
  const issuerDir = join(root, "issuer");
  await writePrivateFile(join(issuerDir, "issuer-ed25519.pkcs8.der"), Buffer.from(hostIssuer.privateKey));
  await writePrivateFile(join(issuerDir, "issuer-public.json"), JSON.stringify({
    schema: "pirate.web2-host-issuer-public/1", trust: hostIssuer.trust,
    issuerDigest: canonicalPublicKeyIdentity(hostIssuer.trust),
  }));
  const priorMigrationPlan = await loadMigrationAndSchemaPlan("11".repeat(32), { studyGraderV5: false });
  const candidateMigrationPlan = await loadMigrationAndSchemaPlan("22".repeat(32), { studyGraderV5: false });
  const priorReleaseRoot = join(root, "prior");
  const candidateReleaseRoot = join(root, "release");
  // Every real release has this file, and a service unit names it.
  const bootSelector = { "source/deploy/linux/web2-service-boot.ts": "// fixture\n" };
  const signedPriorBootstrap = await createImmutableReleaseTree(priorReleaseRoot, GEN1_SOURCE_HEAD,
    PRIOR_TREE, PRIOR_IMAGE_ID, priorMigrationPlan, "prior", hostIssuer.trust, hostIssuer.privateKey, undefined, bootSelector);
  const priorBootstrapBody = signedPriorBootstrap.body;
  const candidateLockRoot = Buffer.from("{}");
  const candidateLockWeb = Buffer.from('{"name":"web"}');
  const candidateLockWizard = Buffer.from('{"name":"wizard"}');
  const sql = Object.fromEntries([...candidateMigrationPlan.migrations, ...candidateMigrationPlan.web2Schema.overlays]
    .map(m => ["sql/" + m.name.split("/").at(-1), m.sql]));
  const candidate = (await createImmutableReleaseTree(candidateReleaseRoot, GEN2_SOURCE_HEAD,
    CANDIDATE_TREE, CANDIDATE_IMAGE_ID, candidateMigrationPlan, "next", approvalAuthority.trust,
    approvalAuthority.privateKey, undefined, { ...sql, ...bootSelector, "source/package-lock.json": candidateLockRoot.toString() })).body;
  await chmod(join(candidateReleaseRoot, "source/backend.ts"), 0o400);
  await chmod(join(candidateReleaseRoot, "workerd"), 0o555);
  const fileModes = Object.fromEntries(Object.keys(candidate.files).map(path => [
    path, ["workerd", "toolchain/node"].includes(path) ? "0555" : path === "source/backend.ts" ? "0400" : "0444",
  ]));
  const serviceDir = join(root, "service");
  const controlDir = join(root, "control");
  const stateBase = join(root, "state");
  const bindingDir = join(stateBase, "configuration");
  const databaseDir = join(stateBase, "database");
  const objectsDir = join(stateBase, "objects");
  const jobsDir = join(stateBase, "jobs");
  const schedulerDir = join(stateBase, "scheduler");
  const readinessDir = join(stateBase, "readiness");
  const maintenanceDir = join(stateBase, "maintenance");
  const resourceDir = join(stateBase, "resources");
  const nativeRuntimeDir = join(stateBase, "native-runtime");
  const wizardDir = join(root, "wizard-data");
  const signingDir = join(root, "key-agent-signing");
  const outputDir = join(root, "outputs");
  for (const dir of [
    serviceDir, controlDir, stateBase, bindingDir, databaseDir, objectsDir, jobsDir, schedulerDir,
    readinessDir, maintenanceDir, resourceDir, nativeRuntimeDir, wizardDir, signingDir,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }

  const upstreamCaFile = join(serviceDir, "upstream-ca.pem");
  const caBytes = Buffer.from("-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
  await writePrivateFile(upstreamCaFile, caBytes);
  const caSha256 = sha256(caBytes);

  const caddyDataDir = join(bindingDir, "caddy-data");
  await mkdir(caddyDataDir, { recursive: true, mode: 0o700 });
  await chmod(caddyDataDir, 0o700);
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1", origin: ORIGIN, upstream: "https://127.0.0.1:18443",
    upstreamServerName: "community.example.test", upstreamCaFile,
    upstreamCaSha256: caSha256,
    executable: "/usr/bin/caddy",
    executableSha256: "33".repeat(32),
    configurationFile: join(bindingDir, "ingress.caddyfile"), dataDirectory: caddyDataDir,
    httpPort: 18080, httpsPort: 19443,
    tls: { kind: "local-fixture-ca" },
  };

  const priorGraph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    installationId: INSTALLATION_ID, durableScope: DURABLE_SCOPE, releaseRoot: priorReleaseRoot,
    schemaPath: join(priorReleaseRoot, "workerd.capnp"),
    migrationPlanFile: join(priorReleaseRoot, "migration-plan.json"),
    socket: join(nativeRuntimeDir, "workerd.sock"), listenAddress: "127.0.0.1:18443",
    tls: { keyFile: join(nativeRuntimeDir, "tls.key"), certificateFile: upstreamCaFile },
    probePlanFile: join(nativeRuntimeDir, "probe-plan.json"),
    readbackKeyFile: join(nativeRuntimeDir, "readback.key"),
    queueConfiguration: { scope: DURABLE_SCOPE },
    maintenanceConfiguration: { scope: DURABLE_SCOPE },
    allowedOrigins: [ORIGIN],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    stateRoots: {
      configuration: bindingDir, database: databaseDir, objects: objectsDir, jobs: jobsDir,
      scheduler: schedulerDir, readiness: readinessDir,
    },
    applicationBindings: [
      { name: "COMMUNITY_ORIGIN", text: ORIGIN },
    ],
    secretBindings: [], actors: [],
  };

  const priorTarget: InstalledTarget = {
    installationId: INSTALLATION_ID, daemonId: "docker-daemon-1", docker: "/usr/bin/docker",
    dockerSha256: "ee".repeat(32),
    socket: "/var/run/docker.sock", dockerConfig: join(stateBase, "docker-config"), stateRoot: stateBase,
    maintenanceDirectory: maintenanceDir, resourceDirectory: resourceDir,
    outputDirectory: join(stateBase, "controller-output"), cwd: stateBase,
    environment: { PATH: "/usr/bin:/bin", TZ: "UTC" },
    hostWriters: [], allowedReadOnlyRoots: [priorReleaseRoot], allowedWritableRoots: [stateBase],
    containers: [
      {
        key: "application",
        name: `pirate-web2-gen-${priorGeneration}`,
        imageId: PRIOR_IMAGE_ID, configurationDigest: "cc".repeat(32), ingress: true, user: "1000:1000",
        network: "pirate-web2-net",
        roles: ["configuration", "database", "objects", "jobs", "scheduler", "readiness"],
        ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
        argv: [
          join(priorReleaseRoot, "toolchain/node"),
          join(priorReleaseRoot, "full-launch.mjs"),
          join(bindingDir, "web2-launch.json"),
        ],
        mounts: [
          { source: bindingDir, target: bindingDir, readOnly: false },
          { source: databaseDir, target: databaseDir, readOnly: false },
          { source: objectsDir, target: objectsDir, readOnly: false },
          { source: jobsDir, target: jobsDir, readOnly: false },
          { source: schedulerDir, target: schedulerDir, readOnly: false },
          { source: readinessDir, target: readinessDir, readOnly: false },
        ],
      },
    ],
  };

  const currentAdmissionFile = join(bindingDir, "web2-host-admission.json");
  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: priorBootstrapBody.artifactDigest,
    bootstrapSourceDigest: priorBootstrapBody.sourceDigest, installationId: INSTALLATION_ID,
    generation: priorGeneration, issuedAt: BASE_TIME - 3_600_000, expiresAt: BASE_TIME + 86_400_000,
    origin: ORIGIN, hostFingerprint: HOST_FINGERPRINT, graph: priorGraph, target: priorTarget, ingress,
    publisherCustody: {
      keyReference: "publisher-key-1", generation: 1, publisher: OPERATOR_ACCOUNT.address,
    },
    currentAdmissionFile, bindingDirectory: bindingDir, nativeRuntimeDirectory: nativeRuntimeDir,
  };
  const signedPriorPolicy = signRecord(priorPolicyBody, hostIssuer.trust, hostIssuer.privateKey);

  const profileDoc = web2ProfileDocument({
    schema: "pirate.web2-directory/3", chainId: 6343,
    directory: "0x1111111111111111111111111111111111111111",
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: GEN1_SOURCE_HEAD, deploymentBlock: 100n, communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY, installationId: INSTALLATION_ID,
  });

  const hostedPolicyDoc = policyDocument({
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "web2-pilot-1",
    serviceOrigin: "https://enroll.pirate.test",
    deployment: {
      schema: "pirate.web2-directory/3", chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: GEN1_SOURCE_HEAD, deploymentBlock: 100n,
    },
    registrar: "0x3333333333333333333333333333333333333333",
    funder: "0x4444444444444444444444444444444444444444", registrarRevision: "1",
    noticeSha256: ("0x" + "55".repeat(32)) as Hex,
    inviteMaxSeconds: 3600, challengeSeconds: 600, maxSafeBlockAgeSeconds: 3600,
    broadcastRetrySeconds: 30, maxBroadcastAttempts: 5, registrationGas: "250000", topupGas: "21000",
    maxFeePerGas: "1000000000", maxPriorityFeePerGas: "100000000", extraFeeCeiling: "0",
    extraFeeField: "none", globalCeiling: "1000000000000000000", communityCeiling: "100000000000000000",
    recipientCeiling: "10000000000000000", controllerInitialWei: "1000000000000000",
    publisherInitialWei: "1000000000000000",
  });

  const priorTargetDigest = web2TargetDigest(priorTarget, ingress, nativeRuntimeDir);
  const deploymentDoc = {
    schema: "pirate.community-deployment/2" as const, origin: ORIGIN, name: "Test Community",
    planId: hashText("linux-web2-upgrade-prepare-plan").slice(2),
    postingPeriod: "linux-web2-upgrade-prepare-period", rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"], managedOrigin: "https://managed.example",
    directoryProfile: profileDoc,
    posts: {
      address: "0x2222222222222222222222222222222222222222" as Hex,
      runtimeCodeHash: ("0x" + "99".repeat(32)) as Hex, deploymentBlock: "100",
    },
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const web2ConfigDoc = {
    schema: "pirate.community-config/4" as const, chainId: 6343 as const,
    directory: "0x1111111111111111111111111111111111111111" as Hex, communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY, installationId: INSTALLATION_ID, configurationRevision: 1,
    postsContract: "0x2222222222222222222222222222222222222222" as Hex,
    controller: CONTROLLER_ACCOUNT.address.toLowerCase() as Hex,
    publisher: OPERATOR_ACCOUNT.address.toLowerCase() as Hex,
    operatorPayments: "0x5555555555555555555555555555555555555555" as Hex,
    learningRecords: "0x0000000000000000000000000000000000000000" as Hex,
    app: { label: "Test Community", origin: ORIGIN },
    feed: {
      endpoint: `${ORIGIN}/api/feed`,
      signingKeyId: "feed-key-1",
    },
    policies: {
      admission: {
        version: OWNER_POLICY.version,
        sha256: hashJson(OWNER_POLICY),
      },
      moderationSigner: CONTROLLER_ACCOUNT.address.toLowerCase() as Hex,
    },
    publisherRevocations: [],
  };
  const verifiedDraft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1", name: deploymentDoc.name, origin: ORIGIN,
    deployment: deploymentDoc, configuration: web2ConfigDoc,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1", enrollmentId: ENROLLMENT_ID,
      communityId: COMMUNITY_ID, installationId: INSTALLATION_ID, profile: profileDoc,
      configurationUri:
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      operations: [
        {
          kind: "registration", state: "consumed", transactionHash: ("0x" + "77".repeat(32)) as Hex,
          receipt: {
            transactionHash: ("0x" + "77".repeat(32)) as Hex, blockNumber: "110",
            blockHash: ("0x" + "66".repeat(32)) as Hex, status: "success",
          },
        },
      ],
    },
  });

  const originalPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1", planId: "web2-" + ENROLLMENT_ID.slice(2),
    installationId: INSTALLATION_ID, generation: originalGeneration, durableScope: DURABLE_SCOPE,
    releaseArtifactDigest: priorBootstrapBody.artifactDigest,
    releaseSourceDigest: priorBootstrapBody.sourceDigest, targetDigest: priorTargetDigest,
    hostFingerprint: HOST_FINGERPRINT,
    registrationAuthority: {
      registrar: "0x3333333333333333333333333333333333333333", registrarRevision: "1",
      maxSafeBlockAgeSeconds: "3600",
    },
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1", safeBlock: "120",
      safeBlockHash: ("0x" + "88".repeat(32)) as Hex,
      observedAt: String(Math.floor(BASE_TIME / 1000) - 60), configurationRevision: 1,
      configurationSha256: canonicalDigest(web2ConfigDoc),
      transactionHash: ("0x" + "77".repeat(32)) as Hex, registrationBlock: "110",
      registrationBlockHash: ("0x" + "66".repeat(32)) as Hex,
    },
    draft: verifiedDraft,
  };

  const signedOriginalPlan = signRecord(originalPlanBody, hostIssuer.trust, hostIssuer.privateKey);
  await writePrivateFile(join(bindingDir, "web2-original.json"), JSON.stringify(signedOriginalPlan) + "\n");

  const priorHostAdmission: Web2HostAdmission = {
    schema: "pirate.linux-web2-host-admission/1", installationId: INSTALLATION_ID,
    directoryInstallationId: INSTALLATION_ID, communityId: COMMUNITY_ID, generation: priorGeneration,
    issuedAt: BASE_TIME - 3_600_000, expiresAt: BASE_TIME + 86_400_000,
    hostFingerprint: HOST_FINGERPRINT, releaseArtifactDigest: priorBootstrapBody.artifactDigest,
    targetDigest: priorTargetDigest, draftDigest: canonicalDigest(originalPlanBody.draft),
    revokedPlanIds: [],
  };
  const signedPriorAdmission = signRecord(priorHostAdmission, hostIssuer.trust, hostIssuer.privateKey);
  await writePrivateFile(currentAdmissionFile, JSON.stringify(signedPriorAdmission) + "\n");
  const priorFullRelease: FullRelease = {
    schema: "pirate.complete-linux-web2-release/1", sourceHead: priorBootstrapBody.sourceHead,
    sourceTree: priorBootstrapBody.sourceTree, root: priorBootstrapBody.root,
    sourceRoot: priorBootstrapBody.sourceRoot, execution: priorBootstrapBody.execution,
    files: priorBootstrapBody.files, sourceHashes: priorBootstrapBody.sourceHashes,
    requiredRoles: priorGraph.requiredRoles,
    graph: {
      ...priorGraph,
      applicationBindings: [
        ...priorGraph.applicationBindings,
        { name: "COMMUNITY_NAME", text: originalPlanBody.draft.name },
        { name: "PLAN_ID", text: originalPlanBody.draft.deployment.planId },
      ],
      directoryRuntimeBinding: JSON.stringify(originalPlanBody.draft.deployment),
    },
    artifactDigest: priorBootstrapBody.artifactDigest, sourceDigest: priorBootstrapBody.sourceDigest,
    imageId: priorBootstrapBody.imageId,
  };
  const signedPriorRelease = signRecord(priorFullRelease, hostIssuer.trust, hostIssuer.privateKey);
  const signedPriorAppRelease = signRecord(web2ApplicationReleaseBody(priorFullRelease), hostIssuer.trust, hostIssuer.privateKey);

  let gen2UpgradeDigest: string | undefined;
  if (priorGeneration > 1) {
    const originalNative: Web2NativeOriginal = {
      schema: "pirate.web2-native-application-original/1", record: signedOriginalPlan,
      release: signedPriorAppRelease, trust: hostIssuer.trust, durableScope: DURABLE_SCOPE,
    };
    const originalNativeDigest = nativeDigest(originalNative);
    await writePrivateFile(join(bindingDir, "web2-original-native.json"), JSON.stringify(originalNative) + "\n");

    const gen2PlanBody: Web2InstallPlan = {
      ...originalPlanBody,
      generation: priorGeneration, releaseArtifactDigest: priorBootstrapBody.artifactDigest,
      releaseSourceDigest: priorBootstrapBody.sourceDigest, targetDigest: priorTargetDigest,
    };
    const signedGen2Plan = signRecord(gen2PlanBody, hostIssuer.trust, hostIssuer.privateKey);
    const committedUpgrade: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1", originalDigest: originalNativeDigest,
      previousGeneration: originalGeneration, previousPlanDigest: nativeDigest(originalPlanBody),
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: priorMigrationPlan.releaseSha256,
      record: signedGen2Plan, release: signedPriorAppRelease, trust: hostIssuer.trust,
      durableScope: DURABLE_SCOPE,
    };
    gen2UpgradeDigest = nativeDigest(committedUpgrade);
    await writePrivateFile(join(bindingDir, "web2-upgrade.json"), JSON.stringify(committedUpgrade) + "\n");

    const completedReceipt = {
      schema: "pirate.web2-state-preserving-upgrade-completed/1", installationId: INSTALLATION_ID,
      durableScope: DURABLE_SCOPE, originalPlanDigest: canonicalDigest(originalPlanBody),
      originalDigest: originalNativeDigest, previousGeneration: originalGeneration,
      generation: priorGeneration,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: priorMigrationPlan.releaseSha256,
      priorPolicyDigest: canonicalDigest(signedPriorPolicy),
      successorPolicyDigest: canonicalDigest(signedPriorPolicy),
      successorBootstrapDigest: canonicalDigest(signedPriorBootstrap), targetDigest: priorTargetDigest,
      upgradeDigest: gen2UpgradeDigest, completedAt: BASE_TIME - 1_800_000,
    };
    await writePrivateFile(join(bindingDir, "web2-upgrade-completed.json"), JSON.stringify(completedReceipt) + "\n");
  }

  const priorLaunch = {
    schema: "pirate.linux-web2-launch/1", release: signedPriorRelease,
    applicationRelease: signedPriorAppRelease, trust: hostIssuer.trust,
    minimumGeneration: priorGeneration, currentAdmissionFile, privateRuntimeDirectory: nativeRuntimeDir,
    maintenanceDirectory: maintenanceDir,
    ...(gen2UpgradeDigest ? { upgradeDigest: gen2UpgradeDigest } : {}),
  };
  await writePrivateFile(join(bindingDir, "web2-launch.json"), JSON.stringify(priorLaunch) + "\n");

  const pairingNonceDir = join(serviceDir, "pairing-nonces");
  await mkdir(pairingNonceDir, { recursive: true, mode: 0o700 });
  await chmod(pairingNonceDir, 0o700);
  const runtimeProfileFile = join(serviceDir, "web2-runtime-profile.json");
  await writePrivateFile(
    runtimeProfileFile,
    JSON.stringify({
      schema: "pirate.linux-web2-runtime/1", installationId: INSTALLATION_ID,
      backendConfigurationFile: join(priorReleaseRoot, "source/backend.ts"), wizardDirectory: wizardDir,
      pairingNonceDirectory: pairingNonceDir, frontPort: 18080, innerPort: 18081,
    }) + "\n",
  );

  const serviceConfigurationFile = join(serviceDir, "web2-local-installation.json");
  await writePrivateFile(
    serviceConfigurationFile,
    JSON.stringify({
      schema: "pirate.web2-local-installation/1", release: signedPriorBootstrap, trust: hostIssuer.trust,
      runtimeProfileFile,
    }) + "\n",
  );

  const keyAuthFile = join(serviceDir, "key-auth.bin");

  const backendConfig: Record<string, unknown> = {
    schema: "pirate.production-web2-bootstrap/1", installationId: INSTALLATION_ID,
    controlDirectory: controlDir, bootstrap: signedPriorBootstrap, trust: hostIssuer.trust,
    bindingPolicy: signedPriorPolicy, keyAuthenticationFile: keyAuthFile,
    keyAgent: {
      socket: join(serviceDir, "key-agent.sock"),
      web2SigningDirectory: signingDir,
    },
    managedInputsFile: join(serviceDir, "managed-inputs.json"),
    managedInputsTrust: makeEd25519Anchor("managed-inputs").trust,
    rpcTransportUrl: "https://rpc.example", signingOrigin: ORIGIN, wizardDirectory: wizardDir,
    media: { keyRef: "media-key-1", keyGeneration: 1 },
    speech: { keyRef: "speech-key-1", keyGeneration: 1 },
    dns: { serverIpv4: "1.1.1.1" },
    canonicalIngress: { port: 19443, caFile: upstreamCaFile },
    wizard: {
      notice: "Test notice", deployment: originalPlanBody.draft.deployment,
      configuration: originalPlanBody.draft.configuration, policy: hostedPolicyDoc,
    },
  };
  await writePrivateFile(join(serviceDir, "service-secrets/backend.json"), JSON.stringify(backendConfig) + "\n");


  const bundle = async (label: string) => {
    const dir = join(root, label);
    const { files, execution, sourceHashes } = candidate;
    const modules = (prefix: string) => Object.entries(files).filter(([name]) => name.startsWith(prefix))
      .map(([output, sha256]) => ({ source: join(dir, output), output, sha256 }));
    const item = (output: string) => ({ path: join(dir, output), sha256: files[output]! });
    const inputs = JSON.stringify({
      sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE, profile: "web2-first-song/1",
      backendModules: modules("source/"), toolchainModules: modules("toolchain/node_modules/"),
      wizardFiles: [{ source: join(dir, "wizard/index.html"), path: "index.html", sha256: files["wizard/index.html"] }],
      nativeModules: [{ ...item("database.worker.js"), output: "database.worker.js" }],
      node: item("toolchain/node"), native: item("workerd"), schema: item("workerd.capnp"),
      migrations: candidateMigrationPlan.migrations.map(({ name, sha256 }) => ({ name, sha256 })),
      web2Schema: candidateMigrationPlan.web2Schema.overlays.map(({ name, sha256 }) => ({ name, sha256 })),
      actorModules: [], licenses: [],
    });
    const buildInputsFile = join(dir, "inputs.json"), builtArtifactsFile = join(dir, "artifacts.json");
    const archiveFile = join(dir, "candidate.tar");
    const lockfiles = { web: join(dir, "web.json"), communityWizard: join(dir, "wizard.json") };
    await writePrivateFile(lockfiles.web, candidateLockWeb);
    await writePrivateFile(lockfiles.communityWizard, candidateLockWizard);
    await writePrivateFile(buildInputsFile, inputs);
    await writePrivateFile(builtArtifactsFile, JSON.stringify({
      releaseSchema: "pirate.complete-linux-web2-release/1", files, execution, sourceHashes,
      output: join(dir, "release"), inventorySha256: sha256(inputs), dockerExecuted: false, qualification: "UNRUN",
    }));
    await execute("tar", ["--format=gnu", "-cf", archiveFile, "-C", root, "release"]);
    await chmod(archiveFile, 0o600);
    return { buildInputsFile, builtArtifactsFile, archiveFile, lockfiles };
  };
  const nextGeneration = priorGeneration + 1;
  const successorContainers = [
    {
      key: "application",
      name: `pirate-web2-gen-${nextGeneration}`,
      configurationDigest: "dd".repeat(32),
    },
  ];

  // Compute expected targetDigest for approval and signing admissions fixture.
  const derivedTarget: InstalledTarget = {
    ...priorTarget,
    containers: [
      {
        ...priorTarget.containers[0]!,
        name: successorContainers[0]!.name, imageId: CANDIDATE_IMAGE_ID,
        configurationDigest: successorContainers[0]!.configurationDigest,
        argv: priorTarget.containers[0]!.argv.map((arg) =>
          arg.startsWith(priorReleaseRoot + "/")
            ? candidateReleaseRoot + arg.slice(priorReleaseRoot.length)
            : arg,
        ),
      },
    ],
  };
  const expectedTargetDigest = web2TargetDigest(derivedTarget, ingress, nativeRuntimeDir);
  const candidateIssuedAt = BASE_TIME - 10_000;
  const candidateExpiresAt =
    candidateIssuedAt + TEN_YEAR_OWNER_WINDOW_MS;
  const restartDeadlineAt = BASE_TIME + 3_600_000;
  const expectedParametersDigest = canonicalDigest({
    issuedAt: candidateIssuedAt, expiresAt: candidateExpiresAt, restartDeadlineAt, mirrors: null,
    privatePractice: null, extraStateRoots: null, serviceSpeech: null,
  });

  const approvalTrustFile = join(root, "external-approval", "approval-trust.json");
  await writePrivateFile(approvalTrustFile, JSON.stringify(approvalAuthority.trust) + "\n");

  const approvalBody: Web2ApprovedReleaseRecord = {
    schema: "pirate.web2-approved-release/1", releaseId: "web2-rel-2026-12-15",
    profile: "web2-first-song/1", sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
    imageId: CANDIDATE_IMAGE_ID, installedReleaseRoot: candidateReleaseRoot,
    targetDigest: expectedTargetDigest, parametersDigest: expectedParametersDigest,
    requiredControllerSigner: CONTROLLER_ACCOUNT.address,
    artifactDigest: candidate.artifactDigest as Hex, sourceDigest: candidate.sourceDigest as Hex,
    fileModesDigest: canonicalDigest(fileModes),
    lockfiles: {
      root: sha256(candidateLockRoot), web: sha256(candidateLockWeb),
      communityWizard: sha256(candidateLockWizard),
    },
    migrationPlanSha256: candidate.files["migration-plan.json"]!,
    web2SchemaOverlays: candidateMigrationPlan.web2Schema.overlays.map(
      ({ name, sha256: s }) => ({ name, sha256: s }),
    ),
    scope: {
      installationId: INSTALLATION_ID, origin: ORIGIN, communityId: COMMUNITY_ID,
      allowedPriorSourceHeads: [GEN1_SOURCE_HEAD], allowAppendOnlyMigrations: false,
    },
    issuedAt: BASE_TIME - 60_000, restartDeadlineAt,
  };
  const signedApproval = signRecord(approvalBody, approvalAuthority.trust, approvalAuthority.privateKey);
  const approvalRecordFile = join(root, "external-approval", "approved-release.json");
  await writePrivateFile(approvalRecordFile, JSON.stringify(signedApproval) + "\n");

  const paths = { bootstrapFile: join(root, "signed-bootstrap-\uFFFD.json"), bindingPolicyFile: join(root, "signed-policy.json") };
  const approvalKey = canonicalPublicKeyIdentity(approvalAuthority.trust);
  const config: Web2UpgradePrepareConfiguration & Web2ApprovedBuilds = {
    schema: "pirate.linux-web2-upgrade-prepare/1", serviceConfigurationFile,
    approval: { recordFile: approvalRecordFile, trustFile: approvalTrustFile, expectedTrustPublicKeySha256: approvalKey },
    primaryBuild: await bundle("primary"), pairedBuild: await bundle("paired"),
    candidate: { installedReleaseRoot: candidateReleaseRoot, imageId: CANDIDATE_IMAGE_ID, successorContainers,
      issuedAt: candidateIssuedAt, expiresAt: candidateExpiresAt, signingAdmissionPaths: paths },
    outputs: { outputDirectory: outputDir },
  };
  const file = join(root, "prepare.json");
  await writePrivateFile(file, JSON.stringify(config));
  const tools = await issuerTools(root);
  const prepared = await tools.prepare(file);
  const requestFile = prepared.outputPaths.signingRequestFile;
  const request = await readPrivateJSON<Web2UpgradeSigningRequest>(requestFile);
  const pin = sha256(await readFile(requestFile));
  const invoke = (requestPin = pin, key = approvalKey, plan = prepared.planDigest, dir = issuerDir) => tools.issue([
    "--issuer-dir", dir, "--prepare", file,
    "--plan", plan, "--request", requestPin, "--approval-key", key,
  ]);
  return { root, issuerDir, file, config, paths, request, requestFile, invoke, hostIssuer, candidateReleaseRoot, tools,
    currentAdmissionFile, approvalAuthority, signedApproval, approvalRecordFile };
}

for (const prior of [1, 2]) {
  test(`issuer verifies the installed generation ${prior} and signs only its approved successor`, async t => {
    const f = await fixture(t, prior);
    const { bootstrapFile, bindingPolicyFile } = f.paths;
    const admission = await readFile(f.currentAdmissionFile);
    const { stdout, stderr } = await f.invoke();
    const result = JSON.parse(stdout);
    assert.equal(result.generation, prior + 1);
    assert.equal(result.planDigest, f.request.planDigest);
    assert(!(stdout + stderr).includes(f.root));
    assert(!stdout.includes("signature"));
    for (const [path, expected] of [
      [bootstrapFile, f.request.successorBootstrapBody], [bindingPolicyFile, f.request.successorPolicyBody],
    ] as const) {
      const record = await readPrivateJSON<SignedRecord<unknown>>(path);
      assert.deepEqual(verifyRecord(record, f.hostIssuer.trust), expected);
      assert.equal((await lstat(path)).mode & 0o777, 0o600);
    }
    const before = await lstat(bootstrapFile);
    const policy = await readFile(bindingPolicyFile);
    await unlink(bindingPolicyFile);
    await f.invoke();
    assert.equal((await lstat(bootstrapFile)).ino, before.ino);
    assert.deepEqual(await readFile(bindingPolicyFile), policy);
    const retainedPolicy = await lstat(bindingPolicyFile);
    const bootstrap = await readFile(bootstrapFile);
    await unlink(bootstrapFile);
    // An active restore must also fence a partial retry with a valid retained policy.
    const restore = join(dirname(f.currentAdmissionFile), "web2-restore-journal.json");
    await writePrivateFile(restore, JSON.stringify({ phase: "restoring" }));
    await assert.rejects(f.invoke(), { code: 1, stdout: "", stderr: /web2_successor_issuer_refused/ });
    await assert.rejects(lstat(bootstrapFile), { code: "ENOENT" });
    assert.deepEqual(await readFile(bindingPolicyFile), policy);
    await unlink(restore);
    await f.invoke();
    assert.deepEqual(await readFile(bootstrapFile), bootstrap);
    assert.equal((await lstat(bindingPolicyFile)).ino, retainedPolicy.ino);
    const retainedBootstrap = await lstat(bootstrapFile);
    assert.deepEqual(JSON.parse((await f.invoke()).stdout), result);
    for (const [path, retained] of [[bootstrapFile, retainedBootstrap], [bindingPolicyFile, retainedPolicy]] as const) {
      const after = await lstat(path);
      assert.equal(after.ino, retained.ino);
      assert.equal(after.ctimeMs, retained.ctimeMs);
    }
    assert.deepEqual(await readFile(f.currentAdmissionFile), admission);

    const second = join(f.root, "second.json");
    await writePrivateFile(second, JSON.stringify({ ...f.config,
      signedInputs: { successorBootstrapFile: bootstrapFile, successorPolicyFile: bindingPolicyFile },
      outputs: { outputDirectory: join(f.root, "second") },
    }));
    const verified = await f.tools.prepare(second);
    assert.equal(verified.planDigest, f.request.planDigest);
    assert.deepEqual(await readFile(verified.outputPaths.signingRequestFile), await readFile(f.requestFile));
    assert.deepEqual(verified.missingSignatures, ["controllerApproval"]);
    t.diagnostic(JSON.stringify({ prior, generation: result.generation, planDigest: verified.planDigest,
      installed: process.env.PIRATE_TEST_SUCCESSOR_TOOLS !== undefined }));
  });
}

test("issuer signs a shipped release only under the digest that the operator gave", async t => {
  const f = await fixture(t, 1), body = f.signedApproval.body;
  const { approval: _approval, primaryBuild, pairedBuild: _paired, ...rest } = f.config;
  const shipped = await shipRelease(join(f.root, "shipment"), { ...primaryBuild, sourceHead: body.sourceHead, sourceTree: body.sourceTree,
    imageId: body.imageId, root: body.installedReleaseRoot, fileModesDigest: body.fileModesDigest, lockfiles: body.lockfiles });
  const file = join(f.root, "shipped.json"), outputDirectory = join(f.root, "shipped-review");
  await writePrivateFile(file, JSON.stringify({ ...rest, release: { ...shipped, restartDeadlineAt: body.restartDeadlineAt }, outputs: { outputDirectory } }));
  const prepared = await f.tools.prepare(file), pin = sha256(await readFile(prepared.outputPaths.signingRequestFile));
  const issue = (...release: string[]) => f.tools.issue(["--issuer-dir", f.issuerDir, "--prepare", file,
    "--plan", prepared.planDigest, "--request", pin, ...release]);
  for (const release of [["--shipment", "0".repeat(64)], ["--approval-key", canonicalPublicKeyIdentity(f.approvalAuthority.trust)]]) {
    await assert.rejects(issue(...release), { code: 1, stdout: "", stderr: /web2_successor_issuer_refused/ });
    await assert.rejects(lstat(f.paths.bootstrapFile), { code: "ENOENT" });
  }
  assert.equal(JSON.parse((await issue("--shipment", shipped.shipmentSha256)).stdout).generation, 2);
  assert.deepEqual(verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(f.paths.bootstrapFile), f.hostIssuer.trust),
    JSON.parse(await readFile(join(shipped.directory, "bootstrap-body.json"), "utf8")));

  // What `community-upgrade` asks about the same site, before and after that.
  const service = f.config.serviceConfigurationFile;
  const ask = async (action: string, input: object) => {
    const going = promisify(execFile)(process.execPath, [join(import.meta.dirname, "../deploy/linux/web2-upgrade-host-facts.ts"), action]);
    going.child.stdin!.end(JSON.stringify(input));
    return JSON.parse((await going).stdout);
  };
  const facts = await ask("facts", { current: service });
  assert.deepEqual([facts.service, facts.generation, facts.nextGeneration, facts.telegram], [service, 1, 2, null]);
  // What a new name needs. This site has none yet.
  assert.deepEqual([facts.names, facts.serverIpv4], [{ hns: false, ens: false }, "1.1.1.1"]);
  assert.match(facts.communityId, /^0x[0-9a-f]{64}$/i);
  assert(facts.containers.length > 0 && facts.databaseDirectory && facts.maintenanceDirectory);
  // The room that the command asks for, so that the way back has it too.
  assert.deepEqual(facts.databaseCopies, { maintenance: 3, database: 2 });
  // Read from this site's own folders, whatever this machine's disk has.
  const room = await ask("post-room", { service });
  assert(Number.isSafeInteger(room.left));
  assert.equal(room.low, room.left < 5 * 1024 ** 3);
  const { root: installedRoot } = JSON.parse(await readFile(join(shipped.directory, "bootstrap-body.json"), "utf8"));
  const unit = { installationId: facts.installationId, unitName: "site.service", serviceUser: userInfo().username, keyAgentUnit: "agent.service" };
  const units = await ask("web-unit", { service, bootstrap: f.paths.bootstrapFile, unit });
  assert.notEqual(facts.priorRoot, installedRoot);
  assert.match(units.old + units.new, /^[0-9a-f]{128}$/);
  assert.notEqual(units.old, units.new);
});

test("issuer refuses substituted authority, unsigned-body edits, path drift, revoked lineage and output conflicts", async t => {
  const f = await fixture(t, 1);
  const { bootstrapFile, bindingPolicyFile } = f.paths;
  const refused = async (command: ReturnType<typeof f.invoke>, conflict = false) => {
    await assert.rejects(command, (e: Error & { stdout?: string; stderr?: string }) =>
      e.stdout === "" && !!e.stderr?.includes('"error":"web2_successor_issuer_refused"') && !e.stderr.includes(f.root));
    await assert.rejects(lstat(bootstrapFile), { code: "ENOENT" });
    if (!conflict) await assert.rejects(lstat(bindingPolicyFile), { code: "ENOENT" });
  };
  await refused(f.invoke("0".repeat(64)));
  await refused(f.invoke(undefined, "0".repeat(64)));
  await refused(f.invoke(undefined, undefined, "0".repeat(64)));
  const wrongIssuer = join(f.root, "other-issuer");
  const otherIssuer = makeEd25519Anchor("other-issuer");
  await writePrivateFile(join(wrongIssuer, "issuer-public.json"), JSON.stringify({
    schema: "pirate.web2-host-issuer-public/1", trust: otherIssuer.trust,
    issuerDigest: canonicalPublicKeyIdentity(otherIssuer.trust),
  }));
  await refused(f.invoke(undefined, undefined, undefined, wrongIssuer));

  const original = await readFile(f.requestFile);
  // Invalid UTF-8 decodes to the same replacement character as the reviewed
  // output name, but the request no longer has the approved byte digest.
  function corrupt(bytes: Buffer) {
    const start = bytes.indexOf(Buffer.from("\uFFFD"));
    assert(start >= 0);
    const damaged = Buffer.concat([bytes.subarray(0, start), Buffer.from([0xff]), bytes.subarray(start + 3)]);
    assert.equal(damaged.toString("utf8"), bytes.toString("utf8"));
    assert.notEqual(sha256(damaged), sha256(bytes));
    return damaged;
  }
  await writePrivateFile(f.requestFile, corrupt(original));
  await refused(f.invoke());
  await writePrivateFile(f.requestFile, original);

  // Isolate strict decoding from the request pin. The approved request is
  // untouched when the same invalid byte occurs only in the configuration.
  const configBytes = await readFile(f.file);
  await writePrivateFile(f.file, corrupt(configBytes));
  await refused(f.invoke());
  await writePrivateFile(f.file, configBytes);
  for (const change of [
    { successorPolicyBody: { ...f.request.successorPolicyBody, generation: 1 } },
    { successorPolicyBody: { ...f.request.successorPolicyBody, generation: 3 } },
    { successorBootstrapBody: { ...f.request.successorBootstrapBody, root: f.root } },
    { expectedSigningAdmissions: [] },
  ]) {
    const changed = JSON.stringify({ ...f.request, ...change });
    await writePrivateFile(f.requestFile, changed);
    await refused(f.invoke(sha256(changed)));
  }
  await writePrivateFile(f.requestFile, original);

  const other = join(f.root, "redirected.json");
  await writePrivateFile(f.file, JSON.stringify({ ...f.config, candidate: { ...f.config.candidate,
    signingAdmissionPaths: { ...f.paths, bootstrapFile: other } } }));
  await refused(f.invoke());
  await assert.rejects(lstat(other), { code: "ENOENT" });
  await writePrivateFile(f.file, JSON.stringify(f.config));

  // Even a valid release approval from an unpinned third authority must fail.
  const substituted = signRecord(f.signedApproval.body, otherIssuer.trust, otherIssuer.privateKey);
  await writePrivateFile(f.config.approval.trustFile, JSON.stringify(otherIssuer.trust));
  await writePrivateFile(f.approvalRecordFile, JSON.stringify(substituted));
  await refused(f.invoke());
  await writePrivateFile(f.config.approval.trustFile, JSON.stringify(f.approvalAuthority.trust));
  const expired = signRecord({ ...f.signedApproval.body, restartDeadlineAt: Date.now() - 1 },
    f.approvalAuthority.trust, f.approvalAuthority.privateKey);
  await writePrivateFile(f.approvalRecordFile, JSON.stringify(expired));
  await refused(f.invoke());
  await writePrivateFile(f.approvalRecordFile, JSON.stringify(f.signedApproval));

  const previous = await readPrivateJSON<SignedRecord<Web2HostAdmission>>(f.currentAdmissionFile);
  await writePrivateFile(f.currentAdmissionFile, JSON.stringify(signRecord({
    ...previous.body, revokedPlanIds: ["web2-" + ENROLLMENT_ID.slice(2)],
  }, f.hostIssuer.trust, f.hostIssuer.privateKey)));
  await refused(f.invoke());
  await writePrivateFile(f.currentAdmissionFile, JSON.stringify(previous));

  // A genuine host signature on a different installed bootstrap is not a retry.
  const oldRelease = await readPrivateJSON<{ release: unknown }>(f.config.serviceConfigurationFile);
  const conflict = JSON.stringify(oldRelease.release);
  await writePrivateFile(bootstrapFile, conflict);
  await assert.rejects(f.invoke(), { code: 1, stdout: "", stderr: /web2_successor_issuer_refused/ });
  assert.equal(await readFile(bootstrapFile, "utf8"), conflict);
  await assert.rejects(lstat(bindingPolicyFile), { code: "ENOENT" });
  await unlink(bootstrapFile);
  await writePrivateFile(bindingPolicyFile, "null");
  await refused(f.invoke(), true);
  assert.equal(await readFile(bindingPolicyFile, "utf8"), "null");
  await unlink(bindingPolicyFile);
  await writePrivateFile(bindingPolicyFile, JSON.stringify(f.signedApproval));
  await refused(f.invoke(), true);
  await unlink(bindingPolicyFile);
  const module = join(f.candidateReleaseRoot, "application.mjs");
  await chmod(module, 0o600);
  await writeFile(module, "changed");
  await chmod(module, 0o444);
  await refused(f.invoke());
});
