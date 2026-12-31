import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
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
  managedDigest,
  managedPublishingConfiguration,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  trustedRecognitionConfiguration,
  type SharedRecognitionConfiguration,
} from "../services/shared-recognition-configuration.ts";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { checkRecognitionPolicy, managedFreshStackIdentity, reviewedWorkerKind, type RecognitionPolicy } from "./managed-package.ts";
import { collectorEntry } from "./managed-worker-prebundle.ts";
import { isVerifiedUpdate, type VerifiedWorkerUpdate } from "./managed-worker-update.mjs";
import {
  provisionManagedWeb2Journals as provision,
  sanitizeErrorCode,
  verifyManagedWeb2ProvisionedReadiness,
  verifyManagedWeb2PublishingReady as health,
  writePrivateJsonAtomic,
  type ManagedHttpTransport,
  type ProvisionedReadinessResult,
  type PublishingReadyReceipt,
  type ServicesInitializedReceipt,
} from "./managed-web2-health.ts";

export {
  sanitizeErrorCode,
  verifyManagedWeb2ProvisionedReadiness,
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
  recognitionPolicy?: RecognitionPolicy;
  trust: TrustAnchor;
  admissionMigrationName: string;
  admissionWindowRotationMigrationName: string;
  recognitionMigrationName: string;
  /** Absent only in a package built before the held-gate history existed. */
  recognitionOperationsMigrationName?: string;
  migrations: string[];
  configurationDelivery: {
    schema: "pirate.embedded-managed-configuration/1";
    publishing: Hex;
    recognition: Hex;
  };
  bundles: Array<{ path: string; sha256: Hex; bytes: number }>;
  sourceHashes: Record<string, Hex>;
}

/** Every migration of the recognition database, in ledger order, with its source. */
export const recognitionMigrations = (p: Pick<ManagedWeb2PackageProfile, "recognitionMigrationName" | "recognitionOperationsMigrationName">): Array<{ name: string; source: string }> => [
  { name: p.recognitionMigrationName, source: "packages/recognition/schema.sql" },
  ...(p.recognitionOperationsMigrationName === undefined ? []
    : [{ name: p.recognitionOperationsMigrationName, source: "packages/recognition/operations-schema.sql" }]),
];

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
    /** Verified deployment evidence, retained with the original receipt across updates. */
    readonly mailbox?: {
      readonly scriptName: string;
      readonly className: string;
      readonly storage: string;
      readonly namespaceId: string;
      /** Absent when Cloudflare reports none, as for declarative exports. */
      readonly migrationTag?: string;
    };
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
  /** The deployment saves `creation-began.json` directly before it creates anything. */
  readonly marksCreation?: true;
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

async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// The CLI child doing the work owns the open file description. Neither its
// launcher's exit nor a lost reply can release the child's lock.
async function withStateLock<T>(stateDir: string, work: () => Promise<T>) {
  await privateDirectory(stateDir);
  const handle = await open(stateDir, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  const locked = "managed_deploy_locked";
  try {
    try {
      execFileSync("/usr/bin/flock", ["--nonblock", "3"], {
        env: {}, stdio: ["ignore", "ignore", "ignore", handle.fd],
      });
    } catch { insist(false, locked, 409); }
    const opened = await handle.stat(), current = await lstat(stateDir);
    insist(current.dev === opened.dev && current.ino === opened.ino &&
      opened.uid === process.getuid!() && !(opened.mode & 0o077), locked, 409);
    for (const name of ["install-lock.json", "deploy-intent.lock"])
      insist(!await present(join(stateDir, name)), locked, 409);
    return await work();
  } finally { await handle.close(); }
}

// Standalone diagnostics may accept a readback file. They must never
// complete a managed installation or publish receipts into its journal.
async function standalone<T>(stateDir: string, work: () => Promise<T>) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return withStateLock(stateDir, async () => {
    insist(!await present(join(stateDir, "installation.json")), "managed_installation_state", 409);
    return work();
  });
}

export function provisionManagedWeb2Journals(input: Parameters<typeof provision>[0]) {
  const { stateDir } = input;
  return standalone(stateDir, () => provision({ ...input, stateDir }));
}

export function verifyManagedWeb2PublishingReady(input: Parameters<typeof health>[0]) {
  const { stateDir } = input;
  return stateDir === undefined ? health(input) : standalone(stateDir, () => health({ ...input, stateDir }));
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
      typeof parsed.recognitionMigrationName === "string" &&
      ["string", "undefined"].includes(typeof parsed.recognitionOperationsMigrationName),
    "managed_web2_package_invalid",
    400,
  );
  managedFreshStackIdentity(parsed.identity);
  const profileHash = hashJson(parsed);
  if (expectedProfileHash) insist(profileHash === expectedProfileHash, "managed_web2_package_changed", 409);
  const publishing = managedPublishingConfiguration(parsed.publishing, parsed.trust);
  const recognition = trustedRecognitionConfiguration(parsed.recognition, parsed.trust);
  if (parsed.recognitionPolicy !== undefined)
    insist(expectedProfileHash === profileHash, "managed_collector_profile_pin_required", 409);
  checkRecognitionPolicy(parsed.recognitionPolicy, publishing, recognition, parsed.trust);
  const pubBundle = await readRegularFileBounded(join(packageDir, "worker/worker.mjs"), MAX_BUNDLE_BYTES);
  const recBundle = await readRegularFileBounded(join(packageDir, "worker/recognition.mjs"), MAX_BUNDLE_BYTES);
  insist(
    hashText(pubBundle) === parsed.bundles[0]!.sha256 && hashText(recBundle) === parsed.bundles[1]!.sha256,
    "managed_web2_bundle_digest_mismatch",
    409,
  );
  if (parsed.recognitionPolicy) {
    reviewedWorkerKind(collectorEntry);
    const configuration = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing),
      RECOGNITION_CONFIGURATION_JSON: canonical(parsed.recognition) };
    insist(hashJson(configuration) === parsed.configurationDelivery.recognition, "managed_collector_delivery_changed", 409);
    const program = await readRegularFileBounded(join(packageDir, "alchemy.run.ts"), MAX_JSON_BYTES);
    insist(hashText(program) === parsed.sourceHashes["apps/managed-moderation/alchemy.run.ts"],
      "install_stack_source_changed", 409);
  }
  const migrations: Array<[string, string]> = [
    [join(packageDir, "migrations", parsed.admissionMigrationName), "packages/release/schema/managed-publishing-admission.sql"],
    [join(packageDir, "migrations", parsed.admissionWindowRotationMigrationName), "packages/release/schema/managed-publishing-admission-window-rotation.sql"],
    ...recognitionMigrations(parsed).map(({ name, source }): [string, string] => [join(packageDir, "recognition-migrations", name), source]),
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
      recMigs !== null && recognitionMigrations(profile).every(({ name }) => recMigs.includes(name)),
    "managed_web2_deployment_readback_mismatch",
    409,
  );
  const mailbox = "RECOGNITION_MAILBOX";
  insist(!pubBindings.includes(mailbox) && pubW.mailbox === undefined &&
    recBindings.filter(name => name === mailbox).length === Number(profile.recognitionPolicy !== undefined),
    "managed_mailbox_binding_changed", 409);
  if (profile.recognitionPolicy) {
    const proof = rawReadback.recognitionWorker.mailbox;
    insist(proof && proof.scriptName === recW.name && proof.className === "Mailbox" && proof.storage === "sqlite" &&
      typeof proof.namespaceId === "string" && proof.namespaceId.trim().length > 0 &&
      (proof.migrationTag === undefined || (typeof proof.migrationTag === "string" && proof.migrationTag.trim().length > 0)),
      "managed_mailbox_readback_required", 409);
  } else insist(recW.mailbox === undefined, "managed_mailbox_binding_changed", 409);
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

const DEPLOYED = ["publishingWorker", "recognitionWorker", "publishingDatabase", "recognitionDatabase", "mediaBucket"] as const;

/** The live install is the one named by its original deploy receipt. */
export function requireSameDeployment(receipt: DeploymentVerifiedReceipt, readback: ManagedWeb2DeploymentReadback): void {
  for (const k of DEPLOYED) insist(canonical(receipt[k]) === canonical(readback[k]), "install_deployment_changed", 409);
}

/** The readback in terms of the original deployment. Without an update it is
 * returned unchanged. With one, each Worker must be exactly the original of the
 * deploy receipt followed by the version and bundle that the verified update
 * receipt names. Only those two values are translated. Every other value stays
 * live, so the strict comparisons that follow still see any other change. */
export function originalReadback(readback: ManagedWeb2DeploymentReadback, update: VerifiedWorkerUpdate | undefined,
  receipt: DeploymentVerifiedReceipt | undefined): ManagedWeb2DeploymentReadback {
  if (update === undefined) return readback;
  insist(isVerifiedUpdate(update), "install_worker_update_unverified", 409);
  insist(receipt, "install_deploy_receipt_required", 409);
  const original = (key: "publishingWorker" | "recognitionWorker", role: "publish" | "recognition") => {
    const live = readback[key], { versionId, bundleSha256 } = receipt[key], { installed, live: updated } = update.workers[role];
    insist(versionId === installed.version && bundleSha256 === "0x" + installed.sha256 &&
      live.versionId === updated.version && live.bundleSha256 === "0x" + updated.sha256, "install_worker_update_mismatch", 409);
    return { ...live, versionId, bundleSha256 };
  };
  return { ...readback, publishingWorker: original("publishingWorker", "publish"),
    recognitionWorker: original("recognitionWorker", "recognition") };
}

interface Recovery {
  readonly packageDir: string;
  readonly expectedProfileHash: Hex;
  readonly stateDir: string;
  readonly readbackDeployment: () => Promise<ManagedWeb2DeploymentReadback>;
  readonly nowMs?: () => number;
}

interface Deployment extends Recovery {
  readonly plan: ManagedWeb2PlanSummary;
  readonly dispatchDeploy: () => Promise<unknown>;
}

async function deploymentState(stateDir: string, loaded: LoadedManagedWeb2Package, planDigest?: Hex) {
  const intentPath = join(stateDir, "deploy-intent.json"), receiptPath = join(stateDir, "deployment-verified.json");
  const intent = await present(intentPath) ? await readPrivateJSON<ManagedWeb2DeployIntent>(intentPath) : undefined;
  const receipt = await present(receiptPath) ? await readPrivateJSON<DeploymentVerifiedReceipt>(receiptPath) : undefined;
  const invalid = "managed_deploy_intent_missing_or_mismatched";
  if (intent !== undefined) {
    insist(intent?.schema === "pirate.managed-web2-deploy-intent/1" &&
      intent.profileHash === loaded.profileHash && intent.liveDeployExecuted === true &&
      ["dispatching", "dispatched", "verified"].includes(intent.phase) &&
      Number.isSafeInteger(intent.startedAt) && Number.isSafeInteger(intent.updatedAt) &&
      (planDigest === undefined || intent.planDigest === planDigest), invalid, 409);
    managedDigest(intent.planDigest);
    if (intent.phase === "verified") insist(receipt, "managed_deploy_receipt_missing", 409);
    else insist(intent.recoveredFromInterruptedDeploy === undefined, invalid, 409);
  }
  if (receipt !== undefined) {
    insist(intent && receipt?.schema === "pirate.managed-web2-deployment-verified/1" &&
      receipt.profileHash === loaded.profileHash && receipt.planDigest === intent.planDigest &&
      typeof receipt.recoveredFromInterruptedDeploy === "boolean" && Number.isSafeInteger(receipt.verifiedAt) &&
      (intent.phase !== "dispatching" || receipt.recoveredFromInterruptedDeploy) &&
      (intent.phase !== "verified" || (receipt.verifiedAt === intent.updatedAt &&
        receipt.recoveredFromInterruptedDeploy === (intent.recoveredFromInterruptedDeploy ?? false))),
      "managed_deploy_receipt_changed", 409);
    verifyManagedWeb2DeploymentReadback(loaded, receipt);
  }
  return { intentPath, receiptPath, intent, receipt };
}

/** The original deploy receipt of a finished deployment, checked against its
 * intent and package. Reads only and takes no lock. */
export async function originalDeployReceipt(stateDir: string, loaded: LoadedManagedWeb2Package): Promise<DeploymentVerifiedReceipt> {
  const { intent, receipt } = await deploymentState(stateDir, loaded);
  insist(intent?.phase === "verified" && receipt, "install_deploy_receipt_required", 409);
  return receipt;
}

async function finalize(state: Awaited<ReturnType<typeof deploymentState>>, intent: ManagedWeb2DeployIntent,
  loaded: LoadedManagedWeb2Package, input: Recovery, recovered: boolean) {
  const readback = await input.readbackDeployment();
  verifyManagedWeb2DeploymentReadback(loaded, readback);
  const saved = state.receipt;
  const receipt: DeploymentVerifiedReceipt = {
    schema: "pirate.managed-web2-deployment-verified/1",
    profileHash: loaded.profileHash,
    planDigest: intent.planDigest,
    publishingWorker: readback.publishingWorker,
    recognitionWorker: readback.recognitionWorker,
    publishingDatabase: readback.publishingDatabase,
    recognitionDatabase: readback.recognitionDatabase,
    mediaBucket: { name: readback.mediaBucket.name, publicAccess: false },
    recoveredFromInterruptedDeploy: saved?.recoveredFromInterruptedDeploy ?? recovered,
    verifiedAt: saved?.verifiedAt ?? (input.nowMs ?? Date.now)(),
  };
  // A crash between the two atomic writes leaves the first receipt binding
  // initialization. Compare fresh readback and finish only the missing write.
  if (saved) insist(canonical(receipt) === canonical(saved), "managed_deploy_receipt_changed", 409);
  else await writePrivateJsonAtomic(state.receiptPath, receipt);
  if (intent.phase !== "verified") {
    const { lastErrorCode: _cleared, ...base } = intent;
    await writePrivateJsonAtomic(state.intentPath, { ...base, phase: "verified", updatedAt: receipt.verifiedAt,
      recoveredFromInterruptedDeploy: receipt.recoveredFromInterruptedDeploy });
  }
  return saved ?? receipt;
}

async function deploy(input: Deployment): Promise<ManagedWeb2DeployOutcome> {
  const now = input.nowMs ?? Date.now;
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  const { planDigest } = validateManagedWeb2Plan(loaded, input.plan);
  const state = await deploymentState(input.stateDir, loaded, planDigest);
  if (state.intent) {
    insist(state.intent.phase === "verified" && state.receipt, "managed_deploy_recovery_required", 409);
    return { ok: true, liveDeployExecuted: false, recoveryRequired: false, phase: "verified", receipt: state.receipt };
  }
  for (const name of ["services-initialized.json", "publishing-ready.json"])
    insist(!await present(join(input.stateDir, name)), "managed_deploy_intent_missing_or_mismatched", 409);
  const startedAt = now();
  let intent: ManagedWeb2DeployIntent = {
    schema: "pirate.managed-web2-deploy-intent/1", profileHash: loaded.profileHash, planDigest,
    phase: "dispatching", liveDeployExecuted: true, startedAt, updatedAt: startedAt, marksCreation: true,
  };
  await writePrivateJsonAtomic(state.intentPath, intent);
  try {
    await input.dispatchDeploy();
    intent = { ...intent, phase: "dispatched", updatedAt: now() };
    await writePrivateJsonAtomic(state.intentPath, intent);
    const receipt = await finalize(state, intent, loaded, input, false);
    return { ok: true, liveDeployExecuted: true, recoveryRequired: false, phase: "verified", receipt };
  } catch (error) {
    const errorCode = sanitizeErrorCode(error);
    await writePrivateJsonAtomic(state.intentPath, { ...intent, updatedAt: now(), lastErrorCode: errorCode });
    return { ok: false, liveDeployExecuted: true, recoveryRequired: true, phase: intent.phase, errorCode };
  }
}

async function recover(input: Recovery) {
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  const state = await deploymentState(input.stateDir, loaded);
  insist(state.intent, "managed_deploy_intent_missing_or_mismatched", 409);
  return finalize(state, state.intent, loaded, input, true);
}

export function executeManagedWeb2Deploy(input: Deployment) {
  const { stateDir } = input;
  return standalone(stateDir, () => deploy({ ...input, stateDir }));
}

export function recoverManagedWeb2Deployment(input: Recovery) {
  const { stateDir } = input;
  return standalone(stateDir, () => recover({ ...input, stateDir }));
}

type Installer = {
  state(loaded: LoadedManagedWeb2Package, plan: Hex): ReturnType<typeof deploymentState>;
  deploy: typeof deploy;
  recover: typeof recover;
  provision: typeof provision;
  health: typeof health;
};

// Only runInstallation uses this path. Its nested writes must finish under
// the same open file description, with the same directory for every step.
export function withInstallationState<T>(stateDir: string, work: (installer: Installer) => Promise<T>) {
  return withStateLock(stateDir, async () => {
    let active = true;
    function bound<I extends { stateDir?: string }, R>(run: (input: I) => Promise<R>) {
      return (input: I) => {
        insist(active && input.stateDir === stateDir, "managed_installation_state", 409);
        return run({ ...input, stateDir });
      };
    }
    try {
      return await work({
        state: (loaded, plan) => deploymentState(stateDir, loaded, plan),
        deploy: bound(deploy), recover: bound(recover), provision: bound(provision), health: bound(health),
      });
    } finally { active = false; }
  });
}

export { canonical };
