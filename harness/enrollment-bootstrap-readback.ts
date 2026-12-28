import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { keccak256, type Hex } from "viem";
import { unseal } from "../apps/managed-moderation/protected-data.ts";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
import { hashText, insist, object, text } from "../packages/community/common.ts";
import { assertFreshBlock, safeView, wei, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { assertHostedSchema } from "../packages/community/hosted-enrollment-store.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { checkStoredService, enrollmentNames } from "./enrollment-origin-alchemy.ts";
import type { StockPackage } from "./enrollment-origin-package.ts";
import { workersList } from "./enrollment-bootstrap-alchemy.ts";
import type { BootstrapTransport, Scope } from "./enrollment-bootstrap.ts";

export async function permission(io: BootstrapTransport, policy: HostedPolicy, staging: boolean) {
  const { client, now } = io;
  const safe = await safeView(client, policy, now);
  const latest = await client.getBlock({ blockTag: "latest" });
  insist(latest.number >= safe.number, "bootstrap_permission_view_changed");
  const address = policy.deployment.directory;
  const bound = wei(policy.registrationGas) * wei(policy.maxFeePerGas) + wei(policy.extraFeeCeiling);
  const pending = await client.getTransactionCount({ address: policy.registrar, blockTag: "pending" });
  const views = await Promise.all([safe, latest].map(async block => {
    const blockNumber = block.number;
    const [grant, code, balance, nonce] = await Promise.all([
      client.readContract({ address, blockNumber, abi: directoryV3Abi, functionName: "registrarPermission" }),
      client.getCode({ address, blockNumber }),
      client.getBalance({ address: policy.registrar, blockNumber }),
      client.getTransactionCount({ address: policy.registrar, blockNumber }),
    ]);
    assertFreshBlock(block, policy, now());
    insist(block.hash && (await client.getBlock({ blockNumber })).hash === block.hash &&
      code && keccak256(code) === policy.deployment.directoryCodeHash &&
      grant.account.toLowerCase() === policy.registrar && grant.revision === wei(policy.registrarRevision) &&
      grant.validUntil > BigInt(now()) && grant.totalRegistered < grant.totalLimit &&
      nonce === pending && balance >= bound && wei(policy.globalCeiling) >= bound &&
      block.baseFeePerGas != null && block.baseFeePerGas <= wei(policy.maxFeePerGas),
      "bootstrap_permission_unavailable");
    // An independent staging registrar must be unused at both heads and pending.
    if (staging) {
      insist(nonce === 0 && grant.totalRegistered === 0n &&
        grant.validUntil > BigInt(now() + policy.challengeSeconds), "bootstrap_staging_grant_unavailable");
    }
    return { account: policy.registrar, revision: String(grant.revision), validUntil: String(grant.validUntil),
      totalRegistered: String(grant.totalRegistered), totalLimit: String(grant.totalLimit), nonce };
  }));
  insist(same(views[0], views[1]), "bootstrap_permission_view_changed");
  return views[0]!;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/;
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);
const timestamp = (value: unknown) =>
  matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)(?![\s\S])/) &&
  !Number.isNaN(Date.parse(value as string));
const workerRow = (row: Record<string, unknown>) => matches(row.id, /^[a-f0-9]{32}(?![\s\S])/) &&
  matches(row.name, /^\S{1,255}(?![\s\S])/) && timestamp(row.created_on) && timestamp(row.updated_on) &&
  (row.deployed_on === null || timestamp(row.deployed_on));
const databaseRow = (row: Record<string, unknown>) => matches(row.uuid, uuid) && matches(row.name, /^\S{1,255}(?![\s\S])/);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Truncation is not proof of absence, and neither is a list without page
// information. Never look up an existing stack to import it. On recovery the
// encrypted IDs must already be known.
export async function inventory(io: BootstrapTransport, scope: Scope, policy: HostedPolicy,
  expected?: { workerId: string; databaseId: string }) {
  const { prefix } = scope;
  async function pages(path: string, messages: null | [], id: string, valid: (row: Record<string, unknown>) => boolean) {
    const all: Record<string, unknown>[] = [];
    for (let page = 1, total: unknown; ; page++) {
      const response = await io.get(path + page);
      const rows = response.result, info = response.result_info;
      insist(Array.isArray(rows) && rows.length <= 100 && same(response.messages, messages) && record(info) &&
        info.page === page && info.per_page === 100 && info.count === rows.length &&
        !Object.hasOwn(info, "cursor") && !Object.hasOwn(info, "cursors") &&
        rows.every(row => record(row) && valid(row)), "bootstrap_inventory_incomplete");
      all.push(...rows);
      total ??= info.total_count;
      const last = total === all.length, count = info.total_pages;
      // Every page must give the first total. A Worker deleted between two pages
      // moves the next one to a page already read, and the rest would still add up.
      insist(info.total_count === total && (last || rows.length > 0 && Number(total) > all.length) && (!Object.hasOwn(info, "total_pages") ||
        (last ? count === page || !all.length && count === 0 : Number(count) > page)) &&
        new Set(all.map(row => row[id])).size === all.length, "bootstrap_inventory_incomplete");
      if (last) return all;
    }
  }
  const [domain, services, databases] = await Promise.all([
    io.get("/workers/subdomain"), pages(workersList, null, "id", workerRow),
    pages("/d1/database?name=" + prefix + "-hosted-db&per_page=100&page=", [], "uuid", databaseRow),
  ]);
  insist(new Set(services.map(row => row.name)).size === services.length, "bootstrap_inventory_incomplete");
  const subdomain = text(object(domain.result).subdomain);
  insist(/^[a-z0-9-]{1,63}(?![\s\S])/.test(subdomain) &&
    policy.serviceOrigin === "https://" + prefix + "." + subdomain + ".workers.dev",
    "bootstrap_inventory_origin_changed");
  const workers = services.filter(row => text(row.name).toLowerCase() === prefix);
  insist(databases.every(row => row.name === prefix + "-hosted-db"), "bootstrap_inventory_ambiguous");
  if (!expected) {
    insist(!workers.length && !databases.length, "bootstrap_resource_collision");
    // Two separate reads, one after the other, then the validated origin.
    await io.scriptAbsent(prefix);
    await io.scriptAbsent(prefix);
    await io.originAbsent(policy.serviceOrigin);
    return;
  }
  insist(workers.length === 1 && workers[0]!.name === prefix && workers[0]!.id === expected.workerId &&
    databases.length === 1 && databases[0]!.uuid === expected.databaseId, "bootstrap_inventory_changed");
}

const ids = ["HostedDatabase", "HostedService", "__stack_output__"];
async function stored(directory: string, pkg: StockPackage, material: string) {
  const relative = pkg.prefix + "/managed/";
  const root = join(directory, ".alchemy/state");
  await privateDirectory(join(directory, ".alchemy"));
  for (const [path, names] of [[root, [pkg.prefix]], [join(root, pkg.prefix), ["managed"]],
    [join(root, pkg.prefix, "managed"), ids.map(id => id + ".json")]] as const) {
    await privateDirectory(path);
    insist(same((await readdir(path)).sort(), names), "bootstrap_state_unconfirmed");
  }
  const pins: Record<string, Hex> = {};
  async function read(id: string) {
    const name = relative + id + ".json";
    const raw = await readPrivateText(join(root, name), 4 * 1024 * 1024);
    pins[id] = hashText(raw);
    const row = object(JSON.parse(unseal(raw, material, "alchemy-state:" + name)));
    insist(row.status === "created" && row.providerMode === "live" && row.logicalId === id && row.fqn === id &&
      typeof row.instanceId === "string" && row.instanceId.length && !row.old && !row.drift && !row.propsIncomplete &&
      !row.adopting && !row.deferredAdoption && !row.adoptionBlocked && !row.namespace, "bootstrap_state_unconfirmed");
    return row;
  }
  const db = await read("HostedDatabase"), service = await read("HostedService");
  pins.output = hashText(await readPrivateText(join(root, relative, "__stack_output__.json")));
  const database = object(db.attr), worker = object(service.attr), props = object(service.props);
  const databaseId = text(database.databaseId), workerId = text(worker.workerId), versionId = text(worker.versionId);
  insist(uuid.test(databaseId) && uuid.test(versionId) && /^[a-f0-9]{32}(?![\s\S])/.test(workerId) &&
    same(db.bindings, []) && same(db.props, { name: pkg.prefix + "-hosted-db", migrations: "./migrations" }) &&
    props.main === "./worker/worker.mjs" && props.bundle === false && props.name === pkg.prefix &&
    same(object(props.env).DB, database) && Array.isArray(service.bindings) && service.bindings.length === enrollmentNames(pkg, false).length &&
    object(worker.hash).bundle === hashText(JSON.stringify([{ hash: pkg.bundleSha256.slice(2), path: "worker.mjs" }])).slice(2),
    "bootstrap_state_unconfirmed");
  const seen = new Set<string>();
  for (const binding of service.bindings.map(object)) {
    const sid = text(binding.sid), data = object(binding.data);
    insist(!seen.has(sid) && Object.hasOwn(object(props.env), sid) && Array.isArray(data.bindings) &&
      data.bindings.length === 1, "bootstrap_binding_unconfirmed");
    seen.add(sid);
    const entry = object(data.bindings[0]);
    const route = pkg.configuration.primary?.routes.find(row => row.binding === sid);
    if (route) {
      insist(same(entry, { name: sid, type: "vpc_service", serviceId: route.serviceId }), "bootstrap_binding_unconfirmed");
      continue;
    }
    if (sid === "HOSTED_PRIMARY_KEYS") {
      insist(entry.name === sid && entry.type === "secret_text" && typeof entry.text === "string" &&
        entry.text.length >= 32, "bootstrap_binding_unconfirmed");
      continue;
    }
    insist(entry.name === sid && (sid === "DB" ? entry.type === "d1" && entry.databaseId === databaseId :
      entry.type === "plain_text" && entry.text === object(props.env)[sid]), "bootstrap_binding_unconfirmed");
  }
  return { databaseId, workerId, versionId, pins };
}

export async function readback(io: BootstrapTransport, scope: Scope, policy: HostedPolicy,
  deployment: string, pkg: StockPackage, packageDigest: Hex) {
  const { prefix, accountId, projectId, registrarReference, infisicalUrl, infisicalEnvironment } = scope;
  const before = await stored(deployment, pkg, io.state);
  const { databaseId, workerId, versionId } = before;
  // The receipt hands the reviewed site and environment to the registration command.
  const target = { accountId, projectId, registrarReference, databaseId, workerId, packageDigest,
    ...(infisicalUrl === undefined ? {} : { infisicalUrl }),
    ...(infisicalEnvironment === undefined ? {} : { infisicalEnvironment }) };
  const observed = { armed: false, versionId };
  await checkStoredService(deployment, { ...target, prefix }, pkg, io.state, observed);
  await inventory(io, scope, policy, target);
  const reader = await io.origin(deployment, target);
  insist(same(await reader.inspect(), observed), "bootstrap_worker_changed");
  // The product schema verifier only needs prepare().all(). Use #247's
  // SELECT-only primary reader, including its result and consistency checks.
  await assertHostedSchema({
    prepare: (sql: string) => ({ all: async () => ({ results: await reader.query(sql, []) }) }),
  } as unknown as D1Database, pkg.configuration.schemaContext);
  const rows = await reader.query(`SELECT budget_namespace,
    (SELECT count(*) FROM hosted_invites) + (SELECT count(*) FROM hosted_preparations) +
    (SELECT count(*) FROM hosted_enrollments) + (SELECT count(*) FROM hosted_operations) +
    (SELECT count(*) FROM spending_budgets) + (SELECT count(*) FROM spending_reservations) +
    ${pkg.configuration.primary ? "(SELECT count(*) FROM hosted_primary) + " : ""}(SELECT count(*) FROM transaction_guards) AS entries FROM hosted_schema`, []);
  insist(rows.length === 1 && object(rows[0]).budget_namespace === null && object(rows[0]).entries === 0,
    "bootstrap_history_present");
  insist(same(await reader.inspect(), observed) && same(await stored(deployment, pkg, io.state), before),
    "bootstrap_readback_changed");
  return { target, versionId, pins: before.pins };
}
