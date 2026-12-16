/** Managed service admission. Grant/selection/observation types belong to their
 * existing owners; an issuer signature authenticates provisioning, not a hash. */
import { timingSafeEqual } from "node:crypto";
import { keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, bytes32, CommunityError, exact, hashJson, hashText, insist, integer, object, text, token } from "../community/common.ts";
import { address, httpsOrigin } from "../community/manifest-core.ts";
import { catalogOwner } from "../community/owner-policy.ts";
import {
  validateOwnerGrant,
  claimOwnerWindow,
  ownerBudgetKey,
  ownerBudgetCeiling,
  ownerLimitsDigest,
  requireOwnerGrantTime,
  verifyOwnerEarlySupersessionPermit,
  type OwnerBudgetGrant,
  type OwnerBudgetAsset,
} from "./owner-grant.ts";
import { installationReference } from "../community/installation-reference.ts";
import type { OperationLease } from "../../deploy/linux/backend-state.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../../deploy/linux/record-verification.ts";
import type { ConfiguredGrantSelection, GrantAttachmentObservation, OwnerGrantScope } from "../../deploy/linux/web2-operator-inputs.ts";
import { configuredGrantSelection } from "../../deploy/linux/web2-publishing-attachment.ts";
import { isWeb2Deployment, validateCommunityDeploymentProfile, type Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";

export interface ManagedPublishingRegistration {
  schema: "pirate.managed-publishing-registration/1";
  issuerKeyId: string;
  admissionReference: string;
  serviceOrigin: string;
  scope: OwnerGrantScope;
  grant: OwnerBudgetGrant;
  deployment: Web2CommunityDeploymentProfile;
  configurationSha256: Hex;
  /** The existing original plan and signed transaction, authenticated on-chain. */
  registrationOriginal: { plan: unknown; rawTransaction: Hex; transactionHash: Hex };
  custody: { keyReference: string; generation: number; installationId: string; publisher: string; custodyBindingDigest: Hex };
  credential: { keyReference: string; generation: number; sha256: Hex };
  moderation: { budgetPeriod: string; requestCap: number };
}
export interface ManagedPublishingConfiguration {
  schema: "pirate.managed-publishing-service/1";
  origin: string;
  journal: { epoch: Hex; restoreAnchorSha256: Hex };
  registrations: SignedRecord<ManagedPublishingRegistration>[];
  disabledAdmissionReferences: string[];
  privatePracticeTargets?: Record<Hex, Address>;
}

const publicFixtureKeys: readonly Hex[] = Object.freeze([
  ...["11", "22", "33", "41", "51", "52", "61", "62", "73"].map(value => bytes32("0x" + value.repeat(32))),
  ...Array.from({ length: 10 }, (_, index) => bytes32("0x" + (index + 1).toString(16).padStart(64, "0"))),
]);
const publicFixturePublishers = Object.freeze(publicFixtureKeys.map(key => privateKeyToAccount(key).address.toLowerCase()));
export function requireDedicatedManagedSigner(key: Hex, rpcUrl: string) {
  managedDigest(key);
  const url = new URL(rpcUrl), local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  insist(local || !publicFixtureKeys.includes(key), "public_fixture_key_forbidden", 503);
  return privateKeyToAccount(key);
}
/** Canonical wire strings use a real end, not JavaScript's final-LF `$`. */
export function managedDigest(value: unknown): Hex {
  insist(typeof value === "string" && value.length === 66, "invalid_managed_digest");
  return bytes32(value);
}
function reference(value: unknown, max: number) {
  const v = text(value, max);
  insist(v.length > 0 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(v), "invalid_managed_reference"); return v;
}
function managedAddress(value: unknown) {
  insist(typeof value === "string" && value.length === 42, "invalid_managed_address"); return address(value);
}
export function managedGrantScope(input: unknown): OwnerGrantScope {
  const s = object(structuredClone(input)); exact(object(s), ["schema", "enrollmentId", "installationId", "hostInstallationId", "deploymentDigest",
    "communityId", "origin", "controller", "ownerWallet", "policy", "chainId", "postsContract", "publisher"]);
  const policy = object(s.policy); exact(policy, ["version", "sha256"]);
  insist(s.schema === "pirate.web2-owner-grant-scope/1" && s.chainId === 6343, "managed_scope_unavailable", 409);
  const scope: OwnerGrantScope = { schema: s.schema, enrollmentId: managedDigest(s.enrollmentId), installationId: managedDigest(s.installationId),
    hostInstallationId: text(s.hostInstallationId, 200), deploymentDigest: managedDigest(s.deploymentDigest), communityId: managedDigest(s.communityId),
    origin: httpsOrigin(s.origin), controller: managedAddress(s.controller), ownerWallet: managedAddress(s.ownerWallet),
    policy: { version: text(policy.version, 100), sha256: managedDigest(policy.sha256) }, chainId: 6343,
    postsContract: managedAddress(s.postsContract), publisher: managedAddress(s.publisher) };
  insist(installationReference(scope.hostInstallationId) && !/[\u2028\u2029]/.test(scope.hostInstallationId) && canonical(scope) === canonical(input), "managed_scope_changed", 409);
  return scope;
}
export function authenticatedManagedRegistration(record: SignedRecord<ManagedPublishingRegistration>, trust: TrustAnchor) {
  exact(object(trust), ["keyId", "spki"]);
  insist(reference(trust.keyId, 200).length > 0 && reference(trust.spki, 8192).length > 0, "managed_issuer_unavailable", 503);
  exact(object(record), ["schema", "keyId", "body", "signature"]);
  const r = structuredClone(verifyRecord(record, trust));
  exact(object(r), ["schema", "issuerKeyId", "admissionReference", "serviceOrigin", "scope", "grant", "deployment", "configurationSha256",
    "registrationOriginal", "custody", "credential", "moderation"]);
  exact(object(r.custody), ["keyReference", "generation", "installationId", "publisher", "custodyBindingDigest"]);
  exact(object(r.credential), ["keyReference", "generation", "sha256"]);
  exact(object(r.moderation), ["budgetPeriod", "requestCap"]);
  exact(object(r.registrationOriginal), ["plan", "rawTransaction", "transactionHash"]);
  const scope = managedGrantScope(r.scope), grant = validateOwnerGrant(r.grant), deployment = validateCommunityDeploymentProfile(r.deployment);
  insist(catalogOwner(scope.policy), "fresh_managed_catalog_policy_required", 503);
  insist(isWeb2Deployment(deployment) && r.schema === "pirate.managed-publishing-registration/1" && r.issuerKeyId === trust.keyId,
    "managed_issuer_unavailable", 503);
  const local = new URL(deployment.rpcUrl);
  insist(local.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(local.hostname) ||
    !publicFixturePublishers.includes(scope.publisher), "public_fixture_key_forbidden", 503);
  const { custodyBindingDigest, ...custody } = r.custody;
  const generation = integer(custody.generation, 1, Number.MAX_SAFE_INTEGER);
  insist(reference(custody.keyReference, 256).length > 0 && generation > 0 && custody.installationId === scope.hostInstallationId &&
    address(custody.publisher) === scope.publisher && custodyBindingDigest === hashJson(custody), "managed_custody_unavailable", 503);
  insist(reference(r.credential.keyReference, 256).length > 0 && integer(r.credential.generation, 1, Number.MAX_SAFE_INTEGER) > 0,
    "managed_credential_unavailable", 503);
  managedDigest(r.credential.sha256); managedDigest(r.configurationSha256); managedDigest(r.registrationOriginal.transactionHash);
  managedDigest(r.custody.custodyBindingDigest);
  insist(typeof r.registrationOriginal.rawTransaction === "string" && /^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(r.registrationOriginal.rawTransaction) &&
    r.registrationOriginal.rawTransaction.length <= 65536 && keccak256(r.registrationOriginal.rawTransaction) === r.registrationOriginal.transactionHash, "managed_registration_original_invalid", 503);
  insist(/^[A-Za-z0-9:_./-]{1,200}(?![\s\S])/.test(text(r.admissionReference, 200)) &&
    /^[a-z0-9][a-z0-9_-]{1,63}(?![\s\S])/.test(text(r.moderation.budgetPeriod, 64)) &&
    integer(r.moderation.requestCap, 1, 100) > 0, "managed_admission_unavailable", 503);
  insist(httpsOrigin(r.serviceOrigin) === deployment.managedOrigin && deployment.directoryProfile.communityId === scope.communityId &&
    deployment.directoryProfile.installationId === scope.installationId && deployment.origin === scope.origin &&
    deployment.posts.address === scope.postsContract && hashJson(deployment) === scope.deploymentDigest,
    "managed_deployment_changed", 409);
  // Reuse the frozen W1 contract, including every existing grant constraint.
  const selection = selectionFor({ ...r, scope, grant });
  configuredGrantSelection(selection, scope);
  insist(canonical({ ...r, scope, grant, deployment }) === canonical(r), "managed_registration_changed", 409);
  return r;
}
export function selectionFor(r: ManagedPublishingRegistration): ConfiguredGrantSelection {
  const body = { schema: "pirate.web2-configured-owner-grant/1" as const, scope: r.scope, grant: r.grant,
    admissionReference: r.admissionReference };
  return { ...structuredClone(body), selectionDigest: hashJson(body) };
}
export function managedPrivatePracticeTarget(config: ManagedPublishingConfiguration, communityId: Hex): Address | undefined {
  if (!config.privatePracticeTargets || !Object.hasOwn(config.privatePracticeTargets, communityId)) return undefined;
  return managedAddress(config.privatePracticeTargets[communityId]);
}
export function managedPublishingConfiguration(input: ManagedPublishingConfiguration, trust: TrustAnchor) {
  const c = structuredClone(input);
  const fields = Object.hasOwn(c, "privatePracticeTargets")
    ? ["schema", "origin", "journal", "registrations", "disabledAdmissionReferences", "privatePracticeTargets"]
    : ["schema", "origin", "journal", "registrations", "disabledAdmissionReferences"];
  exact(object(c), fields);
  exact(object(c.journal), ["epoch", "restoreAnchorSha256"]);
  insist(c.schema === "pirate.managed-publishing-service/1" && Array.isArray(c.registrations) && c.registrations.length >= 0 &&
    c.registrations.length <= 100 && Array.isArray(c.disabledAdmissionReferences) && c.disabledAdmissionReferences.length <= 100,
    "managed_service_configuration_unavailable", 503);
  if (Object.hasOwn(c, "privatePracticeTargets")) {
    const rawTargets = object(c.privatePracticeTargets), entries = Object.entries(rawTargets);
    insist(entries.length <= 100, "managed_service_configuration_unavailable", 503);
    const normalizedTargets: Record<Hex, Address> = {};
    for (const [communityId, target] of entries) {
      const id = managedDigest(communityId), addr = managedAddress(target);
      insist(id === communityId && addr === target, "managed_service_configuration_unavailable", 503);
      normalizedTargets[id] = addr;
    }
    insist(canonical(normalizedTargets) === canonical(rawTargets), "managed_service_configuration_unavailable", 503);
  }
  httpsOrigin(c.origin); managedDigest(c.journal.epoch); managedDigest(c.journal.restoreAnchorSha256);
  const registrations = c.registrations.map(r => authenticatedManagedRegistration(r, trust));
  insist(registrations.every(r => r.serviceOrigin === c.origin) &&
    new Set(registrations.map(r => r.admissionReference)).size === registrations.length &&
    new Set(registrations.map(r => r.scope.enrollmentId)).size === registrations.length &&
    new Set(c.disabledAdmissionReferences).size === c.disabledAdmissionReferences.length &&
    c.disabledAdmissionReferences.every(ref => /^[A-Za-z0-9:_./-]{1,200}(?![\s\S])/.test(reference(ref, 200))),
    "managed_configuration_conflict", 503);
  return c;
}
export function authenticateManagedCredential(request: Request, r: ManagedPublishingRegistration) {
  const origin = request.headers.get("origin"), bearer = request.headers.get("authorization") ?? "";
  insist(new URL(request.url).origin === r.serviceOrigin && (origin === null || origin === r.serviceOrigin) &&
    request.headers.get("x-pirate-installation") === r.scope.hostInstallationId && bearer.length <= 1024 &&
    /^Bearer [A-Za-z0-9_-]{32,512}(?![\s\S])/.test(bearer), "managed_service_authentication_failed", 403);
  const actual = Buffer.from(hashText(bearer.slice(7)).slice(2), "hex"), expected = Buffer.from(r.credential.sha256.slice(2), "hex");
  insist(actual.length === expected.length && timingSafeEqual(actual, expected), "managed_service_authentication_failed", 403);
}
interface AdmissionRow { original_id: string; admission_reference: string; selection_digest: Hex; selection_json: string;
  registration_json: string; state: "prepared" | "attaching" | "attached"; attached_at: number | null }

export class ManagedPublishingJournal {
  readonly db: D1Database;
  readonly config: ManagedPublishingConfiguration;
  constructor(db: D1Database, config: ManagedPublishingConfiguration) { this.db = db; this.config = config; }
  async installation() {
    const row = await this.db.withSession("first-primary").prepare("SELECT epoch,restore_anchor_sha256 FROM managed_publishing_installation WHERE origin=?")
      .bind(this.config.origin).first<{ epoch: string; restore_anchor_sha256: string }>();
    insist(row?.epoch === this.config.journal.epoch && row.restore_anchor_sha256 === this.config.journal.restoreAnchorSha256,
      "managed_installation_unqualified", 503);
  }
  async registration(r: ManagedPublishingRegistration, requireActive = true) {
    await this.installation();
    const row = await this.db.withSession("first-primary").prepare("SELECT record_json,state FROM managed_publishing_registrations WHERE admission_reference=?")
      .bind(r.admissionReference).first<{ record_json: string; state: string }>();
    insist(row && canonical(JSON.parse(row.record_json).body) === canonical(r), "managed_original_conflict", 409);
    if (requireActive) insist(row.state === "active" && !this.config.disabledAdmissionReferences.includes(r.admissionReference), "managed_admission_revoked", 403);
  }
  async row(digest: Hex): Promise<AdmissionRow | null> {
    return this.db.withSession("first-primary").prepare("SELECT * FROM managed_publishing_admissions WHERE selection_digest=?").bind(digest).first<AdmissionRow>();
  }
  async retainedSelection(r: ManagedPublishingRegistration) {
    const row = await this.db.withSession("first-primary").prepare("SELECT * FROM managed_publishing_admissions WHERE admission_reference=?")
      .bind(r.admissionReference).first<AdmissionRow>();
    if (!row) return null;
    const expected = selectionFor(r);
    insist(row.selection_digest === expected.selectionDigest && row.admission_reference === r.admissionReference &&
      row.original_id === r.scope.enrollmentId && row.registration_json === canonical(r) && row.selection_json === canonical(expected),
      "managed_original_conflict", 409);
    return configuredGrantSelection(JSON.parse(row.selection_json), r.scope);
  }
  async prepare(r: ManagedPublishingRegistration) {
    const selection = selectionFor(r);
    await this.db.prepare(`INSERT INTO managed_publishing_admissions(original_id,admission_reference,selection_digest,selection_json,registration_json,state)
      VALUES(?,?,?,?,?,'prepared') ON CONFLICT DO NOTHING`).bind(r.scope.enrollmentId, r.admissionReference, selection.selectionDigest,
      canonical(selection), canonical(r)).run();
    const row = await this.row(selection.selectionDigest);
    insist(row?.original_id === r.scope.enrollmentId && row.admission_reference === r.admissionReference &&
      row.registration_json === canonical(r) && row.selection_json === canonical(selection),
      "managed_original_conflict", 409);
    return selection;
  }
  async beginAttach(r: ManagedPublishingRegistration, digest: Hex) {
    insist(digest === selectionFor(r).selectionDigest, "managed_selection_changed", 409);
    const row = await this.row(digest);
    insist(row && row.registration_json === canonical(r), "managed_original_unavailable", 409);
    await this.db.prepare(`UPDATE managed_publishing_admissions SET state='attaching' WHERE selection_digest=? AND state='prepared'
      AND EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE admission_reference=? AND state='active')`).bind(digest, r.admissionReference).run();
  }
  async finishAttach(r: ManagedPublishingRegistration, digest: Hex, now: number) {
    requireOwnerGrantTime(r.grant, now);
    await this.db.prepare(`UPDATE managed_publishing_admissions SET state='attached',attached_at=COALESCE(attached_at,?)
      WHERE selection_digest=? AND state='attaching' AND EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE admission_reference=? AND state='active')`)
      .bind(now, digest, r.admissionReference).run();
    const observation = await this.observation(r, digest);
    insist(observation.state === "attached", "managed_attachment_unknown", 503);
    return observation;
  }
  async observation(r: ManagedPublishingRegistration, digest: Hex): Promise<GrantAttachmentObservation> {
    insist(digest === selectionFor(r).selectionDigest, "managed_selection_changed", 409);
    const row = await this.row(digest);
    // A lost row, schema or database is uncertainty, never proof of absence.
    insist(row && row.registration_json === canonical(r) && row.selection_json === canonical(selectionFor(r)) &&
      row.admission_reference === r.admissionReference && row.original_id === r.scope.enrollmentId, "managed_original_unavailable", 503);
    return { selectionDigest: digest, grantDigest: r.grant.sha256, admissionReference: r.admissionReference,
      state: row.state === "attached" ? "attached" : row.state === "prepared" ? "absent" : "unknown" };
  }
}
export interface EarlySupersessionHostEvidence {
  readonly schema: "pirate.early-supersession-host-evidence/1";
  readonly communityId: Hex;
  readonly communityOrigin: string;
  readonly ownerScope: string;
  readonly priorPeriod: string;
  readonly drainedOwnerSongJobIds: readonly string[];
}

export interface EarlySupersessionHostFence {
  /** Trusted host D1 database for the community being early-superseded. */
  readonly db: D1Database;
  /** Exclusive stopped/sole-writer host lease held across drain and Worker transfer. */
  readonly lease: Pick<OperationLease, "installationId" | "assertHeld">;
  /** Trusted stopped pin-journal.sqlite D1 handle when community pin custody
   * is present, or explicit null when verified absent. Omission refuses. */
  readonly pinJournalDb: D1Database | null;
}

export interface ProvisionManagedPublishingOptions {
  /** Required ONLY for early supersession of an overlapping active prior grant. */
  readonly earlySupersessionHost?: EarlySupersessionHostFence;
}

/** Verifies that a community's host D1 database matches the expected community
 * identity and has no pending, active, held, uncertain, or recovery publishing
 * jobs, external operations, catalog obligations, or prior-window fee holds.
 * Fails closed on any missing or incompatible host schema table. */
export async function verifyEarlySupersessionHostDb(
  hostDb: D1Database,
  expected: {
    readonly communityId: Hex;
    readonly communityOrigin: string;
    readonly priorGrant: OwnerBudgetGrant;
    readonly successorGrant?: OwnerBudgetGrant;
    readonly allowSuccessorWindow?: boolean;
    readonly nowMs?: number;
  },
): Promise<EarlySupersessionHostEvidence> {
  const session = hostDb.withSession("first-primary");
  const nowMs = expected.nowMs ?? Date.now();
  const priorKey = ownerBudgetKey(expected.priorGrant, "songs");
  const successorKey = expected.successorGrant
    ? ownerBudgetKey(expected.successorGrant, "songs")
    : undefined;
  let identity: { community_id: string; community_origin: string } | null;
  let hostWindow: { valid_from: number; expires_at: number; limits_sha256: string } | null;
  let hostSuccessorBudgets: { results: { asset: string; ceiling: string }[] } | null = null;
  let jobs: { results: { job_id: string; phase: string; lease_token: string | null; lease_until: number }[] };
  let activeOps: { n: number } | null;
  let activeObligations: { n: number } | null;
  let pendingHostHolds: { n: number } | null;
  try {
    identity = await session
      .prepare("SELECT community_id, community_origin FROM application_identity WHERE id=1")
      .first<{ community_id: string; community_origin: string }>();
    hostWindow = await session
      .prepare("SELECT valid_from, expires_at, limits_sha256 FROM owner_budget_windows WHERE scope=?")
      .bind(priorKey.scope)
      .first<{ valid_from: number; expires_at: number; limits_sha256: string }>();
    if (successorKey) {
      hostSuccessorBudgets = await session
        .prepare("SELECT asset, ceiling FROM spending_budgets WHERE scope=? AND period=?")
        .bind(successorKey.scope, successorKey.period)
        .all<{ asset: string; ceiling: string }>();
    }
    jobs = await session
      .prepare("SELECT job_id, phase, lease_token, lease_until FROM publication_jobs")
      .all<{ job_id: string; phase: string; lease_token: string | null; lease_until: number }>();
    activeOps = await session
      .prepare("SELECT COUNT(*) AS n FROM external_operations WHERE status NOT IN ('confirmed', 'failed')")
      .first<{ n: number }>();
    activeObligations = await session
      .prepare(
        `SELECT COUNT(*) AS n FROM publication_catalog_obligations o
         LEFT JOIN publication_jobs j ON j.job_id = o.job_id
         WHERE o.state != 'complete' AND COALESCE(j.phase, '') != 'failed'`,
      )
      .first<{ n: number }>();
    pendingHostHolds = await session
      .prepare(
        "SELECT COUNT(*) AS n FROM spending_reservations WHERE scope=? AND period=? AND status='reserved'",
      )
      .bind(priorKey.scope, priorKey.period)
      .first<{ n: number }>();
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (/no such (?:table|column)/i.test(msg)) {
      throw new CommunityError("managed_early_supersession_host_schema_incompatible", 409);
    }
    throw error;
  }
  insist(
    identity &&
      identity.community_id === expected.communityId &&
      identity.community_origin === expected.communityOrigin,
    "managed_early_supersession_host_mismatch",
    409,
  );
  const matchesWindow = (grant: OwnerBudgetGrant) =>
    hostWindow !== null &&
    hostWindow.valid_from === grant.validFrom &&
    hostWindow.expires_at === grant.expiresAt &&
    hostWindow.limits_sha256 === ownerLimitsDigest(grant);
  insist(
    hostWindow === null ||
      matchesWindow(expected.priorGrant) ||
      (expected.allowSuccessorWindow === true &&
        expected.successorGrant !== undefined &&
        matchesWindow(expected.successorGrant)),
    "managed_early_supersession_host_window_mismatch",
    409,
  );
  if (expected.successorGrant && hostSuccessorBudgets) {
    const validAssets: readonly OwnerBudgetAsset[] = [
      "songs",
      "pin_adds",
      "pin_bytes",
      "recognition_requests",
      "post_fee_wei",
    ];
    for (const row of hostSuccessorBudgets.results) {
      insist(
        validAssets.includes(row.asset as OwnerBudgetAsset) &&
          row.ceiling === ownerBudgetCeiling(expected.successorGrant, row.asset as OwnerBudgetAsset),
        "budget_profile_changed",
        409,
      );
    }
  }
  const drainedIds: string[] = [];
  for (const job of jobs.results) {
    insist(
      (job.phase === "published" || job.phase === "failed") &&
        job.lease_token === null &&
        Number(job.lease_until) <= nowMs,
      "managed_early_supersession_host_jobs_active",
      409,
    );
    insist(/^[A-Za-z0-9:_./-]{1,128}(?![\s\S])/.test(job.job_id), "managed_early_supersession_host_mismatch", 409);
    drainedIds.push(job.job_id);
  }
  insist(activeOps !== null && Number(activeOps.n) === 0, "managed_early_supersession_host_jobs_active", 409);
  insist(activeObligations !== null && Number(activeObligations.n) === 0, "managed_early_supersession_host_jobs_active", 409);
  insist(pendingHostHolds !== null && Number(pendingHostHolds.n) === 0, "managed_early_supersession_host_holds_pending", 409);
  return Object.freeze({
    schema: "pirate.early-supersession-host-evidence/1" as const,
    communityId: expected.communityId,
    communityOrigin: expected.communityOrigin,
    ownerScope: priorKey.scope,
    priorPeriod: priorKey.period,
    drainedOwnerSongJobIds: Object.freeze([...new Set(drainedIds)].sort()),
  });
}

function requireHostFence(
  options: ProvisionManagedPublishingOptions | undefined,
  expectedInstallationId: string,
): EarlySupersessionHostFence {
  const host = options?.earlySupersessionHost;
  insist(
    host && host.db && typeof host.lease?.assertHeld === "function",
    "managed_early_supersession_host_evidence_required",
    409,
  );
  insist(
    Object.hasOwn(host, "pinJournalDb") &&
      (host.pinJournalDb === null ||
        (typeof host.pinJournalDb === "object" &&
          typeof host.pinJournalDb.withSession === "function")),
    "managed_early_supersession_pin_journal_required",
    409,
  );
  insist(
    host.lease.installationId === expectedInstallationId,
    "managed_early_supersession_host_mismatch",
    409,
  );
  return host;
}

async function verifyAndOptionallyAdvancePinJournal(input: {
  pinDb: D1Database;
  installationId: string;
  priorGrant: OwnerBudgetGrant;
  successorGrant: OwnerBudgetGrant;
  drainedOwnerSongJobIds: readonly string[];
  allowSuccessorWindow: boolean;
  advance: boolean;
  assets: readonly OwnerBudgetAsset[];
}): Promise<void> {
  const { pinDb, installationId, priorGrant, successorGrant, drainedOwnerSongJobIds, allowSuccessorWindow, advance, assets } = input;
  const session = pinDb.withSession("first-primary");
  const priorKey = ownerBudgetKey(priorGrant, "songs"),
    priorLimits = ownerLimitsDigest(priorGrant),
    key = ownerBudgetKey(successorGrant, "songs"),
    limits = ownerLimitsDigest(successorGrant);
  const drainedJson = JSON.stringify(
    drainedOwnerSongJobIds.map((jobId) => `owner-song:${jobId}`),
  );
  let pinInst: { installation_id: string } | null;
  let pinWindow: { valid_from: number; expires_at: number; limits_sha256: string } | null;
  let pinSuccessorBudgets: { results: { asset: string; ceiling: string }[] };
  let pinPendingHolds: { n: number } | null;
  let pinPendingOps: { n: number } | null;
  try {
    pinInst = await session
      .prepare("SELECT installation_id FROM pin_installation WHERE id=1")
      .first<{ installation_id: string }>();
    pinWindow = await session
      .prepare("SELECT valid_from, expires_at, limits_sha256 FROM owner_budget_windows WHERE scope=?")
      .bind(priorKey.scope)
      .first<{ valid_from: number; expires_at: number; limits_sha256: string }>();
    pinSuccessorBudgets = await session
      .prepare("SELECT asset, ceiling FROM spending_budgets WHERE scope=? AND period=?")
      .bind(key.scope, key.period)
      .all<{ asset: string; ceiling: string }>();
    pinPendingHolds = await session
      .prepare(
        `SELECT COUNT(*) AS n FROM spending_reservations
         WHERE scope=? AND period=? AND status='reserved'
           AND NOT (asset='songs' AND reservation_id IN (SELECT value FROM json_each(?)))`,
      )
      .bind(priorKey.scope, priorKey.period, drainedJson)
      .first<{ n: number }>();
    pinPendingOps = await session
      .prepare(
        `SELECT COUNT(*) AS n FROM funded_pins
         WHERE state IN ('prepared','running','uncertain')
           AND grant_hash IN (SELECT release_key FROM owner_releases WHERE owner_scope=?)`,
      )
      .bind(priorKey.scope)
      .first<{ n: number }>();
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (/no such (?:table|column)/i.test(msg)) {
      throw new CommunityError("managed_early_supersession_host_schema_incompatible", 409);
    }
    throw error;
  }
  insist(pinInst?.installation_id === installationId, "managed_early_supersession_host_mismatch", 409);
  const matches = (grant: OwnerBudgetGrant) =>
    pinWindow !== null &&
    pinWindow.valid_from === grant.validFrom &&
    pinWindow.expires_at === grant.expiresAt &&
    pinWindow.limits_sha256 === ownerLimitsDigest(grant);
  insist(
    pinWindow === null || matches(priorGrant) || (allowSuccessorWindow && matches(successorGrant)),
    "managed_early_supersession_host_window_mismatch",
    409,
  );
  for (const row of pinSuccessorBudgets.results) {
    insist(
      assets.includes(row.asset as OwnerBudgetAsset) &&
        row.ceiling === ownerBudgetCeiling(successorGrant, row.asset as OwnerBudgetAsset),
      "budget_profile_changed",
      409,
    );
  }
  insist(
    pinPendingHolds !== null && Number(pinPendingHolds.n) === 0 &&
      pinPendingOps !== null && Number(pinPendingOps.n) === 0,
    "managed_early_supersession_pending_holds",
    409,
  );
  if (!advance) return;
  const ceilingChecks = assets.map(() => "(asset=? AND ceiling=?)").join(" OR ");
  const ceilingBinds = assets.flatMap((asset) => [asset, ownerBudgetCeiling(successorGrant, asset)]);
  const guardId = `early-pin-supersession:${token()}`;
  const statements = [
    pinDb
      .prepare(
        `INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN
          EXISTS(SELECT 1 FROM pin_installation WHERE id=1 AND installation_id=?)
          AND NOT EXISTS(
            SELECT 1 FROM owner_budget_windows
            WHERE scope=?
              AND NOT ((valid_from=? AND expires_at=? AND limits_sha256=?)
                    OR (valid_from=? AND expires_at=? AND limits_sha256=?))
          )
          AND NOT EXISTS(SELECT 1 FROM spending_budgets WHERE scope=? AND period=? AND NOT (${ceilingChecks}))
          AND NOT EXISTS(
            SELECT 1 FROM spending_reservations
            WHERE scope=? AND period=? AND status='reserved'
              AND NOT (asset='songs' AND reservation_id IN (SELECT value FROM json_each(?)))
          )
          AND NOT EXISTS(
            SELECT 1 FROM funded_pins
            WHERE state IN ('prepared','running','uncertain')
              AND grant_hash IN (SELECT release_key FROM owner_releases WHERE owner_scope=?)
          )
        THEN 1 ELSE 0 END)`,
      )
      .bind(
        guardId,
        installationId,
        priorKey.scope,
        priorGrant.validFrom,
        priorGrant.expiresAt,
        priorLimits,
        successorGrant.validFrom,
        successorGrant.expiresAt,
        limits,
        key.scope,
        key.period,
        ...ceilingBinds,
        priorKey.scope,
        priorKey.period,
        drainedJson,
        priorKey.scope,
      ),
    pinDb
      .prepare(
        `INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)
         ON CONFLICT(scope) DO UPDATE SET valid_from=excluded.valid_from,expires_at=excluded.expires_at,limits_sha256=excluded.limits_sha256
         WHERE owner_budget_windows.valid_from=? AND owner_budget_windows.expires_at=? AND owner_budget_windows.limits_sha256=?`,
      )
      .bind(
        key.scope,
        successorGrant.validFrom,
        successorGrant.expiresAt,
        limits,
        priorGrant.validFrom,
        priorGrant.expiresAt,
        priorLimits,
      ),
    ...assets.map((asset) =>
      pinDb
        .prepare("INSERT INTO spending_budgets(scope,period,asset,ceiling) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
        .bind(key.scope, key.period, asset, ownerBudgetCeiling(successorGrant, asset)),
    ),
    pinDb.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guardId),
  ];
  try {
    await pinDb.batch(statements);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (/CHECK constraint failed: valid ?= ?1/.test(msg)) {
      throw new CommunityError("managed_early_supersession_pending_holds", 409);
    }
    throw error;
  }
}

async function earlySupersedeRegistration(input: {
  db: D1Database;
  c: ManagedPublishingConfiguration;
  r: ManagedPublishingRegistration;
  recordJson: string;
  immediate: { row: { admission_reference: string; record_json: string; state: string }; prior: ManagedPublishingRegistration } | undefined;
  priorActive: string | undefined;
  priorCount: number;
  now: number;
  options: ProvisionManagedPublishingOptions | undefined;
  assets: readonly OwnerBudgetAsset[];
}): Promise<number> {
  const { db, c, r, recordJson, immediate, priorActive, priorCount, now, options, assets } = input;
  insist(immediate && immediate.prior.grant.expiresAt > r.grant.validFrom, "owner_early_supersession_permit_mismatch", 409);
  insist(
    immediate.row.admission_reference === immediate.prior.admissionReference &&
      canonical(immediate.prior.custody) === canonical(r.custody) &&
      priorActive !== undefined &&
      priorActive === immediate.row.admission_reference,
    "managed_original_conflict",
    409,
  );
  await verifyOwnerEarlySupersessionPermit(immediate.prior.grant, r.grant, {
    previousAdmissionReference: immediate.prior.admissionReference,
    successorAdmissionReference: r.admissionReference,
    now,
  });
  insist(
    c.disabledAdmissionReferences.includes(immediate.prior.admissionReference),
    "managed_early_supersession_prior_not_disabled",
    409,
  );
  const priorSelection = selectionFor(immediate.prior);
  const priorAdmission = await db
    .withSession("first-primary")
    .prepare("SELECT * FROM managed_publishing_admissions WHERE admission_reference=?")
    .bind(priorActive)
    .first<AdmissionRow>();
  insist(
    priorAdmission &&
      priorAdmission.original_id === r.scope.enrollmentId &&
      priorAdmission.selection_digest === priorSelection.selectionDigest &&
      priorAdmission.selection_json === canonical(priorSelection) &&
      priorAdmission.registration_json === canonical(immediate.prior) &&
      priorAdmission.state === "attached" &&
      priorAdmission.attached_at !== null &&
      Number.isSafeInteger(priorAdmission.attached_at) &&
      priorAdmission.attached_at >= immediate.prior.grant.validFrom &&
      priorAdmission.attached_at < immediate.prior.grant.expiresAt,
    "managed_original_conflict",
    409,
  );
  const host = requireHostFence(options, r.scope.hostInstallationId);
  await host.lease.assertHeld();
  const hostEvidence = await verifyEarlySupersessionHostDb(host.db, {
    communityId: r.scope.communityId,
    communityOrigin: r.scope.origin,
    priorGrant: immediate.prior.grant,
    successorGrant: r.grant,
    nowMs: now * 1000,
  });
  if (host.pinJournalDb !== null) {
    await verifyAndOptionallyAdvancePinJournal({
      pinDb: host.pinJournalDb,
      installationId: r.scope.hostInstallationId,
      priorGrant: immediate.prior.grant,
      successorGrant: r.grant,
      drainedOwnerSongJobIds: hostEvidence.drainedOwnerSongJobIds,
      allowSuccessorWindow: false,
      advance: false,
      assets,
    });
  }
  const key = ownerBudgetKey(r.grant, "songs"),
    limits = ownerLimitsDigest(r.grant),
    priorKey = ownerBudgetKey(immediate.prior.grant, "songs"),
    priorLimits = ownerLimitsDigest(immediate.prior.grant);
  const drainedJson = JSON.stringify(
    hostEvidence.drainedOwnerSongJobIds.map((jobId) => `owner-song:${jobId}`),
  );
  const ceilingChecks = assets.map(() => "(asset=? AND ceiling=?)").join(" OR ");
  const ceilingBinds = assets.flatMap((asset) => [asset, ownerBudgetCeiling(r.grant, asset)]);
  const pendingHoldsClause = `NOT EXISTS(SELECT 1 FROM spending_reservations
    WHERE scope=? AND period=? AND status='reserved'
      AND NOT (asset='songs' AND reservation_id IN (SELECT value FROM json_each(?))))`;
  const pendingPinsClause = `NOT EXISTS(SELECT 1 FROM funded_pins
    WHERE state IN ('prepared','running','uncertain')
      AND grant_hash IN (SELECT release_key FROM owner_releases WHERE owner_scope=?))`;
  const budgetGuardClause = `NOT EXISTS(SELECT 1 FROM spending_budgets
    WHERE scope=? AND period=? AND NOT (${ceilingChecks}))`;
  const guardId = `early-supersession:${token()}`;
  const statements = [
    db
      .prepare(
        `INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN
          unixepoch()>=? AND unixepoch()<?
          AND EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE admission_reference=? AND original_id=? AND state='active' AND record_json=?)
          AND EXISTS(SELECT 1 FROM managed_publishing_admissions WHERE admission_reference=? AND original_id=? AND selection_digest=? AND selection_json=? AND registration_json=? AND state='attached' AND attached_at=?)
          AND NOT EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE admission_reference=?)
          AND NOT EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE original_id=? AND state IN ('provisioning','revoked'))
          AND (SELECT COUNT(*) FROM managed_publishing_registrations WHERE original_id=?) = ?
          AND EXISTS(SELECT 1 FROM owner_budget_windows WHERE scope=? AND valid_from=? AND expires_at=? AND limits_sha256=?)
          AND ${budgetGuardClause}
          AND ${pendingHoldsClause}
          AND ${pendingPinsClause}
        THEN 1 ELSE 0 END)`,
      )
      .bind(
        guardId,
        r.grant.validFrom,
        r.grant.expiresAt,
        priorActive,
        r.scope.enrollmentId,
        immediate.row.record_json,
        priorActive,
        r.scope.enrollmentId,
        priorSelection.selectionDigest,
        canonical(priorSelection),
        canonical(immediate.prior),
        priorAdmission.attached_at,
        r.admissionReference,
        r.scope.enrollmentId,
        r.scope.enrollmentId,
        priorCount,
        priorKey.scope,
        immediate.prior.grant.validFrom,
        immediate.prior.grant.expiresAt,
        priorLimits,
        key.scope,
        key.period,
        ...ceilingBinds,
        priorKey.scope,
        priorKey.period,
        drainedJson,
        priorKey.scope,
      ),
    db
      .prepare(
        "UPDATE managed_publishing_registrations SET state='superseded' WHERE admission_reference=? AND original_id=? AND state='active'",
      )
      .bind(priorActive, r.scope.enrollmentId),
    db
      .prepare(
        "INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state) VALUES(?,?,?,'provisioning')",
      )
      .bind(r.admissionReference, r.scope.enrollmentId, recordJson),
    db
      .prepare(
        `UPDATE owner_budget_windows
         SET valid_from=?, expires_at=?, limits_sha256=?
         WHERE scope=? AND valid_from=? AND expires_at=? AND limits_sha256=?`,
      )
      .bind(
        r.grant.validFrom,
        r.grant.expiresAt,
        limits,
        priorKey.scope,
        immediate.prior.grant.validFrom,
        immediate.prior.grant.expiresAt,
        priorLimits,
      ),
    ...assets.map((asset) =>
      db
        .prepare(
          "INSERT INTO spending_budgets(scope,period,asset,ceiling) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        )
        .bind(key.scope, key.period, asset, ownerBudgetCeiling(r.grant, asset)),
    ),
    db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guardId),
  ];
  await host.lease.assertHeld();
  try {
    const results = await db.batch(statements);
    await host.lease.assertHeld();
    return results[2]!.meta.changes;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/CHECK constraint failed: valid ?= ?1/.test(message)) {
      const holds = await db
        .withSession("first-primary")
        .prepare(`SELECT CASE WHEN ${pendingHoldsClause} AND ${pendingPinsClause} THEN 1 ELSE 0 END AS ok`)
        .bind(priorKey.scope, priorKey.period, drainedJson, priorKey.scope)
        .first<{ ok: number }>();
      if (holds?.ok !== 1) throw new CommunityError("managed_early_supersession_pending_holds", 409);
      const budgets = await db
        .withSession("first-primary")
        .prepare(`SELECT CASE WHEN ${budgetGuardClause} THEN 1 ELSE 0 END AS ok`)
        .bind(key.scope, key.period, ...ceilingBinds)
        .first<{ ok: number }>();
      if (budgets?.ok !== 1) throw new CommunityError("budget_profile_changed", 409);
      throw new CommunityError("managed_original_conflict", 409);
    }
    throw error;
  }
}

async function authenticatedPriorEntries(
  db: D1Database,
  r: ManagedPublishingRegistration,
  trust: TrustAnchor,
  allowSelf = false,
) {
  const priorRows = await db
    .withSession("first-primary")
    .prepare("SELECT admission_reference,record_json,state FROM managed_publishing_registrations WHERE original_id=?")
    .bind(r.scope.enrollmentId)
    .all<{ admission_reference: string; record_json: string; state: string }>();
  const entries = priorRows.results
    .filter((row) => !allowSelf || row.admission_reference !== r.admissionReference)
    .map((row) => {
      const prior = authenticatedManagedRegistration(
        JSON.parse(row.record_json) as SignedRecord<ManagedPublishingRegistration>,
        trust,
      );
      insist(
        prior.admissionReference !== r.admissionReference &&
          prior.serviceOrigin === r.serviceOrigin &&
          canonical(prior.scope) === canonical(r.scope) &&
          prior.configurationSha256 === r.configurationSha256 &&
          canonical(prior.registrationOriginal) === canonical(r.registrationOriginal),
        "managed_original_conflict",
        409,
      );
      insist(row.state !== "provisioning" && row.state !== "revoked", "managed_original_conflict", 409);
      return { row, prior };
    })
    .sort((a, b) => a.prior.grant.validFrom - b.prior.grant.validFrom);
  let priorActiveEntry: (typeof entries)[number] | undefined;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (i > 0) {
      const prev = entries[i - 1]!;
      if (prev.prior.grant.expiresAt > entry.prior.grant.validFrom) {
        insist(entry.prior.grant.earlySupersession, "owner_budget_window_overlap", 409);
        await verifyOwnerEarlySupersessionPermit(prev.prior.grant, entry.prior.grant, {
          previousAdmissionReference: prev.prior.admissionReference,
          successorAdmissionReference: entry.prior.admissionReference,
        });
      }
    }
    if (entry.row.state === "active") {
      insist(priorActiveEntry === undefined, "managed_original_conflict", 409);
      priorActiveEntry = entry;
    }
  }
  return { entries, priorActiveEntry, priorCount: priorRows.results.length };
}

/** Manual, callable provisioning producer. Only the Pirate provisioning process
 * supplies the signed originals/trust; this is never invoked by request traffic.
 * It claims existing owner windows and cannot reset counters or reactivate rows. */
export async function provisionManagedPublishingInputs(
  db: D1Database,
  input: ManagedPublishingConfiguration,
  trust: TrustAnchor,
  now = Math.floor(Date.now() / 1000),
  options?: ProvisionManagedPublishingOptions,
) {
  const c = managedPublishingConfiguration(input, trust);
  await db.prepare(`INSERT INTO managed_publishing_installation(origin,epoch,restore_anchor_sha256) VALUES(?,?,?) ON CONFLICT DO NOTHING`)
    .bind(c.origin, c.journal.epoch, c.journal.restoreAnchorSha256).run();
  const journal = new ManagedPublishingJournal(db, c); await journal.installation();
  for (const record of c.registrations) {
    const r = authenticatedManagedRegistration(record, trust);
    requireOwnerGrantTime(r.grant, now);
    const key = ownerBudgetKey(r.grant, "songs"),
      limits = ownerLimitsDigest(r.grant),
      assets: readonly OwnerBudgetAsset[] = [
        "songs",
        "pin_adds",
        "pin_bytes",
        "recognition_requests",
        "post_fee_wei",
      ];
    for (const value of [key.scope, key.period]) {
      insist(/^[A-Za-z0-9:_./-]{1,160}$/.test(value), "invalid_budget_scope");
    }
    const existingRef = await db.withSession("first-primary").prepare(
      "SELECT record_json,state FROM managed_publishing_registrations WHERE admission_reference=?",
    ).bind(r.admissionReference).first<{ record_json: string; state: string }>();
    let insertedChanges = 0;
    if (!existingRef && r.grant.earlySupersession) {
      insist(!c.disabledAdmissionReferences.includes(r.admissionReference), "managed_admission_revoked", 403);
      const { entries, priorActiveEntry, priorCount } = await authenticatedPriorEntries(db, r, trust);
      insertedChanges = await earlySupersedeRegistration({
        db,
        c,
        r,
        recordJson: canonical(record),
        immediate: entries.at(-1),
        priorActive: priorActiveEntry?.row.admission_reference,
        priorCount,
        now,
        options,
        assets,
      });
    } else if (!existingRef) {
      insist(!c.disabledAdmissionReferences.includes(r.admissionReference), "managed_admission_revoked", 403);
      const { entries, priorActiveEntry, priorCount } = await authenticatedPriorEntries(db, r, trust);
      const immediatePrior = entries.at(-1);
      insist(!immediatePrior || immediatePrior.prior.grant.expiresAt <= r.grant.validFrom, "owner_budget_window_overlap", 409);
      if (priorActiveEntry) {
        insist(
          priorActiveEntry.prior.grant.expiresAt <= now ||
            c.disabledAdmissionReferences.includes(priorActiveEntry.prior.admissionReference),
          "managed_original_conflict",
          409,
        );
      }
      const priorActive = priorActiveEntry?.row.admission_reference;
      const recordJson = canonical(record);
      const statements = [
        ...(priorActive ? [
          db.prepare(
            `UPDATE managed_publishing_registrations SET state='superseded'
             WHERE admission_reference=? AND original_id=? AND state='active'
               AND NOT EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE admission_reference=?)
               AND NOT EXISTS(
                 SELECT 1 FROM managed_publishing_registrations
                 WHERE original_id=? AND state IN ('provisioning','revoked')
               )
               AND (SELECT COUNT(*) FROM managed_publishing_registrations WHERE original_id=?) = ?
               AND NOT EXISTS(
                 SELECT 1 FROM owner_budget_windows
                 WHERE scope=?
                   AND NOT (expires_at <= ? OR (valid_from=? AND expires_at=? AND limits_sha256=?))
               )`,
          ).bind(
            priorActive,
            r.scope.enrollmentId,
            r.admissionReference,
            r.scope.enrollmentId,
            r.scope.enrollmentId,
            priorCount,
            key.scope,
            r.grant.validFrom,
            r.grant.validFrom,
            r.grant.expiresAt,
            limits,
          ),
        ] : []),
        priorActive
          ? db.prepare(
              `INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state)
               SELECT ?,?,?,'provisioning' FROM (SELECT 1)
               WHERE EXISTS(
                   SELECT 1 FROM managed_publishing_registrations
                   WHERE admission_reference=? AND original_id=? AND state='superseded'
                 )
                 AND NOT EXISTS(
                   SELECT 1 FROM managed_publishing_registrations
                   WHERE original_id=? AND state IN ('provisioning','active','revoked')
                 )
                 AND (SELECT COUNT(*) FROM managed_publishing_registrations WHERE original_id=?) = ?
                 AND NOT EXISTS(
                   SELECT 1 FROM owner_budget_windows
                   WHERE scope=?
                     AND NOT (expires_at <= ? OR (valid_from=? AND expires_at=? AND limits_sha256=?))
                 )
               ON CONFLICT DO NOTHING`,
            ).bind(
              r.admissionReference,
              r.scope.enrollmentId,
              recordJson,
              priorActive,
              r.scope.enrollmentId,
              r.scope.enrollmentId,
              r.scope.enrollmentId,
              priorCount,
              key.scope,
              r.grant.validFrom,
              r.grant.validFrom,
              r.grant.expiresAt,
              limits,
            )
          : db.prepare(
              `INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state)
               SELECT ?,?,?,'provisioning' FROM (SELECT 1)
               WHERE NOT EXISTS(
                   SELECT 1 FROM managed_publishing_registrations
                   WHERE original_id=? AND state IN ('provisioning','active','revoked')
                 )
                 AND (SELECT COUNT(*) FROM managed_publishing_registrations WHERE original_id=?) = ?
                 AND NOT EXISTS(
                   SELECT 1 FROM owner_budget_windows
                   WHERE scope=?
                     AND NOT (expires_at <= ? OR (valid_from=? AND expires_at=? AND limits_sha256=?))
                 )
               ON CONFLICT DO NOTHING`,
            ).bind(
              r.admissionReference,
              r.scope.enrollmentId,
              recordJson,
              r.scope.enrollmentId,
              r.scope.enrollmentId,
              priorCount,
              key.scope,
              r.grant.validFrom,
              r.grant.validFrom,
              r.grant.expiresAt,
              limits,
            ),
        // Atomically claim or advance the owner budget window and all five
        // ceilings in the same plain D1 batch as the registration transition so
        // no committed interruption point can leave a provisioning row without
        // its window and ceilings, while preserving all prior counters.
        db.prepare(
          `INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256)
           SELECT ?,?,?,? FROM (SELECT 1)
           WHERE EXISTS(
             SELECT 1 FROM managed_publishing_registrations
             WHERE admission_reference=? AND record_json=? AND state='provisioning'
           )
             AND NOT EXISTS(
               SELECT 1 FROM managed_publishing_registrations
               WHERE original_id=? AND state='revoked'
             )
           ON CONFLICT(scope) DO UPDATE SET
             valid_from=excluded.valid_from,
             expires_at=excluded.expires_at,
             limits_sha256=excluded.limits_sha256
           WHERE owner_budget_windows.expires_at <= excluded.valid_from`,
        ).bind(
          key.scope,
          r.grant.validFrom,
          r.grant.expiresAt,
          limits,
          r.admissionReference,
          recordJson,
          r.scope.enrollmentId,
        ),
        ...assets.map((asset) =>
          db.prepare(
            `INSERT INTO spending_budgets(scope,period,asset,ceiling)
             SELECT ?,?,?,? FROM (SELECT 1)
             WHERE EXISTS(
               SELECT 1 FROM managed_publishing_registrations
               WHERE admission_reference=? AND record_json=? AND state='provisioning'
             )
               AND NOT EXISTS(
                 SELECT 1 FROM managed_publishing_registrations
                 WHERE original_id=? AND state='revoked'
               )
               AND EXISTS(
                 SELECT 1 FROM owner_budget_windows
                 WHERE scope=? AND valid_from=? AND expires_at=? AND limits_sha256=?
               )
             ON CONFLICT DO NOTHING`,
          ).bind(
            key.scope,
            key.period,
            asset,
            ownerBudgetCeiling(r.grant, asset),
            r.admissionReference,
            recordJson,
            r.scope.enrollmentId,
            key.scope,
            r.grant.validFrom,
            r.grant.expiresAt,
            limits,
          ),
        ),
      ];
      const results = await db.batch(statements);
      insertedChanges = results[priorActive ? 1 : 0]!.meta.changes;
    }
    await journal.registration(r, false);
    const state = await db.withSession("first-primary").prepare("SELECT state FROM managed_publishing_registrations WHERE admission_reference=?")
      .bind(r.admissionReference).first<{ state: string }>();
    insist(state && ["provisioning", "active"].includes(state.state) && !c.disabledAdmissionReferences.includes(r.admissionReference), "managed_admission_revoked", 403);
    if (insertedChanges !== 1) {
      // A retry may confirm an already acquired window, but cannot reconstruct
      // missing counters after an interrupted/unknown provisioning attempt.
      const window = await db.withSession("first-primary").prepare("SELECT valid_from,expires_at,limits_sha256 FROM owner_budget_windows WHERE scope=?")
          .bind(key.scope).first<{ valid_from: number; expires_at: number; limits_sha256: string }>(),
        budgets = await db.withSession("first-primary").prepare("SELECT asset,ceiling FROM spending_budgets WHERE scope=? AND period=?")
          .bind(key.scope, key.period).all<{ asset: string; ceiling: string }>();
      insist(window?.valid_from === r.grant.validFrom && window.expires_at === r.grant.expiresAt && window.limits_sha256 === limits &&
        budgets.results.length === assets.length && assets.every(asset => budgets.results.some(row => row.asset === asset && row.ceiling === ownerBudgetCeiling(r.grant, asset))),
        "managed_provisioning_unknown", 503);
    }
    // Same window claims always retain every original ceiling and counter.
    await claimOwnerWindow(db, r.grant, now);
    requireOwnerGrantTime(r.grant, Math.max(now, Math.floor(Date.now() / 1000)));
    if (state.state === "provisioning" && r.grant.earlySupersession) {
      // Common host + pin-journal claim for both initial early supersession and
      // interrupted provisioning retry, strictly after all durable Worker
      // postconditions (record_json, enabled successor, exact Worker window +
      // budgets) pass.
      insist(!existingRef || existingRef.record_json === canonical(record), "managed_original_conflict", 409);
      const host = requireHostFence(options, r.scope.hostInstallationId);
      await host.lease.assertHeld();
      const { entries } = await authenticatedPriorEntries(db, r, trust, true);
      const immediate = entries.at(-1);
      insist(
        immediate &&
          immediate.row.state === "superseded" &&
          immediate.row.admission_reference === immediate.prior.admissionReference &&
          canonical(immediate.prior.custody) === canonical(r.custody),
        "managed_original_conflict",
        409,
      );
      insist(
        c.disabledAdmissionReferences.includes(immediate.prior.admissionReference),
        "managed_early_supersession_prior_not_disabled",
        409,
      );
      await verifyOwnerEarlySupersessionPermit(immediate.prior.grant, r.grant, {
        previousAdmissionReference: immediate.prior.admissionReference,
        successorAdmissionReference: r.admissionReference,
        now,
      });
      const hostEvidence = await verifyEarlySupersessionHostDb(host.db, {
        communityId: r.scope.communityId,
        communityOrigin: r.scope.origin,
        priorGrant: immediate.prior.grant,
        successorGrant: r.grant,
        allowSuccessorWindow: true,
        nowMs: now * 1000,
      });
      if (host.pinJournalDb !== null) {
        await verifyAndOptionallyAdvancePinJournal({
          pinDb: host.pinJournalDb,
          installationId: r.scope.hostInstallationId,
          priorGrant: immediate.prior.grant,
          successorGrant: r.grant,
          drainedOwnerSongJobIds: hostEvidence.drainedOwnerSongJobIds,
          allowSuccessorWindow: true,
          advance: true,
          assets,
        });
        await claimOwnerWindow(host.pinJournalDb, r.grant, now);
      }
      await host.lease.assertHeld();
      await claimOwnerWindow(host.db, r.grant, now);
      await host.lease.assertHeld();
    }
    await db.prepare(
      `UPDATE managed_publishing_registrations SET state='active'
       WHERE admission_reference=? AND original_id=? AND state='provisioning'
         AND NOT EXISTS(SELECT 1 FROM managed_publishing_registrations WHERE original_id=? AND state='revoked')`,
    ).bind(r.admissionReference, r.scope.enrollmentId, r.scope.enrollmentId).run();
    await journal.registration(r);
  }
  return { origin: c.origin, admitted: c.registrations.map(r => r.body.admissionReference), journal: c.journal };
}
/** Provisioning-side revocation. No deletion, reactivation or original rewrite. */
export async function revokeManagedPublishingAdmission(db: D1Database, reference: string, state: "revoked" | "disabled" = "revoked") {
  insist(["revoked", "disabled"].includes(state) && /^[A-Za-z0-9:_./-]{1,200}(?![\s\S])/.test(text(reference, 200)), "invalid_managed_reference");
  await db.prepare("UPDATE managed_publishing_registrations SET state=? WHERE admission_reference=?").bind(state, reference).run();
}
