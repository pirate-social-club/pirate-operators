import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import {
  canonical,
  hashJson,
  hashText,
  insist,
  object,
} from "../packages/community/common.ts";
import {
  managedPublishingConfiguration,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  trustedRecognitionConfiguration,
  type SharedRecognitionConfiguration,
} from "../services/shared-recognition-configuration.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/installed-records.ts";
import { managedFreshStackIdentity } from "./managed-package.ts";
import {
  provisionManagedWeb2Journals,
  sanitizeErrorCode,
  verifyManagedWeb2ProvisionedReadiness,
  verifyManagedWeb2PublishingReady,
  writePrivateJsonAtomic,
  type ManagedHttpTransport,
  type ProvisionedReadinessResult,
  type PublishingReadyReceipt,
  type ServicesInitializedReceipt,
} from "./managed-web2-health.ts";

export {
  provisionManagedWeb2Journals,
  sanitizeErrorCode,
  verifyManagedWeb2ProvisionedReadiness,
  verifyManagedWeb2PublishingReady,
  type ManagedHttpTransport,
  type ProvisionedReadinessResult,
  type PublishingReadyReceipt,
  type ServicesInitializedReceipt,
};

export interface ManagedWeb2PackageProfile {
  schema: "pirate.managed-web2-services-package/1";
  packageProfile: "managed-web2";
  prefix: string;
  identity: {
    prefix: string;
    packageProfile: "managed-web2";
    planId: Hex;
    state: { store: "pirate-encrypted-local"; stack: string };
  };
  publishing: ManagedPublishingConfiguration;
  recognition: SignedRecord<SharedRecognitionConfiguration>;
  trust: TrustAnchor;
  admissionMigrationName: string;
  admissionWindowRotationMigrationName: string;
  recognitionMigrationName: string;
  migrations: string[];
  configurationDelivery: {
    schema: "pirate.embedded-managed-configuration/1";
    publishing: Hex;
    recognition: Hex;
  };
  bundles: Array<{ path: string; sha256: Hex; bytes: number }>;
  sourceHashes: Record<string, Hex>;
}

export interface LoadedManagedWeb2Package {
  readonly packageDir: string;
  readonly profile: ManagedWeb2PackageProfile;
  readonly profileHash: Hex;
  readonly publishing: ManagedPublishingConfiguration;
  readonly recognition: SharedRecognitionConfiguration;
}

export interface ManagedWeb2PlanResource {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly action: "create" | "update" | "noop" | "delete" | "replace";
  readonly publicAccess?: boolean;
}

export interface ManagedWeb2PlanSummary {
  readonly stack: string;
  readonly resources: readonly ManagedWeb2PlanResource[];
}

export interface ValidatedManagedWeb2Plan {
  readonly stack: string;
  readonly resourceCount: number;
  readonly mediaPublicAccessFalse: true;
  readonly planDigest: Hex;
}

export interface ManagedWeb2DeploymentReadback {
  readonly publishingWorker: {
    readonly name: string;
    readonly versionId: string;
    readonly bundleSha256: Hex;
    readonly bindings: readonly string[];
  };
  readonly recognitionWorker: {
    readonly name: string;
    readonly versionId: string;
    readonly bundleSha256: Hex;
    readonly bindings: readonly string[];
  };
  readonly publishingDatabase: {
    readonly id: string;
    readonly name: string;
    readonly migrationsApplied: readonly string[];
  };
  readonly recognitionDatabase: {
    readonly id: string;
    readonly name: string;
    readonly migrationsApplied: readonly string[];
  };
  readonly mediaBucket: { readonly name: string; readonly publicAccess?: boolean };
  readonly queues?: {
    readonly publishingQueueName: string;
    readonly recognitionQueueName: string;
    readonly publishingConsumerWorker: string;
    readonly recognitionConsumerWorker: string;
  };
}

export interface ManagedWeb2DeployIntent {
  readonly schema: "pirate.managed-web2-deploy-intent/1";
  readonly profileHash: Hex;
  readonly planDigest: Hex;
  readonly phase: "dispatching" | "dispatched" | "verified";
  readonly liveDeployExecuted: boolean;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly lastErrorCode?: string;
  readonly recoveredFromInterruptedDeploy?: boolean;
}

export interface DeploymentVerifiedReceipt {
  readonly schema: "pirate.managed-web2-deployment-verified/1";
  readonly profileHash: Hex;
  readonly planDigest: Hex;
  readonly publishingWorker: ManagedWeb2DeploymentReadback["publishingWorker"];
  readonly recognitionWorker: ManagedWeb2DeploymentReadback["recognitionWorker"];
  readonly publishingDatabase: ManagedWeb2DeploymentReadback["publishingDatabase"];
  readonly recognitionDatabase: ManagedWeb2DeploymentReadback["recognitionDatabase"];
  readonly mediaBucket: { readonly name: string; readonly publicAccess: false };
  readonly recoveredFromInterruptedDeploy: boolean;
  readonly verifiedAt: number;
}

export interface ManagedWeb2DeployOutcome {
  readonly ok: boolean;
  readonly liveDeployExecuted: boolean;
  readonly recoveryRequired: boolean;
  readonly phase: ManagedWeb2DeployIntent["phase"];
  readonly errorCode?: string;
  readonly receipt?: DeploymentVerifiedReceipt;
}

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const ALLOWED_PLAN_ACTIONS = new Set(["create", "update", "noop"]);

async function readRegularFileBounded(path: string, maxBytes: number): Promise<string> {
  const st = await lstat(path);
  insist(st.isFile() && !st.isSymbolicLink() && st.size <= maxBytes, "managed_web2_file_invalid", 400);
  return readFile(path, "utf8");
}

async function readOptionalJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readRegularFileBounded(path, MAX_JSON_BYTES)) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function withStateLock<T>(stateDir: string, work: () => Promise<T>): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = join(stateDir, "deploy-intent.lock");
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") insist(false, "managed_deploy_locked", 409);
    throw error;
  }
  try {
    await fh.writeFile(`${process.pid}\n`, "utf8");
    return await work();
  } finally {
    await fh.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function loadManagedWeb2Package(
  packageDir: string,
  expectedProfileHash?: Hex,
): Promise<LoadedManagedWeb2Package> {
  const raw = await readRegularFileBounded(join(packageDir, "managed-web2-package.json"), MAX_JSON_BYTES);
  const parsed = object(JSON.parse(raw)) as unknown as ManagedWeb2PackageProfile;
  insist(
    parsed.schema === "pirate.managed-web2-services-package/1" &&
      parsed.packageProfile === "managed-web2" &&
      typeof parsed.prefix === "string" &&
      Array.isArray(parsed.bundles) &&
      parsed.bundles.length === 2 &&
      parsed.bundles[0]?.path === "worker/worker.mjs" &&
      parsed.bundles[1]?.path === "worker/recognition.mjs" &&
      Array.isArray(parsed.migrations) &&
      typeof parsed.admissionMigrationName === "string" &&
      typeof parsed.admissionWindowRotationMigrationName === "string" &&
      typeof parsed.recognitionMigrationName === "string",
    "managed_web2_package_invalid",
    400,
  );
  managedFreshStackIdentity(parsed.identity);
  const profileHash = hashJson(parsed);
  if (expectedProfileHash) insist(profileHash === expectedProfileHash, "managed_web2_package_changed", 409);
  const publishing = managedPublishingConfiguration(parsed.publishing, parsed.trust);
  const recognition = trustedRecognitionConfiguration(parsed.recognition, parsed.trust);
  const pubBundle = await readRegularFileBounded(join(packageDir, "worker/worker.mjs"), MAX_BUNDLE_BYTES);
  const recBundle = await readRegularFileBounded(join(packageDir, "worker/recognition.mjs"), MAX_BUNDLE_BYTES);
  insist(
    hashText(pubBundle) === parsed.bundles[0]!.sha256 && hashText(recBundle) === parsed.bundles[1]!.sha256,
    "managed_web2_bundle_digest_mismatch",
    409,
  );
  const migrations: Array<[string, string]> = [
    [join(packageDir, "migrations", parsed.admissionMigrationName), "packages/release/schema/managed-publishing-admission.sql"],
    [join(packageDir, "migrations", parsed.admissionWindowRotationMigrationName), "packages/release/schema/managed-publishing-admission-window-rotation.sql"],
    [join(packageDir, "recognition-migrations", parsed.recognitionMigrationName), "packages/recognition/schema.sql"],
  ];
  for (const [diskPath, key] of migrations) {
    const expected = parsed.sourceHashes[key];
    const actual = await readRegularFileBounded(diskPath, MAX_JSON_BYTES);
    insist(typeof expected === "string" && hashText(actual) === expected, "managed_web2_migration_digest_mismatch", 409);
  }
  return { packageDir, profile: parsed, profileHash, publishing, recognition };
}

export function validateManagedWeb2Plan(
  loaded: LoadedManagedWeb2Package,
  rawPlan: ManagedWeb2PlanSummary,
): ValidatedManagedWeb2Plan {
  const planObj = object(rawPlan);
  const prefix = loaded.profile.prefix;
  insist(planObj.stack === prefix && Array.isArray(planObj.resources), "managed_web2_plan_stack_mismatch", 409);
  const expected: ReadonlyArray<{ id: string; type: string; name: string }> = [
    { id: "Database", type: "Cloudflare.D1.Database", name: `${prefix}-db` },
    { id: "Media", type: "Cloudflare.R2.Bucket", name: `${prefix}-media` },
    { id: "Jobs", type: "Cloudflare.Queues.Queue", name: `${prefix}-jobs` },
    { id: "App", type: "Cloudflare.Worker", name: prefix },
    { id: "Consumer", type: "Cloudflare.Queues.Consumer", name: prefix },
    { id: "RecognitionDatabase", type: "Cloudflare.D1.Database", name: `${prefix}-recognition-db` },
    { id: "RecognitionJobs", type: "Cloudflare.Queues.Queue", name: `${prefix}-recognition-jobs` },
    { id: "RecognitionApp", type: "Cloudflare.Worker", name: `${prefix}-recognition` },
    { id: "RecognitionConsumer", type: "Cloudflare.Queues.Consumer", name: `${prefix}-recognition` },
  ];
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of planObj.resources) {
    const resource = object(entry);
    insist(typeof resource.id === "string" && !byId.has(resource.id), "managed_web2_plan_incomplete", 409);
    insist(typeof resource.action === "string" && ALLOWED_PLAN_ACTIONS.has(resource.action), "managed_web2_plan_destructive", 409);
    byId.set(resource.id, resource);
  }
  insist(byId.size === expected.length, "managed_web2_plan_incomplete", 409);
  for (const req of expected) {
    const actual = byId.get(req.id);
    insist(actual && actual.type === req.type && actual.name === req.name, "managed_web2_plan_incomplete", 409);
  }
  insist(byId.get("Media")!.publicAccess === false, "managed_web2_media_privacy_unverified", 409);
  return { stack: prefix, resourceCount: expected.length, mediaPublicAccessFalse: true, planDigest: hashJson(rawPlan) };
}

export function verifyManagedWeb2DeploymentReadback(
  loaded: LoadedManagedWeb2Package,
  rawReadback: ManagedWeb2DeploymentReadback,
): void {
  const rb = object(rawReadback);
  const pubW = object(rb.publishingWorker), recW = object(rb.recognitionWorker);
  const pubD = object(rb.publishingDatabase), recD = object(rb.recognitionDatabase);
  const bucket = object(rb.mediaBucket);
  const { profile } = loaded;
  const prefix = profile.prefix;
  insist(bucket.name === `${prefix}-media`, "managed_web2_deployment_readback_mismatch", 409);
  insist(bucket.publicAccess === false, "managed_web2_media_privacy_unverified", 409);
  const pubBindings = Array.isArray(pubW.bindings) ? (pubW.bindings as unknown[]) : null;
  const recBindings = Array.isArray(recW.bindings) ? (recW.bindings as unknown[]) : null;
  const pubMigs = Array.isArray(pubD.migrationsApplied) ? (pubD.migrationsApplied as unknown[]) : null;
  const recMigs = Array.isArray(recD.migrationsApplied) ? (recD.migrationsApplied as unknown[]) : null;
  const expectedPubMigs = [...profile.migrations, profile.admissionMigrationName, profile.admissionWindowRotationMigrationName];
  insist(
    pubW.name === prefix && typeof pubW.versionId === "string" && pubW.versionId.length > 0 &&
      pubW.bundleSha256 === profile.bundles[0]!.sha256 &&
      pubBindings !== null && ["DB", "MEDIA", "JOBS"].every((b) => pubBindings.includes(b)) &&
      recW.name === `${prefix}-recognition` && typeof recW.versionId === "string" && recW.versionId.length > 0 &&
      recW.bundleSha256 === profile.bundles[1]!.sha256 &&
      recBindings !== null && ["DB", "ADMISSION_DB", "JOBS"].every((b) => recBindings.includes(b)) &&
      pubD.name === `${prefix}-db` && typeof pubD.id === "string" && pubD.id.length > 0 &&
      pubMigs !== null && expectedPubMigs.every((m) => pubMigs.includes(m)) &&
      recD.name === `${prefix}-recognition-db` && typeof recD.id === "string" && recD.id.length > 0 &&
      recMigs !== null && recMigs.includes(profile.recognitionMigrationName),
    "managed_web2_deployment_readback_mismatch",
    409,
  );
  if (rb.queues !== undefined) {
    const q = object(rb.queues);
    insist(
      q.publishingQueueName === `${prefix}-jobs` && q.recognitionQueueName === `${prefix}-recognition-jobs` &&
        q.publishingConsumerWorker === prefix && q.recognitionConsumerWorker === `${prefix}-recognition`,
      "managed_web2_deployment_readback_mismatch",
      409,
    );
  }
}

export async function executeManagedWeb2Deploy(input: {
  readonly packageDir: string;
  readonly expectedProfileHash: Hex;
  readonly plan: ManagedWeb2PlanSummary;
  readonly stateDir: string;
  readonly dispatchDeploy: () => Promise<unknown>;
  readonly readbackDeployment: () => Promise<ManagedWeb2DeploymentReadback>;
  readonly nowMs?: () => number;
}): Promise<ManagedWeb2DeployOutcome> {
  const now = input.nowMs ?? (() => Date.now());
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  const validatedPlan = validateManagedWeb2Plan(loaded, input.plan);
  return withStateLock(input.stateDir, async () => {
    const intentPath = join(input.stateDir, "deploy-intent.json");
    const receiptPath = join(input.stateDir, "deployment-verified.json");
    const existing = await readOptionalJson<ManagedWeb2DeployIntent>(intentPath);
    if (existing && (existing.phase === "dispatching" || existing.phase === "dispatched")) {
      insist(false, "managed_deploy_recovery_required", 409);
    }
    if (existing && existing.phase === "verified") {
      insist(existing.profileHash === loaded.profileHash && existing.planDigest === validatedPlan.planDigest, "managed_deploy_already_verified_other_plan", 409);
      const savedReceipt = await readOptionalJson<DeploymentVerifiedReceipt>(receiptPath);
      insist(savedReceipt !== null, "managed_deploy_receipt_missing", 409);
      return { ok: true, liveDeployExecuted: false, recoveryRequired: false, phase: "verified", receipt: savedReceipt };
    }
    const startedAt = now();
    let intent: ManagedWeb2DeployIntent = {
      schema: "pirate.managed-web2-deploy-intent/1",
      profileHash: loaded.profileHash,
      planDigest: validatedPlan.planDigest,
      phase: "dispatching",
      liveDeployExecuted: true,
      startedAt,
      updatedAt: startedAt,
    };
    await writePrivateJsonAtomic(intentPath, intent);
    try {
      await input.dispatchDeploy();
      intent = { ...intent, phase: "dispatched", liveDeployExecuted: true, updatedAt: now() };
      await writePrivateJsonAtomic(intentPath, intent);
    } catch (error) {
      const errorCode = sanitizeErrorCode(error);
      await writePrivateJsonAtomic(intentPath, { ...intent, phase: "dispatching", updatedAt: now(), lastErrorCode: errorCode });
      return { ok: false, liveDeployExecuted: true, recoveryRequired: true, phase: "dispatching", errorCode };
    }
    try {
      const readback = await input.readbackDeployment();
      verifyManagedWeb2DeploymentReadback(loaded, readback);
      const verifiedAt = now();
      const receipt: DeploymentVerifiedReceipt = {
        schema: "pirate.managed-web2-deployment-verified/1",
        profileHash: loaded.profileHash,
        planDigest: validatedPlan.planDigest,
        publishingWorker: readback.publishingWorker,
        recognitionWorker: readback.recognitionWorker,
        publishingDatabase: readback.publishingDatabase,
        recognitionDatabase: readback.recognitionDatabase,
        mediaBucket: { name: readback.mediaBucket.name, publicAccess: false },
        recoveredFromInterruptedDeploy: false,
        verifiedAt,
      };
      await writePrivateJsonAtomic(receiptPath, receipt);
      await writePrivateJsonAtomic(intentPath, { ...intent, phase: "verified", updatedAt: verifiedAt });
      return { ok: true, liveDeployExecuted: true, recoveryRequired: false, phase: "verified", receipt };
    } catch (error) {
      const errorCode = sanitizeErrorCode(error);
      await writePrivateJsonAtomic(intentPath, { ...intent, phase: "dispatched", updatedAt: now(), lastErrorCode: errorCode });
      return { ok: false, liveDeployExecuted: true, recoveryRequired: true, phase: "dispatched", errorCode };
    }
  });
}

export async function recoverManagedWeb2Deployment(input: {
  readonly packageDir: string;
  readonly expectedProfileHash: Hex;
  readonly stateDir: string;
  readonly readbackDeployment: () => Promise<ManagedWeb2DeploymentReadback>;
  readonly nowMs?: () => number;
}): Promise<DeploymentVerifiedReceipt> {
  const now = input.nowMs ?? (() => Date.now());
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  return withStateLock(input.stateDir, async () => {
    const intentPath = join(input.stateDir, "deploy-intent.json");
    const receiptPath = join(input.stateDir, "deployment-verified.json");
    const intent = await readOptionalJson<ManagedWeb2DeployIntent>(intentPath);
    insist(
      intent !== null && intent.schema === "pirate.managed-web2-deploy-intent/1" &&
        intent.profileHash === loaded.profileHash && intent.liveDeployExecuted === true,
      "managed_deploy_intent_missing_or_mismatched",
      409,
    );
    const readback = await input.readbackDeployment();
    verifyManagedWeb2DeploymentReadback(loaded, readback);
    const verifiedAt = now();
    const recoveredFromInterruptedDeploy = intent.phase !== "verified" || intent.recoveredFromInterruptedDeploy === true;
    const receipt: DeploymentVerifiedReceipt = {
      schema: "pirate.managed-web2-deployment-verified/1",
      profileHash: loaded.profileHash,
      planDigest: intent.planDigest,
      publishingWorker: readback.publishingWorker,
      recognitionWorker: readback.recognitionWorker,
      publishingDatabase: readback.publishingDatabase,
      recognitionDatabase: readback.recognitionDatabase,
      mediaBucket: { name: readback.mediaBucket.name, publicAccess: false },
      recoveredFromInterruptedDeploy,
      verifiedAt,
    };
    await writePrivateJsonAtomic(receiptPath, receipt);
    const { lastErrorCode: _cleared, ...baseIntent } = intent;
    await writePrivateJsonAtomic(intentPath, {
      ...baseIntent,
      phase: "verified",
      updatedAt: verifiedAt,
      recoveredFromInterruptedDeploy,
    });
    return receipt;
  });
}

export { canonical };
