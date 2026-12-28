import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import type { Enrollment, HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import {
  assertHostedSchema, getOperation, primaryMigration, reserveOperation, settleOperation, type HostedSchemaContext,
} from "../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import { registrationApproval } from "../services/hosted-primary-approval.ts";

// A stale reader must refuse without repair. A compatible reader must distinguish
// an old lost reply from the current answer without reopening issuance.
test("registrar fallback keeps populated approval history and the earlier registration hold", async t => {
  const sqlite = openSqliteD1(":memory:");
  t.after(() => sqlite.close());
  const db = sqlite as unknown as D1Database;
  const sql = readFileSync("packages/community/schema/hosted-enrollment.sql", "utf8");
  const base = { name: "0001_hosted_enrollment.sql", hash: hashText(sql).slice(2) };
  const added = { name: primaryMigration.name, hash: hashText(primaryMigration.sql).slice(2) };
  const old: HostedSchemaContext = { schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations", migrations: [base] };
  const upgraded = { ...old, migrations: [base, added] };
  await sqlite.exec(sql);
  await sqlite.exec('CREATE TABLE "__alchemy_migrations" ( id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT )');
  await sqlite.exec("CREATE TABLE _cf_KV ( key TEXT PRIMARY KEY, value BLOB ) WITHOUT ROWID");
  const stamp = (id: number, entry: typeof base) => db.prepare(
    "INSERT INTO __alchemy_migrations VALUES (?, ?, NULL, ?, '2020-01-01 00:00:00')").bind(id, entry.hash, entry.name).run();
  await stamp(1, base);
  await assertHostedSchema(db, old);

  const policy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: "https://registrar.invalid",
    deployment: { schema: "pirate.web2-directory/3", chainId: 31337, directory: `0x${"1".repeat(40)}`,
      directoryCodeHash: hashText("runtime"), directoryAbiSha256: hashText("abi"), sourceCommit: "0".repeat(40), deploymentBlock: 1n },
    registrar: `0x${"2".repeat(40)}`, funder: `0x${"3".repeat(40)}`, registrarRevision: "1", noticeSha256: hashText("notice"),
    inviteMaxSeconds: 60, challengeSeconds: 30, maxSafeBlockAgeSeconds: 60, broadcastRetrySeconds: 10, maxBroadcastAttempts: 1,
    registrationGas: "1", topupGas: "1", maxFeePerGas: "1", maxPriorityFeePerGas: "0", extraFeeCeiling: "0", extraFeeField: "none",
    globalCeiling: "10", communityCeiling: "10", recipientCeiling: "10", controllerInitialWei: "0", publisherInitialWei: "0",
  };
  let effects = 0;
  const forbidden = (): never => { effects++; throw Error("unexpected external effect"); };
  const runtime: HostedRuntime = {
    db, policy, schemaContext: old, now: () => 100, readConfiguration: forbidden, readInstallation: forbidden,
    client: new Proxy({} as HostedRuntime["client"], { get: forbidden }),
    registrar: { address: policy.registrar, signTransaction: forbidden }, funder: { address: policy.funder, signTransaction: forbidden },
  };
  const post = async (reader: HostedRuntime, path: string, body: object) => {
    const response = await createHostedEnrollmentService(reader)(new Request(policy.serviceOrigin + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  // A missing enrollment reaches authentication only after the schema check.
  const unknown = { enrollmentId: hashText("missing"), controllerSignature: "0x00" };
  const denied = { status: 403, body: { error: "enrollment_authentication_failed" } };
  assert.deepEqual(await post(runtime, "/status", unknown), denied);

  // Opaque in-memory markers only. These partial fixtures never enter authorization.
  async function site(label: string) {
    const id = hashText(label), communityId = hashText(label + "-community"), installationId = hashText(label + "-installation");
    await db.prepare("INSERT INTO hosted_preparations(id,request_hash,body,policy) VALUES(?,?,?,?)")
      .bind(id, hashText(label + "-prepare"), "{}", "{}").run();
    await db.prepare("INSERT INTO hosted_enrollments(id,community_id,installation_id) VALUES(?,?,?)")
      .bind(id, communityId, installationId).run();
    return { id, inviteId: null, allowanceId: null, expiresAt: 50,
      plan: { profile: { chainId: 31337, communityId, installationId } } } as Enrollment;
  }
  const earlier = await site("ordinary");
  await db.prepare(`INSERT INTO hosted_operations(id,enrollment_id,kind,sender,chain_id,nonce,payload,request_hash,
    reservation,tx_hash,state,attempts,last_dispatch) VALUES('pending',?,'registration',?,31337,7,'{}',?,'4',?,'dispatched',1,20)`)
    .bind(earlier.id, policy.registrar, hashText("request"), hashText("sent")).run();
  const pending = await getOperation(db, "pending");
  assert(pending);
  await reserveOperation(db, policy, earlier, pending, "", 10);
  const rows = async (query: string) => (await db.prepare(query).all()).results;
  const sites = () => Promise.all(["hosted_schema", "hosted_preparations", "hosted_enrollments"]
    .map(table => rows("SELECT * FROM " + table + " ORDER BY rowid")));
  const original = () => Promise.all([sites(), rows("SELECT * FROM hosted_operations ORDER BY id"),
    rows("SELECT * FROM spending_reservations ORDER BY rowid"), rows("SELECT * FROM spending_budgets ORDER BY rowid")]);
  assert.deepEqual(await rows("SELECT reserved,spent FROM spending_budgets"), [{ reserved: "4", spent: "0" }]);
  const before = await original();
  await sqlite.exec(primaryMigration.sql);
  await stamp(2, added);
  await assertHostedSchema(db, upgraded);
  assert.deepEqual(await original(), before);

  const primary = await site("listed");
  const { installationId, communityId } = primary.plan.profile;
  const request = (previous: number) => ({ schema: "pirate.hns-primary-recheck/1", controllerSignature: "0x00",
    message: { origin: "https://community.invalid", communityId, installationId, enrollmentId: primary.id,
      hostFingerprint: hashText("host"), previousSequence: String(previous), nonce: hashText(String(previous)), validUntil: "80" } });
  const save = (sequence: number, input: object, record: object) => db.prepare(
    "INSERT INTO hosted_primary(installation_id,enrollment_id,sequence,request_hash,record) VALUES(?,?,?,?,?)")
    .bind(installationId, primary.id, sequence, hashJson(input), canonical(record)).run();
  await save(0, { commitment: true }, { marker: "commitment" });
  await save(1, { firstApproval: primary.id }, { marker: "first" });
  const replacement = { marker: "replacement" }, latest = { marker: "latest" };
  await save(2, request(1), replacement);
  await save(3, request(2), latest);
  const history = async () => Promise.all([rows("SELECT * FROM __alchemy_migrations ORDER BY id"),
    rows("SELECT * FROM hosted_primary ORDER BY sequence"), rows("SELECT name,type,sql FROM sqlite_master ORDER BY name")]);
  const saved = await history(), populated = await original();
  assert.deepEqual(await post(runtime, "/status", unknown), { status: 503, body: { error: "hosted_schema_mismatch" } });
  assert.deepEqual(await history(), saved);
  assert.deepEqual(await original(), populated);

  const fallback: HostedRuntime = { ...runtime, schemaContext: upgraded,
    primary: { listed: forbidden, installation: forbidden, practice: forbidden, sign: forbidden } };
  assert.deepEqual(await post(fallback, "/status", unknown), denied);
  // A different base digest must block even an otherwise exact saved reply.
  const mismatch = { ...old, migrations: [{ ...base, hash: hashText("other").slice(2) }, added] };
  assert.deepEqual(await post({ ...fallback, schemaContext: mismatch }, "/primary-recheck", request(1)),
    { status: 503, body: { error: "hns_primary_check_unavailable" } });
  const replay = async (previous: number, primaryApproval: object) => {
    assert.deepEqual(await post(fallback, "/primary-recheck", request(previous)), { status: 200,
      body: { schema: "pirate.hns-primary-recheck-result/1", enrollmentId: primary.id, primaryApproval } });
  };
  await replay(1, replacement);
  await replay(2, latest);
  const changed = request(1);
  changed.message.nonce = hashText("different");
  assert.deepEqual(await post(fallback, "/primary-recheck", changed),
    { status: 409, body: { error: "hns_primary_recheck_expired" } });
  const current = () => registrationApproval(fallback, primary, { state: "consumed", transactionHash: null }, undefined, forbidden);
  assert.deepEqual(await current(), latest);
  assert.deepEqual(await original(), populated);
  assert.deepEqual(await history(), saved);

  // A late local settlement and its retry must debit the original hold once.
  for (let i = 0; i < 2; i++) {
    await settleOperation(db, policy, earlier, pending, "", 1n, "consumed", { marker: "late" });
    assert.deepEqual(await getOperation(db, pending.id), { ...pending, state: "consumed", receipt: '{"marker":"late"}' });
    assert.deepEqual(await rows("SELECT reserved,spent FROM spending_budgets"), [{ reserved: "0", spent: "4" }]);
    assert.deepEqual(await rows("SELECT reservation_id,status,actual FROM spending_reservations"),
      [{ reservation_id: pending.id, status: "settled", actual: "4" }]);
  }
  await replay(1, replacement);
  assert.deepEqual(await current(), latest);
  assert.deepEqual(await history(), saved);
  assert.deepEqual(await sites(), populated[0]);
  assert.equal(effects, 0);
});
