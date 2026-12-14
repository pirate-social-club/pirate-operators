import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Hex } from "viem";
import { bytes32, canonical, hashJson, insist, object } from "../packages/community/common.ts";
import {
  managedPublishingConfiguration,
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  provisionSharedRecognitionInputs,
  trustedRecognitionConfiguration,
  type SharedRecognitionConfiguration,
} from "../services/shared-recognition-configuration.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/installed-records.ts";

export interface ManagedWeb2PackageProfile {
  schema: "pirate.managed-web2-services-package/1";
  packageProfile: "managed-web2";
  prefix: string;
  identity: { prefix: string; packageProfile: "managed-web2"; planId: Hex; state: { store: "pirate-encrypted-local"; stack: string } };
  publishing: ManagedPublishingConfiguration;
  recognition: SignedRecord<SharedRecognitionConfiguration>;
  trust: TrustAnchor;
  admissionMigrationName: string;
  admissionWindowRotationMigrationName: string;
  recognitionMigrationName: string;
  migrations: string[];
  configurationDelivery: { schema: "pirate.embedded-managed-configuration/1"; publishing: Hex; recognition: Hex };
  bundles: Array<{ path: string; sha256: Hex; bytes: number }>;
}

export interface LoadedManagedWeb2Package {
  packageDir: string;
  profileHash: Hex;
  profile: ManagedWeb2PackageProfile;
  publishing: ManagedPublishingConfiguration;
  recognition: SharedRecognitionConfiguration;
}

export interface ManagedWeb2PlanResource {
  id: string;
  type: string;
  name: string;
  action: "create" | "update" | "noop" | "replace" | "delete";
  publicAccess?: boolean;
}

export interface ManagedWeb2PlanSummary {
  stack: string;
  resources: ManagedWeb2PlanResource[];
}

export interface ValidatedManagedWeb2Plan {
  stack: string;
  resourceCount: number;
  mediaPublicAccessFalse: true;
  planDigest: Hex;
}

export interface ManagedWeb2DeploymentReadback {
  publishingWorker: { name: string; versionId: string; bundleSha256: Hex; bindings: string[] };
  recognitionWorker: { name: string; versionId: string; bundleSha256: Hex; bindings: string[] };
  publishingDatabase: { id: string; name: string; migrationsApplied: string[] };
  recognitionDatabase: { id: string; name: string; migrationsApplied: string[] };
  mediaBucket: { name: string; publicAccess?: boolean };
}

export interface ManagedWeb2DeployIntent {
  schema: "pirate.managed-web2-deploy-intent/1";
  prefix: string;
  profileHash: Hex;
  planDigest: Hex;
  phase: "planned" | "dispatching" | "dispatched" | "verified";
  liveDeployExecuted: boolean;
  updatedAt: number;
  lastError?: string;
}

export interface DeploymentVerifiedReceipt {
  schema: "pirate.managed-web2-deployment-verified/1";
  prefix: string;
  profileHash: Hex;
  planDigest: Hex;
  publishingWorkerVersion: string;
  recognitionWorkerVersion: string;
  publishingDatabaseId: string;
  recognitionDatabaseId: string;
  mediaPublicAccessFalse: true;
  recoveredFromInterruptedDeploy: boolean;
  verifiedAt: number;
}

export interface ServicesInitializedReceipt {
  schema: "pirate.managed-web2-services-initialized/1";
  prefix: string;
  profileHash: Hex;
  publishingOrigin: string;
  publishingJournalEpoch: Hex;
  publishingRestoreAnchorSha256: Hex;
  recognitionNamespace: Hex;
  recognitionProfileSha256: Hex;
  recognitionJournalEpoch: Hex;
  recognitionRestoreAnchorSha256: Hex;
  registrationCount: number;
  soleWriterVerified: true;
  initializedAt: number;
}

export interface ProvisionedReadinessResult {
  publishingUnscopedStatus: 403;
  publishingUnscopedError: "managed_scoped_health_required";
  recognitionProbeStatus: 404;
  journalsVerified: true;
}

export interface PublishingReadyReceipt {
  schema: "pirate.managed-web2-publishing-ready/1";
  prefix: string;
  profileHash: Hex;
  serviceProfileHash: Hex;
  communityId: Hex;
  grantSha256: Hex;
  selectionDigest: Hex;
  admissionReference: string;
  pinCustody: "community" | "managed";
  verifiedAt: number;
}

export type ManagedHttpTransport = (request: Request) => Promise<Response>;

async function writePrivateJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(canonical(value) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
}

async function readOptionalJson<T>(path: string): Promise<T | null> {
  try {
    const info = await stat(path);
    insist(info.isFile() && info.size <= 4 * 1024 * 1024, "managed_state_file_invalid", 409);
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function loadManagedWeb2Package(packageDir: string, expectedProfileHash?: Hex): Promise<LoadedManagedWeb2Package> {
  const raw = await readFile(join(packageDir, "managed-web2-package.json"), "utf8");
  const parsed = object(JSON.parse(raw)) as unknown as ManagedWeb2PackageProfile;
  const profileHash = hashJson(parsed);
  insist(
    parsed.schema === "pirate.managed-web2-services-package/1" &&
      parsed.packageProfile === "managed-web2" &&
      parsed.identity?.prefix === parsed.prefix &&
      parsed.identity?.packageProfile === "managed-web2" &&
      parsed.identity?.state?.store === "pirate-encrypted-local" &&
      parsed.identity?.state?.stack === parsed.prefix &&
      Array.isArray(parsed.bundles) &&
      parsed.bundles.length === 2,
    "managed_web2_package_changed",
    409,
  );
  if (expectedProfileHash !== undefined) insist(profileHash === bytes32(expectedProfileHash), "managed_web2_package_changed", 409);
  const publishing = managedPublishingConfiguration(parsed.publishing, parsed.trust);
  const recognition = trustedRecognitionConfiguration(parsed.recognition, parsed.trust);
  return { packageDir, profileHash, profile: parsed, publishing, recognition };
}

export function validateManagedWeb2Plan(loaded: LoadedManagedWeb2Package, plan: ManagedWeb2PlanSummary): ValidatedManagedWeb2Plan {
  const prefix = loaded.profile.prefix;
  insist(plan.stack === prefix && Array.isArray(plan.resources), "managed_web2_plan_incomplete", 409);
  const expected = [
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
  const byId = new Map<string, ManagedWeb2PlanResource>();
  for (const resource of plan.resources) {
    insist(!byId.has(resource.id), "managed_web2_plan_incomplete", 409);
    insist(resource.action !== "delete" && resource.action !== "replace", "managed_web2_plan_destructive", 409);
    byId.set(resource.id, resource);
  }
  insist(byId.size === expected.length, "managed_web2_plan_incomplete", 409);
  for (const req of expected) {
    const actual = byId.get(req.id);
    insist(actual && actual.type === req.type && actual.name === req.name, "managed_web2_plan_incomplete", 409);
  }
  insist(byId.get("Media")!.publicAccess === false, "managed_web2_media_privacy_unverified", 409);
  return { stack: prefix, resourceCount: expected.length, mediaPublicAccessFalse: true, planDigest: hashJson(plan) };
}

export function verifyManagedWeb2DeploymentReadback(loaded: LoadedManagedWeb2Package, readback: ManagedWeb2DeploymentReadback): void {
  const { profile } = loaded;
  const prefix = profile.prefix;
  insist(readback.mediaBucket.name === `${prefix}-media`, "managed_web2_deployment_readback_mismatch", 409);
  insist(readback.mediaBucket.publicAccess === false, "managed_web2_media_privacy_unverified", 409);
  const expectedPubMigrations = [...profile.migrations, profile.admissionMigrationName, profile.admissionWindowRotationMigrationName];
  insist(
    readback.publishingWorker.name === prefix &&
      readback.publishingWorker.versionId.length > 0 &&
      readback.publishingWorker.bundleSha256 === profile.bundles[0]!.sha256 &&
      ["DB", "MEDIA", "JOBS"].every((b) => readback.publishingWorker.bindings.includes(b)) &&
      readback.recognitionWorker.name === `${prefix}-recognition` &&
      readback.recognitionWorker.versionId.length > 0 &&
      readback.recognitionWorker.bundleSha256 === profile.bundles[1]!.sha256 &&
      ["DB", "ADMISSION_DB", "JOBS"].every((b) => readback.recognitionWorker.bindings.includes(b)) &&
      readback.publishingDatabase.name === `${prefix}-db` &&
      readback.publishingDatabase.id.length > 0 &&
      expectedPubMigrations.every((m) => readback.publishingDatabase.migrationsApplied.includes(m)) &&
      readback.recognitionDatabase.name === `${prefix}-recognition-db` &&
      readback.recognitionDatabase.id.length > 0 &&
      readback.recognitionDatabase.migrationsApplied.includes(profile.recognitionMigrationName),
    "managed_web2_deployment_readback_mismatch",
    409,
  );
}

export async function executeManagedWeb2Deploy(input: {
  packageDir: string;
  expectedProfileHash: Hex;
  stateDir: string;
  plan: ManagedWeb2PlanSummary;
  dispatchDeploy: () => Promise<{ stackUrl?: string }>;
  readbackDeployment: () => Promise<ManagedWeb2DeploymentReadback>;
  now?: () => number;
}): Promise<
  | { ok: true; liveDeployExecuted: true; receipt: DeploymentVerifiedReceipt }
  | { ok: false; liveDeployExecuted: boolean; recoveryRequired: boolean; phase: ManagedWeb2DeployIntent["phase"]; error: string }
> {
  const clock = input.now ?? Date.now;
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  const validated = validateManagedWeb2Plan(loaded, input.plan);
  const intentPath = join(input.stateDir, "deploy-intent.json");
  const existing = await readOptionalJson<ManagedWeb2DeployIntent>(intentPath);
  if (existing && (existing.phase === "dispatching" || existing.phase === "dispatched")) {
    insist(false, "managed_deploy_recovery_required", 409);
  }
  const intent: ManagedWeb2DeployIntent = {
    schema: "pirate.managed-web2-deploy-intent/1",
    prefix: loaded.profile.prefix,
    profileHash: loaded.profileHash,
    planDigest: validated.planDigest,
    phase: "dispatching",
    liveDeployExecuted: true,
    updatedAt: clock(),
  };
  await writePrivateJsonAtomic(intentPath, intent);
  try {
    await input.dispatchDeploy();
    intent.phase = "dispatched";
    intent.updatedAt = clock();
    await writePrivateJsonAtomic(intentPath, intent);
  } catch (error) {
    intent.lastError = error instanceof Error ? error.message : String(error);
    intent.updatedAt = clock();
    await writePrivateJsonAtomic(intentPath, intent);
    return { ok: false, liveDeployExecuted: true, recoveryRequired: true, phase: intent.phase, error: intent.lastError };
  }
  try {
    const readback = await input.readbackDeployment();
    verifyManagedWeb2DeploymentReadback(loaded, readback);
    const receipt: DeploymentVerifiedReceipt = {
      schema: "pirate.managed-web2-deployment-verified/1",
      prefix: loaded.profile.prefix,
      profileHash: loaded.profileHash,
      planDigest: validated.planDigest,
      publishingWorkerVersion: readback.publishingWorker.versionId,
      recognitionWorkerVersion: readback.recognitionWorker.versionId,
      publishingDatabaseId: readback.publishingDatabase.id,
      recognitionDatabaseId: readback.recognitionDatabase.id,
      mediaPublicAccessFalse: true,
      recoveredFromInterruptedDeploy: false,
      verifiedAt: clock(),
    };
    intent.phase = "verified";
    intent.updatedAt = clock();
    await writePrivateJsonAtomic(join(input.stateDir, "deployment-verified.json"), receipt);
    await writePrivateJsonAtomic(intentPath, intent);
    return { ok: true, liveDeployExecuted: true, receipt };
  } catch (error) {
    intent.lastError = error instanceof Error ? error.message : String(error);
    intent.updatedAt = clock();
    await writePrivateJsonAtomic(intentPath, intent);
    return { ok: false, liveDeployExecuted: true, recoveryRequired: true, phase: intent.phase, error: intent.lastError };
  }
}

export async function recoverManagedWeb2Deployment(input: {
  packageDir: string;
  expectedProfileHash: Hex;
  stateDir: string;
  readbackDeployment: () => Promise<ManagedWeb2DeploymentReadback>;
  now?: () => number;
}): Promise<DeploymentVerifiedReceipt> {
  const clock = input.now ?? Date.now;
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  const intentPath = join(input.stateDir, "deploy-intent.json");
  const intent = await readOptionalJson<ManagedWeb2DeployIntent>(intentPath);
  insist(
    intent &&
      intent.schema === "pirate.managed-web2-deploy-intent/1" &&
      intent.prefix === loaded.profile.prefix &&
      intent.profileHash === loaded.profileHash &&
      (intent.phase === "dispatching" || intent.phase === "dispatched" || intent.phase === "verified"),
    "managed_deploy_intent_missing_or_mismatched",
    409,
  );
  const readback = await input.readbackDeployment();
  verifyManagedWeb2DeploymentReadback(loaded, readback);
  const receipt: DeploymentVerifiedReceipt = {
    schema: "pirate.managed-web2-deployment-verified/1",
    prefix: loaded.profile.prefix,
    profileHash: loaded.profileHash,
    planDigest: intent.planDigest,
    publishingWorkerVersion: readback.publishingWorker.versionId,
    recognitionWorkerVersion: readback.recognitionWorker.versionId,
    publishingDatabaseId: readback.publishingDatabase.id,
    recognitionDatabaseId: readback.recognitionDatabase.id,
    mediaPublicAccessFalse: true,
    recoveredFromInterruptedDeploy: intent.phase !== "verified",
    verifiedAt: clock(),
  };
  intent.phase = "verified";
  intent.updatedAt = clock();
  delete intent.lastError;
  await writePrivateJsonAtomic(join(input.stateDir, "deployment-verified.json"), receipt);
  await writePrivateJsonAtomic(intentPath, intent);
  return receipt;
}

export async function provisionManagedWeb2Journals(input: {
  packageDir: string;
  expectedProfileHash: Hex;
  stateDir: string;
  publishingDb: D1Database;
  recognitionDb: D1Database;
  soleWriterVerified: boolean;
  nowSeconds?: number;
}): Promise<ServicesInitializedReceipt> {
  insist(input.soleWriterVerified === true, "managed_web2_sole_writer_unverified", 409);
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  await provisionManagedPublishingInputs(input.publishingDb, loaded.profile.publishing, loaded.profile.trust, input.nowSeconds);
  await provisionSharedRecognitionInputs(input.recognitionDb, loaded.profile.recognition, loaded.profile.trust);
  const receipt: ServicesInitializedReceipt = {
    schema: "pirate.managed-web2-services-initialized/1",
    prefix: loaded.profile.prefix,
    profileHash: loaded.profileHash,
    publishingOrigin: loaded.publishing.origin,
    publishingJournalEpoch: loaded.publishing.journal.epoch,
    publishingRestoreAnchorSha256: loaded.publishing.journal.restoreAnchorSha256,
    recognitionNamespace: bytes32(loaded.recognition.profile.namespace),
    recognitionProfileSha256: bytes32(loaded.recognition.profile.sha256),
    recognitionJournalEpoch: loaded.recognition.journal.epoch,
    recognitionRestoreAnchorSha256: loaded.recognition.journal.restoreAnchorSha256,
    registrationCount: loaded.publishing.registrations.length,
    soleWriterVerified: true,
    initializedAt: Date.now(),
  };
  await writePrivateJsonAtomic(join(input.stateDir, "services-initialized.json"), receipt);
  return receipt;
}

export async function verifyManagedWeb2ProvisionedReadiness(input: {
  loaded: LoadedManagedWeb2Package;
  publishingDb: D1Database;
  recognitionDb: D1Database;
  transport?: ManagedHttpTransport;
}): Promise<ProvisionedReadinessResult> {
  const send = input.transport ?? ((request: Request) => fetch(request));
  const { loaded } = input;
  const pubRes = await send(new Request(`${loaded.publishing.origin}/health`, { method: "GET", redirect: "manual" }));
  let pubBody: { error?: string } = {};
  try {
    pubBody = (await pubRes.json()) as { error?: string };
  } catch {
    pubBody = {};
  }
  insist(pubRes.status === 403 && pubBody.error === "managed_scoped_health_required", "managed_web2_publishing_not_provisioned", 503);
  await new ManagedPublishingJournal(input.publishingDb, loaded.publishing).installation();
  const recRow = await input.recognitionDb
    .withSession("first-primary")
    .prepare("SELECT profile_sha256,journal_epoch,restore_anchor_sha256 FROM shared_recognition_installation WHERE namespace=?")
    .bind(loaded.recognition.profile.namespace)
    .first<{ profile_sha256: string; journal_epoch: string; restore_anchor_sha256: string }>();
  insist(
    recRow?.profile_sha256 === loaded.recognition.profile.sha256 &&
      recRow.journal_epoch === loaded.recognition.journal.epoch &&
      recRow.restore_anchor_sha256 === loaded.recognition.journal.restoreAnchorSha256,
    "managed_web2_recognition_not_provisioned",
    503,
  );
  const recRes = await send(new Request(`${loaded.recognition.profile.origin}/health`, { method: "GET", redirect: "manual" }));
  insist(recRes.status === 404, "managed_web2_recognition_unhealthy", 503);
  return { publishingUnscopedStatus: 403, publishingUnscopedError: "managed_scoped_health_required", recognitionProbeStatus: 404, journalsVerified: true };
}

export async function verifyManagedWeb2PublishingReady(input: {
  loaded: LoadedManagedWeb2Package;
  stateDir: string;
  expectedServiceProfileHash: string;
  communityId: string;
  grantSha256: string;
  expectedSelectionDigest: string;
  expectedAdmissionReference: string;
  pinCustody: "community" | "managed";
  transport?: ManagedHttpTransport;
}): Promise<PublishingReadyReceipt> {
  const send = input.transport ?? ((request: Request) => fetch(request));
  const headers: Record<string, string> = {
    "x-pirate-community": bytes32(input.communityId),
    "x-pirate-owner-grant": bytes32(input.grantSha256),
    ...(input.pinCustody === "community" ? { "x-pirate-pin-custody": "community" } : {}),
  };
  const res = await send(new Request(`${input.loaded.publishing.origin}/health`, { method: "GET", headers, redirect: "manual" }));
  insist(res.status === 200, "managed_web2_scoped_health_failed", 503);
  const body = object(await res.json()) as {
    service?: string;
    status?: string;
    profileHash?: string;
    ownerRelease?: { configured?: boolean; grantSha256?: string; selectionDigest?: string; admissionReference?: string };
  };
  insist(
    body.service === "pirate-managed-web2/1" &&
      body.status === "available" &&
      body.profileHash === bytes32(input.expectedServiceProfileHash) &&
      body.ownerRelease?.configured === true &&
      body.ownerRelease.grantSha256 === bytes32(input.grantSha256) &&
      body.ownerRelease.selectionDigest === bytes32(input.expectedSelectionDigest) &&
      body.ownerRelease.admissionReference === input.expectedAdmissionReference,
    "managed_web2_scoped_health_failed",
    503,
  );
  const receipt: PublishingReadyReceipt = {
    schema: "pirate.managed-web2-publishing-ready/1",
    prefix: input.loaded.profile.prefix,
    profileHash: input.loaded.profileHash,
    serviceProfileHash: bytes32(input.expectedServiceProfileHash),
    communityId: bytes32(input.communityId),
    grantSha256: bytes32(input.grantSha256),
    selectionDigest: bytes32(input.expectedSelectionDigest),
    admissionReference: input.expectedAdmissionReference,
    pinCustody: input.pinCustody,
    verifiedAt: Date.now(),
  };
  await writePrivateJsonAtomic(join(input.stateDir, "publishing-ready.json"), receipt);
  return receipt;
}
