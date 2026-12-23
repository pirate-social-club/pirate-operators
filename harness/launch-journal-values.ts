// Journal values and evidence digests of one managed installation. init-epoch
// makes the values. Every other command only reads the files that prove them and
// prints digests. Nothing here opens a connection or takes a key.
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Hex } from "viem";
import { readPrivateBytes } from "../deploy/linux/installed-records.ts";
import { bytes32, canonical, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { installationReference } from "../packages/community/installation-reference.ts";
import type { InstallConfig } from "./managed-install.ts";
import { loadManagedWeb2Package, recognitionMigrations, validateManagedWeb2Plan, verifyManagedWeb2DeploymentReadback,
  type LoadedManagedWeb2Package, type ManagedWeb2DeploymentReadback, type ManagedWeb2PlanSummary } from "./managed-web2-operations.ts";
import { destination, options, report } from "./launch-cli.ts";

export type Row = Record<string, unknown>;
export type JournalService = "publishing" | "recognition";
/** Replies from a saved file here, or from the provider in launch-evidence-capture.ts. */
export interface Replies { take(url: string, sql?: string): Row | Promise<Row>; finish(): void }

export const writerLists = ["httpWriters", "scheduledWriters", "queueWriters", "externalWriters"] as const;
const bindingFields = ["schema", "namespace", "catalogOrigin", "bucketId", "projectId", "identifyHost", "accessKeySha256"];
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const number = /^[1-9][0-9]{0,63}(?![\s\S])/, account = /^[a-f0-9]{32}(?![\s\S])/;
export const cloudflareAccounts = "https://api.cloudflare.com/client/v4/accounts/";
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const rows = (value: unknown, code: string): Row[] => {
  insist(Array.isArray(value), code);
  return value.map((entry) => object(entry));
};
/** A Worker prefix. The final character must be a letter or digit. */
const prefixed = (value: unknown, tail = "") => matches(value, /^pirate-[a-z0-9-]{1,48}(?:-recognition)?(?![\s\S])/) &&
  value.endsWith(tail) && !value.slice(0, value.length - tail.length).endsWith("-");
/** Dotted DNS labels, so neither "." nor ".." is a host. */
const hostName = (value: unknown) => typeof value === "string" && value.length <= 253 &&
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?![\s\S])/.test(value);

/** readPrivateBytes opens with O_NOFOLLOW and refuses a missing file, a link,
 * anything but a regular private file, and a file that changes while read. */
export async function artifact(path: string) {
  const bytes = await readPrivateBytes(path, 16 * 1024 ** 2);
  insist(bytes.length > 0, "journal_values_file_empty");
  let value: Row;
  try { value = object(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes))); }
  catch { throw new CommunityError("journal_values_file_invalid"); }
  return { value, sha256: bytes32("0x" + createHash("sha256").update(bytes).digest("hex")) };
}

/** Saved provider replies, each with the exact URL, the time of the read and,
 * for D1, the query. Every reply must be used, so an answer about something else
 * cannot go unnoticed. `since` is the time of the deployment that they prove. */
function readback(input: unknown, since = 0): Replies {
  const replies = new Map<string, Row>(), now = Date.now();
  const key = (url: string, sql?: string) => canonical([url, sql ?? null]);
  for (const entry of rows(input, "journal_values_readback_invalid")) {
    exact(entry, ["url", "capturedAtMs", "response", ...(Object.hasOwn(entry, "sql") ? ["sql"] : [])]);
    insist(typeof entry.url === "string" && ["string", "undefined"].includes(typeof entry.sql), "journal_values_readback_invalid");
    const at = entry.capturedAtMs as number, id = key(entry.url, entry.sql as string | undefined);
    insist(Number.isSafeInteger(at) && at > 0 && at <= now, "journal_values_capture_time_invalid");
    insist(at >= since, "journal_values_readback_stale", 409);
    insist(!replies.has(id), "journal_values_readback_ambiguous");
    replies.set(id, object(entry.response));
  }
  return {
    take(url, sql) {
      const id = key(url, sql), reply = replies.get(id);
      insist(reply, "journal_values_readback_missing");
      replies.delete(id);
      return reply;
    },
    finish() { insist(replies.size === 0, "journal_values_readback_foreign"); },
  };
}
function savedReadback(value: Row, since?: number) {
  exact(value, ["schema", "reads"]);
  insist(value.schema === "pirate.provider-readback/1", "journal_values_schema_invalid");
  return readback(value.reads, since);
}
function confirmed(reply: Row) {
  insist(reply.success === true && (reply.errors === null || same(reply.errors, [])), "journal_values_readback_unconfirmed");
  return reply.result;
}
/** One object, never the first page of a list. */
function cloudflare(reply: Row) {
  const info = reply.result_info as Row | null | undefined;
  insist(!info || ((info.total_pages === undefined || Number(info.total_pages) <= 1) && !info.cursor && !info.cursors),
    "journal_values_readback_incomplete");
  return confirmed(reply);
}
/** Every page of a list. A page without result_info, or whose counts do not
 * agree with the rows that are there, may be cut and is refused. */
export async function everyPage(reply: Replies, url: string) {
  const all: Row[] = [];
  for (let page = 1, total: unknown; ; page++) {
    const body = await reply.take(`${url}?per_page=100&page=${page}`), found = rows(confirmed(body), "journal_values_readback_unconfirmed");
    const info = (body.result_info ?? {}) as Row, pages = info.total_pages;
    total ??= info.total_count;
    all.push(...found);
    const last = all.length === total;
    insist(Number.isSafeInteger(total) && info.total_count === total && info.count === found.length && info.page === page &&
      all.length <= (total as number) && (found.length > 0 || total === 0) && !info.cursor && !info.cursors &&
      (pages === undefined || (last ? pages === page || (total === 0 && pages === 0) : Number(pages) > page)),
      "journal_values_readback_incomplete");
    if (last) return all;
  }
}

/** Runs `read` for every item, at most ten at a time. After a refusal it starts no other. */
async function together<T>(items: T[], read: (item: T) => Promise<void>) {
  const waiting = [...items];
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift())
      try { await read(item); } catch (error) { waiting.length = 0; throw error; }
  }));
}

/** The migrations have run and no other table holds a row. */
export async function emptyDatabase(reply: Replies, base: string,
  { database, migrations, required }: Awaited<ReturnType<typeof deployedInstallation>>["services"][JournalService]) {
  const url = base + "/d1/database/" + database.id;
  const info = object(cloudflare(await reply.take(url)));
  insist(info.uuid === database.id && info.name === database.name, "journal_values_database_changed");
  const query = async (sql: string) => {
    const [result, ...others] = rows(cloudflare(await reply.take(url + "/query", sql)), "journal_values_readback_unconfirmed");
    insist(result && !others.length && result.success === true && object(result.meta).served_by_primary === true,
      "journal_values_readback_unconfirmed");
    return rows(result.results, "journal_values_readback_unconfirmed");
  };
  const ledger = await query("SELECT id,name,hash FROM __alchemy_migrations ORDER BY id");
  insist(same(ledger, migrations.map((m, i) => ({ id: i + 1, ...m }))), "journal_values_migrations_changed");
  const tables = (await query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")).map((row) => row.name);
  insist(tables.every((name) => matches(name, /^[A-Za-z_][A-Za-z0-9_]{0,127}(?![\s\S])/)) &&
    [...required, "__alchemy_migrations"].every((name) => tables.includes(name)), "journal_values_tables_changed");
  const data = tables.filter((name) => !/^(?:sqlite_|_cf_)/.test(name as string) && name !== "__alchemy_migrations");
  for (const table of data) {
    const count = await query(`SELECT count(*) AS n FROM "${table}"`);
    insist(count.length === 1 && Number.isSafeInteger(count[0]!.n), "journal_values_readback_unconfirmed");
    insist(count[0]!.n === 0, "journal_values_nonempty_database", 409);
  }
  reply.finish();
  return data.length;
}

function ledgers({ profile: p }: LoadedManagedWeb2Package) {
  const entry = (name: string, source: string) => ({ name, hash: bytes32(p.sourceHashes[source]).slice(2) });
  return {
    publishing: [...p.migrations.map((name) => entry(name, "apps/managed-moderation/migrations/" + name)),
      entry(p.admissionMigrationName, "packages/release/schema/managed-publishing-admission.sql"),
      entry(p.admissionWindowRotationMigrationName, "packages/release/schema/managed-publishing-admission-window-rotation.sql")],
    recognition: recognitionMigrations(p).map(({ name, source }) => entry(name, source)),
  };
}

/** The signed value that says "this journal starts from an empty database". */
export const emptyStartAnchor = (service: JournalService, epoch: Hex): Hex =>
  hashJson({ schema: "pirate.managed-restore-anchor/1", service, epoch, startsFrom: "empty-database" });

/** The operator chooses nothing. The anchors are promises until `journal` proves them. */
export async function initEpoch(output: string) {
  const write = await destination(output), made = (service: JournalService) => {
    const epoch = bytes32("0x" + randomBytes(32).toString("hex"));
    return { epoch, restoreAnchorSha256: emptyStartAnchor(service, epoch) };
  };
  return write({ schema: "pirate.managed-journal-values/1", publishing: made("publishing"), recognition: made("recognition") });
}

/** The verified deployment, and the time of its receipt. */
function deployTime(receipt: Row, profileHash: unknown) {
  const at = receipt.verifiedAt as number;
  insist(receipt.schema === "pirate.managed-web2-deployment-verified/1" && receipt.profileHash === profileHash &&
    Number.isSafeInteger(at) && at > 0, "journal_values_deployment_changed", 409);
  return at;
}

/** installation.json commits to the config, the config to the package, and
 * deployment-verified.json names the two databases of that package. */
export async function deployedInstallation(path: string) {
  const config = (await artifact(path)).value as unknown as InstallConfig;
  insist(matches(config.accountId, account) && [config.stateDir, config.packageDir].every((path) => matches(path, /^\//)),
    "journal_values_config_invalid");
  const installation = await artifact(join(config.stateDir, "installation.json")), saved = installation.value;
  exact(saved, ["commitment", "planDigest", "plan"]);
  insist(bytes32(saved.commitment) === hashJson(config), "journal_values_installation_changed", 409);
  const loaded = await loadManagedWeb2Package(config.packageDir, bytes32(config.profileHash)), { prefix } = loaded.profile;
  insist(prefixed(prefix), "journal_values_prefix_invalid");
  insist(hostName(loaded.recognition.binding.identifyHost), "journal_values_host_invalid");
  const { planDigest } = validateManagedWeb2Plan(loaded, saved.plan as ManagedWeb2PlanSummary);
  insist(saved.planDigest === planDigest, "journal_values_installation_changed", 409);

  const deployment = await artifact(join(config.stateDir, "deployment-verified.json")), receipt = deployment.value;
  const deployedAt = deployTime(receipt, loaded.profileHash);
  insist(receipt.planDigest === planDigest, "journal_values_deployment_changed", 409);
  const deployed = receipt as unknown as ManagedWeb2DeploymentReadback;
  verifyManagedWeb2DeploymentReadback(loaded, deployed);
  insist(deployed.publishingDatabase.id !== deployed.recognitionDatabase.id, "journal_values_deployment_changed", 409);
  const migrations = ledgers(loaded);
  return { loaded, deployedAt, base: cloudflareAccounts + config.accountId,
    installationSha256: installation.sha256, deploymentSha256: deployment.sha256, services: {
      publishing: { database: deployed.publishingDatabase, migrations: migrations.publishing, required: ["managed_publishing_installation",
        "managed_publishing_registrations", "managed_publishing_admissions", "owner_budget_windows", "spending_budgets"] },
      recognition: { database: deployed.recognitionDatabase, migrations: migrations.recognition, required: ["shared_recognition_installation",
        "shared_recognition_recordings", "shared_recognition_publications", "shared_recognition_reservations"] },
    } };
}

/** The signed package holds each epoch. The anchor is calculated only after the
 * two deployed databases are shown to be empty, and must be the signed one. */
export async function journalValues(files: { config: string; publishing: string; recognition: string }) {
  const { loaded, deployedAt, base, services, ...evidence } = await deployedInstallation(files.config);
  insist(loaded.publishing.journal.epoch !== loaded.recognition.journal.epoch, "journal_values_epoch_reused");
  const prove = async (service: JournalService) => {
    const file = await artifact(files[service]), { epoch, restoreAnchorSha256: signed } = loaded[service].journal;
    const emptyTables = await emptyDatabase(savedReadback(file.value, deployedAt), base, services[service]);
    const restoreAnchorSha256 = emptyStartAnchor(service, epoch);
    insist(signed === restoreAnchorSha256, "journal_values_anchor_changed", 409);
    return { epoch, restoreAnchorSha256, emptyTables, readbackSha256: file.sha256 };
  };
  return { ...evidence, publishing: await prove("publishing"), recognition: await prove("recognition") };
}

export function catalogBinding(input: unknown, digest: "required" | "optional" = "optional") {
  const v = object(input), named = Object.hasOwn(v, "associationEvidenceSha256");
  exact(v, named || digest === "required" ? [...bindingFields, "associationEvidenceSha256"] : bindingFields);
  insist(v.schema === "pirate.managed-recognition-binding/1", "journal_values_schema_invalid");
  bytes32(v.namespace);
  bytes32(v.accessKeySha256);
  if (named) bytes32(v.associationEvidenceSha256);
  insist(matches(v.catalogOrigin, /^https:\/\/(?:us-)?api-v2\.acrcloud\.com(?![\s\S])/) &&
    matches(v.bucketId, number) && matches(v.projectId, number), "journal_values_catalog_invalid");
  insist(hostName(v.identifyHost), "journal_values_host_invalid");
  return v;
}

/** The captured project must include the digest verified during capture. */
export async function emptyCatalog(reply: Replies, binding: Row) {
  const { bucketId, projectId } = binding, api = binding.catalogOrigin + "/api/";
  // Each of the three is one object. A reply with more pages would be cut.
  const read = async (path: string) => {
    const body = await reply.take(api + path), page = (body.meta ?? {}) as Row;
    insist(!(body.links as Row | undefined)?.next && Number(page.last_page ?? 1) <= 1, "journal_values_readback_incomplete");
    return body;
  };
  const project = object((await read("base-projects/" + projectId)).data);
  const bucket = object((await read("buckets/" + bucketId)).data);
  const status = await read("base-projects/" + projectId + "/buckets-status");
  reply.finish();
  insist(!Object.hasOwn(project, "access_secret") && !Object.hasOwn(project, "access_key"), "journal_values_readback_has_secret");
  insist(typeof project.accessKeySha256 === "string" && project.accessKeySha256, "journal_values_access_key_missing", 409);
  const indexes = rows(object(status.data ?? status).File, "journal_values_catalog_changed"), index = indexes[0];
  const indexed = index ? rows(index.buckets, "journal_values_catalog_changed") : [];
  insist(String(project.id) === projectId && String(bucket.id) === bucketId && project.uid && project.uid === bucket.uid &&
    project.state === 1 && bucket.state === 1 && project.region === bucket.region && bucket.type === "File" &&
    bucket.access_permission === "private" && rows(project.buckets, "journal_values_catalog_changed").some((b) => String(b.id) === bucketId) &&
    indexes.length === 1 && object(index!.nodes).status === 1 && indexed.length === 1 && String(indexed[0]!.id) === bucketId &&
    project.accessKeySha256 === binding.accessKeySha256,
    "journal_values_catalog_changed", 409);
  insist(bucket.num === 0 && bucket.size === 0, "journal_values_nonempty_catalog", 409);
}

/** The digest is the SHA-256 of the readback file itself. The digest is signed
 * before any deployment, so there is no deploy time to compare with. */
export async function associationEvidence(input: unknown, path: string, digest: "required" | "optional" = "optional") {
  const binding = catalogBinding(input, digest), file = await artifact(path);
  await emptyCatalog(savedReadback(file.value), binding);
  if (Object.hasOwn(binding, "associationEvidenceSha256"))
    insist(binding.associationEvidenceSha256 === file.sha256, "journal_values_evidence_changed", 409);
  return { associationEvidenceSha256: file.sha256 };
}

/** Which other Workers hold the catalog token. Without it nobody can write.
 * The writer and its queue are made by one deployment: both are absent before
 * it and both are there after it. One alone is a half-finished deployment or a
 * leftover, and the refusal names the one that is there. */
export async function competingWorkers(reply: Replies, base: string, custody: Row, others: Row[], deployedAt: number) {
  const writer = custody.writer as string;
  const workers = (await everyPage(reply, base + "/workers/workers")).map(({ name, deployed_on }) => {
    insist(matches(name, /^[A-Za-z0-9_-]{1,255}(?![\s\S])/), "journal_values_readback_unconfirmed");
    return { name, deployed_on };
  });
  insist(new Set(workers.map((row) => row.name)).size === workers.length, "journal_values_readback_unconfirmed");
  // Count every list entry above. Only an explicit null proves there is no deployment.
  const active = workers.filter((row) => row.deployed_on !== null), holders = new Set<unknown>();
  const undeployedWorkers = workers.length - active.length;
  // The list does not say which Workers hold the token, so each one is read. One
  // after another took a minute for 84. Cloudflare allows 1200 reads in 5 minutes.
  await together(active, async ({ name }) => {
    const { bindings } = object(cloudflare(await reply.take(`${base}/workers/scripts/${name}/settings`)));
    if (rows(bindings ?? [], "journal_values_readback_unconfirmed").some((binding) => binding.name === "ACRCLOUD_CATALOG_TOKEN")) holders.add(name);
  });
  const queues = await everyPage(reply, base + "/queues");
  insist(queues.every((row) => typeof row.queue_name === "string") &&
    new Set(queues.map((row) => row.queue_name)).size === queues.length, "journal_values_readback_unconfirmed");
  const queue = queues.find((row) => row.queue_name === writer + "-jobs"), present = active.some((row) => row.name === writer);
  insist(queue || !present, "journal_values_writer_worker_present_without_queue", 409);
  insist(present || !queue, "journal_values_writer_queue_present_without_worker", 409);
  insist(queue || !deployedAt, "journal_values_writer_missing_after_deploy", 409);
  if (queue) for (const side of ["producers", "consumers"]) {
    const list = rows(queue[side] ?? [], "journal_values_readback_unconfirmed"), count = queue[side + "_total_count"];
    insist(count === undefined || count === list.length, "journal_values_readback_incomplete");
    insist(list.every((x) => x.type === "worker" && (x.script_name ?? x.script) === writer), "journal_values_other_writer", 409);
  }
  reply.finish();
  // A Worker of another installation holds a token too. It must be named with
  // its own, different project and bucket, for the reviewer to confirm.
  const { projectId, bucketId } = object(custody.binding);
  for (const other of others) {
    exact(other, ["worker", "projectId", "bucketId"]);
    insist(matches(other.projectId, number) && matches(other.bucketId, number) && other.projectId !== projectId &&
      other.bucketId !== bucketId && other.worker !== writer && holders.has(other.worker), "journal_values_other_catalog_invalid");
  }
  insist([...holders].every((name) => name === writer || others.some((other) => other.worker === name)), "journal_values_other_writer", 409);
  return { undeployedWorkers, phase: queue ? "deployed" as const : "before_deploy" as const };
}

const alone = (v: Row) => writerLists.every((name) => Array.isArray(v[name]) && (v[name] as unknown[]).length === 0);

/** catalog-custody.json, checked against the installation's own config. Its
 * deploy time is 0 while deployment-verified.json does not exist. */
export async function custodyRecord(files: { config: string; custody: string }) {
  const config = (await artifact(files.config)).value, custody = (await artifact(files.custody)).value;
  const sealed = Object.hasOwn(custody, "evidenceDigest");
  exact(custody, ["schema", "accountId", "installationId", "profileHash", "binding", "writer", ...writerLists,
    ...(sealed ? ["evidenceDigest"] : [])]);
  insist(custody.schema === "pirate.managed-catalog-custody/1", "journal_values_schema_invalid");
  insist(bytes32(custody.profileHash) === config.profileHash, "journal_values_profile_changed", 409);
  insist(matches(config.stateDir, /^\//), "journal_values_config_invalid");
  insist(matches(custody.accountId, account) && installationReference(custody.installationId as string), "journal_values_custody_invalid");
  insist(prefixed(custody.writer, "-recognition"), "journal_values_prefix_invalid");
  insist(alone(custody), "journal_values_other_writer", 409);
  const binding = catalogBinding(custody.binding, "required"), expected = object(config.custody);
  insist(custody.accountId === config.accountId && custody.installationId === config.installationId &&
    hashJson(binding) === expected.bindingDigest && Array.isArray(expected.writers) && expected.writers.length === 1 &&
    expected.writers[0] === custody.writer, "journal_values_custody_changed", 409);
  const receipt = await artifact(join(config.stateDir, "deployment-verified.json")).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return { custody, sealed, deployedAt: receipt ? deployTime(receipt.value, custody.profileHash) : 0 };
}

/** `evidenceDigest` of catalog-custody.json, over the two files behind it. */
export async function custodyEvidence(files: { config: string; custody: string; readback: string; inventory: string }) {
  const { custody, sealed, deployedAt } = await custodyRecord(files);
  const { associationEvidenceSha256 } = await associationEvidence(custody.binding, files.readback, "required");
  const file = await artifact(files.inventory), v = file.value, binding = object(custody.binding);
  exact(v, ["schema", "accountId", "installationId", "namespace", "projectId", "bucketId", "writer", ...writerLists, "otherCatalogs", "reads"]);
  insist(v.schema === "pirate.catalog-writer-inventory/1", "journal_values_schema_invalid");
  insist((["accountId", "installationId", "writer"] as const).every((name) => v[name] === custody[name]) &&
    (["namespace", "projectId", "bucketId"] as const).every((name) => v[name] === binding[name]), "journal_values_custody_changed", 409);
  insist(alone(v), "journal_values_other_writer", 409);
  const others = rows(v.otherCatalogs, "journal_values_other_catalog_invalid");
  const { phase } = await competingWorkers(readback(v.reads, deployedAt), cloudflareAccounts + custody.accountId, custody, others, deployedAt);
  const evidenceDigest = hashJson({ schema: "pirate.catalog-custody-evidence/1", associationEvidenceSha256, inventorySha256: file.sha256 });
  if (sealed) insist(custody.evidenceDigest === evidenceDigest, "journal_values_evidence_changed", 409);
  return { phase, evidenceDigest, associationEvidenceSha256, inventorySha256: file.sha256, otherCatalogs: others };
}

if (import.meta.main) await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "init-epoch") {
    const { output } = options(rest, ["output"]), { sha256 } = await initEpoch(output);
    return { ok: true, output, sha256 };
  }
  if (command === "journal") {
    const args = options(rest, ["config", "publishing", "recognition"]);
    return { ok: true, ...await journalValues(args) };
  }
  if (command === "association") {
    const args = options(rest, ["binding", "readback"]);
    return { ok: true, ...await associationEvidence((await artifact(args.binding)).value, args.readback) };
  }
  insist(command === "custody", "launch_arguments_invalid");
  return { ok: true, ...await custodyEvidence(options(rest, ["config", "custody", "readback", "inventory"])) };
});
