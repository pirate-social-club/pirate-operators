/** Offline same-installation Linux Web2 state-preserving upgrade (generation N -> N+1).
 * Preserves immutable web2-original.json, native_application_original(singleton=1),
 * durable data roots, publishing activation, account/session, profile, post and media
 * across interrupted upgrades, lost Docker replies, retries, rollback, and cold restarts. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, readFile, realpath, rename, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Hex } from "viem";
import { canonical, CommunityError, insist } from "../../packages/community/common.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import type { LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  hash,
  privateDirectory,
  privateFile,
  processIdentity,
  sameProcess,
  syncDirectory,
  type OperationLease,
  type ProcessIdentity,
} from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import { pinOriginalFence } from "./final-fence-unlink.ts";
import type { NativeGraph } from "./full-native-config.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  verifyInstalledRelease,
  verifyWeb2BootstrapRelease,
  type FullRelease,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import {
  CONTAINER_START_BUDGET_MS,
  CONTAINER_STOP_BUDGET_MS,
  createLocalController,
} from "./local-target-controller.ts";
import { publicIngressFrom, type PublicIngress } from "./public-ingress.ts";
import type { Web2SchemaPlan } from "./web2-initialization.ts";
import { checkRegisteredInstallApproval } from "./web2-installation-reselection.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import { needsRegistrationWitness } from "./web2-plan-signing.ts";
import {
  authenticateWeb2Enrollment,
  ownWeb2ChainAuthority,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  optionalWeb2Record,
  retainWeb2Record,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";

export type Web2UpgradePhase =
  | "prepared"
  | "staged"
  | "stopping"
  | "stopped"
  | "rolling_back"
  | "retiring_prior"
  | "retired_prior"
  | "committed"
  | "creating"
  | "created"
  | "starting"
  | "completed";

export interface Web2UpgradePredecessorBaseline {
  schema: "pirate.web2-upgrade-baseline/1";
  communityId: string;
  canonicalOrigin: string;
  emptyFeed: boolean;
  samplePost?: {
    postId: Hex;
    proofSha256: string;
    audioRange: string;
    audioByteLength: number;
    audioRangeSha256: string;
  };
}

export interface Web2UpgradeJournal {
  schema: "pirate.web2-state-preserving-upgrade-journal/1";
  phase: Web2UpgradePhase;
  installationId: string;
  durableScope: string;
  originalPlanDigest: string;
  originalNativeDigest: string;
  previousGeneration: number;
  targetGeneration: number;
  previousReleaseSha256: string;
  targetReleaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  successorBootstrapDigest: string;
  controllerApprovalDigest: string;
  targetDigest: string;
  serviceConfigurationFile?: string;
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  upgradeDigest?: string;
  rollbackFromPhase?: Web2UpgradePhase;
  /** False while rollback has only recorded intent and not yet mutated any container,
   * host control file, or maintenance guard; true once any rollback effect may have begun. */
  rollbackEffectsApplied?: boolean;
}

export interface CompletedWeb2UpgradeReceipt {
  schema: "pirate.web2-state-preserving-upgrade-completed/1";
  installationId: string;
  durableScope: string;
  originalPlanDigest: string;
  originalDigest: string;
  previousGeneration: number;
  generation: number;
  previousReleaseSha256: string;
  releaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  successorBootstrapDigest: string;
  controllerApprovalDigest: string;
  targetDigest: string;
  serviceConfigurationFile?: string;
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  upgradeDigest: string;
}

interface StagedWeb2UpgradeArtifacts {
  schema: "pirate.web2-staged-upgrade-artifacts/1";
  originalNative: Web2NativeOriginal;
  upgrade: Web2NativeUpgrade;
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  admission: SignedRecord<Web2HostAdmission>;
  plan: SignedRecord<Web2InstallPlan>;
}

interface MigrationPlanFile {
  schema: "pirate.linux-migration-plan/1";
  qualificationOnly: true;
  releaseSha256: string;
  migrations: Array<{ name: string; sha256: string }>;
  web2Schema: Web2SchemaPlan;
}

export interface Web2UpgradeReadbackExpectation {
  /** Expected published post ID verified visible on /api/feed, /proof, and Range /audio after start. */
  expectedPostId?: Hex;
  /** Optional HTTP Range header for /api/public/posts/<id>/audio (default "bytes=0-1023"). */
  expectedPostAudioRange?: string;
  /** Expected lowercase 64-hex SHA-256 of the verified audio byte range. */
  expectedPostAudioRangeSha256?: string;
  /** Optional mode-0600 local file containing a Cookie header for runtime-only private
   * /api/session and /api/profile/owner continuity checks against the internal upstream.
   * Never persisted to receipts, journals, or outcomes. */
  sessionCookieFile?: string;
  /** Expected authenticated authorId (0x-prefixed hex) on /api/session when sessionCookieFile is supplied. */
  expectedSessionAuthorId?: Hex;
  /** Expected owner profile displayName on /api/profile/owner when sessionCookieFile is supplied. */
  expectedProfileDisplayName?: string;
  /** Maximum time to wait for the newly started internal upstream TLS server to become ready (ms). */
  timeoutMs?: number;
}

export interface Web2StatePreservingUpgradeInputs {
  lease: OperationLease;
  trust: TrustAnchor;
  chain: Web2ChainAuthority;
  now: () => number;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap: SignedRecord<Web2BootstrapRelease>;
  successorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  controllerApproval: Web2InstallationPlanCommitment;
  /** Optional persisted private operator boot entry (web2-local-installation.json)
   * whose sibling web2-runtime-profile.json and service-secrets/backend.json are
   * validated pre-stop and atomically promoted to the verified successor after
   * durable upgrade completion, with crash/retry reconciliation. */
  serviceConfigurationFile?: string;
  readback?: Web2UpgradeReadbackExpectation;
  signRelease(body: FullRelease): Promise<SignedRecord<FullRelease>>;
  signApplicationRelease(
    body: Web2NativeOriginal["release"]["body"],
  ): Promise<Web2NativeOriginal["release"]>;
  signAdmission(
    body: Web2HostAdmission,
  ): Promise<SignedRecord<Web2HostAdmission>>;
  signProfile(
    body: Web2InstallPlan,
    generation: number,
    registrationWitness?: Hex,
  ): Promise<SignedRecord<Web2InstallPlan>>;
}

export interface Web2StatePreservingUpgradeOutcome {
  installationId: string;
  previousGeneration: number;
  generation: number;
  originalDigest: string;
  upgradeDigest: string;
  previousReleaseSha256: string;
  releaseSha256: string;
}

const PHASE_ORDER: Record<Web2UpgradePhase, number> = {
  prepared: 0,
  staged: 1,
  stopping: 2,
  stopped: 3,
  rolling_back: 3,
  retiring_prior: 4,
  retired_prior: 5,
  committed: 6,
  creating: 7,
  created: 8,
  starting: 9,
  completed: 10,
};

async function writeAtomicPrivateJson(path: string, value: unknown) {
  await privateDirectory(dirname(path));
  const temporary = path + ".tmp-" + randomBytes(12).toString("hex");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

export function extractConfiguredMirrors(
  graph: Omit<NativeGraph, "directoryRuntimeBinding">,
): string[] {
  const mirrorBindings = graph.applicationBindings.filter(
    (b) => b.name === "COMMUNITY_MIRRORS_JSON",
  );
  if (!mirrorBindings.length) return [];
  insist(
    mirrorBindings.length === 1 && typeof mirrorBindings[0]!.text === "string",
    "invalid_community_mirrors",
    400,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(mirrorBindings[0]!.text);
  } catch {
    throw new CommunityError("invalid_community_mirrors", 400);
  }
  if (!Array.isArray(parsed) || parsed.length > 16)
    throw new CommunityError("invalid_community_mirrors", 400);
  const cids = parsed.map((entry) => {
    if (typeof entry !== "string" || !entry || entry.startsWith("ipfs://"))
      throw new CommunityError("invalid_community_mirrors", 400);
    try {
      return ipfsUri("ipfs://" + entry).slice(7);
    } catch {
      throw new CommunityError("invalid_community_mirrors", 400);
    }
  });
  if (new Set(cids).size !== cids.length)
    throw new CommunityError("invalid_community_mirrors", 400);
  return cids;
}

async function readVerifiedMigrationPlan(
  path: string,
  expectedSha256?: string,
): Promise<MigrationPlanFile> {
  assert(
    (await realpath(path)) === path,
    "web2_upgrade_migration_plan_symlink_refused",
  );
  const bytes = await readFile(path);
  assert(
    bytes.length <= 16 * 1024 ** 2,
    "web2_upgrade_migration_plan_too_large",
  );
  if (expectedSha256 !== undefined)
    assert.equal(
      hash(bytes),
      expectedSha256,
      "web2_upgrade_migration_plan_digest_changed",
    );
  const plan = JSON.parse(bytes.toString("utf8")) as MigrationPlanFile;
  insist(
    plan?.schema === "pirate.linux-migration-plan/1" &&
      plan.qualificationOnly === true &&
      typeof plan.releaseSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(plan.releaseSha256) &&
      Array.isArray(plan.migrations) &&
      plan.migrations.length > 0 &&
      plan.web2Schema?.schema === "pirate.linux-web2-schema/1",
    "web2_upgrade_migration_plan_invalid",
    409,
  );
  return plan;
}

async function releaseMaintenanceGuard(
  maintenanceDirectory: string,
  signal: AbortSignal,
) {
  const guardPath = join(maintenanceDirectory, "maintenance-guard.json");
  let fence: Awaited<ReturnType<typeof pinOriginalFence>>;
  try {
    fence = await pinOriginalFence(guardPath, 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    await fence.issueUnlink(signal);
    await fence.syncParent();
  } finally {
    await fence.close();
  }
}

function validatePolicyContinuity(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  installationId: string,
) {
  insist(
    prior.schema === "pirate.web2-runtime-binding-policy/1" &&
      successor.schema === "pirate.web2-runtime-binding-policy/1" &&
      prior.installationId === installationId &&
      successor.installationId === installationId &&
      successor.target.installationId === installationId &&
      successor.graph.installationId === installationId &&
      successor.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      successor.bootstrapSourceDigest === bootstrap.sourceDigest &&
      successor.graph.releaseRoot === bootstrap.root &&
      successor.graph.stateRoots.configuration === successor.bindingDirectory,
    "web2_upgrade_policy_invalid",
    409,
  );
  insist(
    Number.isSafeInteger(prior.generation) &&
      prior.generation > 0 &&
      Number.isSafeInteger(successor.generation) &&
      successor.generation > prior.generation,
    "web2_upgrade_generation_not_increasing",
    409,
  );
  insist(
    successor.origin === prior.origin &&
      successor.hostFingerprint === prior.hostFingerprint &&
      successor.graph.durableScope === prior.graph.durableScope &&
      successor.bindingDirectory === prior.bindingDirectory &&
      successor.currentAdmissionFile === prior.currentAdmissionFile &&
      successor.nativeRuntimeDirectory === prior.nativeRuntimeDirectory &&
      successor.target.daemonId === prior.target.daemonId &&
      successor.target.stateRoot === prior.target.stateRoot &&
      successor.target.maintenanceDirectory ===
        prior.target.maintenanceDirectory &&
      successor.target.resourceDirectory === prior.target.resourceDirectory,
    "web2_upgrade_installation_identity_changed",
    409,
  );
  // All persistent state roots MUST remain identical (in-place state preservation).
  for (const role of [
    "configuration",
    "database",
    "objects",
    "jobs",
    "scheduler",
    "readiness",
  ]) {
    insist(
      typeof prior.graph.stateRoots[role] === "string" &&
        successor.graph.stateRoots[role] === prior.graph.stateRoots[role],
      "web2_upgrade_state_root_changed",
      409,
    );
  }
  // Compare successor target container specs against local signed predecessor material.
  insist(
    successor.target.containers.length === prior.target.containers.length &&
      successor.target.containers.length > 0,
    "web2_upgrade_target_container_topology_changed",
    409,
  );
  const durableRootSet = new Set([
    prior.graph.stateRoots.configuration!,
    prior.graph.stateRoots.database!,
    prior.graph.stateRoots.objects!,
    prior.graph.stateRoots.jobs!,
    prior.graph.stateRoots.scheduler!,
    prior.graph.stateRoots.readiness!,
  ]);
  for (const priorSpec of prior.target.containers) {
    const nextSpec = successor.target.containers.find(
      (c) => c.key === priorSpec.key,
    );
    insist(
      nextSpec !== undefined &&
        nextSpec.ingress === priorSpec.ingress &&
        nextSpec.user === priorSpec.user &&
        canonical(nextSpec.roles) === canonical(priorSpec.roles) &&
        canonical(nextSpec.ports) === canonical(priorSpec.ports),
      "web2_upgrade_target_container_spec_mismatch",
      409,
    );
    // Every durable state mount on the prior container must remain mounted at the exact same path.
    for (const priorMount of priorSpec.mounts) {
      if (!durableRootSet.has(priorMount.source)) continue;
      const matchingMount = nextSpec.mounts.find(
        (m) =>
          m.source === priorMount.source &&
          m.target === priorMount.target &&
          m.readOnly === priorMount.readOnly,
      );
      insist(
        matchingMount !== undefined,
        "web2_upgrade_target_durable_mount_changed",
        409,
      );
    }
    // Packaged entrypoint must live under the successor release root, and the
    // launch configuration argument must resolve inside a mounted container path.
    const launchArg = nextSpec.argv[nextSpec.argv.length - 1] ?? "";
    const launchMounted = nextSpec.mounts.some(
      (m) => launchArg === m.target || launchArg.startsWith(m.target + "/"),
    );
    insist(
      (nextSpec.argv[0] ?? "").startsWith(successor.graph.releaseRoot + "/") &&
        launchMounted,
      "web2_upgrade_target_packaged_argv_invalid",
      409,
    );
  }
  const ownerBindingNames = [
    "COMMUNITY_NAME",
    "PLAN_ID",
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
    "NATIVE_APPLICATION_ORIGINAL_JSON",
    "NATIVE_APPLICATION_UPGRADE_JSON",
    "NATIVE_READBACK_KEY",
  ];
  insist(
    !successor.graph.applicationBindings.some((b) =>
      ownerBindingNames.includes(b.name),
    ),
    "web2_upgrade_reserved_binding_refused",
    409,
  );
  return extractConfiguredMirrors(successor.graph);
}

function buildPlanSummary(plan: Web2InstallPlan): LinuxWeb2PlanSummary {
  return {
    planId: plan.planId,
    planDigest: canonicalDigest(plan),
    installationId: plan.installationId,
    binding: {
      generation: plan.generation,
      planId: plan.planId,
      durableScope: plan.durableScope,
      releaseArtifactDigest: plan.releaseArtifactDigest as Hex,
      releaseSourceDigest: plan.releaseSourceDigest as Hex,
      targetDigest: plan.targetDigest,
      hostFingerprint: plan.hostFingerprint,
    },
    summary: {
      name: plan.draft.name,
      origin: plan.draft.origin,
      communityId: plan.draft.enrollment.communityId,
      controller: plan.draft.configuration.controller,
      publisher: plan.draft.configuration.publisher,
      registrationTransaction:
        plan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
          ? plan.enrollment.transactionHash
          : null,
      verifiedListing: false,
      namesEnabled: false,
      learningEnabled: false,
      danceEnabled: false,
    },
  };
}

interface UpstreamHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

async function fetchUpstreamHttps(
  ingress: PublicIngress,
  ca: Buffer,
  path: string,
  headers: Record<string, string>,
  timeoutMs = 5_000,
): Promise<UpstreamHttpResponse> {
  const upstream = new URL(ingress.upstream);
  const hostHeader = new URL(ingress.origin).host;
  return new Promise<UpstreamHttpResponse>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port),
        path,
        method: "GET",
        ca,
        servername: ingress.upstreamServerName,
        rejectUnauthorized: true,
        timeout: timeoutMs,
        headers: {
          host: hostHeader,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 2 * 1024 * 1024) {
            req.destroy(new Error("web2_upgrade_readback_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.once("error", reject);
        res.once("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () =>
      req.destroy(new Error("web2_upgrade_readback_timeout")),
    );
    req.end();
  });
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

interface Web2InitializeReceipt {
  schema: "pirate.web2-initialize-receipt/1";
  installationId: string;
  durableScope: string;
  generation: number;
  planDigest: string;
  artifactDigest: string;
  releaseSha256: string;
  originalDigest: string;
  upgradeDigest: string | null;
  reply: {
    initialized?: boolean;
    upgraded?: boolean;
    generation?: number;
    upgradeDigest?: string;
    releaseSha256?: string;
  };
}

export function validatePredecessorBaseline(
  baseline: unknown,
  expectedCommunityId: string,
  expectedOrigin: string,
): Web2UpgradePredecessorBaseline {
  insist(
    baseline !== null && typeof baseline === "object",
    "web2_upgrade_baseline_invalid",
    409,
  );
  const b = baseline as Web2UpgradePredecessorBaseline;
  insist(
    b.schema === "pirate.web2-upgrade-baseline/1" &&
      b.communityId === expectedCommunityId &&
      b.canonicalOrigin === expectedOrigin &&
      typeof b.emptyFeed === "boolean",
    "web2_upgrade_baseline_invalid",
    409,
  );
  if (b.emptyFeed) {
    insist(b.samplePost === undefined, "web2_upgrade_baseline_invalid", 409);
    return b;
  }
  insist(
    b.samplePost !== undefined &&
      typeof b.samplePost === "object" &&
      b.samplePost !== null &&
      typeof b.samplePost.postId === "string" &&
      /^0x[a-f0-9]{64}$/i.test(b.samplePost.postId) &&
      typeof b.samplePost.proofSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(b.samplePost.proofSha256) &&
      typeof b.samplePost.audioRange === "string" &&
      /^bytes=[0-9]+-[0-9]+$/.test(b.samplePost.audioRange) &&
      Number.isSafeInteger(b.samplePost.audioByteLength) &&
      b.samplePost.audioByteLength > 0 &&
      typeof b.samplePost.audioRangeSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(b.samplePost.audioRangeSha256),
    "web2_upgrade_baseline_invalid",
    409,
  );
  return b;
}

async function capturePredecessorBaseline(input: {
  ingress: PublicIngress;
  expectedOrigin: string;
  expectedCommunityId: Hex;
  expectedPostId?: Hex;
  expectedPostAudioRange?: string;
  expectedPostAudioRangeSha256?: string;
  sessionCookieFile?: string;
  expectedSessionAuthorId?: Hex;
  expectedProfileDisplayName?: string;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}): Promise<Web2UpgradePredecessorBaseline> {
  assert(
    (await realpath(input.ingress.upstreamCaFile)) ===
      input.ingress.upstreamCaFile,
    "web2_upgrade_upstream_ca_symlink_refused",
  );
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  const audioRange = input.expectedPostAudioRange ?? "bytes=0-1023";
  insist(
    /^bytes=[0-9]+-[0-9]+$/.test(audioRange),
    "web2_upgrade_readback_audio_expectation_invalid",
    400,
  );
  if (input.expectedPostAudioRangeSha256 !== undefined) {
    insist(
      input.expectedPostId !== undefined &&
        /^[a-f0-9]{64}$/.test(input.expectedPostAudioRangeSha256),
      "web2_upgrade_readback_audio_expectation_invalid",
      400,
    );
  }
  if (
    input.expectedSessionAuthorId !== undefined ||
    input.expectedProfileDisplayName !== undefined
  ) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_required",
      400,
    );
  }
  let sessionCookieBuffer: Buffer | undefined;
  let sessionCookieHeader: string | undefined;
  if (input.sessionCookieFile !== undefined) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_invalid",
      400,
    );
    const cookieFile = await privateFile(input.sessionCookieFile, 8192);
    try {
      sessionCookieBuffer = await cookieFile.readFile();
    } finally {
      await cookieFile.close();
    }
    sessionCookieHeader = sessionCookieBuffer.toString("utf8").trim();
    insist(
      sessionCookieHeader.length > 0 &&
        !/[\r\n\x00]/.test(sessionCookieHeader),
      "web2_upgrade_readback_session_cookie_invalid",
      400,
    );
  }

  const externalOrigin = "https://mirror-readback.invalid";
  const deadline = Date.now() + Math.min(input.timeoutMs, 15_000);
  let lastError: unknown;
  try {
    while (Date.now() <= deadline) {
      await input.checkLive();
      try {
        const clientRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/.well-known/pirate-client.json",
          { origin: externalOrigin },
        );
        insist(
          clientRes.status === 200,
          "web2_upgrade_baseline_client_unavailable",
          503,
        );
        const clientJson = JSON.parse(clientRes.body.toString("utf8")) as {
          canonicalOrigin?: string;
          communityId?: string;
        };
        insist(
          clientJson.canonicalOrigin === input.expectedOrigin &&
            clientJson.communityId === input.expectedCommunityId,
          "web2_upgrade_baseline_identity_mismatch",
          503,
        );

        const communityRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/public/community",
          { origin: externalOrigin },
        );
        insist(
          communityRes.status === 200,
          "web2_upgrade_baseline_community_unavailable",
          503,
        );
        const communityJson = JSON.parse(
          communityRes.body.toString("utf8"),
        ) as { communityId?: string };
        insist(
          communityJson.communityId === input.expectedCommunityId,
          "web2_upgrade_baseline_community_mismatch",
          503,
        );

        const feedRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/feed",
          { origin: externalOrigin },
        );
        insist(
          feedRes.status === 200,
          "web2_upgrade_baseline_feed_unavailable",
          503,
        );
        const feedJson = JSON.parse(feedRes.body.toString("utf8")) as {
          posts?: Array<{ manifest?: { postId?: string } }>;
        };
        insist(
          Array.isArray(feedJson.posts),
          "web2_upgrade_baseline_feed_invalid",
          503,
        );

        let samplePost: Web2UpgradePredecessorBaseline["samplePost"];
        if (input.expectedPostId !== undefined) {
          insist(
            feedJson.posts.length > 0,
            "web2_upgrade_baseline_expected_post_missing",
            503,
          );
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${input.expectedPostId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200,
            "web2_upgrade_baseline_proof_unavailable",
            503,
          );
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${input.expectedPostId}/audio`,
            { origin: externalOrigin, range: audioRange },
          );
          insist(
            audioRes.status === 206 && audioRes.body.length > 0,
            "web2_upgrade_baseline_audio_unavailable",
            503,
          );
          const audioSha = hash(audioRes.body);
          if (input.expectedPostAudioRangeSha256 !== undefined) {
            insist(
              audioSha === input.expectedPostAudioRangeSha256,
              "web2_upgrade_baseline_audio_digest_mismatch",
              503,
            );
          }
          samplePost = {
            postId: input.expectedPostId,
            proofSha256: hash(proofRes.body),
            audioRange,
            audioByteLength: audioRes.body.length,
            audioRangeSha256: audioSha,
          };
        } else if (feedJson.posts.length > 0) {
          // Bounded single-post baseline capture (no unbounded feed crawl).
          const firstPostId = feedJson.posts[0]?.manifest?.postId;
          insist(
            typeof firstPostId === "string" &&
              /^0x[a-f0-9]{64}$/i.test(firstPostId),
            "web2_upgrade_baseline_feed_invalid",
            503,
          );
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${firstPostId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200,
            "web2_upgrade_baseline_proof_unavailable",
            503,
          );
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${firstPostId}/audio`,
            { origin: externalOrigin, range: audioRange },
          );
          insist(
            audioRes.status === 206 && audioRes.body.length > 0,
            "web2_upgrade_baseline_audio_unavailable",
            503,
          );
          samplePost = {
            postId: firstPostId as Hex,
            proofSha256: hash(proofRes.body),
            audioRange,
            audioByteLength: audioRes.body.length,
            audioRangeSha256: hash(audioRes.body),
          };
        }

        if (sessionCookieHeader !== undefined) {
          const authSessionRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/session",
            { cookie: sessionCookieHeader },
          );
          insist(
            authSessionRes.status === 200 &&
              headerValue(
                authSessionRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_baseline_private_session_unavailable",
            503,
          );
          const authSessionJson = JSON.parse(
            authSessionRes.body.toString("utf8"),
          ) as { authenticated?: boolean; authorId?: string };
          insist(
            authSessionJson.authenticated === true &&
              (input.expectedSessionAuthorId === undefined ||
                authSessionJson.authorId === input.expectedSessionAuthorId),
            "web2_upgrade_baseline_private_session_mismatch",
            503,
          );
          const ownerProfileRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/profile/owner",
            { cookie: sessionCookieHeader },
          );
          insist(
            ownerProfileRes.status === 200 &&
              headerValue(
                ownerProfileRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_baseline_private_profile_unavailable",
            503,
          );
          const ownerProfileJson = JSON.parse(
            ownerProfileRes.body.toString("utf8"),
          ) as { profile?: { displayName?: string } };
          if (input.expectedProfileDisplayName !== undefined) {
            insist(
              ownerProfileJson.profile?.displayName ===
                input.expectedProfileDisplayName,
              "web2_upgrade_baseline_private_profile_mismatch",
              503,
            );
          }
        }

        return validatePredecessorBaseline(
          {
            schema: "pirate.web2-upgrade-baseline/1",
            communityId: input.expectedCommunityId,
            canonicalOrigin: input.expectedOrigin,
            emptyFeed: samplePost === undefined,
            ...(samplePost ? { samplePost } : {}),
          },
          input.expectedCommunityId,
          input.expectedOrigin,
        );
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await delay(100);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("web2_upgrade_baseline_capture_failed");
  } finally {
    sessionCookieBuffer?.fill(0);
    sessionCookieHeader = undefined;
  }
}

interface ServiceBootPromotionPlan {
  serviceConfigurationFile: string;
  runtimeProfileFile: string;
  backendConfigurationFile: string;
  promote(lease: OperationLease): Promise<void>;
}

const PRODUCTION_BACKEND_CONFIG_KEYS = [
  "bindingPolicy",
  "bootstrap",
  "canonicalIngress",
  "controlDirectory",
  "dns",
  "installationId",
  "keyAgent",
  "keyAuthenticationFile",
  "managedInputsFile",
  "managedInputsTrust",
  "media",
  "rpcTransportUrl",
  "schema",
  "signingOrigin",
  "trust",
  "wizard",
  "wizardDirectory",
];

async function validateAndPlanServiceBootPromotion(input: {
  serviceConfigurationFile: string;
  installationId: string;
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap: SignedRecord<Web2BootstrapRelease>;
  successorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
}): Promise<ServiceBootPromotionPlan> {
  const { serviceConfigurationFile, installationId, trust } = input;
  insist(
    typeof serviceConfigurationFile === "string" &&
      isAbsolute(serviceConfigurationFile) &&
      normalize(serviceConfigurationFile) === serviceConfigurationFile &&
      serviceConfigurationFile !== "/",
    "web2_upgrade_service_boot_entry_invalid",
    400,
  );
  const serviceDir = dirname(serviceConfigurationFile);
  await privateDirectory(serviceDir);

  const priorPolicyBody = verifyRecord(input.priorPolicy, trust);
  const successorBootstrapBody = verifyRecord(input.successorBootstrap, trust);
  const successorPolicyBody = verifyRecord(input.successorPolicy, trust);
  const priorBackendPath = join(
    priorPolicyBody.graph.releaseRoot,
    "source/backend.ts",
  );
  const successorBackendPath = join(
    successorBootstrapBody.root,
    "source/backend.ts",
  );
  const expectedTrustDigest = canonicalDigest(trust);

  const localConfig = await readPrivateJSON<{
    schema: string;
    release: SignedRecord<Web2BootstrapRelease>;
    trust: TrustAnchor;
    runtimeProfileFile: string;
  }>(serviceConfigurationFile, 16 * 1024 ** 2);
  insist(
    localConfig.schema === "pirate.web2-local-installation/1" &&
      Object.keys(localConfig).sort().join(",") ===
        "release,runtimeProfileFile,schema,trust" &&
      canonicalDigest(localConfig.trust) === expectedTrustDigest,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const localRelease = verifyRecord(localConfig.release, trust);
  const localMatchesPrior =
    localRelease.schema === "pirate.linux-web2-bootstrap-release/1" &&
    localRelease.root === priorPolicyBody.graph.releaseRoot &&
    localRelease.artifactDigest === priorPolicyBody.bootstrapArtifactDigest &&
    localRelease.sourceDigest === priorPolicyBody.bootstrapSourceDigest;
  const localMatchesSuccessor =
    canonicalDigest(localConfig.release) ===
    canonicalDigest(input.successorBootstrap);
  insist(
    localMatchesPrior || localMatchesSuccessor,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );

  const runtimeProfileFile = localConfig.runtimeProfileFile;
  insist(
    typeof runtimeProfileFile === "string" &&
      isAbsolute(runtimeProfileFile) &&
      normalize(runtimeProfileFile) === runtimeProfileFile &&
      runtimeProfileFile !== "/",
    "web2_upgrade_service_boot_entry_invalid",
    409,
  );
  await privateDirectory(dirname(runtimeProfileFile));
  const rawRuntimeProfile = await readPrivateJSON<Record<string, unknown>>(
    runtimeProfileFile,
    65536,
  );
  insist(
    rawRuntimeProfile.schema === "pirate.linux-web2-runtime/1",
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const parsedRuntimeProfile = linuxCreateRuntimeProfileFrom({
    ...rawRuntimeProfile,
    schema: "pirate.linux-create-runtime/1",
  });
  insist(
    parsedRuntimeProfile.installationId === installationId &&
      (parsedRuntimeProfile.backendConfigurationFile === priorBackendPath ||
        parsedRuntimeProfile.backendConfigurationFile === successorBackendPath),
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );

  const backendConfigurationFile = join(serviceDir, "service-secrets/backend.json");
  await privateDirectory(dirname(backendConfigurationFile));
  const backendConfig = await readPrivateJSON<Record<string, unknown>>(
    backendConfigurationFile,
    16 * 1024 ** 2,
  );
  insist(
    backendConfig.schema === "pirate.production-web2-bootstrap/1" &&
      Object.keys(backendConfig).sort().join(",") ===
        PRODUCTION_BACKEND_CONFIG_KEYS.join(",") &&
      backendConfig.installationId === installationId &&
      canonicalDigest(backendConfig.trust) === expectedTrustDigest,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const backendBootstrapRec =
    backendConfig.bootstrap as SignedRecord<Web2BootstrapRelease>;
  const backendPolicyRec =
    backendConfig.bindingPolicy as SignedRecord<Web2RuntimeBindingPolicy>;
  const screenedBackend = JSON.stringify(
    backendConfig,
    function (this: unknown, key, value: unknown) {
      if (
        this === backendBootstrapRec?.body &&
        (key === "files" || key === "sourceHashes") &&
        value !== null &&
        typeof value === "object"
      )
        return Object.values(value);
      return value;
    },
  );
  insist(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(screenedBackend),
    "production_issuer_private_key_refused",
    400,
  );
  const backendBootstrap = verifyRecord(backendBootstrapRec, trust);
  const backendBootstrapMatchesPrior =
    backendBootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    backendBootstrap.root === priorPolicyBody.graph.releaseRoot &&
    backendBootstrap.artifactDigest === priorPolicyBody.bootstrapArtifactDigest &&
    backendBootstrap.sourceDigest === priorPolicyBody.bootstrapSourceDigest;
  const backendBootstrapMatchesSuccessor =
    canonicalDigest(backendBootstrapRec) ===
    canonicalDigest(input.successorBootstrap);
  const backendPolicyMatchesPrior =
    canonicalDigest(backendPolicyRec) === canonicalDigest(input.priorPolicy);
  const backendPolicyMatchesSuccessor =
    canonicalDigest(backendPolicyRec) === canonicalDigest(input.successorPolicy);
  insist(
    (backendBootstrapMatchesPrior && backendPolicyMatchesPrior) ||
      (backendBootstrapMatchesSuccessor && backendPolicyMatchesSuccessor),
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );

  const promotedBackend = {
    ...structuredClone(backendConfig),
    bootstrap: structuredClone(input.successorBootstrap),
    bindingPolicy: structuredClone(input.successorPolicy),
  };
  const promotedRuntimeProfile = {
    ...structuredClone(rawRuntimeProfile),
    backendConfigurationFile: successorBackendPath,
  };
  const promotedLocalConfig = {
    ...structuredClone(localConfig),
    release: structuredClone(input.successorBootstrap),
  };

  return {
    serviceConfigurationFile,
    runtimeProfileFile,
    backendConfigurationFile,
    async promote(lease: OperationLease) {
      await lease.assertHeld();
      await privateDirectory(serviceDir);
      await privateDirectory(dirname(runtimeProfileFile));
      await privateDirectory(dirname(backendConfigurationFile));
      const desiredBackendDigest = canonicalDigest(promotedBackend);
      const desiredProfileDigest = canonicalDigest(promotedRuntimeProfile);
      const desiredLocalDigest = canonicalDigest(promotedLocalConfig);

      // Promote bottom-up so the top-level boot entry flips LAST only after
      // backend.json and web2-runtime-profile.json already match gen N+1.
      const currentBackend = await readPrivateJSON<unknown>(
        backendConfigurationFile,
        16 * 1024 ** 2,
      );
      let wroteAny = false;
      if (canonicalDigest(currentBackend) !== desiredBackendDigest) {
        await writeAtomicPrivateJson(backendConfigurationFile, promotedBackend);
        wroteAny = true;
      }
      const currentProfile = await readPrivateJSON<unknown>(
        runtimeProfileFile,
        65536,
      );
      if (canonicalDigest(currentProfile) !== desiredProfileDigest) {
        await writeAtomicPrivateJson(runtimeProfileFile, promotedRuntimeProfile);
        wroteAny = true;
      }
      const currentLocal = await readPrivateJSON<unknown>(
        serviceConfigurationFile,
        16 * 1024 ** 2,
      );
      if (canonicalDigest(currentLocal) !== desiredLocalDigest) {
        await writeAtomicPrivateJson(
          serviceConfigurationFile,
          promotedLocalConfig,
        );
        wroteAny = true;
      }

      // Re-read and verify exact promoted digests on disk.
      assert.equal(
        canonicalDigest(
          await readPrivateJSON<unknown>(backendConfigurationFile, 16 * 1024 ** 2),
        ),
        desiredBackendDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      assert.equal(
        canonicalDigest(await readPrivateJSON<unknown>(runtimeProfileFile, 65536)),
        desiredProfileDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      assert.equal(
        canonicalDigest(
          await readPrivateJSON<unknown>(serviceConfigurationFile, 16 * 1024 ** 2),
        ),
        desiredLocalDigest,
        "web2_upgrade_service_boot_promotion_verify_failed",
      );
      if (wroteAny) {
        await lease.record("web2-upgrade-service-boot-promoted", {
          installationId,
          generation: successorPolicyBody.generation,
          releaseArtifactDigest: successorBootstrapBody.artifactDigest,
          serviceConfigurationFile,
        });
      }
    },
  };
}

/** Real post-start verification against the newly started generation N+1
 * internal container TLS upstream (distinct from canonical public HTTPS ingress
 * and any later unmodified browser-CID check). Requires BOTH the launcher's
 * durable initialize receipt (proving actual maintenance.bootstrap initialize
 * upgraded D1 to exact upgradeDigest) AND internal upstream TLS readback
 * (bootstrap mirrors + CORS, public community/feed/post/proof/audio bound to
 * the pre-stop predecessor baseline + optional caller expectations, cross-origin
 * /api/session isolation, and optional runtime-only private session/profile
 * continuity read from a mode-0600 cookie file without persisting any secrets). */
async function verifyStartedUpstreamReadback(input: {
  ingress: PublicIngress;
  readinessDirectory: string;
  installationId: string;
  durableScope: string;
  generation: number;
  releaseSha256: string;
  originalDigest: string;
  upgradeDigest: string;
  expectedOrigin: string;
  expectedCommunityId: Hex;
  expectedMirrors: readonly string[];
  predecessorBaseline?: Web2UpgradePredecessorBaseline;
  expectedPostId?: Hex;
  expectedPostAudioRange?: string;
  expectedPostAudioRangeSha256?: string;
  sessionCookieFile?: string;
  expectedSessionAuthorId?: Hex;
  expectedProfileDisplayName?: string;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}) {
  assert(
    (await realpath(input.ingress.upstreamCaFile)) ===
      input.ingress.upstreamCaFile,
    "web2_upgrade_upstream_ca_symlink_refused",
  );
  const ca = await readFile(input.ingress.upstreamCaFile);
  assert.equal(
    hash(ca),
    input.ingress.upstreamCaSha256,
    "web2_upgrade_upstream_ca_changed",
  );
  if (input.expectedPostAudioRangeSha256 !== undefined) {
    insist(
      input.expectedPostId !== undefined &&
        /^[a-f0-9]{64}$/.test(input.expectedPostAudioRangeSha256),
      "web2_upgrade_readback_audio_expectation_invalid",
      400,
    );
  }
  if (
    input.expectedSessionAuthorId !== undefined ||
    input.expectedProfileDisplayName !== undefined
  ) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_required",
      400,
    );
  }
  let sessionCookieBuffer: Buffer | undefined;
  let sessionCookieHeader: string | undefined;
  if (input.sessionCookieFile !== undefined) {
    insist(
      typeof input.sessionCookieFile === "string" &&
        input.sessionCookieFile.startsWith("/"),
      "web2_upgrade_readback_session_cookie_file_invalid",
      400,
    );
    const cookieFile = await privateFile(input.sessionCookieFile, 8192);
    try {
      sessionCookieBuffer = await cookieFile.readFile();
    } finally {
      await cookieFile.close();
    }
    sessionCookieHeader = sessionCookieBuffer.toString("utf8").trim();
    insist(
      sessionCookieHeader.length > 0 &&
        !/[\r\n\x00]/.test(sessionCookieHeader),
      "web2_upgrade_readback_session_cookie_invalid",
      400,
    );
  }
  const externalOrigin = "https://mirror-readback.invalid";
  const initReceiptPath = join(
    input.readinessDirectory,
    "web2-initialize-receipt.json",
  );
  const deadline = Date.now() + input.timeoutMs;
  let lastError: unknown;

  try {
    while (Date.now() <= deadline) {
      await input.checkLive();
      try {
        const initReceipt =
          await optionalWeb2Record<Web2InitializeReceipt>(initReceiptPath);
        insist(
          initReceipt !== null &&
            initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
            initReceipt.installationId === input.installationId &&
            initReceipt.durableScope === input.durableScope &&
            initReceipt.generation === input.generation &&
            initReceipt.releaseSha256 === input.releaseSha256 &&
            initReceipt.originalDigest === input.originalDigest &&
            initReceipt.upgradeDigest === input.upgradeDigest &&
            initReceipt.reply?.initialized === true &&
            initReceipt.reply?.upgraded === true &&
            initReceipt.reply?.generation === input.generation &&
            initReceipt.reply?.upgradeDigest === input.upgradeDigest,
          "web2_upgrade_initialize_receipt_missing_or_mismatch",
          503,
        );
        const clientRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/.well-known/pirate-client.json",
          { origin: externalOrigin },
        );
        insist(
          clientRes.status === 200,
          "web2_upgrade_readback_client_unavailable",
          503,
        );
        insist(
          headerValue(clientRes.headers, "access-control-allow-origin") === "*" &&
            headerValue(clientRes.headers, "access-control-allow-credentials") ===
              undefined,
          "web2_upgrade_readback_cors_mismatch",
          503,
        );
        const clientJson = JSON.parse(clientRes.body.toString("utf8")) as {
          canonicalOrigin?: string;
          communityId?: string;
          mirrors?: string[];
        };
        insist(
          clientJson.canonicalOrigin === input.expectedOrigin &&
            clientJson.communityId === input.expectedCommunityId &&
            Array.isArray(clientJson.mirrors) &&
            canonical(clientJson.mirrors) === canonical(input.expectedMirrors),
          "web2_upgrade_readback_mirrors_mismatch",
          503,
        );

        const communityRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/public/community",
          { origin: externalOrigin },
        );
        insist(
          communityRes.status === 200 &&
            headerValue(communityRes.headers, "access-control-allow-origin") ===
              "*",
          "web2_upgrade_readback_community_unavailable",
          503,
        );
        const communityJson = JSON.parse(
          communityRes.body.toString("utf8"),
        ) as { communityId?: string };
        insist(
          communityJson.communityId === input.expectedCommunityId,
          "web2_upgrade_readback_community_mismatch",
          503,
        );

        const feedRes = await fetchUpstreamHttps(input.ingress, ca, "/api/feed", {
          origin: externalOrigin,
        });
        insist(
          feedRes.status === 200 &&
            headerValue(feedRes.headers, "access-control-allow-origin") === "*",
          "web2_upgrade_readback_feed_unavailable",
          503,
        );
        const feedJson = JSON.parse(feedRes.body.toString("utf8")) as {
          posts?: Array<{ manifest?: { postId?: string } }>;
        };
        insist(
          Array.isArray(feedJson.posts),
          "web2_upgrade_readback_feed_invalid",
          503,
        );

        const verifiedBaseline = input.predecessorBaseline
          ? validatePredecessorBaseline(
              input.predecessorBaseline,
              input.expectedCommunityId,
              input.expectedOrigin,
            )
          : undefined;

        const verifyPostProofAndAudio = async (check: {
          postId: Hex;
          expectedProofSha256?: string;
          audioRange: string;
          expectedAudioByteLength?: number;
          expectedAudioRangeSha256?: string;
          missingCode: string;
        }) => {
          insist(feedJson.posts!.length > 0, check.missingCode, 503);
          const proofRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${check.postId}/proof`,
            { origin: externalOrigin },
          );
          insist(
            proofRes.status === 200 &&
              headerValue(proofRes.headers, "access-control-allow-origin") ===
                "*",
            proofRes.status === 404
              ? check.missingCode
              : "web2_upgrade_readback_proof_unavailable",
            503,
          );
          if (check.expectedProofSha256 !== undefined) {
            insist(
              hash(proofRes.body) === check.expectedProofSha256,
              "web2_upgrade_readback_baseline_proof_mismatch",
              503,
            );
          }
          const audioRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            `/api/public/posts/${check.postId}/audio`,
            {
              origin: externalOrigin,
              range: check.audioRange,
            },
          );
          insist(
            audioRes.status === 206 &&
              headerValue(audioRes.headers, "access-control-allow-origin") ===
                "*" &&
              headerValue(
                audioRes.headers,
                "access-control-allow-credentials",
              ) === undefined &&
              audioRes.body.length > 0,
            audioRes.status === 404
              ? check.missingCode
              : "web2_upgrade_readback_audio_unavailable",
            503,
          );
          if (check.expectedAudioByteLength !== undefined) {
            insist(
              audioRes.body.length === check.expectedAudioByteLength,
              "web2_upgrade_readback_audio_digest_mismatch",
              503,
            );
          }
          if (check.expectedAudioRangeSha256 !== undefined) {
            insist(
              hash(audioRes.body) === check.expectedAudioRangeSha256,
              "web2_upgrade_readback_audio_digest_mismatch",
              503,
            );
          }
        };

        if (verifiedBaseline && !verifiedBaseline.emptyFeed) {
          const sample = verifiedBaseline.samplePost!;
          await verifyPostProofAndAudio({
            postId: sample.postId,
            expectedProofSha256: sample.proofSha256,
            audioRange: sample.audioRange,
            expectedAudioByteLength: sample.audioByteLength,
            expectedAudioRangeSha256: sample.audioRangeSha256,
            missingCode: "web2_upgrade_readback_baseline_post_missing",
          });
        } else if (!verifiedBaseline && feedJson.posts.length > 0 && !input.expectedPostId) {
          insist(false, "web2_upgrade_readback_expected_post_required", 503);
        }

        if (
          input.expectedPostId &&
          (!verifiedBaseline ||
            verifiedBaseline.emptyFeed ||
            verifiedBaseline.samplePost?.postId !== input.expectedPostId ||
            input.expectedPostAudioRange !== undefined ||
            input.expectedPostAudioRangeSha256 !== undefined)
        ) {
          await verifyPostProofAndAudio({
            postId: input.expectedPostId,
            audioRange: input.expectedPostAudioRange ?? "bytes=0-1023",
            expectedAudioRangeSha256: input.expectedPostAudioRangeSha256,
            missingCode: "web2_upgrade_readback_post_missing",
          });
        }

        const sessionCorsRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          "/api/session",
          { origin: externalOrigin },
        );
        insist(
          headerValue(sessionCorsRes.headers, "access-control-allow-origin") ===
            undefined,
          "web2_upgrade_readback_session_cors_leak",
          503,
        );

        if (sessionCookieHeader !== undefined) {
          const authSessionRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/session",
            { cookie: sessionCookieHeader },
          );
          insist(
            authSessionRes.status === 200 &&
              headerValue(
                authSessionRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_readback_private_session_unavailable",
            503,
          );
          const authSessionJson = JSON.parse(
            authSessionRes.body.toString("utf8"),
          ) as { authenticated?: boolean; authorId?: string };
          insist(
            authSessionJson.authenticated === true &&
              (input.expectedSessionAuthorId === undefined ||
                authSessionJson.authorId === input.expectedSessionAuthorId),
            "web2_upgrade_readback_private_session_mismatch",
            503,
          );

          const ownerProfileRes = await fetchUpstreamHttps(
            input.ingress,
            ca,
            "/api/profile/owner",
            { cookie: sessionCookieHeader },
          );
          insist(
            ownerProfileRes.status === 200 &&
              headerValue(
                ownerProfileRes.headers,
                "access-control-allow-origin",
              ) === undefined,
            "web2_upgrade_readback_private_profile_unavailable",
            503,
          );
          const ownerProfileJson = JSON.parse(
            ownerProfileRes.body.toString("utf8"),
          ) as { profile?: { displayName?: string } };
          if (input.expectedProfileDisplayName !== undefined) {
            insist(
              ownerProfileJson.profile?.displayName ===
                input.expectedProfileDisplayName,
              "web2_upgrade_readback_private_profile_mismatch",
              503,
            );
          }
        }
        return;
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await delay(100);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("web2_upgrade_readback_failed");
  } finally {
    sessionCookieBuffer?.fill(0);
    sessionCookieHeader = undefined;
  }
}

function matchesCompletedReceipt(
  receipt: CompletedWeb2UpgradeReceipt,
  expected: Omit<
    CompletedWeb2UpgradeReceipt,
    "schema" | "upgradeDigest" | "predecessorBaseline"
  >,
): boolean {
  const {
    schema: receiptSchema,
    upgradeDigest: _u,
    predecessorBaseline: _b,
    ...saved
  } = receipt;
  return (
    receiptSchema === "pirate.web2-state-preserving-upgrade-completed/1" &&
    canonical(saved) === canonical(expected)
  );
}

async function reclaimMaintenanceGuardForRetry(
  directory: string,
  lease: OperationLease,
) {
  await lease.assertHeld();
  await privateDirectory(directory);
  const guardPath = join(directory, "maintenance-guard.json");
  let prior: {
    schema?: string;
    installationId?: string;
    operationId?: string;
    intent?: { sha256?: string };
    holder?: ProcessIdentity;
  };
  try {
    const file = await privateFile(guardPath, 65536);
    try {
      prior = JSON.parse((await file.readFile()).toString("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  assert(
    prior.schema === "pirate.maintenance-guard/1" &&
      prior.installationId === lease.installationId,
    "maintenance_guard_installation_mismatch",
  );
  if (
    prior.operationId === lease.operationId &&
    prior.intent?.sha256 === lease.intentRef.sha256 &&
    JSON.stringify(prior.holder) === JSON.stringify(lease.holder)
  ) {
    return;
  }
  if (prior.holder && prior.holder.hostPid !== process.pid) {
    const current = await processIdentity(prior.holder.hostPid);
    assert(
      !sameProcess(prior.holder, current),
      "maintenance_original_owner_still_active",
    );
  }
  await writeAtomicPrivateJson(guardPath, {
    schema: "pirate.maintenance-guard/1",
    installationId: lease.installationId,
    operationId: lease.operationId,
    intent: lease.intentRef,
    holder: lease.holder,
  });
  await lease.record("web2-upgrade-maintenance-guard-reclaimed", {
    previousOperationId: prior.operationId ?? null,
    operationId: lease.operationId,
  });
}

async function cleanupStagingFiles(
  planDirectory: string,
  paths: readonly string[],
) {
  for (const path of paths) await rm(path, { force: true });
  await syncDirectory(planDirectory);
}

/** Execute a crash-safe, state-preserving same-installation Linux Web2 upgrade.
 * Refuses invalid authority, foreign trust, schema drift, active rollback, or
 * conflicting retries before stopping any running writer. Reconciles lost stop,
 * rm, create, completion-tail, and post-completion retries idempotently. */
export async function executeWeb2StatePreservingUpgrade(
  inputs: Web2StatePreservingUpgradeInputs,
  signal?: AbortSignal,
): Promise<Web2StatePreservingUpgradeOutcome> {
  const {
    lease,
    now,
    signRelease,
    signApplicationRelease,
    signAdmission,
    signProfile,
  } = inputs;
  const captured = structuredClone({
    trust: inputs.trust,
    priorPolicy: inputs.priorPolicy,
    successorBootstrap: inputs.successorBootstrap,
    successorPolicy: inputs.successorPolicy,
    controllerApproval: inputs.controllerApproval,
    serviceConfigurationFile: inputs.serviceConfigurationFile,
    readback: inputs.readback,
  });
  const chain = ownWeb2ChainAuthority(inputs.chain);

  const checkLeaseAndSignal = async () => {
    assert(!signal?.aborted, "web2_upgrade_cancelled");
    await lease.assertHeld();
  };
  const checkLive = async () => {
    await checkLeaseAndSignal();
    const t = now();
    assert(
      Number.isSafeInteger(t) &&
        successorPolicy.issuedAt <= t &&
        t < successorPolicy.expiresAt,
      "web2_upgrade_policy_expired",
    );
  };

  // --- Stage 0: Read-only preflight, local artifact & completion verification (ZERO stops!) ---
  await lease.assertHeld();
  const priorPolicy = verifyRecord(captured.priorPolicy, captured.trust);
  const successorPolicy = verifyRecord(
    captured.successorPolicy,
    captured.trust,
  );
  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.successorBootstrap,
    captured.trust,
  );
  const expectedMirrors = validatePolicyContinuity(
    priorPolicy,
    successorPolicy,
    bootstrap,
    lease.installationId,
  );

  const ingress = publicIngressFrom(successorPolicy.ingress);
  assert(ingress.origin === successorPolicy.origin, "web2_upgrade_origin_mismatch");
  const targetDigest = web2TargetDigest(
    successorPolicy.target,
    ingress,
    successorPolicy.nativeRuntimeDirectory,
  );

  const planDirectory = successorPolicy.bindingDirectory;
  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const stagedBoundPath = join(planDirectory, "web2-upgrade-bound-runtime.json");
  const stagedAdmissionPath = join(planDirectory, "web2-upgrade-admission.json");
  const priorAdmissionBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-admission.json",
  );
  const priorLaunchBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-launch.json",
  );
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const completedPath = join(planDirectory, "web2-upgrade-completed.json");
  const activationFile = join(
    dirname(successorPolicy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  // Keep journalPath LAST so crash between cleanup deletions never leaves
  // orphaned staged files without a journal or regresses phase on retry.
  const transientPaths = [
    stagedPath,
    stagedBoundPath,
    stagedAdmissionPath,
    priorAdmissionBackupPath,
    priorLaunchBackupPath,
    journalPath,
  ];

  // Read immutable GEN-1 original plan and verify against trust anchor.
  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, captured.trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === lease.installationId &&
      originalPlan.durableScope === successorPolicy.graph.durableScope &&
      originalPlan.hostFingerprint === successorPolicy.hostFingerprint &&
      originalPlan.draft.origin === successorPolicy.origin,
    "web2_upgrade_original_plan_changed",
    409,
  );

  // Verify existing publishing activation (if present) stays valid against immutable original.
  let hasPublishingActivation = false;
  try {
    const rawActivation = await readPrivateText(activationFile);
    if (rawActivation.length > 0) {
      web2PublishingActivationBody(
        verifyRecord(
          JSON.parse(rawActivation) as SignedRecord<unknown>,
          captured.trust,
        ),
        originalPlan,
      );
      hasPublishingActivation = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Read installed launch config and reconstruct or read immutable GEN-1 Web2NativeOriginal (never altered!).
  const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath,
    16 * 1024 ** 2,
  );
  const existingRelease = verifyRecord(existingLaunch.release, captured.trust);
  const preservedOwnerBindingNames = new Set([
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
  ]);
  const preservedOwnerBindings = existingRelease.graph.applicationBindings
    .filter((b) => preservedOwnerBindingNames.has(b.name))
    .map((b) => structuredClone(b));

  let originalNative =
    await optionalWeb2Record<Web2NativeOriginal>(originalNativePath);
  const committedUpgrade =
    await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  if (!originalNative) {
    insist(
      existingLaunch.upgradeDigest === undefined,
      "web2_upgrade_original_native_missing",
      409,
    );
    originalNative = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
  }
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);

  // Verify exact migration & Web2 schema overlay equality before stopping anything.
  const priorMigrationPlan = await readVerifiedMigrationPlan(
    priorPolicy.graph.migrationPlanFile,
  );
  const successorMigrationPlan = await readVerifiedMigrationPlan(
    successorPolicy.graph.migrationPlanFile,
    bootstrap.files["migration-plan.json"],
  );
  insist(
    canonical(
      priorMigrationPlan.migrations.map(({ name, sha256 }) => ({ name, sha256 })),
    ) ===
      canonical(
        successorMigrationPlan.migrations.map(({ name, sha256 }) => ({
          name,
          sha256,
        })),
      ) &&
      canonical(priorMigrationPlan.web2Schema) ===
        canonical(successorMigrationPlan.web2Schema),
    "web2_upgrade_schema_drift_refused",
    409,
  );

  const serviceBootPromotion = captured.serviceConfigurationFile
    ? await validateAndPlanServiceBootPromotion({
        serviceConfigurationFile: captured.serviceConfigurationFile,
        installationId: lease.installationId,
        trust: captured.trust,
        priorPolicy: captured.priorPolicy,
        successorBootstrap: captured.successorBootstrap,
        successorPolicy: captured.successorPolicy,
      })
    : undefined;

  const baseJournal: Omit<
    Web2UpgradeJournal,
    | "phase"
    | "upgradeDigest"
    | "rollbackFromPhase"
    | "rollbackEffectsApplied"
    | "predecessorBaseline"
  > = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    targetGeneration: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    targetReleaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
  };

  const expectedReceiptBase: Omit<
    CompletedWeb2UpgradeReceipt,
    "schema" | "upgradeDigest" | "predecessorBaseline"
  > = {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
  };

  const makeOutcome = (upgradeDigest: string): Web2StatePreservingUpgradeOutcome => ({
    installationId: lease.installationId,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    originalDigest: originalNativeDigest,
    upgradeDigest,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
  });

  // Verify local durable completion evidence BEFORE requiring live policy expiry
  // or fresh remote chain authority so lost replies and cleanup-tail retries
  // recover offline without repeating any signing or container effects.
  const existingCompleted =
    await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(completedPath);
  let journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  if (existingCompleted) {
    if (matchesCompletedReceipt(existingCompleted, expectedReceiptBase)) {
      insist(
        committedUpgrade !== null,
        "web2_upgrade_completed_record_missing",
        409,
      );
      const verifiedCommitted = await web2NativeUpgrade(
        nativeCanonical(committedUpgrade),
        nativeCanonical(originalNative),
      );
      insist(
        verifiedCommitted.upgradeDigest === existingCompleted.upgradeDigest,
        "web2_upgrade_completed_digest_mismatch",
        409,
      );
      if (journal) {
        const {
          phase: _p,
          upgradeDigest: _u,
          rollbackFromPhase: _r,
          rollbackEffectsApplied: _e,
          predecessorBaseline: savedJournalBaseline,
          ...savedBase
        } = journal;
        insist(
          canonical(savedBase) === canonical(baseJournal),
          "web2_upgrade_journal_conflict",
          409,
        );
        if (
          savedJournalBaseline !== undefined &&
          existingCompleted.predecessorBaseline !== undefined
        ) {
          insist(
            canonical(savedJournalBaseline) ===
              canonical(existingCompleted.predecessorBaseline),
            "web2_upgrade_baseline_mismatch",
            409,
          );
        }
      }
      const completedBaseline = existingCompleted.predecessorBaseline
        ? validatePredecessorBaseline(
            existingCompleted.predecessorBaseline,
            originalPlan.draft.enrollment.communityId,
            successorPolicy.origin,
          )
        : undefined;
      const successorController = await createLocalController(
        successorPolicy.target,
        lease,
      );
      try {
        const state = await successorController.inspect(
          signal ?? AbortSignal.timeout(45_000),
        );
        assert(
          state.resources.every((r) => r.actual?.State.Running === true),
          "web2_upgrade_completed_container_not_running",
        );
      } finally {
        await successorController.dispose();
      }
      await verifyStartedUpstreamReadback({
        ingress,
        readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
        installationId: lease.installationId,
        durableScope: successorPolicy.graph.durableScope,
        generation: successorPolicy.generation,
        releaseSha256: successorMigrationPlan.releaseSha256,
        originalDigest: originalNativeDigest,
        upgradeDigest: existingCompleted.upgradeDigest,
        expectedOrigin: successorPolicy.origin,
        expectedCommunityId: originalPlan.draft.enrollment.communityId,
        expectedMirrors,
        predecessorBaseline: completedBaseline,
        expectedPostId: captured.readback?.expectedPostId,
        expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
        expectedPostAudioRangeSha256:
          captured.readback?.expectedPostAudioRangeSha256,
        sessionCookieFile: captured.readback?.sessionCookieFile,
        expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
        expectedProfileDisplayName:
          captured.readback?.expectedProfileDisplayName,
        timeoutMs: captured.readback?.timeoutMs ?? 30_000,
        checkLive: checkLeaseAndSignal,
      });
      if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
      await cleanupStagingFiles(planDirectory, transientPaths);
      return makeOutcome(existingCompleted.upgradeDigest);
    }
    if (existingCompleted.generation >= successorPolicy.generation) {
      insist(false, "web2_upgrade_completed_conflict", 409);
    }
  }

  // Not already completed: require live policy window and fresh remote chain authority.
  await checkLive();

  // Re-authenticate on-chain registration at fresh safe block and verify controller approval.
  let registrationWitness: Hex | undefined;
  const freshEvidence = await authenticateWeb2Enrollment(
    chain,
    originalPlan.draft,
    (raw) => {
      if (needsRegistrationWitness(originalPlan.draft))
        registrationWitness = raw;
    },
  );
  if (
    originalPlan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
  ) {
    insist(
      freshEvidence.transactionHash === originalPlan.enrollment.transactionHash &&
        freshEvidence.registrationBlock ===
          originalPlan.enrollment.registrationBlock &&
        freshEvidence.registrationBlockHash ===
          originalPlan.enrollment.registrationBlockHash &&
        freshEvidence.configurationRevision ===
          originalPlan.enrollment.configurationRevision &&
        freshEvidence.configurationSha256 ===
          originalPlan.enrollment.configurationSha256,
      "web2_upgrade_registration_lineage_changed",
      409,
    );
  }

  const successorPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: originalPlan.planId,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    draft: originalPlan.draft,
    releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest,
    ...(originalPlan.publishingAttachmentDigest
      ? { publishingAttachmentDigest: originalPlan.publishingAttachmentDigest }
      : {}),
    targetDigest,
    hostFingerprint: successorPolicy.hostFingerprint,
    enrollment: freshEvidence,
    registrationAuthority: originalPlan.registrationAuthority,
  };
  await checkRegisteredInstallApproval(
    chain,
    originalPlan.draft,
    buildPlanSummary(successorPlanBody),
    captured.controllerApproval,
    freshEvidence,
  );

  // Verify previous generation continuity (either gen 1 original or an existing committed upgrade).
  let previousPlanDigest: string;
  let previousUpgradeDigest: string | undefined;
  if (priorPolicy.generation === originalPlan.generation) {
    previousPlanDigest = nativeDigest(originalPlan);
  } else {
    insist(committedUpgrade !== null, "web2_upgrade_prior_record_missing", 409);
    const verifiedPrior = await web2NativeUpgrade(
      nativeCanonical(committedUpgrade),
      nativeCanonical(originalNative),
    );
    insist(
      verifiedPrior.upgrade.record.body.generation === priorPolicy.generation,
      "web2_upgrade_prior_generation_mismatch",
      409,
    );
    previousPlanDigest = nativeDigest(verifiedPrior.upgrade.record.body);
    previousUpgradeDigest = verifiedPrior.upgradeDigest;
  }

  let predecessorBaseline: Web2UpgradePredecessorBaseline;
  if (journal) {
    const {
      phase: _p,
      upgradeDigest: _u,
      rollbackFromPhase: _r,
      rollbackEffectsApplied: _e,
      predecessorBaseline: savedJournalBaseline,
      ...savedBase
    } = journal;
    insist(
      canonical(savedBase) === canonical(baseJournal) &&
        Object.hasOwn(PHASE_ORDER, journal.phase),
      "web2_upgrade_journal_conflict",
      409,
    );
    predecessorBaseline = validatePredecessorBaseline(
      savedJournalBaseline,
      originalPlan.draft.enrollment.communityId,
      priorPolicy.origin,
    );
    if (journal.phase === "rolling_back") {
      // Distinguish zero rollback effects (e.g. crash or racing-start refusal before
      // any container/file/guard mutation) from a partially applied rollback.
      if (
        journal.rollbackEffectsApplied === false &&
        journal.rollbackFromPhase !== undefined &&
        journal.rollbackFromPhase !== "rolling_back" &&
        Object.hasOwn(PHASE_ORDER, journal.rollbackFromPhase)
      ) {
        if (PHASE_ORDER[journal.rollbackFromPhase] >= PHASE_ORDER.committed) {
          insist(
            committedUpgrade !== null,
            "web2_upgrade_rollback_in_progress",
            409,
          );
        }
        const restored: Web2UpgradeJournal = {
          ...baseJournal,
          predecessorBaseline,
          phase: journal.rollbackFromPhase,
          ...(journal.upgradeDigest
            ? { upgradeDigest: journal.upgradeDigest }
            : {}),
        };
        await writeAtomicPrivateJson(journalPath, restored);
        await lease.record("web2-upgrade-zero-effect-rollback-cleared", {
          installationId: lease.installationId,
          restoredPhase: restored.phase,
        });
        journal = restored;
      } else {
        insist(false, "web2_upgrade_rollback_in_progress", 409);
      }
    }
  } else {
    // Run host fingerprint check and capture the live predecessor baseline
    // (single bounded post/proof/fixed-range audio digest or legitimately empty
    // feed, zero secrets) BEFORE creating journal or stopping anything.
    const preflightController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      const host = await preflightController.inspectHost(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        host.supported && host.fingerprint === successorPolicy.hostFingerprint,
        "web2_upgrade_host_changed",
      );
    } finally {
      await preflightController.dispose();
    }
    predecessorBaseline = await capturePredecessorBaseline({
      ingress: publicIngressFrom(priorPolicy.ingress),
      expectedOrigin: priorPolicy.origin,
      expectedCommunityId: originalPlan.draft.enrollment.communityId,
      expectedPostId: captured.readback?.expectedPostId,
      expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
      expectedPostAudioRangeSha256:
        captured.readback?.expectedPostAudioRangeSha256,
      sessionCookieFile: captured.readback?.sessionCookieFile,
      expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
      expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
      timeoutMs: captured.readback?.timeoutMs ?? 30_000,
      checkLive,
    });
    journal = { ...baseJournal, predecessorBaseline, phase: "prepared" };
    await writeAtomicPrivateJson(journalPath, journal);
    await lease.record("web2-upgrade-prepared", journal);
  }

  const advance = async (phase: Web2UpgradePhase, upgradeDigest?: string) => {
    journal = {
      ...journal!,
      phase,
      ...(upgradeDigest ? { upgradeDigest } : {}),
    };
    await writeAtomicPrivateJson(journalPath, journal);
  };

  const buildGraph = (): NativeGraph => ({
    ...structuredClone(successorPolicy.graph),
    directoryRuntimeBinding: JSON.stringify(originalPlan.draft.deployment),
    applicationBindings: [
      ...structuredClone(successorPolicy.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: originalPlan.draft.name },
      { name: "PLAN_ID", text: originalPlan.draft.deployment.planId },
      ...preservedOwnerBindings.map((b) => structuredClone(b)),
      ...(hasPublishingActivation
        ? [{ name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile }]
        : []),
    ],
  });

  // --- Stage 1: Sign & stage successor artifacts + pre-stop Docker/config preflight (ZERO stops!) ---
  let staged = await optionalWeb2Record<StagedWeb2UpgradeArtifacts>(stagedPath);
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.staged) {
    await checkLive();
    // Preserve exact signed prior host admission and launch config BEFORE any stop
    // or Stage 4 commit so rollback can recover if gen-2 create/start fails prior to D1 transition.
    const priorAdmissionRecord = await readPrivateJSON<
      SignedRecord<Web2HostAdmission>
    >(successorPolicy.currentAdmissionFile, 16 * 1024 ** 2);
    const verifiedPriorAdmission = verifyRecord(
      priorAdmissionRecord,
      captured.trust,
    );
    insist(
      verifiedPriorAdmission.generation === priorPolicy.generation &&
        verifiedPriorAdmission.installationId === lease.installationId,
      "web2_upgrade_prior_admission_mismatch",
      409,
    );
    await retainWeb2Record(
      planDirectory,
      "web2-upgrade-prior-admission",
      priorAdmissionRecord,
    );
    await retainWeb2Record(
      planDirectory,
      "web2-upgrade-prior-launch",
      existingLaunch,
    );
    const graph = buildGraph();
    const releaseBody: FullRelease = {
      ...structuredClone(bootstrap),
      schema: "pirate.complete-linux-web2-release/1",
      graph,
      requiredRoles: graph.requiredRoles,
    };
    const admissionBody: Web2HostAdmission = {
      schema: "pirate.linux-web2-host-admission/1",
      installationId: lease.installationId,
      directoryInstallationId: originalPlan.draft.enrollment.installationId,
      communityId: originalPlan.draft.enrollment.communityId,
      generation: successorPolicy.generation,
      issuedAt: now(),
      expiresAt: successorPolicy.expiresAt,
      hostFingerprint: successorPolicy.hostFingerprint,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(originalPlan.draft),
      revokedPlanIds: [],
    };
    // Sign sequentially so the managed key agent's full-release and
    // application-release 28k+ file verifications do not contend on disk I/O.
    const signedRelease = await signRelease(structuredClone(releaseBody));
    const signedAppRelease = await signApplicationRelease(
      web2ApplicationReleaseBody(releaseBody),
    );
    const signedAdmission = await signAdmission(structuredClone(admissionBody));
    assert(
      canonicalDigest(verifyRecord(signedRelease, captured.trust)) ===
        canonicalDigest(releaseBody) &&
        canonicalDigest(verifyRecord(signedAppRelease, captured.trust)) ===
          canonicalDigest(web2ApplicationReleaseBody(releaseBody)) &&
        canonicalDigest(verifyRecord(signedAdmission, captured.trust)) ===
          canonicalDigest(admissionBody),
      "web2_upgrade_signer_changed_body",
    );
    await verifyInstalledRelease(signedRelease, captured.trust);

    await writeAtomicPrivateJson(stagedBoundPath, {
      schema: "pirate.web2-bound-runtime/1",
      release: signedRelease,
      applicationRelease: signedAppRelease,
      admission: signedAdmission,
    });
    await writeAtomicPrivateJson(stagedAdmissionPath, signedAdmission);

    const signedPlan = await signProfile(
      structuredClone(successorPlanBody),
      successorPlanBody.generation,
      registrationWitness,
    );
    assert(
      canonicalDigest(verifyRecord(signedPlan, captured.trust)) ===
        canonicalDigest(successorPlanBody),
      "web2_upgrade_signer_changed_body",
    );

    const upgradeRecord: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest: originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      previousPlanDigest,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      ...(previousUpgradeDigest ? { previousUpgradeDigest } : {}),
      releaseSha256: successorMigrationPlan.releaseSha256,
      record: signedPlan,
      release: signedAppRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
    const verifiedUpgrade = await web2NativeUpgrade(
      nativeCanonical(upgradeRecord),
      nativeCanonical(originalNative),
    );
    staged = {
      schema: "pirate.web2-staged-upgrade-artifacts/1",
      originalNative,
      upgrade: upgradeRecord,
      release: signedRelease,
      applicationRelease: signedAppRelease,
      admission: signedAdmission,
      plan: signedPlan,
    };
    await writeAtomicPrivateJson(stagedPath, staged);
    await advance("staged", verifiedUpgrade.upgradeDigest);
    await lease.record("web2-upgrade-staged", {
      upgradeDigest: verifiedUpgrade.upgradeDigest,
      generation: successorPolicy.generation,
    });
  } else if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    // Never re-sign once phase >= staged; require intact staged artifacts before commit.
    insist(staged !== null, "web2_upgrade_staged_artifacts_missing", 409);
    const verifiedStaged = await web2NativeUpgrade(
      nativeCanonical(staged.upgrade),
      nativeCanonical(staged.originalNative),
    );
    insist(
      verifiedStaged.originalDigest === originalNativeDigest &&
        (!journal.upgradeDigest ||
          verifiedStaged.upgradeDigest === journal.upgradeDigest),
      "web2_upgrade_staged_artifacts_changed",
      409,
    );
    await verifyInstalledRelease(staged.release, captured.trust);
  }

  let upgradeDigest: string;
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    assert(staged, "web2_upgrade_staged_artifacts_missing");
    upgradeDigest = nativeDigest(staged.upgrade);
  } else {
    // Recovery in committed/creating/created/starting/completed: verify committed
    // web2-upgrade.json directly without ever re-signing or requiring stagedPath.
    insist(committedUpgrade !== null, "web2_upgrade_committed_record_missing", 409);
    const verifiedCommitted = await web2NativeUpgrade(
      nativeCanonical(committedUpgrade),
      nativeCanonical(originalNative),
    );
    insist(
      !journal.upgradeDigest ||
        verifiedCommitted.upgradeDigest === journal.upgradeDigest,
      "web2_upgrade_staged_artifacts_changed",
      409,
    );
    upgradeDigest = verifiedCommitted.upgradeDigest;
  }

  // Before stopping the original container, prove the packaged successor image
  // exists on the daemon and its daemon-effective Config matches configurationDigest.
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.stopping) {
    await checkLive();
    const preflightSuccessor = await createLocalController(
      successorPolicy.target,
      lease,
    );
    try {
      await preflightSuccessor.preflightSuccessorForUpgrade(
        signal ?? AbortSignal.timeout(60_000),
        checkLive,
      );
    } finally {
      await preflightSuccessor.dispose();
    }
  }

  // --- Stage 2: Whole-writer stop barrier (maintenance guard + 2 consecutive clean scans) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.stopped) {
    await checkLive();
    const resumingStop = journal.phase === "stopping";
    if (!resumingStop) await advance("stopping", upgradeDigest);
    else
      await reclaimMaintenanceGuardForRetry(
        priorPolicy.target.maintenanceDirectory,
        lease,
      );
    const priorController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      await priorController.stop(
        signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * 2),
        checkLive,
      );
    } finally {
      await priorController.dispose();
    }
    await advance("stopped", upgradeDigest);
  }

  // --- Stage 3: Retire stopped prior container (durable state roots remain untouched!) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.retired_prior) {
    await checkLive();
    if (journal.phase !== "retiring_prior")
      await advance("retiring_prior", upgradeDigest);
    const priorController = await createLocalController(
      priorPolicy.target,
      lease,
    );
    try {
      await priorController.retireStopped(
        signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
        checkLive,
      );
    } finally {
      await priorController.dispose();
    }
    await advance("retired_prior", upgradeDigest);
  }

  // --- Stage 4: Atomically commit gen N+1 host control files while maintenance guard is held ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    assert(staged, "web2_upgrade_staged_artifacts_changed");
    await checkLive();
    await retainWeb2Record(
      planDirectory,
      "web2-original-native",
      staged.originalNative,
    );
    const recheckedOriginal =
      await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
    assert(
      canonicalDigest(recheckedOriginal) === canonicalDigest(signedOriginalPlan),
      "original_install_record_changed",
    );
    if (hasPublishingActivation) {
      const rawActivation = await readPrivateText(activationFile);
      web2PublishingActivationBody(
        verifyRecord(
          JSON.parse(rawActivation) as SignedRecord<unknown>,
          captured.trust,
        ),
        originalPlan,
      );
    }
    await writeAtomicPrivateJson(upgradePath, staged.upgrade);
    await writeAtomicPrivateJson(
      successorPolicy.currentAdmissionFile,
      staged.admission,
    );
    const launchConfig: Web2LaunchConfiguration = {
      schema: "pirate.linux-web2-launch/1",
      release: staged.release,
      applicationRelease: staged.applicationRelease,
      trust: captured.trust,
      currentAdmissionFile: successorPolicy.currentAdmissionFile,
      minimumGeneration: successorPolicy.generation,
      privateRuntimeDirectory: successorPolicy.nativeRuntimeDirectory,
      maintenanceDirectory: successorPolicy.target.maintenanceDirectory,
      upgradeDigest,
    };
    await writeAtomicPrivateJson(launchPath, launchConfig);
    await advance("committed", upgradeDigest);
    await lease.record("web2-upgrade-committed", {
      installationId: lease.installationId,
      generation: successorPolicy.generation,
      upgradeDigest,
    });
  }

  // --- Stage 5: Release maintenance guard, create (or reconcile), start, verify live upstream, and atomically finalize ---
  const successorController = await createLocalController(
    successorPolicy.target,
    lease,
  );
  try {
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.created) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      if (journal.phase !== "creating") await advance("creating", upgradeDigest);
      const reconciled = await successorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
        { allowStopped: true },
      );
      // L2 safety: if the verified signed successor container had already started
      // (e.g. out-of-band start after a lost create reply), advance straight to the
      // forward-only "starting" boundary rather than recording "created".
      await advance(
        reconciled.anyAlreadyStarted ? "starting" : "created",
        upgradeDigest,
      );
    }
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.completed) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      if (journal.phase !== "starting") await advance("starting", upgradeDigest);
      await successorController.start(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
    } else {
      // Tail recovery when journal.phase === "completed" was persisted before
      // durable receipt/cleanup finished: confirm container is still running.
      const state = await successorController.inspect(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        state.resources.every((r) => r.actual?.State.Running === true),
        "web2_upgrade_completed_container_not_running",
      );
    }
  } finally {
    await successorController.dispose();
  }

  // Always verify launcher initialize receipt + internal upstream TLS readback
  // on the started generation N+1 container before writing the durable completion
  // receipt or cleaning up staging files.
  await verifyStartedUpstreamReadback({
    ingress,
    readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    releaseSha256: successorMigrationPlan.releaseSha256,
    originalDigest: originalNativeDigest,
    upgradeDigest,
    expectedOrigin: successorPolicy.origin,
    expectedCommunityId: originalPlan.draft.enrollment.communityId,
    expectedMirrors,
    predecessorBaseline,
    expectedPostId: captured.readback?.expectedPostId,
    expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
    expectedPostAudioRangeSha256:
      captured.readback?.expectedPostAudioRangeSha256,
    sessionCookieFile: captured.readback?.sessionCookieFile,
    expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
    expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
    timeoutMs: captured.readback?.timeoutMs ?? 30_000,
    checkLive,
  });

  // Persist the durable completion receipt FIRST, promote the persisted
  // installed service boot entry (if configured), mark completed/record lease,
  // and remove transient staging/journal files ONLY LAST so any crash during
  // boot-entry promotion remains blocked from unsafe boot and recovers on retry.
  const receipt: CompletedWeb2UpgradeReceipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    ...expectedReceiptBase,
    predecessorBaseline,
    upgradeDigest,
  };
  await writeAtomicPrivateJson(completedPath, receipt);
  if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
  const outcome = makeOutcome(upgradeDigest);
  await lease.record("web2-state-preserving-upgrade-completed", outcome);
  if (journal.phase !== "completed") await advance("completed", upgradeDigest);
  await cleanupStagingFiles(planDirectory, transientPaths);
  return outcome;
}

/** Roll back an interrupted upgrade while the durable database has NOT yet
 * transitioned to generation N+1. Bound to the journal's installationId,
 * previousGeneration, and signed priorPolicyDigest. Restores backed-up gen-N
 * admission and launch config (and recreates retired gen-N container if needed)
 * before restarting gen-N. Retains web2-upgrade-journal.json in "rolling_back"
 * phase until the prior container is confirmed running so failed or interrupted
 * restarts stay recoverable. */
export async function rollbackStoppedWeb2Upgrade(
  inputs: Pick<
    Web2StatePreservingUpgradeInputs,
    "lease" | "trust" | "priorPolicy" | "now"
  > & {
    successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  },
  signal?: AbortSignal,
) {
  const { lease, now } = inputs;
  await lease.assertHeld();
  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const successorPolicy = inputs.successorPolicy
    ? verifyRecord(inputs.successorPolicy, inputs.trust)
    : undefined;
  const planDirectory = priorPolicy.bindingDirectory;
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const stagedBoundPath = join(planDirectory, "web2-upgrade-bound-runtime.json");
  const stagedAdmissionPath = join(planDirectory, "web2-upgrade-admission.json");
  const priorAdmissionBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-admission.json",
  );
  const priorLaunchBackupPath = join(
    planDirectory,
    "web2-upgrade-prior-launch.json",
  );
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");

  const journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  insist(journal !== null, "web2_upgrade_journal_missing", 409);
  insist(
    journal.installationId === lease.installationId &&
      journal.previousGeneration === priorPolicy.generation &&
      journal.priorPolicyDigest === canonicalDigest(inputs.priorPolicy) &&
      (!inputs.successorPolicy ||
        journal.successorPolicyDigest === canonicalDigest(inputs.successorPolicy)),
    "web2_upgrade_journal_conflict",
    409,
  );
  // Persistently conservative forward-only cutoff: once journal.phase reaches
  // "starting" (synced BEFORE successorController.start is ever called), D1
  // initialization could have begun or committed ahead of web2-initialize-receipt.json.
  // Never allow rollback at or past "starting" even when the receipt is absent!
  const rollbackAllowedPhases = new Set<Web2UpgradePhase>([
    "prepared",
    "staged",
    "stopping",
    "stopped",
    "retiring_prior",
    "retired_prior",
    "committed",
    "creating",
    "created",
  ]);
  const effectivePhase =
    journal.phase === "rolling_back" ? journal.rollbackFromPhase : journal.phase;
  insist(
    effectivePhase !== undefined && rollbackAllowedPhases.has(effectivePhase),
    "web2_upgrade_rollback_past_start_boundary",
    409,
  );

  // Defense in depth: also refuse if web2-initialize-receipt.json already shows gen N+1.
  const initReceiptPath = join(
    priorPolicy.graph.stateRoots.readiness!,
    "web2-initialize-receipt.json",
  );
  const initReceipt =
    await optionalWeb2Record<Web2InitializeReceipt>(initReceiptPath);
  if (
    initReceipt &&
    initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
    ((journal.upgradeDigest &&
      initReceipt.upgradeDigest === journal.upgradeDigest) ||
      initReceipt.releaseSha256 === journal.targetReleaseSha256 ||
      initReceipt.generation >= journal.targetGeneration)
  ) {
    insist(false, "web2_upgrade_rollback_past_start_boundary", 409);
  }

  const pastRetirement =
    effectivePhase === "retiring_prior" ||
    effectivePhase === "retired_prior" ||
    effectivePhase === "committed" ||
    effectivePhase === "creating" ||
    effectivePhase === "created";
  const successorMayExist =
    effectivePhase === "creating" || effectivePhase === "created";
  if (successorMayExist) {
    insist(
      successorPolicy !== undefined,
      "web2_upgrade_rollback_successor_policy_required",
      409,
    );
  }

  const checkCurrent = async () => {
    assert(!signal?.aborted, "web2_upgrade_rollback_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_upgrade_clock_invalid");
  };

  const containerHasEverStarted = (actual: {
    State: { Status?: string; Running?: boolean; Pid?: number; StartedAt?: string };
  }) =>
    actual.State.Status !== "created" ||
    actual.State.Running === true ||
    actual.State.Pid !== 0 ||
    (typeof actual.State.StartedAt === "string" &&
      actual.State.StartedAt.length > 0 &&
      !actual.State.StartedAt.startsWith("0001-01-01"));

  // S4 zero-effect preflight: BEFORE writing "rolling_back" to the journal,
  // inspect successor containers read-only. If any successor container has ever
  // started (e.g. started outside the orchestrator while the journal still says
  // "created"), refuse with ZERO disk, journal, or container mutations so exact
  // forward recovery remains viable.
  if (pastRetirement && successorPolicy) {
    const preflightSuccessor = await createLocalController(
      successorPolicy.target,
      lease,
    );
    try {
      const inspected = await preflightSuccessor.inspectRollbackSafety(
        signal ?? AbortSignal.timeout(45_000),
      );
      for (const resource of inspected) {
        if (resource.actual && containerHasEverStarted(resource.actual)) {
          insist(false, "web2_upgrade_rollback_successor_already_started", 409);
        }
      }
    } finally {
      await preflightSuccessor.dispose();
    }
  }

  // Persist "rolling_back" with rollbackEffectsApplied=false BEFORE touching any
  // container, host control file, or maintenance guard. Once any rollback side
  // effect is about to be applied, flip rollbackEffectsApplied=true so partial
  // rollback is strictly distinguished from a zero-effect refusal or crash.
  let effectsApplied =
    journal.phase === "rolling_back"
      ? (journal.rollbackEffectsApplied ?? true)
      : false;
  let rollingBack: Web2UpgradeJournal =
    journal.phase === "rolling_back"
      ? { ...journal, rollbackEffectsApplied: effectsApplied }
      : {
          ...journal,
          phase: "rolling_back",
          rollbackFromPhase: journal.phase,
          rollbackEffectsApplied: false,
        };
  if (journal.phase !== "rolling_back") {
    await writeAtomicPrivateJson(journalPath, rollingBack);
    await lease.record("web2-upgrade-rollback-started", {
      installationId: lease.installationId,
      restoredGeneration: priorPolicy.generation,
      abortedTargetGeneration: journal.targetGeneration,
      fromPhase: journal.phase,
    });
  }
  const markRollbackEffectsApplied = async () => {
    if (effectsApplied) return;
    effectsApplied = true;
    rollingBack = { ...rollingBack, rollbackEffectsApplied: true };
    await writeAtomicPrivateJson(journalPath, rollingBack);
  };

  if (pastRetirement) {
    // Remove any unstarted successor container created before D1 transitioned.
    // If a start raced between our pre-write read-only inspect and removal,
    // revert the zero-effect rolling_back journal so forward recovery stays viable.
    if (successorPolicy) {
      const successorController = await createLocalController(
        successorPolicy.target,
        lease,
      );
      try {
        await successorController.removeUnstartedOrStoppedForRollback(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
          checkCurrent,
          markRollbackEffectsApplied,
        );
      } catch (error) {
        const isStartedRefusal =
          error instanceof Error &&
          error.message.includes("rollback_successor_already_started");
        if (isStartedRefusal && !effectsApplied) {
          if (journal.phase !== "rolling_back") {
            await writeAtomicPrivateJson(journalPath, journal);
          }
          insist(false, "web2_upgrade_rollback_successor_already_started", 409);
        }
        if (journal.phase !== "rolling_back") {
          // Even if a start raced between Pass 1 inspect and docker container rm
          // on the very first container, check whether all successor containers
          // are still present and at least one has started (zero removals).
          const postFail = await successorController
            .inspectRollbackSafety(AbortSignal.timeout(15_000))
            .catch(() => null);
          if (
            postFail &&
            postFail.some(
              (r) => r.actual && containerHasEverStarted(r.actual),
            )
          ) {
            await writeAtomicPrivateJson(journalPath, journal);
            insist(
              false,
              "web2_upgrade_rollback_successor_already_started",
              409,
            );
          }
        }
        throw error;
      } finally {
        await successorController.dispose();
      }
    }
    await markRollbackEffectsApplied();
    // Restore backed-up signed prior admission and launch config when present.
    const priorAdmissionBackup = await optionalWeb2Record<
      SignedRecord<Web2HostAdmission>
    >(priorAdmissionBackupPath);
    if (priorAdmissionBackup) {
      const verifiedBackupAdmission = verifyRecord(
        priorAdmissionBackup,
        inputs.trust,
      );
      insist(
        verifiedBackupAdmission.generation === priorPolicy.generation &&
          verifiedBackupAdmission.installationId === lease.installationId,
        "web2_upgrade_prior_admission_backup_invalid",
        409,
      );
      await writeAtomicPrivateJson(
        priorPolicy.currentAdmissionFile,
        priorAdmissionBackup,
      );
    }
    const priorLaunchBackup =
      await optionalWeb2Record<Web2LaunchConfiguration>(priorLaunchBackupPath);
    if (priorLaunchBackup) {
      verifyRecord(priorLaunchBackup.release, inputs.trust);
      insist(
        priorLaunchBackup.minimumGeneration === priorPolicy.generation,
        "web2_upgrade_prior_launch_backup_invalid",
        409,
      );
      await writeAtomicPrivateJson(launchPath, priorLaunchBackup);
    }
    await rm(upgradePath, { force: true });
    await syncDirectory(planDirectory);
  }

  await markRollbackEffectsApplied();
  await releaseMaintenanceGuard(
    priorPolicy.target.maintenanceDirectory,
    signal ?? AbortSignal.timeout(15_000),
  );

  const priorController = await createLocalController(
    priorPolicy.target,
    lease,
  );
  try {
    const beforeStart = await priorController.inspect(
      signal ?? AbortSignal.timeout(45_000),
    );
    if (beforeStart.resources.some((r) => r.actual === null)) {
      await priorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkCurrent,
        { allowStopped: true },
      );
    }
    await priorController.start(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkCurrent,
    );
    const verified = await priorController.inspect(
      signal ?? AbortSignal.timeout(45_000),
    );
    assert(
      verified.resources.every((r) => r.actual?.State.Running === true),
      "web2_upgrade_rollback_prior_not_running",
    );
  } finally {
    await priorController.dispose();
  }

  // Only remove transient staging/backup files and journal (LAST) AFTER the prior container is confirmed running.
  await cleanupStagingFiles(planDirectory, [
    stagedPath,
    stagedBoundPath,
    stagedAdmissionPath,
    priorAdmissionBackupPath,
    priorLaunchBackupPath,
    journalPath,
  ]);
  await lease.record("web2-upgrade-rolled-back", {
    installationId: lease.installationId,
    restoredGeneration: priorPolicy.generation,
    abortedTargetGeneration: journal.targetGeneration,
  });
}

/** Verify local durable completion evidence offline (without requiring fresh
 * remote chain authority, live policy expiry, or the managed key agent).
 * Used before opening remote RPC / key-agent channels so lost replies and
 * cleanup-tail retries recover deterministically with zero repeated effects. */
export async function tryRecoverCompletedWeb2Upgrade(
  inputs: Pick<
    Web2StatePreservingUpgradeInputs,
    | "lease"
    | "trust"
    | "priorPolicy"
    | "successorBootstrap"
    | "successorPolicy"
    | "controllerApproval"
    | "serviceConfigurationFile"
    | "readback"
  >,
  signal?: AbortSignal,
): Promise<
  | { recovered: true; outcome: Web2StatePreservingUpgradeOutcome }
  | { recovered: false }
> {
  const { lease } = inputs;
  await lease.assertHeld();
  const captured = structuredClone({
    trust: inputs.trust,
    priorPolicy: inputs.priorPolicy,
    successorBootstrap: inputs.successorBootstrap,
    successorPolicy: inputs.successorPolicy,
    controllerApproval: inputs.controllerApproval,
    serviceConfigurationFile: inputs.serviceConfigurationFile,
    readback: inputs.readback,
  });
  const priorPolicy = verifyRecord(captured.priorPolicy, captured.trust);
  const successorPolicy = verifyRecord(
    captured.successorPolicy,
    captured.trust,
  );
  const planDirectory = successorPolicy.bindingDirectory;
  const completedPath = join(planDirectory, "web2-upgrade-completed.json");
  const existingCompleted =
    await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(completedPath);
  if (!existingCompleted) return { recovered: false };

  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.successorBootstrap,
    captured.trust,
  );
  const expectedMirrors = validatePolicyContinuity(
    priorPolicy,
    successorPolicy,
    bootstrap,
    lease.installationId,
  );
  const ingress = publicIngressFrom(successorPolicy.ingress);
  assert(ingress.origin === successorPolicy.origin, "web2_upgrade_origin_mismatch");
  const targetDigest = web2TargetDigest(
    successorPolicy.target,
    ingress,
    successorPolicy.nativeRuntimeDirectory,
  );

  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const transientPaths = [
    join(planDirectory, "web2-upgrade-staged.json"),
    join(planDirectory, "web2-upgrade-bound-runtime.json"),
    join(planDirectory, "web2-upgrade-admission.json"),
    join(planDirectory, "web2-upgrade-prior-admission.json"),
    join(planDirectory, "web2-upgrade-prior-launch.json"),
    journalPath,
  ];

  const signedOriginalPlan =
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, captured.trust);
  const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    launchPath,
    16 * 1024 ** 2,
  );
  verifyRecord(existingLaunch.release, captured.trust);
  let originalNative =
    await optionalWeb2Record<Web2NativeOriginal>(originalNativePath);
  if (!originalNative) {
    insist(
      existingLaunch.upgradeDigest === undefined,
      "web2_upgrade_original_native_missing",
      409,
    );
    originalNative = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
  }
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);

  const priorMigrationPlan = await readVerifiedMigrationPlan(
    priorPolicy.graph.migrationPlanFile,
  );
  const successorMigrationPlan = await readVerifiedMigrationPlan(
    successorPolicy.graph.migrationPlanFile,
    bootstrap.files["migration-plan.json"],
  );
  const serviceBootPromotion = captured.serviceConfigurationFile
    ? await validateAndPlanServiceBootPromotion({
        serviceConfigurationFile: captured.serviceConfigurationFile,
        installationId: lease.installationId,
        trust: captured.trust,
        priorPolicy: captured.priorPolicy,
        successorBootstrap: captured.successorBootstrap,
        successorPolicy: captured.successorPolicy,
      })
    : undefined;
  const expectedReceiptBase: Omit<
    CompletedWeb2UpgradeReceipt,
    "schema" | "upgradeDigest" | "predecessorBaseline"
  > = {
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalDigest: originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
    ...(captured.serviceConfigurationFile
      ? { serviceConfigurationFile: captured.serviceConfigurationFile }
      : {}),
  };
  if (!matchesCompletedReceipt(existingCompleted, expectedReceiptBase)) {
    if (existingCompleted.generation >= successorPolicy.generation) {
      insist(false, "web2_upgrade_completed_conflict", 409);
    }
    return { recovered: false };
  }

  const committedUpgrade =
    await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  insist(
    committedUpgrade !== null,
    "web2_upgrade_completed_record_missing",
    409,
  );
  const verifiedCommitted = await web2NativeUpgrade(
    nativeCanonical(committedUpgrade),
    nativeCanonical(originalNative),
  );
  insist(
    verifiedCommitted.upgradeDigest === existingCompleted.upgradeDigest,
    "web2_upgrade_completed_digest_mismatch",
    409,
  );

  const journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  if (journal) {
    const baseJournal: Omit<
      Web2UpgradeJournal,
      | "phase"
      | "upgradeDigest"
      | "rollbackFromPhase"
      | "rollbackEffectsApplied"
      | "predecessorBaseline"
    > = {
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      installationId: lease.installationId,
      durableScope: successorPolicy.graph.durableScope,
      originalPlanDigest: canonicalDigest(originalPlan),
      originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      targetGeneration: successorPolicy.generation,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      targetReleaseSha256: successorMigrationPlan.releaseSha256,
      priorPolicyDigest: canonicalDigest(captured.priorPolicy),
      successorPolicyDigest: canonicalDigest(captured.successorPolicy),
      successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
      controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
      targetDigest,
      ...(captured.serviceConfigurationFile
        ? { serviceConfigurationFile: captured.serviceConfigurationFile }
        : {}),
    };
    const {
      phase: _p,
      upgradeDigest: _u,
      rollbackFromPhase: _r,
      rollbackEffectsApplied: _e,
      predecessorBaseline: savedJournalBaseline,
      ...savedBase
    } = journal;
    insist(
      canonical(savedBase) === canonical(baseJournal),
      "web2_upgrade_journal_conflict",
      409,
    );
    if (
      savedJournalBaseline !== undefined &&
      existingCompleted.predecessorBaseline !== undefined
    ) {
      insist(
        canonical(savedJournalBaseline) ===
          canonical(existingCompleted.predecessorBaseline),
        "web2_upgrade_baseline_mismatch",
        409,
      );
    }
  }
  const completedBaseline = existingCompleted.predecessorBaseline
    ? validatePredecessorBaseline(
        existingCompleted.predecessorBaseline,
        originalPlan.draft.enrollment.communityId,
        successorPolicy.origin,
      )
    : undefined;

  const successorController = await createLocalController(
    successorPolicy.target,
    lease,
  );
  try {
    const state = await successorController.inspect(
      signal ?? AbortSignal.timeout(45_000),
    );
    assert(
      state.resources.every((r) => r.actual?.State.Running === true),
      "web2_upgrade_completed_container_not_running",
    );
  } finally {
    await successorController.dispose();
  }

  await verifyStartedUpstreamReadback({
    ingress,
    readinessDirectory: successorPolicy.graph.stateRoots.readiness!,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    releaseSha256: successorMigrationPlan.releaseSha256,
    originalDigest: originalNativeDigest,
    upgradeDigest: existingCompleted.upgradeDigest,
    expectedOrigin: successorPolicy.origin,
    expectedCommunityId: originalPlan.draft.enrollment.communityId,
    expectedMirrors,
    predecessorBaseline: completedBaseline,
    expectedPostId: captured.readback?.expectedPostId,
    expectedPostAudioRange: captured.readback?.expectedPostAudioRange,
    expectedPostAudioRangeSha256:
      captured.readback?.expectedPostAudioRangeSha256,
    sessionCookieFile: captured.readback?.sessionCookieFile,
    expectedSessionAuthorId: captured.readback?.expectedSessionAuthorId,
    expectedProfileDisplayName: captured.readback?.expectedProfileDisplayName,
    timeoutMs: captured.readback?.timeoutMs ?? 30_000,
    checkLive: async () => {
      assert(!signal?.aborted, "web2_upgrade_cancelled");
      await lease.assertHeld();
    },
  });
  if (serviceBootPromotion) await serviceBootPromotion.promote(lease);
  await cleanupStagingFiles(planDirectory, transientPaths);
  return {
    recovered: true,
    outcome: {
      installationId: lease.installationId,
      previousGeneration: priorPolicy.generation,
      generation: successorPolicy.generation,
      originalDigest: originalNativeDigest,
      upgradeDigest: existingCompleted.upgradeDigest,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: successorMigrationPlan.releaseSha256,
    },
  };
}

export interface Web2UpgradeOfflineStatus {
  schema: "pirate.web2-state-preserving-upgrade-status/1";
  installationId: string;
  offline: true;
  state: "completed" | "in_progress" | "rolling_back" | "idle";
  forwardOnlyBoundaryCrossed: boolean;
  journalPhase: Web2UpgradePhase | null;
  rollbackFromPhase: Web2UpgradePhase | null;
  rollbackEffectsApplied: boolean | null;
  completedOutcome: Web2StatePreservingUpgradeOutcome | null;
  activeGeneration: number | null;
  activeUpgradeDigest: string | null;
  initializeReceipt: {
    generation: number;
    releaseSha256: string;
    upgradeDigest: string | null;
    upgraded: boolean | null;
  } | null;
}

/** Strictly read-only offline status inspection over local durable state.
 * Requires no remote RPC, no managed key agent, and performs zero mutations. */
export async function inspectWeb2UpgradeStatus(inputs: {
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
}): Promise<Web2UpgradeOfflineStatus> {
  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const successorPolicy = inputs.successorPolicy
    ? verifyRecord(inputs.successorPolicy, inputs.trust)
    : undefined;
  const planDirectory =
    successorPolicy?.bindingDirectory ?? priorPolicy.bindingDirectory;
  const readinessDirectory =
    successorPolicy?.graph.stateRoots.readiness ??
    priorPolicy.graph.stateRoots.readiness!;

  const completed = await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(
    join(planDirectory, "web2-upgrade-completed.json"),
  );
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(
    join(planDirectory, "web2-upgrade-journal.json"),
  );
  const launch = await optionalWeb2Record<Web2LaunchConfiguration>(
    join(planDirectory, "web2-launch.json"),
  );
  const initReceipt = await optionalWeb2Record<Web2InitializeReceipt>(
    join(readinessDirectory, "web2-initialize-receipt.json"),
  );

  const forwardOnlyBoundaryCrossed =
    journal?.phase === "starting" ||
    journal?.phase === "completed" ||
    completed !== null ||
    (initReceipt !== null &&
      initReceipt.schema === "pirate.web2-initialize-receipt/1" &&
      initReceipt.generation > priorPolicy.generation);

  let state: Web2UpgradeOfflineStatus["state"] = "idle";
  if (journal?.phase === "rolling_back") state = "rolling_back";
  else if (completed !== null && (!journal || journal.phase === "completed"))
    state = "completed";
  else if (journal !== null) state = "in_progress";

  return {
    schema: "pirate.web2-state-preserving-upgrade-status/1",
    installationId: priorPolicy.installationId,
    offline: true,
    state,
    forwardOnlyBoundaryCrossed,
    journalPhase: journal?.phase ?? null,
    rollbackFromPhase: journal?.rollbackFromPhase ?? null,
    rollbackEffectsApplied:
      journal?.phase === "rolling_back"
        ? (journal.rollbackEffectsApplied ?? true)
        : null,
    completedOutcome: completed
      ? {
          installationId: completed.installationId,
          previousGeneration: completed.previousGeneration,
          generation: completed.generation,
          originalDigest: completed.originalDigest,
          upgradeDigest: completed.upgradeDigest,
          previousReleaseSha256: completed.previousReleaseSha256,
          releaseSha256: completed.releaseSha256,
        }
      : null,
    activeGeneration: launch?.minimumGeneration ?? null,
    activeUpgradeDigest: launch?.upgradeDigest ?? null,
    initializeReceipt:
      initReceipt && initReceipt.schema === "pirate.web2-initialize-receipt/1"
        ? {
            generation: initReceipt.generation,
            releaseSha256: initReceipt.releaseSha256,
            upgradeDigest: initReceipt.upgradeDigest,
            upgraded: initReceipt.reply?.upgraded ?? null,
          }
        : null,
  };
}

/** Deterministic release-tooling helper that derives the unsigned successor
 * Web2BootstrapRelease, Web2RuntimeBindingPolicy, targetDigest, and controller
 * EIP-712 plan commitment from built-artifacts.json + imageId + prior signed
 * policy + immutable gen-1 web2-original.json. External host-issuer and
 * controller signers sign the derived bodies without hand-editing JSON. */
export function deriveWeb2SuccessorInputs(input: {
  sourceHead: string;
  sourceTree: string;
  installedReleaseRoot: string;
  imageId: string;
  builtArtifacts: {
    files: Record<string, string>;
    sourceHashes: Record<string, string>;
    execution: Web2BootstrapRelease["execution"];
  };
  priorPolicy: Web2RuntimeBindingPolicy;
  originalPlan: Web2InstallPlan;
  successorContainers: ReadonlyArray<{
    key: string;
    name: string;
    configurationDigest: string;
    argv?: string[];
  }>;
  mirrors?: readonly string[];
  issuedAt: number;
  expiresAt: number;
}) {
  assert(
    /^[a-f0-9]{40}$/.test(input.sourceHead) &&
      /^[a-f0-9]{40}$/.test(input.sourceTree) &&
      input.installedReleaseRoot.startsWith("/") &&
      /^sha256:[a-f0-9]{64}$/.test(input.imageId),
    "web2_successor_derivation_release_invalid",
  );
  assert(
    Number.isSafeInteger(input.issuedAt) &&
      Number.isSafeInteger(input.expiresAt) &&
      input.expiresAt > input.issuedAt,
    "web2_successor_derivation_window_invalid",
  );
  const files = structuredClone(input.builtArtifacts.files);
  const sourceHashes = structuredClone(input.builtArtifacts.sourceHashes);
  const successorBootstrapBody: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: input.sourceHead,
    sourceTree: input.sourceTree,
    root: input.installedReleaseRoot,
    sourceRoot: join(input.installedReleaseRoot, "source"),
    execution: structuredClone(input.builtArtifacts.execution),
    files,
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(files),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: input.imageId,
  };

  const prior = structuredClone(input.priorPolicy);
  const nextGeneration = prior.generation + 1;
  assert(
    input.successorContainers.length === prior.target.containers.length,
    "web2_successor_derivation_container_count_mismatch",
  );
  const containers = prior.target.containers.map((priorSpec) => {
    const next = input.successorContainers.find((c) => c.key === priorSpec.key);
    assert(next, "web2_successor_derivation_container_missing: " + priorSpec.key);
    assert(
      next.name !== priorSpec.name,
      "web2_successor_derivation_container_name_not_distinct",
    );
    const derivedArgv =
      next.argv ??
      priorSpec.argv.map((arg) =>
        arg.startsWith(prior.graph.releaseRoot + "/")
          ? input.installedReleaseRoot +
            arg.slice(prior.graph.releaseRoot.length)
          : arg,
      );
    return {
      ...priorSpec,
      name: next.name,
      imageId: input.imageId,
      configurationDigest: next.configurationDigest,
      argv: derivedArgv,
    };
  });

  const nonMirrorBindings = prior.graph.applicationBindings.filter(
    (b) => b.name !== "COMMUNITY_MIRRORS_JSON",
  );
  const applicationBindings =
    input.mirrors !== undefined
      ? [
          ...nonMirrorBindings,
          { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(input.mirrors) },
        ]
      : prior.graph.applicationBindings;

  const successorGraph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    ...prior.graph,
    releaseRoot: input.installedReleaseRoot,
    schemaPath: join(input.installedReleaseRoot, "workerd.capnp"),
    migrationPlanFile: join(input.installedReleaseRoot, "migration-plan.json"),
    applicationBindings,
  };
  // Validate mirror syntax immediately during derivation.
  extractConfiguredMirrors(successorGraph);

  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...prior,
    generation: nextGeneration,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    bootstrapArtifactDigest: successorBootstrapBody.artifactDigest,
    bootstrapSourceDigest: successorBootstrapBody.sourceDigest,
    target: {
      ...prior.target,
      containers,
    },
    graph: successorGraph,
  };

  const ingress = publicIngressFrom(successorPolicyBody.ingress);
  const targetDigest = web2TargetDigest(
    successorPolicyBody.target,
    ingress,
    successorPolicyBody.nativeRuntimeDirectory,
  );
  const unsignedControllerCommitment = unsignedInstallationPlanCommitment({
    enrollmentId: input.originalPlan.draft.enrollment.enrollmentId,
    communityId: input.originalPlan.draft.enrollment.communityId,
    installationId: input.originalPlan.draft.enrollment.installationId,
    generation: nextGeneration,
    planId: input.originalPlan.planId,
    durableScope: successorPolicyBody.graph.durableScope,
    releaseArtifactDigest: successorBootstrapBody.artifactDigest as Hex,
    releaseSourceDigest: successorBootstrapBody.sourceDigest as Hex,
    targetDigest,
    hostFingerprint: successorPolicyBody.hostFingerprint,
  });
  const controllerCommitmentTypedData = installationPlanCommitmentTypedData(
    parseWeb2ProfileDocument(input.originalPlan.draft.enrollment.profile),
    unsignedControllerCommitment,
  );

  return {
    successorBootstrapBody,
    successorPolicyBody,
    targetDigest,
    unsignedControllerCommitment,
    controllerCommitmentTypedData,
  };
}

export interface VerifiedCompletedWeb2Upgrade {
  completed: CompletedWeb2UpgradeReceipt;
  originalPlan: Web2InstallPlan;
  originalNative: Web2NativeOriginal;
  originalNativeDigest: string;
  upgrade: Web2NativeUpgrade;
  upgradePlan: Web2InstallPlan;
  upgradeDigest: string;
  launch: Web2LaunchConfiguration;
}

const RUNTIME_ADDED_OWNER_BINDINGS = new Set([
  "COMMUNITY_NAME",
  "PLAN_ID",
  "OWNER_GRANT_JSON",
  "OWNER_AUTHORIZATION_JSON",
  "WEB2_PUBLISHING_ATTACHMENT_SHA256",
  "WEB2_PUBLISHING_ATTACHMENT_JSON",
  "WEB2_PUBLISHING_SELECTION_SHA256",
  "OWNER_GRANT_ADMISSION_REFERENCE",
  "WEB2_PUBLISHING_ACTIVATION_JSON",
]);

/** Refuse control-service actions while a state-preserving upgrade or rollback
 * journal is still present on disk. Operators must reconcile via web2-upgrade-cli.ts
 * before restarting the control service so no unsafe generation is started. */
export async function assertNoInProgressWeb2Upgrade(
  planDirectory: string,
): Promise<void> {
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(
    join(planDirectory, "web2-upgrade-journal.json"),
  );
  if (journal) {
    insist(
      false,
      journal.phase === "rolling_back"
        ? "web2_upgrade_rollback_in_progress"
        : "web2_upgrade_in_progress_control_service_refused",
      409,
    );
  }
}

/** Verify whether planDirectory holds a cleanly completed state-preserving
 * upgrade matching the installed control service's signed policy and bootstrap.
 * - Returns null on an ordinary generation-1 installation (no upgrade records).
 * - Fails closed if an upgrade/rollback journal is present (in-progress upgrade).
 * - Fails closed if only partial upgrade records exist.
 * - Fails closed if the service's policy is stale (older generation than completed)
 *   or mismatched against the completed successor binding, bootstrap, target,
 *   launch config, or mirrors/graph bindings. */
export async function readVerifiedCompletedWeb2Upgrade(input: {
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  targetDigest: string;
}): Promise<VerifiedCompletedWeb2Upgrade | null> {
  const policy = verifyRecord(input.policy, input.trust);
  const bootstrap = verifyRecord(input.bootstrap, input.trust);
  const planDirectory = policy.bindingDirectory;

  await assertNoInProgressWeb2Upgrade(planDirectory);

  const completed = await optionalWeb2Record<CompletedWeb2UpgradeReceipt>(
    join(planDirectory, "web2-upgrade-completed.json"),
  );
  const committedUpgrade = await optionalWeb2Record<Web2NativeUpgrade>(
    join(planDirectory, "web2-upgrade.json"),
  );
  if (!completed && !committedUpgrade) return null;
  insist(
    completed !== null && committedUpgrade !== null,
    "web2_upgrade_state_incomplete",
    409,
  );
  insist(
    completed.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      completed.installationId === policy.installationId &&
      completed.durableScope === policy.graph.durableScope &&
      Number.isSafeInteger(completed.generation) &&
      completed.generation > 1,
    "web2_service_successor_binding_mismatch",
    409,
  );
  if (policy.generation < completed.generation) {
    insist(false, "web2_service_stale_policy_after_upgrade", 409);
  }
  const policyDigest = canonicalDigest(input.policy);
  const bootstrapDigest = canonicalDigest(input.bootstrap);
  insist(
    policy.generation === completed.generation &&
      completed.successorPolicyDigest === policyDigest &&
      completed.successorBootstrapDigest === bootstrapDigest &&
      completed.targetDigest === input.targetDigest,
    "web2_service_successor_binding_mismatch",
    409,
  );

  const signedOriginalPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(planDirectory, "web2-original.json"),
  );
  const originalPlan = verifyRecord(signedOriginalPlan, input.trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === policy.installationId &&
      originalPlan.durableScope === policy.graph.durableScope &&
      originalPlan.hostFingerprint === policy.hostFingerprint &&
      originalPlan.draft.origin === policy.origin &&
      canonicalDigest(originalPlan) === completed.originalPlanDigest,
    "web2_service_original_plan_mismatch",
    409,
  );

  const originalNative = await readPrivateJSON<Web2NativeOriginal>(
    join(planDirectory, "web2-original-native.json"),
    16 * 1024 ** 2,
  );
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);
  insist(
    originalNativeDigest === completed.originalDigest &&
      canonicalDigest(originalNative.trust) === canonicalDigest(input.trust),
    "web2_service_original_native_mismatch",
    409,
  );

  const verifiedUpgrade = await web2NativeUpgrade(
    nativeCanonical(committedUpgrade),
    nativeCanonical(originalNative),
  );
  const upgradePlan = verifiedUpgrade.upgrade.record.body;
  insist(
    verifiedUpgrade.upgradeDigest === completed.upgradeDigest &&
      upgradePlan.generation === policy.generation &&
      upgradePlan.installationId === policy.installationId &&
      upgradePlan.durableScope === policy.graph.durableScope &&
      upgradePlan.releaseArtifactDigest === bootstrap.artifactDigest &&
      upgradePlan.releaseSourceDigest === bootstrap.sourceDigest &&
      upgradePlan.targetDigest === input.targetDigest &&
      upgradePlan.hostFingerprint === policy.hostFingerprint,
    "web2_service_upgrade_record_mismatch",
    409,
  );

  const launch = await readPrivateJSON<Web2LaunchConfiguration>(
    join(planDirectory, "web2-launch.json"),
    16 * 1024 ** 2,
  );
  insist(
    launch.schema === "pirate.linux-web2-launch/1" &&
      launch.upgradeDigest === completed.upgradeDigest &&
      launch.minimumGeneration === policy.generation &&
      launch.currentAdmissionFile === policy.currentAdmissionFile &&
      launch.privateRuntimeDirectory === policy.nativeRuntimeDirectory &&
      launch.maintenanceDirectory === policy.target.maintenanceDirectory &&
      canonicalDigest(launch.trust) === canonicalDigest(input.trust),
    "web2_service_launch_policy_mismatch",
    409,
  );

  const launchRelease = await verifyInstalledRelease(launch.release, input.trust);
  insist(
    launchRelease.schema === "pirate.complete-linux-web2-release/1" &&
      launchRelease.artifactDigest === bootstrap.artifactDigest &&
      launchRelease.sourceDigest === bootstrap.sourceDigest &&
      launchRelease.imageId === bootstrap.imageId &&
      launchRelease.root === bootstrap.root &&
      canonicalDigest(
        verifyRecord(launch.applicationRelease, input.trust),
      ) === canonicalDigest(web2ApplicationReleaseBody(launchRelease)) &&
      canonicalDigest(launch.applicationRelease) ===
        canonicalDigest(committedUpgrade.release),
    "web2_service_launch_release_mismatch",
    409,
  );

  // Verify the committed launch graph matches the signed successor policy's
  // graph and policy application bindings (including COMMUNITY_MIRRORS_JSON).
  const {
    directoryRuntimeBinding: launchDeploymentJson,
    applicationBindings: launchAppBindings,
    ...launchGraphRest
  } = launchRelease.graph;
  const { applicationBindings: policyAppBindings, ...policyGraphRest } =
    policy.graph;
  insist(
    canonical(launchGraphRest) === canonical(policyGraphRest) &&
      canonicalDigest(JSON.parse(launchDeploymentJson)) ===
        canonicalDigest(originalPlan.draft.deployment),
    "web2_service_launch_policy_mismatch",
    409,
  );
  const activationFile = join(
    dirname(policy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  const policySideBindings = launchAppBindings.filter(
    (b) => !RUNTIME_ADDED_OWNER_BINDINGS.has(b.name),
  );
  const nameBinding = launchAppBindings.find((b) => b.name === "COMMUNITY_NAME");
  const planIdBinding = launchAppBindings.find((b) => b.name === "PLAN_ID");
  const activationBinding = launchAppBindings.find(
    (b) => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON",
  );
  insist(
    canonical(policySideBindings) === canonical(policyAppBindings) &&
      nameBinding?.text === originalPlan.draft.name &&
      planIdBinding?.text === originalPlan.draft.deployment.planId &&
      (!activationBinding || activationBinding.file === activationFile),
    "web2_service_launch_policy_mismatch",
    409,
  );

  return {
    completed,
    originalPlan,
    originalNative,
    originalNativeDigest,
    upgrade: committedUpgrade,
    upgradePlan,
    upgradeDigest: verifiedUpgrade.upgradeDigest,
    launch,
  };
}
