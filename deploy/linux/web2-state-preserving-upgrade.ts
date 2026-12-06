/** Offline same-installation Linux Web2 state-preserving upgrade (generation N -> N+1).
 * Preserves immutable web2-original.json, native_application_original(singleton=1),
 * durable data roots, publishing activation, account/session, profile, post and media
 * across interrupted upgrades, lost Docker replies, retries, rollback, and cold restarts. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, readFile, realpath, rename, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Hex } from "viem";
import { canonical, CommunityError, insist } from "../../packages/community/common.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import type { Web2InstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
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
  upgradeDigest?: string;
  rollbackFromPhase?: Web2UpgradePhase;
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
  /** Maximum time to wait for the newly started upstream HTTPS server to become ready (ms). */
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

/** Real post-start verification against the newly started generation N+1
 * runtime. Requires BOTH the launcher's durable initialize receipt (proving
 * actual maintenance.bootstrap initialize upgraded D1 to exact upgradeDigest)
 * AND live HTTPS application readback (bootstrap mirrors + CORS, public
 * community/feed/post/audio, and private /api/session non-CORS isolation). */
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
  expectedPostId?: Hex;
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
  const externalOrigin = "https://mirror-readback.invalid";
  const initReceiptPath = join(
    input.readinessDirectory,
    "web2-initialize-receipt.json",
  );
  const deadline = Date.now() + input.timeoutMs;
  let lastError: unknown;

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

      if (input.expectedPostId) {
        insist(
          feedJson.posts.some(
            (row) => row.manifest?.postId === input.expectedPostId,
          ),
          "web2_upgrade_readback_post_missing",
          503,
        );
        const proofRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          `/api/public/posts/${input.expectedPostId}/proof`,
          { origin: externalOrigin },
        );
        insist(
          proofRes.status === 200 &&
            headerValue(proofRes.headers, "access-control-allow-origin") ===
              "*",
          "web2_upgrade_readback_proof_unavailable",
          503,
        );
        const audioRes = await fetchUpstreamHttps(
          input.ingress,
          ca,
          `/api/public/posts/${input.expectedPostId}/audio`,
          { origin: externalOrigin, range: "bytes=0-1023" },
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
          "web2_upgrade_readback_audio_unavailable",
          503,
        );
      }

      const sessionRes = await fetchUpstreamHttps(
        input.ingress,
        ca,
        "/api/session",
        { origin: externalOrigin },
      );
      insist(
        headerValue(sessionRes.headers, "access-control-allow-origin") ===
          undefined,
        "web2_upgrade_readback_session_cors_leak",
        503,
      );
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
}

function matchesCompletedReceipt(
  receipt: CompletedWeb2UpgradeReceipt,
  expected: Omit<CompletedWeb2UpgradeReceipt, "schema" | "upgradeDigest">,
): boolean {
  const { schema: receiptSchema, upgradeDigest: _u, ...saved } = receipt;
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
    readback: inputs.readback,
  });
  const chain = ownWeb2ChainAuthority(inputs.chain);

  const checkLive = async () => {
    assert(!signal?.aborted, "web2_upgrade_cancelled");
    await lease.assertHeld();
    const t = now();
    assert(
      Number.isSafeInteger(t) &&
        successorPolicy.issuedAt <= t &&
        t < successorPolicy.expiresAt,
      "web2_upgrade_policy_expired",
    );
  };

  // --- Stage 0: Read-only preflight, artifact & authority verification (ZERO stops!) ---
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
  await checkLive();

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

  const baseJournal: Omit<Web2UpgradeJournal, "phase" | "upgradeDigest"> = {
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
  };

  const expectedReceiptBase: Omit<
    CompletedWeb2UpgradeReceipt,
    "schema" | "upgradeDigest"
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

  // Check if this exact upgrade ALREADY completed (including retry after a lost
  // success reply or crash between writing web2-upgrade-completed.json and cleanup).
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
          ...savedBase
        } = journal;
        insist(
          canonical(savedBase) === canonical(baseJournal),
          "web2_upgrade_journal_conflict",
          409,
        );
      }
      // Verify the generation N+1 container is actually running and passes live readback.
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
        expectedPostId: captured.readback?.expectedPostId,
        timeoutMs: captured.readback?.timeoutMs ?? 30_000,
        checkLive,
      });
      await cleanupStagingFiles(planDirectory, transientPaths);
      return makeOutcome(existingCompleted.upgradeDigest);
    }
    if (existingCompleted.generation >= successorPolicy.generation) {
      insist(false, "web2_upgrade_completed_conflict", 409);
    }
  }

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

  if (journal) {
    insist(
      journal.phase !== "rolling_back",
      "web2_upgrade_rollback_in_progress",
      409,
    );
    const {
      phase: _p,
      upgradeDigest: _u,
      rollbackFromPhase: _r,
      ...savedBase
    } = journal;
    insist(
      canonical(savedBase) === canonical(baseJournal) &&
        Object.hasOwn(PHASE_ORDER, journal.phase),
      "web2_upgrade_journal_conflict",
      409,
    );
  } else {
    // Run host fingerprint check before creating journal or stopping anything.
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
    journal = { ...baseJournal, phase: "prepared" };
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
    // Sign release, applicationRelease, and admission first and stage the successor
    // bound-runtime and admission files so createManagedKeyServer's registered-plan
    // verification passes without touching the live gen-1 files before Stage 4!
    const [signedRelease, signedAppRelease, signedAdmission] =
      await Promise.all([
        signRelease(structuredClone(releaseBody)),
        signApplicationRelease(web2ApplicationReleaseBody(releaseBody)),
        signAdmission(structuredClone(admissionBody)),
      ]);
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
      await successorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
      await advance("created", upgradeDigest);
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

  // Always verify launcher initialize receipt + live HTTPS readback on the started
  // generation N+1 upstream before writing the durable completion receipt or cleanup.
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
    expectedPostId: captured.readback?.expectedPostId,
    timeoutMs: captured.readback?.timeoutMs ?? 30_000,
    checkLive,
  });

  // Persist the durable completion receipt FIRST, then mark completed/record
  // lease, and remove transient staging/journal files ONLY after the receipt is
  // durably synced to disk.
  const receipt: CompletedWeb2UpgradeReceipt = {
    schema: "pirate.web2-state-preserving-upgrade-completed/1",
    ...expectedReceiptBase,
    upgradeDigest,
  };
  await writeAtomicPrivateJson(completedPath, receipt);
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

  const checkCurrent = async () => {
    assert(!signal?.aborted, "web2_upgrade_rollback_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_upgrade_clock_invalid");
  };

  // Persist "rolling_back" BEFORE touching containers, restoring control files,
  // or releasing maintenance guard; keep the journal on disk until restart is confirmed.
  if (journal.phase !== "rolling_back") {
    const rollingBack: Web2UpgradeJournal = {
      ...journal,
      phase: "rolling_back",
      rollbackFromPhase: journal.phase,
    };
    await writeAtomicPrivateJson(journalPath, rollingBack);
    await lease.record("web2-upgrade-rollback-started", {
      installationId: lease.installationId,
      restoredGeneration: priorPolicy.generation,
      abortedTargetGeneration: journal.targetGeneration,
      fromPhase: journal.phase,
    });
  }

  if (pastRetirement) {
    // Remove any non-running successor container created before D1 transitioned.
    if (successorPolicy) {
      const successorController = await createLocalController(
        successorPolicy.target,
        lease,
      );
      try {
        await successorController.removeUnstartedOrStoppedForRollback(
          signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
          checkCurrent,
        );
      } finally {
        await successorController.dispose();
      }
    }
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
