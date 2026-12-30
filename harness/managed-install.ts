import { join } from "node:path";
import { readdir } from "node:fs/promises";
import type { Hex } from "viem";
import { rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { bytes32, canonical, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { parsePlan, parsePolicyDocument } from "../packages/community/hosted-enrollment.ts";
import { collectorSelector, type CollectorRevisions } from "../packages/recognition/collector-selection.ts";
import { managedPrivatePracticeTarget, managedDigest, ManagedPublishingJournal, selectionFor } from "../packages/release/managed-publishing-admission.ts";
import { ownerBudgetCeiling, ownerBudgetKey, ownerLimitsDigest, requireOwnerGrantTime } from "../packages/release/owner-grant.ts";
import { loadManagedWeb2Package, originalReadback, requireSameDeployment, withInstallationState,
  validateManagedWeb2Plan, verifyManagedWeb2DeploymentReadback, verifyManagedWeb2ProvisionedReadiness,
  type LoadedManagedWeb2Package, type ManagedHttpTransport, type ManagedWeb2DeploymentReadback,
  type ManagedWeb2PlanSummary, type ServicesInitializedReceipt } from "./managed-web2-operations.ts";
import { emptyStartAnchor } from "./launch-journal-values.ts";
import { every, observeApproval, remember, seal } from "./managed-install-host.ts";
import type { VerifiedWorkerUpdate } from "./managed-worker-update.mjs";

export interface InstallConfig {
  packageDir: string;
  stateDir: string;
  profileHash: Hex;
  accountId: string;
  cloudTokenId: string;
  bootstrapTokenId: string;
  installationId: string;
  registrationDigest: Hex;
  serviceTrust: TrustAnchor;
  hostTrust: TrustAnchor;
  inputsTrust: TrustAnchor;
  publisherPolicy: unknown;
  planId: string;
  planDigest: string;
  draftDigest: Hex;
  custody: { bindingDigest: Hex; writers: string[]; inventoryDigest: Hex };
  /** First installation only. Accept the original registration once it is
   * included, until the first scoped health check succeeds. */
  confirmation?: "included";
}

/** Omitted means that the registration must be safe. */
export type SetupConfirmation = InstallConfig["confirmation"];

export interface InstallPorts {
  preflight?(loaded: LoadedManagedWeb2Package, planDigest: Hex, confirmation?: SetupConfirmation): Promise<void>;
  deploy(loaded: LoadedManagedWeb2Package, plan: ManagedWeb2PlanSummary): Promise<void>;
  /** `finishing` is attach and the first health, after approvals 3 and 4. */
  inspect(loaded: LoadedManagedWeb2Package, confirmation?: SetupConfirmation, finishing?: boolean): Promise<{
    readback: ManagedWeb2DeploymentReadback; publishingDb: D1Database; recognitionDb: D1Database;
    /** Present only when a verified script-only update serves instead of the original versions. */
    workerUpdate?: VerifiedWorkerUpdate;
  }>;
  transport?: ManagedHttpTransport;
}

function freshPlan(prefix: string): ManagedWeb2PlanSummary {
  return { stack: prefix, resources: [
    { id: "Media", name: prefix + "-media", type: "Cloudflare.R2.Bucket", action: "create", publicAccess: false },
    ...["", "Recognition"].flatMap(id => {
      const name = id ? prefix + "-recognition" : prefix;
      return [["Database", "D1.Database", "-db"], ["Jobs", "Queues.Queue", "-jobs"],
        ["App", "Worker", ""], ["Consumer", "Queues.Consumer", ""]].map(([suffix, type, tail]) =>
        ({ id: id + suffix, type: "Cloudflare." + type, name: name + tail, action: "create" as const }));
    }),
  ] };
}

function qualify(config: InstallConfig, loaded: LoadedManagedWeb2Package) {
  const { profile, publishing, recognition } = loaded, { custody } = config;
  const signed = publishing.registrations[0];
  insist(profile.prefix === profile.identity.prefix && profile.identity.packageProfile === "managed-web2" &&
    /^[a-f0-9]{32}$/.test(config.accountId) && config.accountId.length === 32 && config.planId && rawDigest(config.planDigest) &&
    canonical(config.serviceTrust) === canonical(profile.trust) && signed && publishing.registrations.length === 1 &&
    !publishing.disabledAdmissionReferences.length && hashJson(signed) === config.registrationDigest &&
    signed.body.scope.hostInstallationId === config.installationId &&
    recognition.communities.length === 1 && canonical(recognition.communities[0]) === canonical(signed),
    "install_registration_changed", 409);
  managedDigest(config.draftDigest);
  managedDigest(custody.inventoryDigest);
  const r = signed.body, original = parsePlan(r.registrationOriginal.plan);
  const policy = parsePolicyDocument(config.publisherPolicy);
  insist(original.config.communityId === r.scope.communityId && hashJson(original.config) === r.configurationSha256 &&
    policy.deployment.directory === r.deployment.directoryProfile.directory &&
    canonical(original.config.policies.recognition) === canonical(recognition.profile) &&
    recognition.binding.namespace === recognition.profile.namespace &&
    hashJson(recognition.binding) === recognition.profile.providerBindingSha256 &&
    custody.bindingDigest === recognition.profile.providerBindingSha256 &&
    canonical(custody.writers) === canonical([profile.prefix + "-recognition"]), "install_catalog_custody_changed", 409);
  // The original profile hash pins the verified projection. An entry path
  // alone cannot authorize collection.
  const selected = Object.hasOwn(profile, "recognitionPolicy");
  insist(selected === Object.hasOwn(profile.sourceHashes, "services/managed-recognition-entry.ts"),
    "install_recognition_entry_changed", 409);
  if (selected) {
    const route = object(object(profile).recognitionPolicy);
    exact(route, ["kind", "issuerHash", "hostPolicyHash", "registrationDigest"]);
    managedDigest(route.hostPolicyHash);
    insist(route.kind === "hns-primary" && route.issuerHash === hashJson(config.hostTrust) &&
      route.registrationDigest === config.registrationDigest, "install_recognition_policy_changed", 409);
    managedDigest(profile.sourceHashes["services/managed-recognition-entry.ts"]);
    managedDigest(profile.sourceHashes["services/recognition-mailbox.ts"]);
  }
  const collector = (recognition as typeof recognition & { collector?: CollectorRevisions }).collector;
  collectorSelector({ selected, collector, registration: signed, trust: config.serviceTrust,
    expectedLearningRecords: managedPrivatePracticeTarget(publishing, r.scope.communityId) })(original.config);
  requireOwnerGrantTime(r.grant);
  // A grant that replaces an active one is not a first installation.
  insist(config.confirmation === undefined || (config.confirmation === "included" && !r.grant.earlySupersession),
    "install_confirmation_invalid", 409);
  return { signed, collector };
}

async function custodyProof(config: InstallConfig, loaded: LoadedManagedWeb2Package) {
  const proof = await readPrivateJSON<{evidenceDigest: Hex}>(join(config.stateDir, "catalog-custody.json"));
  const expected = {
    schema: "pirate.managed-catalog-custody/1", accountId: config.accountId, installationId: config.installationId,
    profileHash: loaded.profileHash, binding: loaded.recognition.binding, writer: loaded.profile.prefix + "-recognition",
    httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [],
    evidenceDigest: managedDigest(proof.evidenceDigest),
  };
  insist(hashJson(proof) === config.custody.inventoryDigest && canonical(proof) === canonical(expected),
    "install_sole_writer_unproved", 409);
  return true;
}

/** The signed package says that both journals start from an empty database.
 * Prove it for every table, not only for those that the preparation fills. */
async function proveEmpty(pub: D1Database, rec: D1Database, loaded: LoadedManagedWeb2Package) {
  insist(loaded.publishing.journal.epoch !== loaded.recognition.journal.epoch, "install_journal_epoch_reused", 409);
  const prove = async (service: "publishing" | "recognition", db: D1Database) => {
    const { epoch, restoreAnchorSha256 } = loaded[service].journal, session = db.withSession("first-primary");
    insist(restoreAnchorSha256 === emptyStartAnchor(service, epoch), "install_restore_anchor_changed", 409);
    const { results } = await session.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all<{ name: string }>();
    const tables = results.map(row => row.name).filter(name => !/^(?:sqlite_|_cf_)/.test(name) && name !== "__alchemy_migrations");
    insist(tables.length > 0 && tables.every(name => /^[A-Za-z_][A-Za-z0-9_]{0,127}(?![\s\S])/.test(name)), "install_tables_changed", 409);
    const used = await session.prepare("SELECT " + tables.map(name => `(SELECT count(*) FROM "${name}")`).join("+") + " AS n").first<{ n: number }>();
    insist(used?.n === 0, "install_nonempty_database", 409);
    return tables;
  };
  const [publishing, recognition] = await every([prove("publishing", pub), prove("recognition", rec)]);
  return { publishing, recognition };
}

// Only the exact prefixes of this fresh initialization can resume. In
// particular no partial budget set or revoked registration can be healed.
async function checkInitialState(pub: D1Database, rec: D1Database, loaded: LoadedManagedWeb2Package,
  resume: boolean, provisioned: boolean) {
  async function rows(db: D1Database, table: string) {
    return (await db.withSession("first-primary").prepare("SELECT * FROM " + table + " LIMIT 6").all()).results;
  }
  const [publishing, registrations, windows, counters, admissions, recognition] = await every([
    rows(pub, "managed_publishing_installation"), rows(pub, "managed_publishing_registrations"),
    rows(pub, "owner_budget_windows"), rows(pub, "spending_budgets"),
    rows(pub, "managed_publishing_admissions"), rows(rec, "shared_recognition_installation"),
  ]);
  if (provisioned) insist(recognition.length === 1, "install_initialization_changed", 409);
  const count = publishing.length + registrations.length + windows.length + counters.length + admissions.length + recognition.length;
  if (!count) return;
  const r = loaded.publishing.registrations[0]!;
  insist(resume && publishing.length === 1 && !admissions.length && recognition.length <= 1 &&
    registrations.length <= 1 && windows.length === registrations.length && counters.length === 5 * registrations.length &&
    (!registrations.length || (registrations[0]!.record_json === canonical(r) &&
      ["provisioning", "active"].includes(String(registrations[0]!.state)))) &&
    (!recognition.length || (registrations[0]?.state === "active" &&
      recognition[0]?.namespace === loaded.recognition.profile.namespace &&
      recognition[0]?.profile_sha256 === loaded.recognition.profile.sha256 &&
      recognition[0]?.journal_epoch === loaded.recognition.journal.epoch &&
      recognition[0]?.restore_anchor_sha256 === loaded.recognition.journal.restoreAnchorSha256)),
    "install_nonempty_database", 409);
  await new ManagedPublishingJournal(pub, loaded.publishing).installation();
}

// Provisioning commits both journals before probing readiness. If the
// probe was interrupted, require the original receipt and both primaries.
async function verifyProvisioning(file: string, loaded: LoadedManagedWeb2Package) {
  const saved = await readPrivateJSON<ServicesInitializedReceipt>(file);
  const { publishing: p, recognition: q } = loaded;
  const expected: ServicesInitializedReceipt = {
    schema: "pirate.managed-web2-services-initialized/1", prefix: loaded.profile.prefix,
    profileHash: loaded.profileHash, publishingOrigin: p.origin,
    publishingJournalEpoch: p.journal.epoch, publishingRestoreAnchorSha256: p.journal.restoreAnchorSha256,
    recognitionNamespace: bytes32(q.profile.namespace), recognitionProfileSha256: bytes32(q.profile.sha256),
    recognitionJournalEpoch: q.journal.epoch, recognitionRestoreAnchorSha256: q.journal.restoreAnchorSha256,
    registrationCount: p.registrations.length, soleWriterVerified: true, initializedAt: saved.initializedAt,
  };
  insist(Number.isSafeInteger(saved.initializedAt) && saved.initializedAt > 0 && canonical(saved) === canonical(expected),
    "install_initialization_changed", 409);
}

// The first statement uses the exact signed installation. A duplicate must
// fail the whole native batch and leave the previously empty table untouched.
async function proveRollback(db: D1Database, table: string, column: string, values: string[]) {
  const insert = db.prepare("INSERT INTO " + table + " VALUES(" + values.map(() => "?").join(",") + ")").bind(...values);
  let rejected = false;
  try { await db.batch([insert, db.prepare("INSERT INTO " + table + " SELECT * FROM " + table)]); }
  catch (error) {
    rejected = error instanceof Error && error.message.includes("UNIQUE constraint failed: " + table + "." + column);
  }
  insist(rejected && (await db.withSession("first-primary").prepare("SELECT count(*) n FROM " + table)
    .first<{n: number}>())?.n === 0, "install_rollback_unproved", 409);
}

async function budgets(db: D1Database, loaded: LoadedManagedWeb2Package) {
  const signed = loaded.publishing.registrations[0]!, r = signed.body, g = r.grant;
  await new ManagedPublishingJournal(db, loaded.publishing).registration(r);
  const { scope, period } = ownerBudgetKey(g, "songs");
  const session = db.withSession("first-primary");
  const row = await session.prepare("SELECT record_json FROM managed_publishing_registrations WHERE admission_reference=? AND original_id=? AND state='active'")
    .bind(r.admissionReference, r.scope.enrollmentId).first<{record_json: string}>();
  const { results } = await session.prepare(`SELECT b.asset,b.ceiling FROM spending_budgets b JOIN owner_budget_windows w ON b.scope=w.scope
    WHERE b.scope=? AND b.period=? AND w.valid_from=? AND w.expires_at=? AND w.limits_sha256=?`)
    .bind(scope, period, g.validFrom, g.expiresAt, ownerLimitsDigest(g)).all<{asset: string; ceiling: string}>();
  const assets = ["songs", "pin_adds", "pin_bytes", "recognition_requests", "post_fee_wei"] as const;
  insist(row?.record_json === canonical(signed) && results.length === assets.length &&
    assets.every(asset => results.some(b => b.asset === asset && b.ceiling === ownerBudgetCeiling(g, asset))),
    "install_budget_changed", 409);
}

export async function runInstallation(action: string, config: InstallConfig, expected: Hex | undefined,
  ports: InstallPorts, signer?: string): Promise<{action: string; commitment: Hex; sealDigest?: Hex; planDigest?: Hex; replayed?: true}> {
  const { packageDir, stateDir, profileHash } = config, commitment = hashJson(config);
  insist(["intent", "deploy", "recover", "init", "seal", "init-seal", "attach", "health", "attach-health"].includes(action) &&
    (action === "intent" || expected === commitment), "install_intent_changed", 409);
  // "init-seal" does both in one process, with one readback of the deployment.
  const both = action === "init-seal", sealing = both || action === "seal";
  // "attach-health" does the same for the last two.
  const finishing = action === "attach-health";
  const path = (key: string) => join(stateDir, key + ".json");
  return withInstallationState(stateDir, async journal => {
    const loaded = await loadManagedWeb2Package(packageDir, managedDigest(profileHash));
    const { signed, collector } = qualify(config, loaded), r = signed.body;
    const soleWriterVerified = await custodyProof(config, loaded);
    const plan = freshPlan(loaded.profile.prefix);
    const { planDigest } = validateManagedWeb2Plan(loaded, plan);
    const intent = { commitment, planDigest, plan };
    const result = { action, commitment };
    // A missing predecessor is not a fresh start. Count every directory
    // entry, including a broken link, before considering any effect.
    const entries = new Set(await readdir(stateDir));
    const has = (key: string) => entries.has(key + ".json");
    const stages = ["deploy-intent", "deployment-verified", "initializing", "services-initialized",
      "initialized", "sealed", "delivery", "web2-publishing-activation", "web2-publishing-activation-applied",
      "attached", "publishing-ready"];
    let previous = has("installation");
    for (const key of stages) {
      insist(previous || !has(key), "managed_installation_state", 409);
      previous = has(key);
    }
    const { intent: prior, receipt } = await journal.state(loaded, planDigest);
    insist(!has("initializing") || prior?.phase === "verified", "install_deployment_changed", 409);
    if (action === "intent") {
      await remember(path("installation"), intent);
      return {...result, planDigest};
    }
    insist(canonical(await readPrivateJSON(path("installation"))) === canonical(intent), "install_intent_changed", 409);
    // The first health receipt ends setup. Every later inspection needs safe.
    const confirmation = has("publishing-ready") ? undefined : config.confirmation;
    const inspect = async () => {
      const live = await ports.inspect(loaded, confirmation, finishing || action === "attach" || action === "health");
      const rb = originalReadback(live.readback, live.workerUpdate, receipt);
      verifyManagedWeb2DeploymentReadback(loaded, rb);
      insist(rb.queues && rb.publishingDatabase.id !== rb.recognitionDatabase.id, "install_readback_incomplete", 409);
      return { ...live, readback: rb };
    };
    const options = { packageDir, expectedProfileHash: profileHash, stateDir, plan,
      readbackDeployment: async () => (await inspect()).readback };
    if (!prior) {
      insist(action === "deploy" && !receipt, "install_deployment_required", 409);
      await ports.preflight?.(loaded, planDigest, confirmation);
      const outcome = await journal.deploy({ ...options, dispatchDeploy: () => ports.deploy(loaded, plan) });
      insist(outcome.ok, "install_recover_by_readback", 409);
      return result;
    }
    insist(prior.profileHash === profileHash && prior.planDigest === planDigest && prior.liveDeployExecuted === true,
      "install_deployment_changed", 409);
    if (prior.phase !== "verified") {
      insist(action === "recover", "install_recover_by_readback", 409);
      await journal.recover(options);
      return result;
    }
    insist(receipt?.profileHash === profileHash && receipt.planDigest === planDigest, "install_receipt_changed", 409);
    if (action === "deploy") {
      verifyManagedWeb2DeploymentReadback(loaded, receipt);
      return { ...result, replayed: true as const };
    }
    const { readback, publishingDb, recognitionDb } = await inspect();
    requireSameDeployment(receipt, readback);
    if (action === "recover") return result;
    const binding = { commitment, deployment: hashJson(receipt), inventory: config.custody.inventoryDigest,
      rollback: ["managed_publishing_installation", "shared_recognition_installation"] };
    const initialized = has("initialized"), progress = has("initializing"), provisioned = has("services-initialized");
    for (const key of ["initializing", "initialized"]) {
      if (has(key)) insist(canonical(await readPrivateJSON(path(key))) === canonical(binding), "install_initialization_changed", 409);
    }
    if (provisioned) await verifyProvisioning(path("services-initialized"), loaded);
    if (!initialized) {
      insist(action === "init" || both, "install_initialization_required", 409);
      await checkInitialState(publishingDb, recognitionDb, loaded, progress, provisioned);
      if (!progress) {
        if (both) await remember(path("empty-databases"), { commitment, ...await proveEmpty(publishingDb, recognitionDb, loaded) });
        const { publishing: p, recognition: q } = loaded;
        await proveRollback(publishingDb, binding.rollback[0]!, "origin", [p.origin, p.journal.epoch, p.journal.restoreAnchorSha256]);
        await proveRollback(recognitionDb, binding.rollback[1]!, "namespace",
          [q.profile.namespace, q.profile.sha256, q.journal.epoch, q.journal.restoreAnchorSha256]);
        await remember(path("initializing"), binding);
      }
      if (!provisioned) await journal.provision({ ...options, publishingDb, recognitionDb, soleWriterVerified });
    }
    await budgets(publishingDb, loaded);
    await verifyManagedWeb2ProvisionedReadiness({ loaded, publishingDb, recognitionDb, transport: ports.transport });
    if (!initialized) {
      requireOwnerGrantTime(r.grant);
      await remember(path("initialized"), binding);
    }
    if (action === "init") return result;
    if (sealing) requireOwnerGrantTime(r.grant);
    const sealDigest = await seal(config, hashJson(binding), {
      schema: "pirate.linux-web2-managed-service-inputs/1", installationId: config.installationId,
      serviceTrust: config.serviceTrust, registration: signed, publisherPolicy: config.publisherPolicy,
      managedProfileHash: profileHash, managedProfileGeneration: 1, ...(collector ? { collector } : {}),
    }, sealing && !has("sealed") ? signer : undefined);
    if (sealing) return { ...result, sealDigest };
    const evidence = await observeApproval(config, r, sealDigest);
    const selection = selectionFor(r);
    const observed = await new ManagedPublishingJournal(publishingDb, loaded.publishing).observation(r, selection.selectionDigest);
    insist(observed.state === "attached", "install_approval_three_pending", 409);
    if (action === "attach" || finishing) await remember(path("attached"), evidence);
    if (action === "attach") return result;
    insist(canonical(await readPrivateJSON(path("attached"))) === canonical(evidence), "install_attachment_changed", 409);
    await journal.health({ loaded, stateDir, expectedServiceProfileHash: profileHash,
      communityId: r.scope.communityId, grantSha256: r.grant.sha256, expectedSelectionDigest: selection.selectionDigest,
      expectedAdmissionReference: r.admissionReference, pinCustody: "community", transport: ports.transport });
    return result;
  });
}
