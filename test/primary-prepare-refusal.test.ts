import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  decodeAbiParameters,
  erc6492SignatureValidatorByteCode,
  hashTypedData,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  policyDocument,
  type Enrollment,
  type HostedPolicy,
} from "../packages/community/hosted-enrollment.ts";
import {
  loadEnrollment,
  primaryMigration,
  type HostedSchemaContext,
} from "../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import {
  claimPreparedEnrollment,
  createHostedEnrollmentService,
} from "../services/hosted-community-enrollment.ts";
import { primaryConfiguration, primaryRuntime } from "../services/hosted-primary-runtime.ts";
import { comparePrimaryArm, type Binding } from "../harness/compare-primary-arm.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const schema = readFileSync(new URL("../packages/community/schema/hosted-enrollment.sql", import.meta.url), "utf8");
const T = 2_000_000_000;
const controller = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex);
const route = {
  origin: "https://community.example",
  endpoint: "https://verifier.invalid/check",
  binding: "HNS_FIXTURE",
  serviceId: "00000000-0000-4000-8000-000000000001",
};
const spki = Buffer.from("302a300506032b6570032100" + "11".repeat(32), "hex").toString("base64");
const primary = primaryConfiguration({ keyId: "fixture", routes: [route], spki });
const otherPrimary = primaryConfiguration({
  keyId: "fixture",
  routes: [{ ...route, origin: "https://other.example" }],
  spki,
});

function database(t: TestContext, packaged: boolean) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec("PRAGMA foreign_keys=ON");
  sql.exec(schema);
  let schemaContext: HostedSchemaContext | undefined;
  if (packaged) {
    sql.exec("CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB )");
    sql.exec('CREATE TABLE "__alchemy_migrations" ( id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT )');
    sql.exec(primaryMigration.sql);
    const migrations = [
      { name: "0001_hosted_enrollment.sql", hash: hashText(schema).slice(2) },
      { name: primaryMigration.name, hash: hashText(primaryMigration.sql).slice(2) },
    ];
    for (let i = 0; i < migrations.length; i++)
      sql.prepare("INSERT INTO __alchemy_migrations(id,hash,created_at,name,applied_at) VALUES(?,?,NULL,?,?)")
        .run(i + 1, migrations[i]!.hash, migrations[i]!.name, "2026-12-28 00:00:00");
    schemaContext = { schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations", migrations };
  }
  let now = T - 1;
  sql.function("unixepoch", () => now);
  function bind(stmt: ReturnType<DatabaseSync["prepare"]>, values: SQLInputValue[]) {
    return {
      all: async () => ({ results: stmt.all(...values) }),
      first: async () => stmt.get(...values) ?? null,
      run: () => ({ meta: { changes: Number(stmt.run(...values).changes) } }),
    };
  }
  const db = {
    prepare(query: string) {
      const stmt = sql.prepare(query);
      return { ...bind(stmt, []), bind: (...values: SQLInputValue[]) => bind(stmt, values) };
    },
    async batch(batch: { run(): unknown }[]) {
      sql.exec("BEGIN");
      try {
        const results = batch.map(item => item.run());
        sql.exec("COMMIT");
        return results;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  } as unknown as D1Database;
  function readback() {
    const row = sql.prepare(`SELECT budget_namespace,
      (SELECT count(*) FROM hosted_invites) + (SELECT count(*) FROM hosted_preparations) +
      (SELECT count(*) FROM hosted_enrollments) + (SELECT count(*) FROM hosted_operations) +
      (SELECT count(*) FROM spending_budgets) + (SELECT count(*) FROM spending_reservations) +
      ${packaged ? "(SELECT count(*) FROM hosted_primary) + " : ""}(SELECT count(*) FROM transaction_guards) AS entries FROM hosted_schema`)
      .get() as { budget_namespace: string | null; entries: number } | undefined;
    assert(row !== undefined);
    return { budget_namespace: row.budget_namespace, entries: Number(row.entries) };
  }
  const count = (table: string) => Number(sql.prepare("SELECT count(*) AS n FROM " + table).get()!.n);
  return { sql, db, schemaContext, readback, count, now: () => now, at: (seconds: number) => { now = seconds; } };
}

async function setup(t: TestContext, packaged: boolean) {
  const store = database(t, packaged);
  const { config, profile, records } = await web2DirectoryFixture(
    1, "", undefined, { chainId: 31337, controller: controller.address.toLowerCase() as Address },
  );
  const { communityId, installationId, communityKey: _communityKey, ...deployment } = profile;
  const policy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: "https://hosted.example",
    deployment, registrar: a("7"), funder: a("8"), registrarRevision: "1", noticeSha256: h("1"),
    inviteMaxSeconds: 3600, challengeSeconds: 1800, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 10,
    maxBroadcastAttempts: 1, registrationGas: "100", topupGas: "100", maxFeePerGas: "2",
    maxPriorityFeePerGas: "1", extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1000",
    communityCeiling: "500", recipientCeiling: "250", controllerInitialWei: "0", publisherInitialWei: "0",
  };
  let pinReads = 0, pinFault: "none" | "corrupt" = "none", onPinRead: (() => void) | undefined;
  let signedTyped: ReturnType<typeof enrollmentTypedData> | undefined;
  const client = {
    getChainId: async () => 31337,
    getCode: async () => directoryV3Runtime,
    getBlock: async () => ({ number: 60n, hash: h("a"), timestamp: BigInt(store.now()) }),
    async call({ data }: { data?: Hex }) {
      assert(typeof data === "string" && data.startsWith(erc6492SignatureValidatorByteCode));
      const [signer, digest, sig] = decodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }, { type: "bytes" }],
        (`0x${data.slice(erc6492SignatureValidatorByteCode.length)}`) as Hex,
      );
      assert(signedTyped);
      if (digest !== hashTypedData(signedTyped)) return { data: "0x00" as Hex };
      const recovered = await recoverTypedDataAddress({ ...signedTyped, signature: sig });
      return { data: (recovered.toLowerCase() === signer.toLowerCase() ? "0x01" : "0x00") as Hex };
    },
  } as unknown as PublicClient;
  const closedRegistrar = {
    address: policy.registrar,
    async assertCanSign(): Promise<number> { throw new CommunityError("hosted_effect_key_unavailable", 503); },
    async signTransaction(): Promise<Hex> { throw Error("unexpected signature"); },
  };
  const baseRuntime: HostedRuntime = {
    schemaContext: store.schemaContext,
    db: store.db,
    policy,
    client,
    now: store.now,
    registrar: closedRegistrar,
    funder: { address: policy.funder, async signTransaction(): Promise<Hex> { throw Error("unexpected fund"); } },
    async readConfiguration(uri: string) {
      pinReads++;
      onPinRead?.();
      assert.equal(uri, records[0]!.pin.uri);
      return new Response(pinFault === "corrupt" ? "{}" : canonical(records[0]!.c), { status: 200 });
    },
  };
  const ordinaryBody = {
    profile: web2ProfileDocument(profile),
    config,
    uri: records[0]!.pin.uri,
    noticeSha256: policy.noticeSha256,
  };
  const primaryBody = { ...ordinaryBody, hostnameMode: "hns-primary" as const };
  async function post(
    runtime: HostedRuntime,
    path: string,
    payload: unknown,
    init: { origin?: string; method?: string; headers?: Record<string, string>; raw?: string } = {},
  ) {
    const res = await createHostedEnrollmentService(runtime)(new Request(
      (init.origin ?? policy.serviceOrigin) + path,
      {
        method: init.method ?? "POST",
        headers: init.headers ?? { "content-type": "application/json" },
        body: (init.method ?? "POST") === "GET" ? undefined : (init.raw ?? JSON.stringify(payload)),
      },
    ));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  async function sign(e: Enrollment) {
    signedTyped = enrollmentTypedData(e);
    return controller.signTypedData(signedTyped);
  }
  return {
    ...store, policy, profile, config, records, communityId, installationId,
    closedRegistrar, baseRuntime, ordinaryBody, primaryBody, post, sign,
    pinReads: () => pinReads,
    setPinFault: (mode: "none" | "corrupt") => { pinFault = mode; },
    setOnPinRead: (fn?: () => void) => { onPinRead = fn; },
  };
}

test("unsupported hns-primary prepare leaves a fresh budget namespace untouched and keeps error precedence", async t => {
  const stock = await setup(t, false);
  assert.deepEqual(stock.readback(), { budget_namespace: null, entries: 0 });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody), {
    status: 503, body: { error: "hns_verifier_unavailable" },
  });
  assert.equal(stock.pinReads(), 0);
  assert.deepEqual(stock.readback(), { budget_namespace: null, entries: 0 });

  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody, { origin: "https://wrong.example" }),
    { status: 403, body: { error: "wrong_host" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", undefined, { method: "GET" }),
    { status: 405, body: { error: "post_required" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody,
    { headers: { "content-type": "application/json", cookie: "a=1" } }),
    { status: 403, body: { error: "cookie_authority_not_supported" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody, { headers: { "content-type": "text/plain" } }),
    { status: 415, body: { error: "json_required" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", { ...stock.ordinaryBody, hostnameMode: "other" }),
    { status: 400, body: { error: "invalid_fields" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", { ...stock.primaryBody, noticeSha256: h("2") }),
    { status: 403, body: { error: "pilot_notice_required" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", {
    ...stock.primaryBody, profile: { ...stock.primaryBody.profile, sourceCommit: "f".repeat(40) },
  }), { status: 400, body: { error: "unaccepted_hosted_deployment" } });
  stock.setPinFault("corrupt");
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.ordinaryBody),
    { status: 503, body: { error: "configuration_pin_unavailable" } });
  stock.setPinFault("none");
  assert.deepEqual(stock.readback(), { budget_namespace: null, entries: 0 });

  stock.sql.exec("CREATE TABLE foreign_extra(id INTEGER PRIMARY KEY)");
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody),
    { status: 503, body: { error: "hosted_schema_mismatch" } });
  stock.sql.exec("DROP TABLE foreign_extra");
  assert.deepEqual(stock.readback(), { budget_namespace: null, entries: 0 });

  stock.sql.prepare("UPDATE hosted_schema SET budget_namespace=? WHERE version=1").run("other-pilot");
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", stock.primaryBody),
    { status: 503, body: { error: "hosted_budget_namespace_changed" } });
  assert.deepEqual(await stock.post(stock.baseRuntime, "/prepare", undefined, { raw: "{" }),
    { status: 503, body: { error: "hosted_budget_namespace_changed" } });
  assert.deepEqual(stock.readback(), { budget_namespace: "other-pilot", entries: 0 });

  const unlisted = await setup(t, true);
  const wrongRouteRuntime: HostedRuntime = { ...unlisted.baseRuntime, primary: primaryRuntime(otherPrimary, {}).primary };
  assert.deepEqual(await unlisted.post(wrongRouteRuntime, "/prepare", unlisted.primaryBody), {
    status: 503, body: { error: "hns_verifier_unavailable" },
  });
  assert.equal(unlisted.pinReads(), 0);
  assert.deepEqual(unlisted.readback(), { budget_namespace: null, entries: 0 });
});

test("ordinary prepare initializes the budget namespace atomically and rolls back on concurrent namespace change", async t => {
  const f = await setup(t, false);
  assert.deepEqual(await f.post(f.baseRuntime, "/prepare", f.primaryBody), {
    status: 503, body: { error: "hns_verifier_unavailable" },
  });
  assert.deepEqual(f.readback(), { budget_namespace: null, entries: 0 });

  const prepared = await f.post(f.baseRuntime, "/prepare", f.ordinaryBody);
  assert.equal(prepared.status, 200);
  assert.equal(f.readback().budget_namespace, f.policy.pilotId);
  assert.equal(f.count("hosted_preparations"), 1);
  assert.equal(f.count("transaction_guards"), 0);
  const repeat = await f.post(f.baseRuntime, "/prepare", f.ordinaryBody);
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.enrollmentId, prepared.body.enrollmentId);

  const e = await loadEnrollment(f.db, prepared.body.enrollmentId as Hex);
  const sig = await f.sign(e);
  const status = await f.post(f.baseRuntime, "/status", { enrollmentId: e.id, controllerSignature: sig });
  assert.equal(status.status, 200);
  assert.equal(status.body.enrollmentId, e.id);
  assert.equal(await claimPreparedEnrollment(f.baseRuntime, e, false), false);
  assert.equal(f.count("hosted_enrollments"), 1);

  const raced = await setup(t, false);
  raced.setOnPinRead(() => {
    raced.sql.prepare("UPDATE hosted_schema SET budget_namespace=? WHERE version=1").run("other-pilot");
  });
  assert.deepEqual(await raced.post(raced.baseRuntime, "/prepare", raced.ordinaryBody), {
    status: 503, body: { error: "hosted_budget_namespace_changed" },
  });
  assert.deepEqual(raced.readback(), { budget_namespace: "other-pilot", entries: 0 });
});

test("authorized primary prepare works while closed, keeps fresh claims refused, and preserves open claim and closed readback", async t => {
  const f = await setup(t, true);
  const routeOnly = primaryRuntime(primary, {}).primary;
  const closedRouteRuntime: HostedRuntime = { ...f.baseRuntime, primary: routeOnly };

  const prepared = await f.post(closedRouteRuntime, "/prepare", f.primaryBody);
  assert.equal(prepared.status, 200);
  assert.equal(f.readback().budget_namespace, f.policy.pilotId);
  assert.equal(f.count("hosted_preparations"), 1);
  assert.equal(f.count("hosted_enrollments"), 0);

  const e = await loadEnrollment(f.db, prepared.body.enrollmentId as Hex);
  const sig = await f.sign(e);
  assert.deepEqual(await f.post(closedRouteRuntime, "/readiness", { enrollmentId: e.id }), {
    status: 200,
    body: { schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: e.id, registration: "closed" },
  });
  assert.deepEqual(await f.post(closedRouteRuntime, "/redeem", {
    enrollmentId: e.id, controllerSignature: sig, hostnameMode: "hns-primary",
  }), { status: 503, body: { error: "hns_verifier_unavailable" } });

  const openRegistrar = { ...f.closedRegistrar, async assertCanSign() { return T; } };
  assert.deepEqual(await f.post({ ...closedRouteRuntime, registrar: openRegistrar }, "/redeem", {
    enrollmentId: e.id, controllerSignature: sig, hostnameMode: "hns-primary",
  }), { status: 503, body: { error: "hns_verifier_unavailable" } });

  const installation = {
    origin: route.origin, communityId: f.communityId, installationId: f.installationId, enrollmentId: e.id,
    previousSequence: 0, routeHash: hashJson(route), ipv4: "192.0.2.1", ipv6: null,
    spkiSha256: "a".repeat(64), hostFingerprint: "b".repeat(64),
  };
  const withInstallation = primaryRuntime(primaryConfiguration({ ...primary, installations: [installation] }), {}).primary;
  assert.deepEqual(await f.post({ ...f.baseRuntime, primary: withInstallation }, "/redeem", {
    enrollmentId: e.id, controllerSignature: sig, hostnameMode: "hns-primary",
  }), { status: 503, body: { error: "hosted_effect_key_unavailable" } });

  const configuration = canonical({
    primary, schema: "pirate.hosted-community-runtime/1", rpcUrl: "https://rpc.invalid/",
    configurationGateway: "https://gateway.invalid/", policy: policyDocument(f.policy), schemaContext: f.schemaContext,
  });
  const before: Binding[] = [
    { name: "DB", type: "d1", value: "fixture" },
    { name: "HOSTED_COMMUNITY_PROFILE", type: "plain_text", value: "hosted-enrollment" },
    { name: "HOSTED_COMMUNITY_CONFIGURATION_JSON", type: "plain_text", value: configuration },
    { name: "HOSTED_COMMUNITY_CONFIGURATION_SHA256", type: "plain_text", value: hashText(configuration) },
    { name: "HOSTED_PRIMARY_KEYS", type: "reference", value: "fixture-approval" },
    { name: route.binding, type: "vpc_service", value: route.serviceId },
  ];
  const review = {
    installation, preparation: hashJson(enrollmentDocument(e)), before, registrarReference: "fixture-registrar", until: T,
  };
  const retained: Binding[] = [...before, { name: "HOSTED_PRIMARY_INSTALLATION", type: "plain_text", value: canonical(installation) }];
  const armed: Binding[] = [
    ...retained,
    { name: "HOSTED_REGISTRAR_PRIVATE_KEY", type: "reference", value: "fixture-registrar" },
    { name: "HOSTED_REGISTRAR_UNTIL", type: "plain_text", value: String(T) },
  ];
  const openPrimary = comparePrimaryArm(hashJson(review), review, {
    before, planned: armed, stored: armed, settings: armed, serving: armed, retained,
  }, e, T - 1);
  const openRuntime: HostedRuntime = {
    ...f.baseRuntime,
    primary: openPrimary,
    registrar: openRegistrar,
  };
  assert.deepEqual(await f.post({
    ...openRuntime,
    primary: { ...openPrimary, reviewedOpening: { until: T, preparation: h("9") } },
  }, "/redeem", {
    enrollmentId: e.id, controllerSignature: sig, hostnameMode: "hns-primary",
  }), { status: 503, body: { error: "hosted_effect_binding_changed" } });
  assert.equal(f.count("hosted_enrollments"), 0);

  assert.deepEqual(await f.post(openRuntime, "/readiness", { enrollmentId: e.id }), {
    status: 200,
    body: { schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: e.id, registration: "open" },
  });
  assert.equal(await claimPreparedEnrollment(openRuntime, e, true), true);
  assert.equal(f.count("hosted_enrollments"), 1);
  assert.equal(f.count("transaction_guards"), 0);

  f.at(T);
  let closedChecks = 0;
  const countedClosed: HostedRuntime = {
    ...closedRouteRuntime,
    registrar: {
      ...f.closedRegistrar,
      async assertCanSign(): Promise<number> {
        closedChecks++;
        throw new CommunityError("hosted_effect_key_unavailable", 503);
      },
    },
  };
  const status = await f.post(countedClosed, "/status", { enrollmentId: e.id, controllerSignature: sig });
  assert.equal(status.status, 200);
  assert.equal(status.body.enrollmentId, e.id);
  assert.equal(status.body.communityId, f.communityId);
  assert.equal(status.body.installationId, f.installationId);
  assert.equal(status.body.configurationUri, f.records[0]!.pin.uri);
  assert.deepEqual(status.body.operations, []);
  assert.equal(await claimPreparedEnrollment(countedClosed, e, true), true);
  assert.equal(closedChecks, 0);
  assert.equal(f.count("hosted_enrollments"), 1);
  assert.deepEqual(await f.post(closedRouteRuntime, "/readiness", { enrollmentId: e.id }), {
    status: 200,
    body: { schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: e.id, registration: "closed" },
  });
});
