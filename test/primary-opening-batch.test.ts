import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument, policyDocument, policyHash, type Enrollment, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { primaryMigration, redeemEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import type { HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { claimPreparedEnrollment } from "../services/hosted-community-enrollment.ts";
import { primaryConfiguration, primaryRuntime } from "../services/hosted-primary-runtime.ts";
import { comparePrimaryArm, type Binding } from "../harness/compare-primary-arm.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const schema = readFileSync(new URL("../packages/community/schema/hosted-enrollment.sql", import.meta.url), "utf8");
const T = 2_000_000_000;
const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
  binding: "HNS_FIXTURE", serviceId: "00000000-0000-4000-8000-000000000001" };
const primary = primaryConfiguration({ keyId: "fixture", routes: [route],
  spki: Buffer.from("302a300506032b6570032100" + "11".repeat(32), "hex").toString("base64") });

// Only adapt D1's statement and transaction interface. SQLite executes the real
// guards, foreign keys, unique indexes and insert on the unchanged schema.
function database(t: TestContext) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec("PRAGMA foreign_keys=ON");
  sql.exec(schema);
  sql.exec(primaryMigration.sql);
  let now = T - 1, inserts = 0;
  sql.function("unixepoch", () => now);
  sql.function("advance", () => { inserts++; return ++now; });
  const db = {
    prepare(query: string) {
      const stmt = sql.prepare(query);
      return { bind(...values: SQLInputValue[]) {
        return { first: async () => stmt.get(...values) ?? null, run: () => stmt.run(...values) };
      } };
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
  return { sql, db, inserts: () => inserts, at: (seconds: number) => { now = seconds; } };
}

async function history(t: TestContext, expiresAt = T + 900) {
  const { sql, db, at, inserts } = database(t);
  const { config, profile, records } = await web2DirectoryFixture();
  const { communityId, installationId, communityKey, ...deployment } = profile;
  const policy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: "https://hosted.example",
    deployment, registrar: a("7"), funder: a("8"), registrarRevision: "1", noticeSha256: h("1"),
    inviteMaxSeconds: 3600, challengeSeconds: 1800, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 10,
    maxBroadcastAttempts: 1, registrationGas: "100", topupGas: "100", maxFeePerGas: "2",
    maxPriorityFeePerGas: "1", extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1000",
    communityCeiling: "500", recipientCeiling: "250", controllerInitialWei: "0", publisherInitialWei: "0",
  };
  const plan = prepareWeb2Registration(profile, config, records[0]!.pin.uri, policy.registrar, 1n);
  const e: Enrollment = { schema: "pirate.hosted-enrollment/1", id: hashText("hosted-enrollment:" + plan.commitment),
    inviteId: null, allowanceId: null, expiresAt, policyHash: policyHash(policy), noticeSha256: policy.noticeSha256, plan };
  const digest = hashJson({ plan: plan.commitment, policy: e.policyHash, notice: e.noticeSha256, hostnameMode: "hns-primary" });
  sql.prepare("INSERT INTO hosted_preparations VALUES(?,NULL,?,?,?)")
    .run(e.id, digest, canonical(enrollmentDocument(e)), canonical(policyDocument(policy)));
  const installation = { origin: route.origin, communityId, installationId, enrollmentId: e.id, previousSequence: 0,
    routeHash: hashJson(route), ipv4: "192.0.2.1", ipv6: null, spkiSha256: "a".repeat(64), hostFingerprint: "b".repeat(64) };
  const configuration = canonical({ primary, schema: "pirate.hosted-community-runtime/1",
    rpcUrl: "https://rpc.invalid/", configurationGateway: "https://gateway.invalid/", policy: policyDocument(policy),
    schemaContext: { schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations", migrations: [
      { name: "0001_hosted_enrollment.sql", hash: hashText(schema).slice(2) },
      { name: primaryMigration.name, hash: hashText(primaryMigration.sql).slice(2) },
    ] } });
  const before: Binding[] = [
    { name: "DB", type: "d1", value: "fixture" },
    { name: "HOSTED_COMMUNITY_PROFILE", type: "plain_text", value: "hosted-enrollment" },
    { name: "HOSTED_COMMUNITY_CONFIGURATION_JSON", type: "plain_text", value: configuration },
    { name: "HOSTED_COMMUNITY_CONFIGURATION_SHA256", type: "plain_text", value: hashText(configuration) },
    { name: "HOSTED_PRIMARY_KEYS", type: "reference", value: "fixture-approval" },
    { name: route.binding, type: "vpc_service", value: route.serviceId },
  ];
  const review = { installation, preparation: hashJson(enrollmentDocument(e)), before,
    registrarReference: "fixture-registrar", until: T };
  const pin = hashJson(review);
  const retained: Binding[] = [...before,
    { name: "HOSTED_PRIMARY_INSTALLATION", type: "plain_text", value: canonical(installation) }];
  const armed: Binding[] = [...retained,
    { name: "HOSTED_REGISTRAR_PRIVATE_KEY", type: "reference", value: "fixture-registrar" },
    { name: "HOSTED_REGISTRAR_UNTIL", type: "plain_text", value: String(T) }];
  const observations = { before, planned: armed, stored: armed, settings: armed, serving: armed, retained };
  const compare = (input = observations, approved = review, prepared = e) =>
    comparePrimaryArm(pin, approved, input, prepared, T - 1);
  const r = { db, policy, now: () => T - 1, primary: compare(),
    registrar: { address: policy.registrar, async assertCanSign() { return T; },
      async signTransaction() { throw Error("unexpected signature"); } } } as unknown as HostedRuntime;
  const claim = (runtime = r, explicit = false) => claimPreparedEnrollment(runtime, e, explicit);
  function counts(n: number) {
    const count = (where: string, ...values: string[]) =>
      sql.prepare("SELECT count(*) AS n FROM " + where).get(...values)!.n;
    assert.equal(count("hosted_enrollments WHERE community_id=?", communityId), n);
    assert.equal(count("hosted_enrollments WHERE installation_id=?", installationId), n);
    assert.equal(count("hosted_enrollments"), n);
    for (const table of ["transaction_guards", "hosted_primary", "hosted_operations", "spending_reservations"])
      assert.equal(count(table), 0);
  }
  return { e, r, db, sql, at, inserts, digest, review, compare, observations, claim, counts };
}

test("the offline comparison retains only the pinned installation after removal", async t => {
  const { compare, observations, review, e } = await history(t);
  assert.deepEqual(compare().installation(route.origin), review.installation);
  for (const stage of ["planned", "stored", "settings", "serving", "retained"] as const) {
    const rows = observations[stage];
    const changed = (name: string, value: string) => rows.map(row => row.name === name ? { ...row, value } : row);
    for (const next of [rows.filter(row => row.name !== "HOSTED_PRIMARY_INSTALLATION"), [...rows, rows[0]!],
      changed("HOSTED_PRIMARY_INSTALLATION", canonical({ ...review.installation, ipv4: "192.0.2.2" })),
      changed("HOSTED_COMMUNITY_CONFIGURATION_JSON", "{}"), changed("HOSTED_PRIMARY_KEYS", "other"),
      changed(route.binding, "other"), changed("DB", "other")])
      assert.throws(() => compare({ ...observations, [stage]: next }));
  }
  assert.throws(() => compare({ ...observations, before: observations.retained }));
  assert.throws(() => compare({ ...observations, retained: observations.serving }));
  assert.throws(() => compare(observations, { ...review, installation: { ...review.installation, previousSequence: 1 } }));
  assert.throws(() => compare(observations, review, { ...e, expiresAt: e.expiresAt + 1 }));
  assert.throws(() => compare(observations, { ...review, until: T + 1 }));
});

test("installation precedes mandatory registrar check, including omitted mode and closed retry", async t => {
  const { r, claim, counts, review, sql, at } = await history(t);
  let checks = 0;
  const closed = { ...r.registrar, async assertCanSign(): Promise<number> { checks++; throw Error("closed"); } };
  for (const installations of [[], [{ ...review.installation, enrollmentId: h("9") }]]) {
    const missing = primaryRuntime(primaryConfiguration({ ...primary, installations }), {}).primary;
    await assert.rejects(claim({ ...r, primary: missing, registrar: closed }), /hns_verifier_unavailable/);
  }
  assert.equal(checks, 0);
  for (const explicit of [true, false]) {
    await assert.rejects(claim({ ...r, registrar: closed }, explicit), /closed/);
    for (const registrar of [undefined, { ...r.registrar, assertCanSign: undefined },
      { ...r.registrar, address: a("9") }])
      await assert.rejects(claim({ ...r, registrar } as HostedRuntime, explicit), /hosted_effect_key_unavailable/);
    for (const until of [T - 1, T + 0.5, NaN, Infinity, 1e13, null, String(T), undefined, [String(T)]])
      await assert.rejects(claim({ ...r, registrar: { ...r.registrar, assertCanSign: async () => until } } as unknown as HostedRuntime, explicit), /hosted_effect_key_unavailable/);
  }
  assert.equal(checks, 2);
  await assert.rejects(claim({ ...r, registrar: { ...r.registrar, assertCanSign: async () => T + 1 } }),
    /hosted_effect_binding_changed/);
  await assert.rejects(claim({ ...r, primary: { ...r.primary!, reviewedOpening: { until: T, preparation: h("9") } } }),
    /hosted_effect_binding_changed/);
  counts(0);
  await Promise.all([claim(), claim(r, true)]);
  counts(1);
  at(T);
  const routeOnly = primaryRuntime(primary, {}).primary;
  const retry = () => claim({ ...r, primary: routeOnly, registrar: closed, now: () => T });
  await retry();
  sql.prepare("UPDATE hosted_enrollments SET installation_id=?").run(h("9"));
  await assert.rejects(retry(), /CHECK constraint/);
  sql.prepare("UPDATE hosted_enrollments SET installation_id=?").run(review.installation.installationId);
  assert.equal(checks, 2);
  counts(1);
});

for (const deadline of ["opening", "preparation"]) {
  for (const when of ["queued", "during insert"]) {
    test(deadline + " reaches equality " + when + " and rolls back both IDs", async t => {
      const { r, at, sql, e, counts, digest, db, inserts } = await history(t, deadline === "opening" ? T + 900 : T);
      const until = deadline === "opening" ? T : T + 900;
      if (when === "queued") at(T);
      sql.exec("CREATE TEMP TRIGGER tick BEFORE INSERT ON hosted_enrollments BEGIN SELECT advance(); END");
      await assert.rejects(redeemEnrollment(db, e, r.now(), { kind: "primary", until, requestHash: digest }), /CHECK constraint/);
      counts(0);
      assert.equal(inserts(), when === "queued" ? 0 : 1);
      sql.exec("DROP TRIGGER tick");
      at(T - 1);
      await redeemEnrollment(db, e, r.now(), { kind: "primary", until, requestHash: digest });
      counts(1);
    });
  }
}

test("changing the stored choice during the registrar check leaves both IDs free", async t => {
  const { r, e, sql, claim, counts } = await history(t);
  const changed = canonical(enrollmentDocument({ ...e, expiresAt: e.expiresAt + 1 }));
  const registrar = { ...r.registrar, async assertCanSign() {
    sql.prepare("UPDATE hosted_preparations SET body=? WHERE id=?").run(changed, e.id);
    return T;
  } };
  await assert.rejects(claim({ ...r, registrar }), /CHECK constraint/);
  counts(0);
});

test("a stale approval and untyped deadline cannot fall back to ordinary redemption", async t => {
  const { r, at, e, db, digest, counts, claim } = await history(t);
  for (const until of [String(T), null, undefined, { valueOf: () => T }])
    await assert.rejects(redeemEnrollment(db, e, r.now(),
      { kind: "primary", until: until as number, requestHash: digest }), /hosted_effect_key_unavailable/);
  at(T);
  await assert.rejects(claim(), /CHECK constraint/);
  counts(0);
});

test("closing after the check cannot recall an already issued deadline", async t => {
  const { r, claim, counts } = await history(t);
  let available = true;
  const prior = { ...r, registrar: { ...r.registrar, async assertCanSign() {
    if (!available) throw Error("closed");
    available = false; // Later callers see closure before this request reaches the batch.
    return T;
  } } };
  await claim(prior);
  assert.equal(available, false);
  counts(1);
});

test("a revoked invitation still fails inside the primary transaction", async t => {
  const { r, db, e, sql, counts } = await history(t);
  const invited = { ...e, id: hashText("hosted-enrollment:" + h("7")), inviteId: h("7"), allowanceId: h("8") };
  const requestHash = hashJson({ plan: e.plan.commitment, policy: e.policyHash, notice: e.noticeSha256,
    hostnameMode: "hns-primary" });
  sql.prepare("INSERT INTO hosted_invites VALUES(?,?,?,?,?,1)")
    .run(invited.inviteId, h("6"), invited.allowanceId, e.policyHash, e.expiresAt);
  sql.prepare("INSERT INTO hosted_preparations VALUES(?,?,?,?,?)")
    .run(invited.id, invited.inviteId, requestHash, canonical(enrollmentDocument(invited)), canonical(policyDocument(r.policy)));
  const attempt = () => redeemEnrollment(db, invited, r.now(), { kind: "primary", until: T, requestHash });
  await assert.rejects(attempt(), /CHECK constraint/);
  counts(0);
  sql.exec("UPDATE hosted_invites SET revoked=0");
  await attempt();
  counts(1);
});
