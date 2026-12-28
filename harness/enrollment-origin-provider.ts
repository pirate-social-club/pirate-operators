// Read-only account and primary D1 observations. Alchemy is the only writer.
import { createPublicClient, http, sha256 } from "viem";
import { operatorEnvironment } from "../apps/community-wizard/server/operator.ts";
import { bytes32, canonical, exact, hashText, insist, object, text } from "../packages/community/common.ts";
import { parsePolicyDocument } from "../packages/community/hosted-enrollment.ts";
import { infisicalTarget, type InfisicalTarget } from "../packages/community/infisical-target.ts";
import { alchemyRuntimeBindings } from "./alchemy-runtime-bindings.ts";
import { readBounded } from "../packages/community/ipfs.ts";
import { runnerCloudflareToken, type RunnerCloudflareTokenPorts } from "./cloudflare-runner-token.ts";
import { changeRegistrar, checkStoredService, EMPTIED, managedCustody, registrarBinding, storedPackage, untilBinding } from "./enrollment-origin-alchemy.ts";
import { verifyStockPackage, type StockPackage } from "./enrollment-origin-package.ts";
import type { OriginPorts, WorkerState } from "./enrollment-origin.ts";
import type { SitePorts, SiteState } from "./enrollment-site.ts";

function identifier(value: unknown, pattern: RegExp) {
  insist(typeof value === "string" && pattern.test(value), "enrollment_provider_identifier_invalid");
  return value;
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/;
const account = /^[a-f0-9]{32}(?![\s\S])/;

export async function originProviderCustodyAndToken(
  projectId: string,
  accountId: string,
  clean: Record<string, string>,
  ports?: RunnerCloudflareTokenPorts & {
    openCustody?: typeof managedCustody;
  },
  infisical: InfisicalTarget = infisicalTarget(),
) {
  // The runner token below is read through this same custody.
  const custody = await (ports?.openCustody ?? managedCustody)(projectId, clean, infisical);
  const access = await runnerCloudflareToken(
    { projectId, accountId, env: clean, custody },
    ports,
  );
  return { custody, access };
}

// WorkerProvider appends these fields at upload. They are absent from
// Alchemy's stored application bindings, which checkStoredService checks.
export function enrollmentBindingState(value: unknown, scope: {
  accountId: string; databaseId: string; prefix: string; configuration: unknown;
}, interrupted = false) {
  const { accountId, databaseId, prefix, configuration } = scope;
  insist(Array.isArray(value), "worker_bindings_missing");
  const map = new Map(value.map(item => [text(object(item).name), object(item)]));
  const armed = map.has(registrarBinding);
  // A removal takes the end time first and the key after it.
  const until = map.has(untilBinding) || armed && !interrupted;
  const db = map.get("DB"), raw = canonical(configuration);
  const primary = object(configuration).primary as { routes: { binding: string; serviceId: string }[] } | undefined;
  if (primary) {
    insist(map.get("HOSTED_PRIMARY_KEYS")?.type === "secret_text", "worker_authority_changed");
    for (const { binding, serviceId } of primary.routes) {
      const route = map.get(binding);
      insist(route?.type === "vpc_service" && route.service_id === serviceId &&
        Object.keys(route).length === 3, "worker_authority_changed");
    }
  }
  const extra = primary ? 1 + primary.routes.length : 0;
  insist(map.size === value.length && map.size === 9 + extra + Number(armed) + Number(until) && db?.type === "d1" &&
    (db.id ?? db.database_id) === databaseId && (!("database_id" in db) || db.database_id === databaseId) &&
    (!armed || map.get(registrarBinding)?.type === "secret_text") && (!until || armed && map.get(untilBinding)?.type === "plain_text" &&
      /^[1-9][0-9]{9}(?![\s\S])/.test(String(map.get(untilBinding)!.text))), "worker_authority_changed");
  for (const [name, expected] of Object.entries(alchemyRuntimeBindings(accountId, prefix))) {
    const row = map.get(name);
    insist(row?.type === "plain_text" && row.text === expected, "worker_authority_changed");
  }
  for (const [name, expected] of Object.entries({ HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: raw, HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(raw) })) {
    const row = map.get(name);
    insist(row?.type === "plain_text" && row.text === expected, "worker_configuration_changed");
  }
  return armed;
}

/** Joins what Alchemy saved with what serves. */
export function registrationState(broken: boolean, bindings: unknown, scope: Parameters<typeof enrollmentBindingState>[1],
  observed: { versionId: string; armed: boolean }): WorkerState {
  if (broken) return { ...observed, interrupted: "broken" };
  enrollmentBindingState(bindings, scope);
  return (bindings as Record<string, unknown>[]).some(row => row.name === untilBinding && row.text === EMPTIED)
    ? { ...observed, interrupted: "emptied" } : observed;
}

/** The reviewed target. The site and environment are part of the review digest
 * when the request names them. An absent one stays absent, so earlier digests hold. */
export function originTarget<T extends object>(fields: T, source: Record<string, unknown>, infisical: InfisicalTarget) {
  return { ...fields,
    ...(source.infisicalUrl === undefined ? {} : { infisicalUrl: infisical.siteUrl }),
    ...(source.infisicalEnvironment === undefined ? {} : { infisicalEnvironment: infisical.environment }) };
}

export async function originProvider(directory: string, input: unknown, rebuild: boolean,
  ports?: Parameters<typeof originProviderCustodyAndToken>[3]): Promise<OriginPorts & SitePorts> {
  const source = object(input);
  // Optional. An absent field selects the default site or environment.
  const place = ["infisicalUrl", "infisicalEnvironment"].filter(key => key in source);
  exact(source, ["accountId", "workerId", "databaseId", "projectId", "registrarReference", "packageDigest", ...place]);
  const infisical = infisicalTarget(source.infisicalUrl, source.infisicalEnvironment);
  const accountId = identifier(source.accountId, account), workerId = identifier(source.workerId, account);
  const databaseId = identifier(source.databaseId, uuid), projectId = identifier(source.projectId, uuid);
  const registrarReference = identifier(source.registrarReference, /^[A-Z][A-Z0-9_]{1,95}(?![\s\S])/);
  const packageDigest = bytes32(source.packageDigest);
  const pkg = await verifyStockPackage(directory, packageDigest, rebuild);
  const { prefix, configuration } = pkg;
  const policy = parsePolicyDocument(configuration.policy);
  insist(policy.deployment.chainId === 6343 && new URL(configuration.rpcUrl).protocol === "https:" &&
    new URL(policy.serviceOrigin).hostname.startsWith(prefix + ".") &&
    new URL(policy.serviceOrigin).hostname.endsWith(".workers.dev"), "stock_testnet_service_required");
  const target = originTarget({ accountId, workerId, databaseId, projectId, registrarReference, prefix, packageDigest },
    source, infisical);
  const clean = operatorEnvironment(process.env);
  const { custody, access } = await originProviderCustodyAndToken(
    projectId,
    accountId,
    clean,
    ports,
    infisical,
  );
  async function api(path: string, query?: { sql: string; params: string[] }) {
    const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + accountId + path, {
      method: query ? "POST" : "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20000),
      headers: { authorization: "Bearer " + access, "content-type": "application/json" },
      body: query && JSON.stringify(query),
    });
    insist(response.status === 200 && !response.headers.has("content-range"), "enrollment_readback_failed");
    const envelope = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(response, 8388608))));
    insist(envelope.success === true && Array.isArray(envelope.errors) && !envelope.errors.length, "enrollment_response_invalid");
    return envelope.result;
  }
  const script = "/workers/scripts/" + prefix, worker = "/workers/workers/" + workerId;
  const database = "/d1/database/" + databaseId;
  async function head() {
    const list = object(await api(script + "/deployments")).deployments;
    insist(Array.isArray(list) && list.length, "enrollment_deployment_missing");
    const active = object(list[0]);
    insist(active.strategy === "percentage" && Array.isArray(active.versions) &&
      active.versions.length === 1 && object(active.versions[0]).percentage === 100, "split_service_deployment");
    return { versionId: identifier(object(active.versions[0]).version_id, uuid), deploymentId: identifier(active.id, uuid) };
  }
  // A change of the site list knows two packages with the same Worker. Name the
  // one that serves and the one that Alchemy holds. Otherwise there is only one.
  async function look(packages: StockPackage[]): Promise<SiteState> {
    const start = await head();
    const [service, db, settings, version, route] = await Promise.all([
      api(worker), api(database), api(script + "/settings"), api(worker + "/versions/" + start.versionId + "?include=modules"),
      api(script + "/subdomain"),
    ]).then(rows => rows.map(object));
    insist(service.id === workerId && service.name === prefix && db.uuid === databaseId && db.name === prefix + "-hosted-db" &&
      route.enabled === true && route.previews_enabled === false, "enrollment_scope_changed");
    insist(version.id === start.versionId && version.main_module === "worker.mjs" &&
      Array.isArray(version.modules) && version.modules.length === 1, "worker_version_changed");
    const module = object(version.modules[0]);
    insist(module.name === version.main_module && module.content_type === "application/javascript+module" &&
      sha256(Buffer.from(text(module.content_base64, 8388608), "base64")) === pkg.bundleSha256, "worker_bytes_changed");
    const live = Array.isArray(version.bindings) ? version.bindings.map(object)
      .find(row => row.name === "HOSTED_COMMUNITY_CONFIGURATION_JSON")?.text : undefined;
    const serves = packages.find(item => canonical(item.configuration) === live) ?? packages[0]!;
    const scope = { accountId, databaseId, prefix, configuration: serves.configuration };
    const armed = enrollmentBindingState(version.bindings, scope, true);
    insist(enrollmentBindingState(settings.bindings, scope, true) === armed &&
      canonical(start) === canonical(await head()), "worker_transition_pending");
    const observed = { versionId: start.versionId, armed };
    const stored = await storedPackage(directory, prefix, custody.state, packages);
    return { ...registrationState(await checkStoredService(directory, target, stored, custody.state, observed), version.bindings, scope, observed),
      serves, stored };
  }
  async function inspect(): Promise<WorkerState> {
    const { serves: _serves, stored: _stored, ...state } = await look([pkg]);
    return state;
  }
  return { policy, primary: configuration.primary ?? null, target, inspect, look, now: () => Math.floor(Date.now() / 1000),
    client: createPublicClient({ cacheTime: 0, transport: http(configuration.rpcUrl, {
      retryCount: 0, timeout: 10000, fetchOptions: { redirect: "error" },
    }) }),
    async query(sql, params) {
      insist(sql.startsWith("SELECT ") && !sql.includes(";"), "read_only_statement_required");
      const rows = await api(database + "/query", { sql, params });
      insist(Array.isArray(rows) && rows.length === 1, "primary_read_required");
      const result = object(rows[0]);
      insist(result.success === true && object(result.meta).served_by_primary === true &&
        Array.isArray(result.results), "primary_read_required");
      return result.results;
    },
    change: (armed, before, authorize) => changeRegistrar({
      directory, pkg, target, access, clean, armed, before, authorize, custody,
    }),
    changeSite: (to, before, authorize) => changeRegistrar({
      directory, pkg: to, target: { ...target, packageDigest: hashText(canonical(to)) }, access, clean, armed: false,
      before, recorded: before.stored, authorize, custody,
    }),
  };
}
