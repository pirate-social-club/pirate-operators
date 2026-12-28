import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { createPublicClient, http } from "viem";
import { seal, unseal } from "../apps/managed-moderation/protected-data.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { bootstrapCommand, type BootstrapTransport } from "../harness/enrollment-bootstrap.ts";
import { cloudflareReader, requireCreatePlan } from "../harness/enrollment-bootstrap-alchemy.ts";
import { verifyStockPackage, type StockPackage } from "../harness/enrollment-origin-package.ts";
import { stagingEnrollment } from "../harness/staging-enrollment.ts";
import { runOrigin } from "../harness/enrollment-origin.ts";
import { hashJson, hashText, publicId } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { runAlchemyD1Migrations } from "./fixtures/alchemy-d1-migrations.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";

// Collect the installed stock program using the real Alchemy context and empty
// role config, as in fixtures/hosted-community-enrollment.ts. Only planning
// metadata and provider effects below are simulated.
async function collect(directory: string, pkg: StockPackage, adopt: boolean | undefined, config = {}) {
  const require = createRequire(join(directory, "package.json"));
  const load = (id: string) => import(pathToFileURL(require.resolve(id)).href);
  const outer = process.env;
  try {
    process.env = { PATH: outer.PATH, TMPDIR: tmpdir(), MANAGED_SERVICE_PACKAGE_PROFILE: "hosted-enrollment",
      MANAGED_WEB2_PREFIX: pkg.prefix, MANAGED_WEB2_PLAN_ID: pkg.identity.planId,
      MANAGED_WEB2_PACKAGE_DIGEST: hashJson(pkg) };
    const E = await load("effect/Effect"), C = await load("effect/ConfigProvider");
    const { StackContext } = await load("alchemy/StackContext");
    const { AdoptPolicy } = await load("alchemy/AdoptPolicy");
    const Output = await load("alchemy/Output");
    const module = await import(pathToFileURL(join(directory, "alchemy.run.ts")).href);
    const resources: Record<string, any> = {};
    const bindings: Record<string, any[]> = {};
    const stack = { name: module.default.stackName, stage: "managed", resources, bindings, actions: {} };
    const program = module.selectedManagedResources.pipe(
      E.provideService(StackContext, stack), E.provideService(C.ConfigProvider, C.fromUnknown(config)));
    await E.runPromise(adopt === undefined ? program : E.provideService(program, AdoptPolicy, adopt));
    assert(Array.isArray(bindings.HostedService), "stock binding collection missing");
    const database = resources.HostedDatabase, service = resources.HostedService;
    const dbPlan = { resource: database, mode: "live", action: "create", props: { ...database.Props }, bindings: [] };
    const env = { ...service.Props.env, DB: Output.of(service.Props.env.DB) };
    // The beta.85 plan defers ownership checks for the unresolved D1 reference.
    const app = { resource: service, mode: "live", action: "create", props: { ...service.Props, env },
      deferredAdoption: { adopt: false },
      bindings: bindings.HostedService.map(({ sid, data }) => ({ sid, data, action: "create" })) };
    const snapshot = { stack: { name: pkg.prefix, stage: "managed" },
      summary: { create: 2, update: 0, replace: 0, delete: 0, run: 0, noop: 0, orphaned: 0, adopted: 0 },
      native: { defaultMode: "live", actions: {}, actionDeletions: {}, deletions: {}, cycleMembers: new Set(),
        resources: { HostedDatabase: dbPlan, HostedService: app } } };
    return { resources, Output, snapshot };
  } finally { process.env = outer; }
}

// A declared binding can carry a second effect in its metadata. The SDK
// also emits absent options as explicit undefined keys. Exercise both cases
// on the native rows before the slower command and recovery scenarios.
async function checkBindingMetadata(directory: string, pkg: StockPackage) {
  const { snapshot, Output } = await collect(directory, pkg, false);
  const validate = () => requireCreatePlan(snapshot, pkg, Output);
  validate();
  for (const stack of [{ stack: pkg.prefix, stage: "managed" }, { ...snapshot.stack, name: "other" },
    { ...snapshot.stack, stage: "other" }, { ...snapshot.stack, extra: false }]) {
    assert.throws(() => requireCreatePlan({ ...snapshot, stack }, pkg, Output), { message: "bootstrap_alchemy_operations" });
  }
  const resources = snapshot.native.resources;
  for (const [id, bad] of [
    ["HostedDatabase", [{ adopt: false }, { adopt: true }, null, false]],
    ["HostedService", [undefined, null, {}, { adopt: true }, { adopt: false, extra: 0 }]],
  ] as const) {
    for (const deferredAdoption of bad) {
      const changed = { ...resources, [id]: { ...resources[id], deferredAdoption } };
      assert.throws(() => requireCreatePlan({ ...snapshot, native: { ...snapshot.native, resources: changed } }, pkg, Output),
        { message: "bootstrap_alchemy_resource" });
    }
  }
  const items = resources.HostedService.bindings;
  for (const name of ["DB", "HOSTED_COMMUNITY_PROFILE"]) {
    const item = items.find(entry => entry.sid === name)!;
    const original = item.data;
    item.data = { ...original, containers: undefined, hyperdrives: undefined, devRemote: undefined };
    validate();
    for (const [field, value] of Object.entries({ containers: [], hyperdrives: [], devRemote: false, unexpected: undefined })) {
      item.data = { ...original, [field]: value };
      assert.throws(validate, { message: "bootstrap_binding_metadata" }, name + " " + field);
    }
    item.data = original;
  }
}

// Model the empty SDK profile on create and on lost-reply recovery. A link,
// relaxed permissions, or a saved provider document must prevent authorization.
async function checkProfileDirectory(deployment: string, plan: () => Promise<unknown>) {
  const profiles = join(deployment, "profiles"), current = join(profiles, "default");
  const outside = await mkdtemp(join(deployment, "..", "..", "empty-profile-"));
  const refused = () => assert.rejects(plan(), { message: "stock_package_files_changed" });
  await mkdir(profiles, { mode: 0o700 });
  await refused();
  await writeFile(current, "", { mode: 0o600 });
  await refused();
  await unlink(current);
  await mkdir(current, { mode: 0o700 });
  for (const path of [current, profiles]) {
    await chmod(path, 0o750);
    await refused();
    await chmod(path, 0o700);
    const saved = join(outside, "saved");
    await rename(path, saved);
    await symlink(saved, path);
    await refused();
    await unlink(path);
    await rename(saved, path);
  }
  await mkdir(join(profiles, "other"), { mode: 0o700 });
  await refused();
  await rmdir(join(profiles, "other"));
  const doc = join(current, "provider.json");
  await writeFile(doc, "{}", { mode: 0o600 });
  await refused();
  await unlink(doc);
  await plan();
}

test("only the reviewed fresh pair can reach the disarmed registration plan after a lost reply", async () => {
  const prefix = "pirate-bootstrap-fixture", serviceOrigin = "https://" + prefix + ".fixture.workers.dev";
  const f = await hostedFixture({ serviceOrigin, registrarRevision: "9", maxBroadcastAttempts: 1,
    controllerInitialWei: "0", publisherInitialWei: "0" }, { chainId: 6343 });
  const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response() } }", d1Databases: { DB: "bootstrap" },
    compatibilityDate: "2026-08-06" });
  try {
    const configure = async (revision: bigint) => {
      const hash = await f.wallet.writeContract({ address: f.directory, abi: directoryV3Abi,
        functionName: "configureRegistrar", args: [f.policy.registrar, BigInt(f.state.clock + 86400), 32n, revision] });
      await f.local.waitForTransactionReceipt({ hash });
    };
    const root = await mkdtemp(join(process.env.MANAGED_SERVICES_EVIDENCE_DIRECTORY ?? tmpdir(), "bootstrap-"));
    const directory = await mkdtemp(join(root, "operation-"));
    const file = join(root, "request.json");
    const accountId = "a".repeat(32), workerId = "b".repeat(32), databaseId = randomUUID(), versionId = randomUUID();
    const request = { directory, prefix, accountId, projectId: randomUUID(), registrarReference: "FIXTURE_REFERENCE",
      rpcUrl: "https://rpc.example/", configurationGateway: "https://gateway.example/ipfs/",
      policy: policyDocument(f.policy) };
    const save = (body: unknown) => writeFile(file, JSON.stringify(body), { mode: 0o600 });
    await save(request);
    const db = await mf.getD1Database("DB");
    const state = publicId();
    let fault = "", applies = 0, observedVersion: string = versionId;
    let finish: () => Promise<void>;
    const readback = {
      async inspect() { return { versionId: observedVersion, armed: fault === "armed" }; },
      async query(sql: string, params: string[]) {
        assert.match(sql, /^SELECT /);
        const statement = db.prepare(sql);
        return (await (params.length ? statement.bind(...params) : statement).all()).results;
      },
    };
    // Synthetic values in the captured reply shapes, served to the real reader.
    // Three undeployed Workers have no script but still reserve their names.
    const time = "2026-12-01T00:00:00.000000Z";
    const workerRow = (name: string, id = publicId().slice(2, 34), deployed_on: string | null = time) =>
      ({ id, name, tags: [], observability: {}, logpush: false, created_on: time, updated_on: time,
        deployed_on, references: {}, subdomain: {}, tail_consumers: [] });
    const unrelated = Array.from({ length: 98 }, (_, index) =>
      workerRow("other-" + index, undefined, index < 3 ? null : time));
    const databaseRow = { name: prefix + "-hosted-db", uuid: databaseId as string };
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const listed = (empty: null | [], result: unknown[], info: object = {}) => ({ success: true, errors: empty,
      messages: empty, result, result_info: { page: 1, per_page: 100, count: result.length, total_count: result.length, ...info } });
    const workersReply = (rows: unknown[], info?: object) => reply(listed(null, rows, info));
    const databasesReply = (rows: unknown[], info?: object) => reply(listed([], rows, info));
    const missing = { success: false, errors: [{ code: 10007, message: "provider detail" }], messages: [], result: null };
    const api = "https://api.cloudflare.com/client/v4/accounts/" + accountId;
    const independentPrefix = "pirate-stage-fixture";
    const independentOrigin = "https://" + independentPrefix + ".fixture.workers.dev";
    const endpoints: Record<string, string> = {
      [api + "/d1/database?name=" + independentPrefix + "-hosted-db&per_page=100&page=1"]: "databases",
      [api + "/workers/scripts/" + independentPrefix]: "script",
      [independentOrigin + "/"]: "origin",
      [api + "/workers/subdomain"]: "subdomain",
      ...Object.fromEntries([1, 2, 3].map(page => [api + "/workers/workers?per_page=100&page=" + page, "workers"])),
      [api + "/d1/database?name=" + prefix + "-hosted-db&per_page=100&page=1"]: "databases",
      [api + "/workers/scripts/" + prefix]: "script",
      [serviceOrigin + "/"]: "origin",
    };
    const lists = ["subdomain", "workers", "databases"], fresh = [...lists, "script", "script", "origin"];
    const calls: string[] = [], violations: string[] = [];
    let override: Record<string, (attempt: number) => Response> = {};
    const send: typeof fetch = async (input, init) => {
      const url = String(input), kind = endpoints[url];
      const authorization = new Headers(init?.headers).get("authorization");
      // The reader hides failures, so record a bad request for a later assertion.
      if (!kind || init?.redirect !== "error" || init.cache !== "no-store" || !init.signal || init.body ||
        (init.method ?? "GET") !== "GET" || authorization !== (kind === "origin" ? null : "Bearer fixture-access")) {
        violations.push(url);
      }
      calls.push(kind!);
      const custom = override[kind!];
      if (custom) return custom(calls.filter(call => call === kind).length);
      if (kind === "subdomain") return reply({ success: true, errors: [], messages: [], result: { subdomain: "fixture" } });
      if (kind === "databases") return databasesReply(fault === "database" || applies ? [databaseRow] : []);
      if (kind === "script") return fault === "script" || applies ? new Response("provider detail") : reply(missing, 404);
      if (kind === "origin") return new Response("provider detail", { status: fault === "origin" ? 200 : 404 });
      const workers = [...unrelated];
      if (fault === "worker") workers.pop();
      if (fault === "worker" || applies) workers.push(workerRow(prefix, workerId, applies ? time : null));
      return workersReply(workers, fault === "truncated" ? { total_pages: 2 } : {});
    };
    const transport: BootstrapTransport = {
      state, client: createPublicClient({ cacheTime: 0, transport: http(f.proxyUrl, { retryCount: 0 }) }), now: f.runtime.now,
      ...cloudflareReader(accountId, "fixture-access", send),
      async create(deployment, pkg, authorize) {
        // Simulate only the plan nodes. Keep the stock binding data, resource
        // references and SDK expressions intact through the admission check.
        const { resources, Output, snapshot } = await collect(deployment, pkg,
          fault === "no-policy" ? undefined : fault === "adopt");
        const database = resources.HostedDatabase, service = resources.HostedService;
        const { HostedDatabase: dbPlan, HostedService: app } = snapshot.native.resources;
        const env = app.props.env, bindings = app.bindings;
        if (fault === "update") app.action = "update";
        if (fault === "adopting") Object.assign(dbPlan, { adopting: true });
        if (fault === "extra") app.bindings.push({ sid: "UNEXPECTED", action: "create", data: { bindings: [] } });
        if (fault === "name") dbPlan.props.name = "other-db";
        if (fault === "worker-name") app.props.name = "other-worker";
        if (fault === "db-ref") env.DB = { databaseId: randomUUID() };
        if (fault === "wrong-resource") env.DB = Output.of(service);
        if (fault === "raw") env.DB = database;
        function replaceBinding(name: string, change: Record<string, unknown>) {
          const item = bindings.find(b => b.sid === name)!;
          item.data = { bindings: [{ ...item.data.bindings[0], ...change }] };
        }
        if (fault === "payload") replaceBinding("HOSTED_COMMUNITY_PROFILE", { type: "secret_text" });
        if (fault === "db-id") replaceBinding("DB", { databaseId: randomUUID() });
        if (fault === "wrong-source") replaceBinding("DB", { databaseId: service.databaseId });
        if (fault === "wrong-property") replaceBinding("DB", { databaseId: database.databaseName });
        if (fault === "late") fault = "database";
        if (fault === "late-script") fault = "script";
        if (fault === "late-origin") fault = "origin";
        await authorize(snapshot, Output);
        applies++;
        assert.equal(applies, 1);
        await runAlchemyD1Migrations(db as unknown as D1Database, join(deployment, "migrations"));
        const relative = prefix + "/managed/", store = join(deployment, ".alchemy/state", relative);
        await mkdir(store, { recursive: true, mode: 0o700 });
        async function record(id: string, data: unknown) {
          const name = id + ".json";
          await writeFile(join(store, name), seal(JSON.stringify(data), state, "alchemy-state:" + relative + name),
            { mode: 0o600, flag: "wx" });
        }
        const row = (resource: any) => ({ status: "created", providerMode: "live", instanceId: randomUUID(),
          logicalId: resource.FQN, fqn: resource.FQN, resourceType: resource.Type, props: resource.Props });
        const attr = { accountId, databaseId, databaseName: prefix + "-hosted-db" };
        await record("HostedDatabase", { ...row(database), attr, bindings: [] });
        finish = async () => {
          const props = { ...service.Props, env: { ...service.Props.env, DB: attr } };
          const bindings = Object.entries(props.env).map(([sid, text]) => ({ sid, data: { bindings: [
            sid === "DB" ? { name: sid, type: "d1", databaseId } : { name: sid, type: "plain_text", text },
          ] } }));
          const bundle = hashText(JSON.stringify([{ hash: pkg.bundleSha256.slice(2), path: "worker.mjs" }])).slice(2);
          await record("HostedService", { ...row(service), props, bindings, attr: { accountId, workerId, workerName: prefix,
            versionId, url: serviceOrigin, hash: { bundle } } });
          await record("__stack_output__", { profile: "hosted-enrollment", database: databaseId,
            origin: serviceOrigin, planId: pkg.identity.planId });
        };
        throw Error("disconnected");
      },
      async origin() { return readback; },
    };
    const invoke = (...args: string[]) => bootstrapCommand(args, { transport });
    const plan = () => invoke("plan", file);
    // Rehearse a new, independent directory before exercising the shared revision.
    const staging = { ...request, prefix: independentPrefix, profile: "fresh-staging", registrarReference: "STAGING_FIXTURE",
      directory: await mkdtemp(join(root, "independent-")),
      policy: { ...request.policy, ...stagingEnrollment, pilotId: independentPrefix, serviceOrigin: independentOrigin } };
    await save({ ...staging, prefix, policy: { ...staging.policy, pilotId: prefix, serviceOrigin } });
    await assert.rejects(plan(), /bootstrap_staging_policy_invalid/);
    await save({ ...staging, profile: "unknown" });
    await assert.rejects(plan());
    await save({ ...request, policy: staging.policy });
    await assert.rejects(plan(), /bootstrap_policy_invalid/);
    await save({ ...staging, registrarReference: request.registrarReference });
    await assert.rejects(plan(), /bootstrap_staging_policy_invalid/);
    for (const change of [{ pilotId: prefix }, { challengeSeconds: 2700 }, { inviteMaxSeconds: 604801 },
      { maxPriorityFeePerGas: "1" }, { maxBroadcastAttempts: 2 }, { registrarRevision: "9" }]) {
      await save({ ...staging, policy: { ...staging.policy, ...change } });
      await assert.rejects(plan(), /bootstrap_staging_policy_invalid/);
    }
    assert.deepEqual(calls, []);
    await save(staging);
    const independent = await plan();
    assert.equal(independent.phase, "planned");
    assert.equal(applies, 0);
    await f.rpc("anvil_setNonce", [f.policy.registrar, "0x1"]);
    await f.mine();
    await assert.rejects(invoke("create", file, independent.review), /bootstrap_staging_grant_unavailable/);
    assert.equal(applies, 0);
    for (let i = 1n; i < 8n; i++) await configure(i);
    await f.mine();
    await assert.rejects(invoke("create", file, independent.review), /permission/);
    assert.equal(applies, 0);
    await save(request);
    await assert.rejects(plan(), /permission/);
    await configure(8n);
    await f.mine();
    const initial = { worker: "resource_collision", database: "resource_collision", truncated: "inventory_incomplete",
      script: "resource_collision", origin: "absence_unconfirmed" };
    for (const [condition, code] of Object.entries(initial)) {
      fault = condition;
      await assert.rejects(plan(), { message: "bootstrap_" + code }, condition);
    }
    fault = "";
    const rows = unrelated.slice(0, 59), first = rows[0]!;
    const legacy = { success: true, errors: [], messages: [],
      result: rows.slice(0, 56).map(row => ({ id: row.name, tag: row.id })) };
    const offline = () => { throw Error("provider detail"); };
    const changed = (row: object) => () => workersReply([{ ...first, ...row }, ...rows.slice(1)]);
    const many = Array.from({ length: 205 }, (_, index) => workerRow("many-" + index)), hundred = many.slice(0, 100);
    const paged = (rows: unknown[]) => (page: number) =>
      workersReply(rows.slice(100 * page - 100, 100 * page), { page, total_count: rows.length, total_pages: Math.ceil(rows.length / 100) });
    const incomplete: [string, string, (attempt: number) => Response][] = [
      ["legacy list", "workers", () => reply(legacy)],
      ["legacy rows", "workers", () => reply({ ...legacy, errors: null, messages: null })],
      ["no page information", "workers", () => reply({ ...listed(null, rows), result_info: undefined })],
      ["empty without page information", "workers", () => reply({ ...listed(null, []), result_info: undefined })],
      ["worker error list", "workers", () => reply({ ...listed(null, rows), errors: [] })],
      ["worker message list", "workers", () => reply({ ...listed(null, rows), messages: [] })],
      ["worker failure", "workers", () => reply({ ...listed(null, rows), success: false })],
      ["not JSON", "workers", () => new Response("provider detail")],
      ["the first page again", "workers", () => workersReply(hundred, { total_count: 205, total_pages: 3 })],
      ["repeated across pages", "workers", page => workersReply(page === 1 ? hundred : [hundred[0]], { page, total_count: 101 })],
      ["an empty second page", "workers", page => workersReply(page === 1 ? hundred : [], { page, total_count: 205 })],
      ["a list that shrinks", "workers", page => workersReply(many.slice(100 * page - 100, 100 * page), { page, total_count: 206 - page })],
      ["a Worker deleted between two pages, which hides the next one", "workers", page => page === 1 ? paged(many)(1) : paged(many.slice(1))(page)],
      ["no pages with rows", "workers", () => workersReply(rows, { total_pages: 0 })],
      ["uppercase id", "workers", changed({ id: "A".repeat(32) })],
      ["no name", "workers", changed({ name: undefined })],
      ["bad creation time", "workers", changed({ created_on: "yesterday" })],
      ["no deployment state", "workers", changed({ deployed_on: undefined })],
      ["repeated id", "workers", changed({ id: rows[1]!.id })],
      ["repeated name", "workers", changed({ name: rows[1]!.name })],
      ["row is not an object", "workers", () => workersReply([null])],
      ["database null errors", "databases", () => reply({ ...listed([], []), errors: null })],
      ["database null messages", "databases", () => reply({ ...listed([], []), messages: null })],
      ["database without page information", "databases", () => reply({ ...listed([], []), result_info: undefined })],
      ["database id", "databases", () => databasesReply([{ ...databaseRow, uuid: "unknown" }])],
    ];
    for (const info of [{ page: 2 }, { per_page: 50 }, { per_page: undefined }, { count: 58 }, { total_count: 60 },
      { total_pages: 2 }, { cursor: "next" }, { cursors: {} }]) {
      const label = JSON.stringify(info);
      incomplete.push(["workers " + label, "workers", () => workersReply(rows, info)],
        ["databases " + label, "databases", () => databasesReply([], info)]);
    }
    const unconfirmed: [string, string, (attempt: number) => Response][] = [
      ["other code", "script", () => reply({ ...missing, errors: [{ code: 10000, message: "provider detail" }] }, 404)],
      ["two errors", "script", () => reply({ ...missing, errors: [...missing.errors, ...missing.errors] }, 404)],
      ["no message", "script", () => reply({ ...missing, errors: [{ code: 10007 }] }, 404)],
      ["claimed success", "script", () => reply({ ...missing, success: true }, 404)],
      ["forbidden", "script", () => reply(missing, 403)],
      ["server error", "script", () => reply(missing, 500)],
      ["redirect", "script", () => new Response(null, { status: 302 })],
      ["partial", "script", () => new Response(JSON.stringify(missing), {
        status: 404, headers: { "content-range": "bytes 0-32/64" },
      })],
      ["empty reply", "script", () => new Response(null, { status: 404 })],
      ["not JSON", "script", () => new Response("provider detail", { status: 404 })],
      ["offline", "script", offline],
      ["second read offline", "script", attempt => attempt === 1 ? reply(missing, 404) : offline()],
      ["redirect", "origin", () => new Response(null, { status: 302, headers: { location: "https://other.example/" } })],
      ["empty stream", "origin", () => new Response("", { status: 404 })],
      ["no body", "origin", () => new Response(null, { status: 404 })],
      ["forbidden", "origin", () => new Response("provider detail", { status: 403 })],
      ["server error", "origin", () => new Response("provider detail", { status: 500 })],
      ["oversized", "origin", () => new Response("x".repeat(65537), { status: 404 })],
      ["offline", "origin", offline],
    ];
    const collisions: typeof unconfirmed = [
      ["undeployed name", "workers", () => workersReply([...rows, workerRow(prefix, workerId, null)])],
      ["a name on the third page", "workers", paged([...many, workerRow(prefix, workerId, null)])],
      ["already deployed", "script", () => new Response("provider detail", { status: 200 })],
      ["appears on the second read", "script", attempt => attempt === 1 ? reply(missing, 404) : new Response("provider detail")],
    ];
    // Exact messages also prove that no provider text is copied into an error.
    for (const [code, cases] of [["inventory_incomplete", incomplete], ["absence_unconfirmed", unconfirmed],
      ["resource_collision", collisions], ["inventory_unavailable", [["offline", "workers", offline]]]] as
      [string, typeof unconfirmed][]) {
      for (const [label, kind, response] of cases) {
        calls.length = 0;
        override = { [kind]: response };
        await assert.rejects(plan(), { message: "bootstrap_" + code }, kind + " " + label);
      }
    }
    // An origin outside the account subdomain is refused before it is contacted.
    calls.length = 0;
    override = { subdomain: () => reply({ success: true, errors: [], messages: [], result: { subdomain: "other" } }) };
    await assert.rejects(plan(), { message: "bootstrap_inventory_origin_changed" });
    assert.deepEqual(calls, lists);
    override = {};
    assert.deepEqual(await readdir(directory), []);
    await save({ ...request, policy: { ...request.policy, registrarRevision: "8" } });
    await assert.rejects(plan());
    await save(request);
    calls.length = 0;
    const preview = await plan();
    assert.equal(preview.phase, "planned");
    assert.deepEqual(calls, [...fresh, ...fresh]);
    // Repeat with the captured count of 59 rows, three of them undeployed.
    calls.length = 0;
    override = { workers: () => workersReply(rows) };
    assert.deepEqual(await plan(), preview);
    assert.deepEqual(calls, fresh);
    // Accounts of any size, also with exactly one full page.
    for (const [rows, count] of [[many, 3], [hundred, 1]] as const) {
      calls.length = 0;
      override = { workers: paged(rows) };
      assert.deepEqual(await plan(), preview);
      assert.equal(calls.filter(call => call === "workers").length, count);
    }
    override = {};
    const manifest = await readFile(join(preview.deployment, "managed-web2-package.json"), "utf8");
    await checkBindingMetadata(preview.deployment, JSON.parse(manifest));
    await checkProfileDirectory(preview.deployment, plan);
    const create = () => invoke("create", file, preview.review);
    await assert.rejects(invoke("create", file, publicId()), /review/);
    await save({ ...request, projectId: randomUUID() });
    await assert.rejects(create(), /review/);
    await save(request);
    const refusals = {
      late: "resource_collision",
      "late-script": "resource_collision", "late-origin": "absence_unconfirmed",
      update: "alchemy_resource", adopt: "alchemy_resource", "no-policy": "alchemy_resource",
      adopting: "alchemy_resource", extra: "binding_changed", name: "alchemy_database",
      "worker-name": "alchemy_profile", "db-ref": "binding_reference", payload: "binding_payload",
      "db-id": "binding_expression", "wrong-source": "binding_source", "wrong-property": "binding_property",
      "wrong-resource": "binding_reference", raw: "binding_reference",
    };
    for (const [operation, code] of Object.entries(refusals)) {
      fault = operation;
      await assert.rejects(create(), { message: "bootstrap_" + code }, operation);
      assert(!(await readdir(directory)).includes("intent.json"));
    }
    assert.equal(applies, 0);
    fault = "";
    calls.length = 0;
    await assert.rejects(create(), /disconnected/);
    assert.deepEqual(calls, [...fresh, ...fresh]);
    await assert.rejects(create(), /unconfirmed/);
    await assert.rejects(plan());
    assert.equal(applies, 1);
    assert(!(await readdir(directory)).includes("complete.json"));
    // The original simulated apply finishes independently after disconnect.
    await finish!();
    const dbFile = prefix + "/managed/HostedDatabase.json", context = "alchemy-state:" + dbFile;
    const path = join(preview.deployment, ".alchemy/state", dbFile);
    const encrypted = await readFile(path, "utf8");
    const adopting = { ...JSON.parse(unseal(encrypted, state, context)), adopting: true };
    try {
      await writeFile(path, seal(JSON.stringify(adopting), state, context));
      await assert.rejects(create(), /unconfirmed/);
    } finally { await writeFile(path, encrypted); }
    fault = "truncated";
    await assert.rejects(create(), /inventory/);
    fault = "";
    // Recovery accepts only the pinned pair and never repeats the fresh probes.
    const known = [...rows.slice(0, 58), workerRow(prefix, workerId)];
    const mismatches: [string, string, () => Response][] = [
      ["inventory_incomplete", "workers", () => reply(legacy)],
      ["inventory_changed", "workers", () => workersReply(rows)],
      ["inventory_changed", "workers", () => workersReply([...rows.slice(0, 58), workerRow(prefix)])],
      ["inventory_changed", "databases", () => databasesReply([])],
      ["inventory_changed", "databases", () => databasesReply([{ ...databaseRow, uuid: randomUUID() }])],
    ];
    for (const [code, kind, response] of mismatches) {
      calls.length = 0;
      override = { [kind]: response };
      await assert.rejects(create(), { message: "bootstrap_" + code }, kind);
      assert.deepEqual(calls, lists);
    }
    override = {};
    observedVersion = randomUUID();
    await assert.rejects(create(), /bootstrap_worker_changed/);
    observedVersion = versionId;
    fault = "armed";
    await assert.rejects(create(), /bootstrap_worker_changed/);
    fault = "";
    calls.length = 0;
    override = { workers: () => workersReply(known) };
    const result = await create();
    assert.deepEqual(calls, lists);
    override = {};
    assert(result.phase === "disarmed");
    assert.deepEqual(await create(), result);
    assert.deepEqual(result.target, { accountId, workerId, databaseId, projectId: request.projectId,
      registrarReference: request.registrarReference, packageDigest: preview.packageDigest });
    const pkg = await verifyStockPackage(result.deployment, result.target.packageDigest, true);
    assert.equal(pkg.dependencies.verifier, "owned-committed-lock");
    const selected = await f.permissionless();
    const keys = generateKeyPairSync("ed25519"), installationId = "bootstrap-host";
    const trust = { keyId: "issuer", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
    const hostPolicy = signRecord({ schema: "pirate.web2-runtime-binding-policy/1", installationId,
      graph: { installationId }, target: { installationId }, origin: selected.config.app.origin,
      ingress: registrationIngress(selected.config.app.origin),
      issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER }, trust, keys.privateKey.export({ format: "der", type: "pkcs8" }));
    const registration = await runOrigin(await mkdtemp(join(root, "origin-")), {
      hostInstallationId: installationId, trust, hostPolicy, preparation: selected.body,
    }, { ...readback, client: transport.client, now: transport.now, policy: parsePolicyDocument(pkg.configuration.policy),
      primary: pkg.configuration.primary ?? null,
      target: { ...result.target, prefix }, async change() { assert.fail("no change permitted"); } }, "plan");
    assert.equal(registration.phase, "disarmed");
    assert.equal(registration.binding.registrarRevision, "9");
    assert.equal(registration.binding.serviceOrigin, serviceOrigin);
    assert.equal(registration.binding.target.databaseId, databaseId);
    assert.equal(f.state.sendCount, 0);
    await db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES('fixture',1)").run();
    await assert.rejects(create(), /history/);
    assert.equal(await db.prepare("SELECT count(*) FROM transaction_guards").first("count(*)"), 1);
    await configure(9n);
    await f.mine();
    await assert.rejects(create(), /permission/);
    const bundle = join(result.deployment, "worker/worker.mjs");
    const original = await readFile(bundle);
    try {
      await writeFile(bundle, "export default {}");
      await assert.rejects(create(), /stock_bundle_changed/);
    } finally { await writeFile(bundle, original); }
    assert.equal(applies, 1);
    assert.deepEqual(violations, []);
    const evidence = { simulation: true, applies, preview, result, registration };
    assert(!JSON.stringify(evidence).includes(state));
    await writeFile(join(root, "evidence.json"), JSON.stringify(evidence), { mode: 0o600, flag: "wx" });
    assert.deepEqual(JSON.parse(await readFile(join(root, "evidence.json"), "utf8")), evidence);
  } finally {
    await mf.dispose();
    await f.close();
  }
});

test("the executable has no arm, dependency override or unreviewed create mode", () => {
  for (const args of [["arm-service", "/absent"], ["create", "/absent"], ["plan", "/absent", "--fixture"]]) {
    const result = spawnSync(process.execPath, ["harness/enrollment-bootstrap.ts", ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout), { error: "bootstrap_arguments_invalid" });
  }
});

function primaryFixture() {
  const pair = generateKeyPairSync("ed25519");
  const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE", serviceId: randomUUID() };
  const keys = JSON.stringify({ privateKey: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    routes: { HNS_FIXTURE: { requestKey: publicId().slice(2), answerKey: publicId().slice(2) } } });
  const configuration = { keyId: "current", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    routes: [route] };
  return { keys, configuration, async check(): Promise<never> { throw Error("unexpected read"); } };
}

test("the installed stack binds only the reviewed private service and separate approval secret", async t => {
  const primary = primaryFixture(), { keys, configuration } = primary, route = configuration.routes[0]!;
  const f = await hostedFixture({}, { packaged: true, primary });
  t.after(() => f.close());
  const { cwd, pkg } = f.worker!;
  const { snapshot, Output } = await collect(cwd, pkg.profile, false, { HOSTED_PRIMARY_KEYS: keys });
  requireCreatePlan(snapshot, pkg.profile, Output);
  const bindings = snapshot.native.resources.HostedService.bindings;
  const entry = bindings.find(item => item.sid === route.binding);
  assert.deepEqual(entry?.data.bindings, [{ name: route.binding, type: "vpc_service", serviceId: route.serviceId }]);
  entry!.data.bindings[0].serviceId = randomUUID();
  assert.throws(() => requireCreatePlan(snapshot, pkg.profile, Output));
});

test("routine and interrupted removal retain the installed approval binding during custody outages and rotation", async t => {
  const primary = primaryFixture(), prefix = "pirate-hosted-local-fixture";
  const f = await hostedFixture({ serviceOrigin: `https://${prefix}.fixture.workers.dev` }, { packaged: true, primary });
  t.after(() => f.close());
  const { cwd: directory, pkg } = f.worker!;
  const file = join(directory, "../cloud.json"), state = publicId();
  await writeFile(file, JSON.stringify({ version: 0, bindings: [], tags: [], log: [] }));
  const target = { accountId: "a".repeat(32), workerId: "b".repeat(32), databaseId: randomUUID(),
    projectId: "project", registrarReference: "FIXTURE", prefix, planId: pkg.profile.identity.planId, packageDigest: pkg.profileHash };
  const change = (action: string, replacement?: string, cut?: string) => {
    const input = JSON.stringify({ directory, file, state, target, key: "0x" + "2".padStart(64, "0"),
      primary: primary.keys, replacement, cut });
    const result = spawnSync(process.execPath, ["test/fixtures/enrollment-alchemy-child.ts", action, input],
      { encoding: "utf8" });
    assert.equal(result.status, cut ? 9 : 0, action + " " + result.stderr.slice(-2000));
  };
  const cloud = async () => JSON.parse(await readFile(file, "utf8"));
  change("create");
  const original = (await cloud()).bindings;
  change("arm");
  change("disarm");
  assert.deepEqual((await cloud()).bindings, original);
  change("arm");
  const rotated = primaryFixture().keys;
  change("disarm", rotated, "before-delete");
  assert((await cloud()).bindings.some((row: { name: string }) => row.name === "HOSTED_REGISTRAR_PRIVATE_KEY"));
  change("disarm", rotated);
  assert.deepEqual(JSON.parse(await readFile(file + ".states", "utf8")).map((row: { interrupted?: string }) => row.interrupted),
    ["broken", "emptied", undefined]);
  const closed = await cloud();
  assert.deepEqual(closed.log.slice(-3), ["upload with worthless value", "upload", "delete"]);
  assert.deepEqual(closed.bindings, original);
});
