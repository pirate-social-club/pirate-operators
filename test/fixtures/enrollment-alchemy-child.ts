// One change of the registration service with the real Alchemy library. Only
// Cloudflare is replaced: `fetch` answers from a file that outlives this process.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

process.umask(0o077);
const [action, input] = process.argv.slice(2);
const { directory, file, target, state, key, cut, primary, replacement, steps } = JSON.parse(input!);
interface Cloud { database?: boolean; subdomain?: unknown; version: number; bindings: Record<string, unknown>[]; tags: string[]; ledger: unknown[]; log: string[] }
const cloud: Cloud = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(cloud));
const reply = (result: unknown, status = 200, info?: object) => new Response(JSON.stringify(status === 200
  ? { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) }
  : { success: false, errors: [{ code: result, message: "refused" }], messages: [], result: null }),
  { status, headers: { "content-type": "application/json" } });
const time = "2026-12-01T00:00:00.000000Z", script = "/workers/scripts/" + target.prefix, worker = "/workers/workers/" + target.workerId;
const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
function answer(method: string, path: string, body: string, form?: FormData) {
  const db = { uuid: target.databaseId, name: target.prefix + "-hosted-db", version: "production", created_at: time };
  if (path === "/d1/database") {
    if (method === "POST") { cloud.database = true; return reply(db); }
    return reply(cloud.database ? [db] : [], 200, { page: 1, per_page: 100, count: 1, total_count: 1 });
  }
  if (path === "/tokens/verify") return reply({ id: "fixture", status: "active" });
  if (path === "/d1/database/" + target.databaseId) return reply(db);
  if (path === worker) return reply({ id: target.workerId, name: target.prefix });
  if (path.startsWith(worker + "/versions/")) return reply({ id: path.slice((worker + "/versions/").length), main_module: "worker.mjs",
    bindings: cloud.bindings, modules: [{ name: "worker.mjs", content_type: "application/javascript+module",
      content_base64: readFileSync(join(directory, "worker/worker.mjs")).toString("base64") }] });
  if (path.endsWith("/query")) {
    const sqlite = new DatabaseSync(file + ".sqlite"), { sql, params = [] } = JSON.parse(body);
    try {
      let results: unknown[] = [];
      if (/^\s*(select|pragma)/i.test(sql)) results = sqlite.prepare(sql).all(...params); else sqlite.exec(sql);
      return reply([{ success: true, results, meta: { served_by_primary: true } }]);
    } finally { sqlite.close(); }
  }
  if (path === "/workers/subdomain") return reply({ subdomain: "fixture" });
  if (path === script && method === "PUT") {
    const metadata = JSON.parse(String(form!.get("metadata")));
    // An upload leaves every secret bound that it does not name. Alchemy
    // deletes a removed one afterwards, and that makes another version.
    const kept = cloud.bindings.filter(row => row.type === "secret_text" && !metadata.bindings.some((b: { name: string }) => b.name === row.name));
    const secret = metadata.bindings.find((b: { name: string }) => b.name === "HOSTED_REGISTRAR_PRIVATE_KEY")?.text;
    if (primary) {
      const approval = metadata.bindings.find((b: { name: string }) => b.name === "HOSTED_PRIMARY_KEYS");
      if (approval?.type !== "secret_text" || approval.text !== primary) throw Error("changed approval binding");
    }
    cloud.log.push(secret === undefined ? "upload" : secret === key ? "upload with key" : "upload with worthless value");
    cloud.version++;
    cloud.bindings = [...metadata.bindings, ...kept].map(({ text, ...row }) => row.type === "secret_text" ? row : { ...row, ...(text === undefined ? {} : { text }) });
    cloud.tags = metadata.tags ?? [];
    return reply({ id: target.prefix, tag: target.workerId, etag: "e", startup_time_ms: 1, modified_on: time, created_on: time });
  }
  if (cloud.version) {
    if (path === script + "/settings") return reply({ bindings: cloud.bindings, tags: cloud.tags, compatibility_date: "2026-08-06",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"], usage_model: "standard" });
    if (path === script + "/subdomain") {
      if (method === "POST") cloud.subdomain = JSON.parse(body);
      return reply(cloud.subdomain ?? { enabled: false, previews_enabled: false });
    }
    if (path === script + "/deployments") return reply({ deployments: [{ id: uuid(9000 + cloud.version), strategy: "percentage", source: "api", created_on: time,
      versions: [{ version_id: uuid(cloud.version), percentage: 100 }] }] });
    if (path.startsWith(script + "/versions/")) return reply({ id: path.slice((script + "/versions/").length), resources: {} });
    if (path.startsWith(script + "/secrets/") && method === "DELETE") {
      const name = path.slice((script + "/secrets/").length);
      cloud.log.push("delete");
      cloud.version++;
      cloud.bindings = cloud.bindings.filter(row => row.name !== name);
      return reply({});
    }
  }
  return reply(10007, 404);
}
const installed = () => readFileSync(join(directory, "managed-web2-package.json"), "utf8");
const original = installed();
let lost = false;
globalThis.fetch = async (url, init) => {
  const request = new Request(url as string, init), at = new URL(request.url);
  const path = at.pathname.replace("/client/v4/accounts/" + target.accountId, "");
  const multipart = request.headers.get("content-type")?.startsWith("multipart/");
  const form = multipart ? await request.formData() : undefined, body = form ? "" : await request.text();
  // The program ends at this request: before it arrives, or after its effect.
  const point = request.method === "PUT" ? "upload" : request.method === "DELETE" ? "delete" : "";
  if (cut === "before-" + point) process.exit(9);
  // The new package is in its place, and nothing was sent for it yet.
  if (cut === "installed" && installed() !== original) process.exit(9);
  if (lost) return reply(10000, 403);
  const response = answer(request.method, path, body, form);
  save();
  if (cut === "after-" + point) process.exit(9);
  // The effect stays and its answer is lost. A refusal ends at once, where
  // Alchemy would ask a dead network again for minutes.
  if (cut === "lost-" + point) { lost = true; return reply(10000, 403); }
  return response;
};
const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: directory, ALCHEMY_HOME: directory, CI: "true", NO_COLOR: "1", DO_NOT_TRACK: "1",
  CLOUDFLARE_ACCOUNT_ID: target.accountId, CLOUDFLARE_API_TOKEN: "fixture-cloudflare-token", MANAGED_SERVICE_PACKAGE_PROFILE: "hosted-enrollment",
  MANAGED_WEB2_PREFIX: target.prefix, MANAGED_WEB2_PLAN_ID: target.planId, MANAGED_WEB2_PACKAGE_DIGEST: target.packageDigest, PIRATE_WIZARD_STATE_PASSWORD: state };
if (action === "create") {
  process.chdir(directory);
  process.env = { ...env, ...(primary ? { HOSTED_PRIMARY_KEYS: primary } : {}) };
  const load = (name: string) => import(pathToFileURL(join(directory, "node_modules", name)).href);
  const A = await load("alchemy/lib/Alchemist/index.js"), E = await load("effect/dist/Effect.js");
  await E.runPromise(E.gen(function* (): Generator<any, void, any> {
    const stack = yield* A.importStack("alchemy.run.ts");
    yield* A.apply(yield* A.plan({ stack, stage: "managed", operation: "deploy", dev: false, adopt: false, force: false, updateStateStore: false }));
  }).pipe(E.provide(A.layer()), E.scoped));
}
if (action === "arm" || action === "disarm") {
  const [{ changeRegistrar, checkStoredService }, { enrollmentBindingState, registrationState }, { verifyStockPackage }] = await Promise.all([
    import("../../harness/enrollment-origin-alchemy.ts"), import("../../harness/enrollment-origin-provider.ts"),
    import("../../harness/enrollment-origin-package.ts")]);
  const pkg = await verifyStockPackage(directory, target.packageDigest, false);
  const scope = { ...target, configuration: pkg.configuration };
  // As the provider reads it.
  const inspect = async () => {
    const observed = { versionId: uuid(cloud.version), armed: enrollmentBindingState(cloud.bindings, scope, true) };
    return registrationState(await checkStoredService(directory, target, pkg, state, observed), cloud.bindings, scope, observed);
  };
  // As `runOrigin` closes: until nothing is left of a change that broke off.
  const states = [await inspect()];
  do await changeRegistrar({ directory, pkg, target, access: "fixture-cloudflare-token", clean: { PATH: process.env.PATH!, TMPDIR: process.env.TMPDIR! },
    armed: action === "arm", before: states.at(-1)!, authorize: async () => {}, custody: { state, read: async (_path, name) => {
      if (name === target.registrarReference) return key;
      if (name !== "HOSTED_PRIMARY_KEYS") throw Error("unexpected secret");
      if (action === "arm") return primary;
      if (!replacement) throw Error("approval custody unavailable");
      return replacement;
    } } });
  while (states.push(await inspect()) < 4 && states.at(-1)!.interrupted);
  writeFileSync(file + ".states", JSON.stringify(states));
}
if (action === "site") {
  const [{ runSite }, { originProvider }] = await Promise.all([
    import("../../harness/enrollment-site.ts"), import("../../harness/enrollment-origin-provider.ts")]);
  const { accountId, workerId, databaseId, projectId, registrarReference } = target;
  const custody = { state, read: async (_path: string, name: string) => {
    if (name !== "CLOUDFLARE_API_TOKEN") throw Error("a site change reads no key");
    return "fixture-cloudflare-token-of-32-characters";
  } };
  const results: unknown[] = [];
  for (const { journal, site, packageDigest, review } of steps) {
    // As the command does: a fixed code, or an unknown error.
    results.push(await runSite(directory, journal, { accountId, workerId, databaseId, projectId, registrarReference, packageDigest }, site,
      (selected, rebuild) => originProvider(directory, selected, rebuild, { openCustody: async () => custody }), review)
      .catch(error => ({ error: error.code ?? String(error.stack), ...error.details })));
  }
  writeFileSync(file + ".states", JSON.stringify(results));
}
