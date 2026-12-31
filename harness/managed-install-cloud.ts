// Adapted from the staging coordinator's D1 transport. Only the SQL subset
// used by the product provisioners is supported. Never split or repeat a batch.
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { hash } from "../deploy/linux/backend-state.ts";
import { canonical, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { managedDigest, managedPrivatePracticeTarget } from "../packages/release/managed-publishing-admission.ts";
import { readPinnedManagedCommunity } from "../services/shared-recognition-configuration.ts";
import { required, stack, preflightStack, type Stack } from "./managed-install-stack.ts";
import { every } from "./managed-install-host.ts";
import type { InstallConfig, InstallPorts, SetupConfirmation } from "./managed-install.ts";
import { recognitionMigrations, type LoadedManagedWeb2Package, type ManagedWeb2DeploymentReadback } from "./managed-web2-operations.ts";
import { acceptReceipt, type VerifiedWorkerUpdate } from "./managed-worker-update.mjs";

interface Query { sql: string; params: string[] }
export function database(send: (body: Query | { batch: Query[] }) => Promise<unknown>) {
  const statements = new WeakMap<object, Query>();
  async function run(batch: boolean, list: object[]) {
    const queries = list.map(statement => {
      const wire = statements.get(statement);
      insist(wire, "install_d1_foreign_statement");
      return wire;
    });
    const results = await send(batch ? { batch: queries } : queries[0]!);
    insist(Array.isArray(results) && results.length === queries.length &&
      results.every(row => row.success === true && Array.isArray(row.results) && row.meta?.served_by_primary === true &&
        Number.isSafeInteger(row.meta.changes) && row.meta.changes >= 0), "install_d1_unconfirmed", 503);
    return results;
  }
  function prepare(sql: string, params: unknown[] = []) {
    const statement = {
      bind(...values: unknown[]) { return prepare(sql, values); },
      async all() { return (await run(false, [statement]))[0]; },
      async run() { return statement.all(); },
      async first() { return (await statement.all()).results[0] ?? null; },
    };
    let i = 0;
    const encoded = sql.replace(/'(?:[^']|'')*'|\?/g, match => {
      if (match !== "?") return match;
      return Number.isSafeInteger(params[i++]) ? "CAST(? AS INTEGER)" : "?";
    });
    if (i === params.length && params.every(x => Number.isSafeInteger(x) || typeof x === "string"))
      statements.set(statement, {sql: encoded, params: params.map(String)});
    return statement;
  }
  const db = {
    prepare, batch: (list: object[]) => run(true, list),
    withSession(mode: string) { insist(mode === "first-primary", "install_primary_required"); return db; },
  };
  return db as unknown as D1Database;
}

async function request(url: string, auth: string, body?: unknown) {
  const response = await fetch(url, {
    headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
    ...(body ? {method: "POST", body: JSON.stringify(body)} : {}),
    redirect: "error", signal: AbortSignal.timeout(20000), cache: "no-store",
  });
  const bytes = await response.arrayBuffer();
  insist(bytes.byteLength <= 16 * 1024 * 1024, "install_response_too_large");
  const payload = JSON.parse(new TextDecoder("utf8", {fatal: true}).decode(bytes));
  if (body && payload.success === false && payload.errors?.length === 1) {
    for (const key of ["managed_publishing_installation.origin", "shared_recognition_installation.namespace"]) {
      const constraint = "UNIQUE constraint failed: " + key;
      if (String(payload.errors[0]?.message).includes(constraint)) throw Error(constraint);
    }
  }
  insist(response.status === 200 && !response.redirected, "install_provider_refused", 503);
  return payload;
}

function one<T>(list: T[]): T {
  insist(Array.isArray(list) && list.length === 1, "install_ambiguous_resource", 409);
  return list[0]!;
}

// Provider membership confirms project and bucket linkage. Exclusive usage
// outside this account still requires independently reviewed custody evidence.
async function catalog(loaded: LoadedManagedWeb2Package, empty: boolean) {
  const { catalogOrigin, bucketId, projectId, accessKeySha256 } = loaded.recognition.binding;
  insist(["https://api-v2.acrcloud.com", "https://us-api-v2.acrcloud.com"].includes(catalogOrigin) &&
    [bucketId, projectId].every(x => /^[1-9][0-9]*(?![\s\S])/.test(x)), "install_catalog_invalid");
  const get = (path: string) => request(catalogOrigin + "/api/" + path, required("ACRCLOUD_CATALOG_TOKEN"));
  const [{ data: project }, { data: bucket }, status] = await every([get("base-projects/" + projectId), get("buckets/" + bucketId),
    get("base-projects/" + projectId + "/buckets-status")]);
  const index = one<any>((status.data ?? status).File);
  insist(String(project.id) === projectId && String(bucket.id) === bucketId && project.uid && project.uid === bucket.uid &&
    project.state === 1 && bucket.state === 1 && project.region === bucket.region && bucket.type === "File" &&
    bucket.access_permission === "private" && (!empty || (bucket.num === 0 && bucket.size === 0)) &&
    project.buckets.some((x: any) => String(x.id) === bucketId) && index.nodes.status === 1 &&
    String(one<any>(index.buckets).id) === bucketId &&
    (!project.access_key || hashJson({accessKey: project.access_key}) === accessKeySha256),
    "install_catalog_membership_changed", 409);
}

type CloudRead = (path: string, body?: unknown) => Promise<any>;

/** Durable before the first creation. Without this file nothing was created. */
function creationBegins(stateDir: string) {
  const file = openSync(join(stateDir, "creation-began.json"), "wx", 0o600);
  try { writeSync(file, "{}\n"); fsyncSync(file); } finally { closeSync(file); }
  const directory = openSync(stateDir, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

interface WorkerUpdate { state: string; receipt: string }
interface Served { version: string; sha256: string }

/** Set by the launcher after a script-only update. Both values are part of the
 * reviewed target, so a receipt nobody reviewed cannot be selected here. */
function workerUpdate(): WorkerUpdate | undefined {
  const state = process.env.PIRATE_MANAGED_WORKER_UPDATE_STATE, receipt = process.env.PIRATE_MANAGED_WORKER_UPDATE_RECEIPT;
  if (state === undefined && receipt === undefined) return undefined;
  insist(state && state.startsWith("/") && receipt && /^[0-9a-f]{64}(?![\s\S])/.test(receipt), "install_worker_update_invalid", 409);
  return { state, receipt };
}

/** The verified update that serves instead of the installed versions, or null
 * when the installed ones serve. Provider errors pass through unchanged. */
async function updatedWorkers(loaded: LoadedManagedWeb2Package, accountId: string, out: Stack, update: WorkerUpdate,
  send: CloudRead): Promise<VerifiedWorkerUpdate | null> {
  const p = loaded.profile;
  const installed = (recognition: boolean) => {
    const { workerId, versionId } = one(out.workers.filter(w => w.name === p.prefix + (recognition ? "-recognition" : "")));
    return { workerId, version: versionId, sha256: p.bundles[Number(recognition)]!.sha256.slice(2) };
  };
  try {
    return await acceptReceipt({ ...update, accountId, prefix: p.prefix, profileHash: loaded.profileHash,
      workers: { publish: installed(false), recognition: installed(true) } }, send);
  } catch (cause) {
    if (cause instanceof CommunityError) throw cause;
    // The cause names the failed check. It never holds provider text.
    throw Object.assign(new CommunityError("install_version_changed", 409), { cause });
  }
}

// Verify the same version whose module and deployment are checked in serving().
// The binding identifies the namespace. The declarative export proves storage.
// A Worker with declarative exports has no migration tag. One that is reported
// is kept, so that the deploy receipt also binds it.
export function verifyMailboxVersion(selected: boolean, worker: { name: string; mailboxNamespaceId?: string },
  raw: unknown): Pick<ManagedWeb2DeploymentReadback["recognitionWorker"], "mailbox"> {
  const version = object(raw), error = "install_mailbox_version_changed";
  // This package uses declarative exports. No container attachment or
  // separate migration instructions belong to either Worker.
  const empty = (value: unknown) => value == null || (Array.isArray(value) && !value.length);
  insist(empty(version.containers) && Object.values(object(version.migrations ?? {})).every(empty), error, 409);
  if (version.exports_reconciliation != null) {
    const summary = object(version.exports_reconciliation);
    // The summary is optional, but both diagnostic lists are required when present.
    for (const diagnostics of [summary.warnings, summary.info])
      insist(Array.isArray(diagnostics) && !diagnostics.length, error, 409);
    for (const key of ["deleted", "renamed", "removable_entries", "transfer_pending", "transferred"])
      insist(empty(summary[key]), error, 409);
    for (const key of ["created", "updated"]) {
      const names = summary[key];
      insist(empty(names) || (selected && Array.isArray(names) && names.length === 1 && names[0] === "Mailbox"), error, 409);
    }
  }
  insist(Array.isArray(version.bindings), error, 409);
  const matches = version.bindings.filter(b => b.name === "RECOGNITION_MAILBOX" || b.type === "durable_object_namespace");
  const classes = Object.entries(object(version.exports ?? {}))
    .filter(([name, entry]) => name === "Mailbox" || object(entry).type === "durable-object");
  insist(matches.length === Number(selected) && classes.length === Number(selected), error, 409);
  if (!selected) {
    insist(worker.mailboxNamespaceId === undefined && version.migration_tag == null, error, 409);
    return {};
  }
  const b = matches[0], [className, entry] = classes[0]!, exported = object(entry);
  const namespaceId = worker.mailboxNamespaceId, migrationTag = version.migration_tag;
  insist(b.name === "RECOGNITION_MAILBOX" && b.type === "durable_object_namespace" &&
    className === "Mailbox" && b.class_name === className && (b.script_name == null || b.script_name === worker.name) &&
    b.environment == null && b.dispatch_namespace == null &&
    typeof namespaceId === "string" && namespaceId.length > 0 && b.namespace_id === namespaceId &&
    exported.type === "durable-object" && exported.storage === "sqlite" && exported.container == null &&
    exported.transfer_from == null && exported.transferred_to == null && exported.renamed_to == null &&
    (exported.state == null || exported.state === "created") &&
    (migrationTag === undefined ||
      (typeof migrationTag === "string" && migrationTag.length > 0 && migrationTag.trim() === migrationTag)), error, 409);
  return { mailbox: { scriptName: worker.name, className, storage: exported.storage, namespaceId,
    ...(migrationTag === undefined ? {} : { migrationTag }) } };
}

async function serving(loaded: LoadedManagedWeb2Package, cf: CloudRead, out: Stack, recognition: boolean, updated?: Served) {
  const { profile: p } = loaded;
  const name = p.prefix + (recognition ? "-recognition" : "");
  const worker = one(out.workers.filter(w => w.name === name)), workerId = worker.workerId;
  const versionId = updated?.version ?? worker.versionId;
  const dbId = recognition ? out.recognitionDatabase : out.database;
  const queueId = recognition ? out.recognitionQueue : out.queue;
  insist([workerId, queueId].every(id => /^[0-9a-f]{32}(?![\s\S])/.test(id)) &&
    [dbId, versionId].every(id => /^[0-9a-f-]{36}(?![\s\S])/.test(id)), "install_resource_id_changed");
  const script = "/workers/scripts/" + name;
  const current = async () => {
    const deployment = (await cf(script + "/deployments")).deployments[0];
    const version = one<any>(deployment.versions);
    insist(version.version_id === versionId && version.percentage === 100 && deployment.id, "install_version_changed", 409);
    return deployment.id;
  };
  // Every other read lies between the two readings of the live deployment.
  const live = await current();
  const dbPath = "/d1/database/" + dbId, db = database(body => cf(dbPath + "/query", body));
  const [data, queue, { schedules }, subdomain, info, { results: rows }] = await every([
    cf("/workers/workers/" + workerId + "/versions/" + versionId + "?include=modules"),
    cf("/queues/" + queueId), cf(script + "/schedules"), cf(script + "/subdomain"), cf(dbPath),
    db.prepare("SELECT id,name,hash FROM __alchemy_migrations ORDER BY id").all(),
  ]);
  const module = one<any>(data.modules), bundle = p.bundles[Number(recognition)]!;
  const bundleSha256: `0x${string}` = updated ? `0x${updated.sha256}` : bundle.sha256;
  insist(data.id === versionId && module.name === data.main_module && "worker/" + module.name === bundle.path &&
    "0x" + hash(Buffer.from(module.content_base64, "base64")) === bundleSha256, "install_bundle_changed", 409);
  const mailbox = verifyMailboxVersion(recognition && p.recognitionPolicy !== undefined, worker, data);
  const bindings = data.bindings;
  const binding = (key: string) => one<any>(bindings.filter((x: any) => x.name === key));
  const dbMatches = (key: string, expected: string) => {
    const b = binding(key);
    return b.type === "d1" && (b.id ?? b.database_id) === expected &&
      [b.id, b.database_id, b.uuid].every(x => x === undefined || x === expected);
  };
  const jobs = binding("JOBS"), digest = recognition ? p.configurationDelivery.recognition : p.configurationDelivery.publishing;
  insist(binding("MANAGED_CONFIGURATION_DIGEST").text === digest &&
    canonical(JSON.parse(binding("SERVICE_CONFIGURATION_TRUST_JSON").text)) === canonical(p.trust) &&
    jobs.type === "queue" && jobs.queue_name === name + "-jobs" && (jobs.queue_id === undefined || jobs.queue_id === queueId) &&
    dbMatches("DB", dbId) && (recognition ? dbMatches("ADMISSION_DB", out.database) :
      binding("MEDIA").bucket_name === name + "-media" && binding("SERVICE_PROFILE_HASH").text === loaded.profileHash &&
      binding("SERVICE_ORIGIN").text === loaded.publishing.origin), "install_binding_changed", 409);
  const consumer = one<any>(queue.consumers), producer = one<any>(queue.producers);
  insist(queue.queue_id === queueId && queue.queue_name === name + "-jobs" && !queue.settings?.delivery_paused &&
    [consumer, producer].every(x => x.type === "worker" && (x.script_name ?? x.script) === name &&
      [x.script_name, x.script].every(v => v === undefined || v === name) &&
      [x.queue_name, x.queue].every(v => v === undefined || v === name + "-jobs")) &&
    consumer.settings.max_concurrency === 1 && consumer.settings.batch_size === 1 &&
    one<any>(schedules).cron === "* * * * *" &&
    subdomain.enabled === true, "install_queue_changed", 409);
  insist(info.uuid === dbId && info.name === name + "-db", "install_database_changed", 409);
  const names = recognition ? recognitionMigrations(p).map(m => m.name) : [...p.migrations, p.admissionMigrationName, p.admissionWindowRotationMigrationName];
  for (const [i, migration] of names.entries()) {
    const bytes = await readFile(join(loaded.packageDir, recognition ? "recognition-migrations" : "migrations", migration));
    insist(rows[i]?.id === i + 1 && rows[i]?.name === migration && rows[i]?.hash === hash(bytes), "install_ledger_changed", 409);
  }
  insist(rows.length === names.length && live === await current(), "install_readback_changed", 409);
  return { db, database: { id: dbId, name: info.name, migrationsApplied: names },
    worker: { name, versionId, bundleSha256, ...mailbox, bindings: bindings.map((x: any) => x.name).sort() } };
}

/** Check the live community against the package. Callers outside first setup
 * omit `confirmation` and read only safe state. `finishing` is the end of first
 * setup, which changes no budget: approval 4 also counts there once it
 * is in a block, and only as the exact successor that the package names. */
export async function checkCommunity(loaded: LoadedManagedWeb2Package, confirmation?: SetupConfirmation, finishing = false) {
  const r = loaded.publishing.registrations[0]!.body;
  const expectedLearningRecords = managedPrivatePracticeTarget(loaded.publishing, r.scope.communityId);
  const read = async (initialSetup: boolean) => {
    for (let tries = initialSetup ? 5 : 1; ; tries--) {
      try { return await readPinnedManagedCommunity(r, { expectedLearningRecords, initialSetup }); }
      catch (error) {
        if (!(error instanceof CommunityError && error.code === "managed_canonical_unavailable")) throw error;
        // The newest block is at most about two seconds old. With a clock that is
        // a little behind, it can look newer than now, and a moment later not.
        if (tries > 1) { await delay(1000); continue; }
        // The same refusal also means that this computer's clock is further behind
        // the chain. Waiting does not clear that, so it gets its own name.
        const { timestamp } = await megaethReadClient(undefined, r.deployment.rpcUrl)
          .getBlock({ blockTag: initialSetup ? "latest" : "safe" });
        insist(BigInt(Math.floor(Date.now() / 1000)) >= timestamp, "install_clock_behind_chain", 409);
        throw error;
      }
    }
  };
  let current = await read(confirmation === "included");
  // Before that, inclusion covers only the original configuration, never a later one.
  if (confirmation && !finishing && current.configurationRevision !== 1) current = await read(false);
  insist(canonical(current.policies.recognition) === canonical(loaded.recognition.profile), "install_profile_changed", 409);
}

/** `reviewed` is the exact pair of a recovery action that changes something. The
 * launcher put it in the target digest, so this process must derive the same one. */
export function cloud(config: InstallConfig, action: string, reviewed?: { reservation: string; evidence: string }): InstallPorts {
  const changesReservation = action === "recognition-resolve" || action === "recognition-adopt";
  insist(changesReservation ? reviewed !== undefined : reviewed === undefined, "install_cloud_scope_changed", 409);
  let recovery: typeof reviewed;
  if (reviewed !== undefined) {
    exact(object(reviewed), ["reservation", "evidence"]);
    recovery = { reservation: managedDigest(reviewed.reservation), evidence: managedDigest(reviewed.evidence) };
  }
  let deadline = 0;
  let update: WorkerUpdate | undefined;
  const active = () => insist(Date.now() < deadline, "install_authority_expired", 409);
  async function login(loaded: LoadedManagedWeb2Package, planDigest?: string) {
    const create = action === "deploy";
    const accountId = required("CLOUDFLARE_ACCOUNT_ID");
    update = workerUpdate();
    insist(!create || !update, "install_worker_update_invalid", 409);
    const target = {accountId, prefix: loaded.profile.prefix, profileHash: loaded.profileHash,
      packageDir: loaded.packageDir, bindingDigest: config.custody.bindingDigest, operation: action, ...recovery,
      ...(update ? {workerUpdateState: update.state, workerUpdateReceipt: update.receipt} : {})};
    const now = Date.now();
    const identity = create ? config.bootstrapTokenId : config.cloudTokenId;
    insist(accountId === config.accountId && [config.cloudTokenId, config.bootstrapTokenId].every(id =>
      typeof id === "string" && /^[a-f0-9]{32}(?![\s\S])/.test(id)) && config.cloudTokenId !== config.bootstrapTokenId,
      "install_cloud_identity_changed", 409);
    if (create) {
      // A distinct reviewed launcher must select a create-capable account
      // identity. No M4 credential or interactive login can bootstrap a stack.
      insist(!Object.keys(process.env).some(k => k.startsWith("PIRATE_M4_")) && planDigest &&
        process.env.PIRATE_BOOTSTRAP_TOKEN_ID === identity &&
        process.env.PIRATE_BOOTSTRAP_PLAN_DIGEST === planDigest &&
        process.env.PIRATE_BOOTSTRAP_COMMITMENT === hashJson(config), "install_bootstrap_required", 409);
      deadline = Number(required("PIRATE_BOOTSTRAP_DEADLINE_MS"));
    } else {
      insist(required("PIRATE_M4_SCOPE") === "existing-only" && required("PIRATE_M4_TOKEN_ID") === identity &&
        required("PIRATE_M4_OPERATION") === action && required("PIRATE_M4_TARGET_DIGEST") === hashJson(target),
        "install_cloud_scope_changed", 409);
      deadline = Number(required("PIRATE_M4_DEADLINE_MS"));
    }
    insist(Number.isSafeInteger(deadline) && deadline > now && deadline <= now + 900000, "install_deadline_invalid", 409);
    const auth = required("CLOUDFLARE_API_TOKEN");
    const response = await request("https://api.cloudflare.com/client/v4/accounts/" + accountId + "/tokens/verify", auth);
    const result = response.result;
    insist(response.success === true && response.errors?.length === 0 && result.id === identity &&
      result.status === "active" && (!result.not_before || Date.parse(result.not_before) <= now) &&
      Date.parse(result.expires_on) > deadline + 30000, "install_cloud_identity_changed", 409);
    active();
    return auth;
  }
  async function check(loaded: LoadedManagedWeb2Package, confirmation?: SetupConfirmation, finishing?: boolean) {
    await checkCommunity(loaded, confirmation, finishing);
    await catalog(loaded, ["deploy", "init", "seal", "init-seal"].includes(action));
  }
  let bootstrap: string | undefined;
  return {
    async preflight(loaded, planDigest, confirmation) {
      bootstrap = await login(loaded, planDigest);
      await preflightStack(loaded);
      await check(loaded, confirmation);
      active();
    },
    async deploy(loaded, plan) {
      insist(bootstrap, "install_bootstrap_required", 409);
      await stack(config, loaded, bootstrap, {plan, active() {
        active();
        creationBegins(config.stateDir);
      }});
    },
    async inspect(loaded, confirmation, finishing) {
      const auth = bootstrap ?? await login(loaded);
      await check(loaded, confirmation, finishing);
      const account = "/accounts/" + config.accountId;
      const send: CloudRead = async (path, body) => {
        active();
        const raw = await request("https://api.cloudflare.com/client/v4" + path, auth, body);
        insist(raw.success === true && (raw.errors?.length === 0 || (/^\/queues[/?]/.test(path.slice(account.length)) && raw.errors === null)),
          "install_cloud_unconfirmed", 503);
        return raw.result;
      };
      const cf: CloudRead = (path, body) => send(account + path, body);
      const out = await stack(config, loaded, auth);
      const updated = update && await updatedWorkers(loaded, config.accountId, out, update, send);
      const media = loaded.profile.prefix + "-media", bucket = "/r2/buckets/" + media;
      const [pub, rec, stored, managed, custom] = await every([
        serving(loaded, cf, out, false, updated?.workers.publish.live),
        serving(loaded, cf, out, true, updated?.workers.recognition.live),
        cf(bucket), cf(bucket + "/domains/managed"), cf(bucket + "/domains/custom"),
      ]);
      insist(stored.name === media && managed.enabled === false && custom.domains.length === 0, "install_media_exposed", 409);
      return { publishingDb: pub.db, recognitionDb: rec.db, ...(updated ? { workerUpdate: updated } : {}), readback: {
        publishingWorker: pub.worker, recognitionWorker: rec.worker, publishingDatabase: pub.database, recognitionDatabase: rec.database,
        mediaBucket: {name: media, publicAccess: false}, queues: { publishingQueueName: pub.worker.name + "-jobs",
          recognitionQueueName: rec.worker.name + "-jobs", publishingConsumerWorker: pub.worker.name, recognitionConsumerWorker: rec.worker.name },
      } };
    },
  };
}
