import assert from "node:assert/strict";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { keccak256, stringToHex, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  openClaimsSqliteD1, startPirateNameClaimServer, type StartClaimServerOptions, type PirateClaimServerTldConfig, type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { sqliteHighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import { sqliteWritePlans } from "../packages/community-names/operator-write-store.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { ensureClaimsDbScopeBound, openReadOnlyClaimsDb, readPauseOnlyTlds } from "../packages/community-names/tld-store.ts";

const gas = (id: string) => ({
  gasLimit: 800_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
  budgetBucket: keccak256(stringToHex(id)), budgetLimitWei: 16_000_000_000_000_000n,
});

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "names-hold-"));
  const sqlitePath = join(dir, "claims.sqlite");
  const stack = await startLocalV4Stack();
  let server: RunningClaimServer | undefined;
  async function stop() {
    await server?.close();
    server = undefined;
  }
  t.after(async () => {
    await stop();
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const communityId = keccak256(stringToHex("hold-community"));
  async function admit(tld: string) {
    const { scopeAuth: authorization } = await stack.admitTld({ tld, communityId, authTag: tld, scopeTag: tld });
    return { tld, authorization };
  }
  const reef = await admit("reef");
  const dock = await admit("dock");
  const proofsByTld = Object.fromEntries([reef, dock].map(({ tld, authorization }) => [tld, {
    async verifyNamespace() {
      return { namespaceAuthorizationHash: authorization.namespaceAuthorizationHash,
        validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
    async verifyScope() {
      return { evidenceHash: authorization.evidenceHash, validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
  }]));
  const config = {
    ...reef, sqlitePath, gas: gas("global"), host: new URL(stack.rpcUrl).hostname, port: 0,
    rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256,
    maxSourceAgeSeconds: 900, timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, suggestMaxAttempts: 4,
  };
  const calls = { auth: 0, sign: 0, source: 0 };
  async function start(tlds: PirateClaimServerTldConfig[] = [reef], options: Partial<StartClaimServerOptions> = {}) {
    await stop();
    server = await startPirateNameClaimServer({
      config: { ...config, tlds },
      proofsByTld, indexerIntervalSeconds: 0, startRecoveryOnLaunch: false,
      sourceOptions: async () => { calls.source++; return stack.sourceOptions(); },
      authenticate: async () => { calls.auth++; return { subjectId: "member", recipient: stack.accounts.memberA.address }; },
      signGrant: async data => { calls.sign++; return stack.accounts.grantSigner.signTypedData(data as never); },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async tx => await stack.accounts.submitter.signTransaction(tx) as `0x02${string}`,
      afterBroadcast: async () => { await stack.settle(); },
      ...options,
    });
    return server;
  }
  function sql<T>(fn: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(sqlitePath);
    try { return fn(db); } finally { db.close(); }
  }
  async function claim() {
    return fetch(server!.url + "/api/pirate-names/claims", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tld: "dock", label: "anchor100", idempotencyKey: "restore-hold-anchor100", selectAsPrimary: false }),
    });
  }
  const { chainId, registry, deployment } = stack.source;
  const scope = { communityId, chainId, registry, deploymentBlock: deployment.blockNumber };
  return { start, stop, reef, dock, config, dir, sql, claim, calls, scope, stack };
}

test("a closed dynamic allowance masked by static gas stays retired after removing the override", async t => {
  const { start, reef, dock, sql, claim } = await fixture(t);
  const a = gas("dynamic");
  const first = await start();
  await first.addTld({ ...dock, gas: a });
  await first.setClaimsEnabled("dock", false);
  await start([reef, { ...dock, gas: gas("static") }]);
  const reopened = await start();
  await reopened.setClaimsEnabled("dock", true);
  assert.equal((await claim()).status, 503);
  sql(db => {
    assert.equal(db.prepare("SELECT count(*) n FROM pirate_v4_claim_budgets").get()?.n, 0);
    assert.throws(() => db.prepare("INSERT INTO pirate_v4_claim_budgets VALUES (?, '10', '0', 0, NULL)")
      .run(a.budgetBucket), /budget_retired/);
  });
  sql(db => {
    db.exec("PRAGMA recursive_triggers=OFF");
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO pirate_v5_retired_budgets(rowid,bucket,generation_id)
      SELECT rowid,?,generation_id FROM pirate_v5_retired_budgets WHERE bucket=?`)
      .run(gas("unrelated").budgetBucket, a.budgetBucket), /rowid|budget_retired/);
    assert.throws(() => db.exec("INSERT OR REPLACE INTO pirate_v5_retired_budgets SELECT * FROM pirate_v5_retired_budgets"),
      /budget_retired/);
    assert.deepEqual(db.prepare("SELECT bucket FROM pirate_v5_retired_budgets").all().map(r => r.bucket), [a.budgetBucket]);
  });
  await start();
  assert.equal((await claim()).status, 503);
  await start([reef, { ...dock, gas: a }]);
  assert.equal((await claim()).status, 503);
  await start([reef, { ...dock, gas: gas("fresh") }]);
  assert.equal((await claim()).status, 200);
});

// Only disposable fixtures change installation metadata. Ordinary connections have no transition API.
function changeFixture(db: DatabaseSync, operation: "update" | "delete", sql: string) {
  const name = "pirate_hold_state_" + operation;
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql;
  db.exec(`BEGIN IMMEDIATE; DROP TRIGGER ${name}; ${sql}; ${trigger}; COMMIT`);
}

const installation = (db: DatabaseSync) => db.prepare("SELECT * FROM pirate_v5_installation_state").get()!;

test("fresh and legacy installs bind once and preserve closures and primary revisions", async t => {
  const { start, stop, reef, config, sql, scope, dir } = await fixture(t);
  await start();
  await stop();
  const fresh = sql(installation);
  assert.match(String(fresh.generation_id), /^0x[0-9a-f]{64}$/);
  assert.equal(fresh.hold_state, "active");
  await start();
  await stop();
  assert.deepEqual(sql(installation), fresh);
  renameSync(config.sqlitePath, join(dir, "first.sqlite"));
  const legacy = openClaimsSqliteD1(config.sqlitePath);
  try {
    await legacy.bootstrap();
    await assert.rejects(start(), /scope_unbound/);
    await ensureClaimsDbScopeBound(legacy.db, scope);
    legacy.sqlite.prepare(`INSERT INTO pirate_v5_selected_handles
      (community_id,subject_id,status,selection_revision,chosen_at_ms,updated_at_ms)
      VALUES (?,'member','cleared',7,10,15)`).run(scope.communityId);
    legacy.sqlite.prepare(`INSERT INTO pirate_v4_tlds
      (tld,namespace_id,sort_order,claims_enabled,retired,enrollment_epoch,updated_at_ms)
      VALUES ('reef',?,0,0,0,1,10)`).run(reef.authorization.namespaceId);
  } finally { legacy.close(); }
  assert.equal((await start()).listTlds()[0]?.claimsEnabled, false);
  await stop();
  const upgraded = sql(installation);
  assert.notEqual(upgraded.generation_id, fresh.generation_id);
  assert.equal(upgraded.hold_state, "active");
  assert.equal(sql(db => db.prepare("SELECT selection_revision FROM pirate_v5_selected_handles").get()?.selection_revision), 7);
  const other = { ...reef, authorization: { ...reef.authorization, communityId: keccak256(stringToHex("another")) } };
  await assert.rejects(start([other], { config: { ...config, ...other } }), /indexer_scope_mismatch|different community/);
  await start();
  await stop();
  assert.deepEqual(sql(installation), upgraded);
});

test("missing claims alongside an existing payment store never bootstraps a new installation", async t => {
  const { start, stop, config, dir } = await fixture(t);
  const memberPayment = { dbPath: join(dir, "payments.sqlite"), expectedOrigin: "https://community.example" };
  await start(undefined, { memberPayment });
  await stop();
  await sqliteMemberPaymentStore(memberPayment.dbPath).get(gas("missing").budgetBucket);
  assert.ok(existsSync(memberPayment.dbPath));
  renameSync(config.sqlitePath, join(dir, "missing.sqlite"));
  await assert.rejects(start(undefined, { memberPayment }), /missing_claims_db/);
  assert.equal(existsSync(config.sqlitePath), false);
  writeFileSync(config.sqlitePath, "");
  await assert.rejects(start(undefined, { memberPayment }), /missing_claims_db|incomplete/);
});

test("a missing migration row, barrier or table never becomes a legacy upgrade", async t => {
  const { start, stop, sql, config, dir } = await fixture(t);
  for (const damage of [
    (db: DatabaseSync) => changeFixture(db, "delete", "DELETE FROM pirate_v5_installation_state"),
    (db: DatabaseSync) => db.exec("DROP TABLE pirate_v5_installation_state"),
    (db: DatabaseSync) => db.exec("DROP TABLE pirate_v5_retired_budgets"),
    (db: DatabaseSync) => db.exec("DROP TRIGGER pirate_hold_state_update"),
    (db: DatabaseSync) => db.exec("PRAGMA user_version=0"),
  ]) {
    await start();
    await stop();
    const id = sql(installation).generation_id;
    sql(damage);
    assert.throws(() => openReadOnlyClaimsDb(config.sqlitePath), /installation/);
    await assert.rejects(start(), /installation/);
    await assert.rejects(start(), /installation/);
    renameSync(config.sqlitePath, join(dir, String(id)));
  }
});

for (const state of ["installing", "held"]) {
  test(state + " fences dispatch, workers, SQLite and two startup attempts", async t => {
    const { start, stop, reef, dock, sql, calls, config, scope, claim } = await fixture(t);
    const running = await start([reef, dock]);
    assert.equal((await claim()).status, 200);
    await running.syncHoldingsIndex();
    await running.setClaimsEnabled("dock", false);
    await running.reconcileWalletUnlink("member", []);
    sql(db => db.prepare("INSERT INTO pirate_v5_primary_quotes VALUES (?,?,'member',?,0,1)")
      .run(gas("quote").budgetBucket, scope.communityId, "0x" + "12".repeat(20)));
    const reader = openReadOnlyClaimsDb(config.sqlitePath);
    try {
      sql(db => changeFixture(db, "update", `UPDATE pirate_v5_installation_state SET hold_state='${state}'`));
      assert.throws(() => reader.listTlds(), /restore_hold/);
    } finally { reader.close(); }
    const before = { ...calls };
    assert.equal((await claim()).status, 503);
    assert.equal((await fetch(running.url + "/healthz")).status, 503);
    await assert.rejects(running.setClaimsEnabled("dock", true), /restore_hold/);
    await assert.rejects(running.recoverPendingClaims(), /restore_hold/);
    await assert.rejects(running.syncHoldingsIndex(), /restore_hold/);
    await assert.rejects(running.reconcilePendingPrimaryChoices(), /restore_hold/);
    await stop();
    assert.throws(() => openReadOnlyClaimsDb(config.sqlitePath), /restore_hold/);
    if (state === "held") {
      assert.deepEqual(readPauseOnlyTlds(config.sqlitePath, scope), ["reef", "dock"]);
      assert.throws(() => readPauseOnlyTlds(config.sqlitePath, { ...scope, deploymentBlock: "9999999" }));
    } else assert.throws(() => readPauseOnlyTlds(config.sqlitePath, scope));
    for (const id of ["rotation", "another"]) {
      await assert.rejects(start(undefined, {
        config: { ...config, gas: gas(id), claimsEnabled: true, tlds: [reef, dock] },
        indexerIntervalSeconds: 1, startIndexerOnLaunch: true, startRecoveryOnLaunch: true,
      }), /restore_hold/);
      assert.equal(sql(installation).hold_state, state);
    }
    assert.deepEqual(calls, before);
    sql(db => {
      for (const statement of [
        "UPDATE pirate_v5_installation_state SET hold_state='active'",
        "DELETE FROM pirate_v5_installation_state",
        "INSERT OR REPLACE INTO pirate_v5_installation_state SELECT * FROM pirate_v5_installation_state",
        "UPDATE pirate_v4_tlds SET claims_enabled=1",
        "INSERT INTO pirate_v4_claims DEFAULT VALUES",
        "INSERT INTO pirate_v4_claim_artifacts DEFAULT VALUES",
        "INSERT INTO pirate_v4_active_slots DEFAULT VALUES",
        "INSERT INTO pirate_v4_claim_budgets DEFAULT VALUES",
        "UPDATE pirate_v4_claim_budgets SET revision=revision+1",
        "INSERT INTO pirate_v5_selected_handles DEFAULT VALUES",
        "INSERT INTO pirate_v5_published_dns DEFAULT VALUES",
      ]) assert.throws(() => db.exec(statement), /restore_hold/, statement);
      assertPublicationHeld(db);
      assert.equal(db.prepare("SELECT claims_enabled FROM pirate_v4_tlds WHERE tld='dock'").get()?.claims_enabled, 0);
    });
  });
}

test("retiring sponsorship preserves an unsigned reservation for active recovery", async t => {
  const { start, reef, dock, sql, claim } = await fixture(t);
  const a = gas("reserved");
  const server = await start([reef], { signGrant: async () => { throw new Error("offline"); } });
  await server.addTld({ ...dock, gas: a });
  assert.equal((await claim()).status, 503);
  const original = sql(db => db.prepare("SELECT * FROM pirate_v4_claim_budgets").get());
  assert.equal(original?.bucket, a.budgetBucket);
  await start([reef, { ...dock, gas: gas("replacement") }]);
  await start();
  assert.equal((await claim()).status, 200);
  sql(db => {
    assert.deepEqual(db.prepare("SELECT * FROM pirate_v4_claim_budgets").all(), [original]);
    assert.throws(() => db.exec("UPDATE pirate_v4_claim_budgets SET revision=revision+1"), /budget_retired/);
    assert.throws(() => db.exec("DELETE FROM pirate_v5_retired_budgets"), /budget_retired/);
  });
});

test("held startup leaves an outstanding signed nonce out of the mempool", { timeout: 60_000 }, async t => {
  const { start, stop, reef, dock, sql, calls, stack, claim } = await fixture(t);
  await start([reef, dock]);
  await stack.testClient.setAutomine(false);
  const pending = claim();
  const deadline = Date.now() + 10_000;
  let hash: Hex | undefined;
  while (!hash) {
    assert.ok(Date.now() < deadline, "expected signed transaction");
    await sleep(50);
    const candidate = sql(db => db.prepare("SELECT transaction_hash FROM pirate_v4_active_nonces").get()?.transaction_hash) as Hex;
    if (candidate && await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [candidate] })) hash = candidate;
  }
  await stack.testClient.dropTransaction({ hash });
  assert.equal((await (await pending).json() as { state: string }).state, "pending");
  await stop();
  sql(db => changeFixture(db, "update", "UPDATE pirate_v5_installation_state SET hold_state='held'"));
  const before = { ...calls };
  await assert.rejects(start([reef, dock], { startRecoveryOnLaunch: true }), /restore_hold/);
  assert.deepEqual(calls, before);
  assert.equal(await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [hash] }), null);
});

for (const phase of ["legacy", "migrated"]) {
  test(phase + " startup rejects missing and ineffective reservation guards before installing or serving", async t => {
    const { start, stop, sql, scope, config, reef, dock, claim } = await fixture(t);
    const legacy = openClaimsSqliteD1(config.sqlitePath);
    try {
      await legacy.bootstrap();
      await ensureClaimsDbScopeBound(legacy.db, scope);
    } finally { legacy.close(); }
    if (phase === "migrated") {
      await start([reef, dock]);
      assert.equal((await claim()).status, 200);
      await stop();
    }
    const before = sql(db => db.prepare("PRAGMA user_version").get()?.user_version);
    const guard = sql(db => db.prepare("SELECT sql FROM sqlite_master WHERE name='pirate_v4_budgets_no_delete'").get()!.sql);
    sql(db => db.exec("DROP TRIGGER pirate_v4_budgets_no_delete"));
    await assert.rejects(start(), /claims_schema_outdated/);
    sql(db => db.exec("CREATE TRIGGER pirate_v4_budgets_no_delete BEFORE DELETE ON pirate_v4_claim_budgets BEGIN SELECT 1; END"));
    await assert.rejects(start(), /claims_schema_outdated/);
    assert.equal(sql(db => db.prepare("PRAGMA user_version").get()?.user_version), before);
    sql(db => db.exec("DROP TRIGGER pirate_v4_budgets_no_delete; " + guard));
    await start([reef, dock]);
    assert.equal((await claim()).status, 200);
    await stop();
    sql(db => {
      assert.throws(() => db.exec("DELETE FROM pirate_v4_claim_budgets"), /v4_budget_retained/);
      assert.equal(db.prepare("SELECT revision FROM pirate_v4_claim_budgets").get()?.revision, 1);
    });
  });
}

for (const kind of ["fallingAuction", "highestBidAuction", "operatorPolicy", "operatorWrite", "memberPayment"] as const) {
  test("missing claims checks the file opened by " + kind + " with a padded option", async t => {
    const { start, stop, dir, config, scope } = await fixture(t);
    const path = join(dir, kind + ".sqlite");
    const dbPath = path + " ";
    const trustedOrigin = "https://community.example";
    const options: Partial<StartClaimServerOptions> = {
      operatorAuth: {
        trustedOrigin, authenticate: () => ({ status: "forbidden" }), recheckAuthorization: () => ({ status: "forbidden" }),
      },
    };
    const auction = { dbPath, auctionAddress: scope.registry, allowedOrigin: trustedOrigin };
    const id = gas("absent").budgetBucket;
    switch (kind) {
      case "operatorPolicy": options.operatorPolicy = { policyDbPath: dbPath }; break;
      case "operatorWrite": options.operatorWrite = { plansDbPath: dbPath, policyDbPath: join(dir, "unused.sqlite") }; break;
      case "memberPayment": options.memberPayment = { dbPath, expectedOrigin: trustedOrigin }; break;
      default: options[kind] = auction;
    }
    await start(undefined, options);
    await stop();
    switch (kind) {
      case "fallingAuction": sqliteFallingAuctionStore(dbPath).get(id); break;
      case "highestBidAuction": sqliteHighestBidAuctionStore(dbPath).get(id); break;
      case "operatorPolicy": new DatabaseSync(path).close(); break;
      case "operatorWrite": sqliteWritePlans(dbPath).get(id); break;
      case "memberPayment": sqliteMemberPaymentStore(dbPath).get(id); break;
    }
    const actual = kind === "operatorWrite" || kind === "memberPayment" ? dbPath : path;
    assert.ok(existsSync(actual));
    await start(undefined, options);
    await stop();
    renameSync(config.sqlitePath, join(dir, "missing.sqlite"));
    await assert.rejects(start(undefined, options), /missing_claims_db/);
    assert.equal(existsSync(config.sqlitePath), false);
  });
}

test("upgrading a rowid retirement table preserves the generation, closures and earlier retirements", async t => {
  const { start, stop, sql, dock, reef, claim } = await fixture(t);
  const a = gas("prior");
  const first = await start();
  await first.addTld({ ...dock, gas: a });
  await first.setClaimsEnabled("dock", false);
  await start([reef, { ...dock, gas: gas("replacement") }]);
  await stop();
  const generation = sql(installation);
  // Recreate the prior draft's SQLite table in this disposable file only.
  const original = sql(db => {
    const table = "pirate_v5_retired_budgets";
    const ddl = String(db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table)!.sql);
    const guards = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type='trigger'").all(table);
    const rows = db.prepare("SELECT * FROM pirate_v5_retired_budgets").all();
    db.exec(`BEGIN IMMEDIATE;
      DROP TABLE pirate_v5_retired_budgets;
      ${ddl.replace(/,\s*WITHOUT ROWID$/i, "")};
      ${guards.map(g => g.sql).join(";")};
      ${dropPublication}
      PRAGMA user_version=1;
      COMMIT`);
    for (const row of rows) db.prepare("INSERT INTO pirate_v5_retired_budgets VALUES (?,?)").run(row.bucket, row.generation_id);
    assert.ok(db.prepare("SELECT rowid FROM pirate_v5_retired_budgets").get());
    return rows;
  });
  const next = await start();
  assert.equal(next.listTlds().find(r => r.tld === "dock")?.claimsEnabled, false);
  assert.deepEqual(sql(installation), generation);
  assert.deepEqual(sql(db => db.prepare("SELECT * FROM pirate_v5_retired_budgets").all()), original);
  sql(db => assert.throws(() => db.prepare(`INSERT OR REPLACE INTO pirate_v5_retired_budgets(rowid,bucket,generation_id)
    SELECT rowid,?,generation_id FROM pirate_v5_retired_budgets`).run(gas("other").budgetBucket), /rowid|budget_retired/));
  await next.setClaimsEnabled("dock", true);
  await start();
  assert.equal((await claim()).status, 503);
});

const publication = ["pirate_v5_publication_wallets", "pirate_v5_publication_revisions", "pirate_v5_primary_quotes"];
const dropPublication = publication.map(table => `DROP TABLE ${table};`).join("\n");

function assertPublicationHeld(db: DatabaseSync) {
  for (const table of publication) {
    for (const statement of [
      `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`,
      `UPDATE ${table} SET subject_id='other'`,
      `DELETE FROM ${table}`,
    ]) assert.throws(() => db.exec(statement), /restore_hold/, statement);
  }
}

for (const prior of ["legacy", "v2"]) {
  test(prior + " without publication tables upgrades twice and fences publication on hold", async t => {
    const { start, stop, sql, config, scope, reef, dock, claim, stack } = await fixture(t);
    if (prior === "legacy") {
      const legacy = openClaimsSqliteD1(config.sqlitePath);
      try {
        await legacy.bootstrap();
        await ensureClaimsDbScopeBound(legacy.db, scope);
      } finally { legacy.close(); }
    } else {
      await start([reef, dock]);
      assert.equal((await claim()).status, 200);
      await stop();
    }
    sql(db => db.exec(dropPublication + (prior === "v2" ? "PRAGMA user_version=2" : "")));
    const budgets = () => sql(db => db.prepare("SELECT * FROM pirate_v4_claim_budgets").all());
    const before = budgets();
    const original = prior === "v2" ? sql(installation) : null;
    if (original) {
      sql(db => changeFixture(db, "update", "UPDATE pirate_v5_installation_state SET hold_state='installing'"));
      await assert.rejects(start(), /restore_hold/);
      sql(db => {
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        assert.throws(() => db.prepare("SELECT * FROM pirate_v5_primary_quotes"), /no such table/);
        changeFixture(db, "update", "UPDATE pirate_v5_installation_state SET hold_state='active'");
      });
    }
    const server = await start();
    const generation = sql(installation);
    if (original) assert.deepEqual(generation, original);
    const wallet = stack.accounts.memberA.address;
    sql(db => db.prepare("INSERT INTO pirate_v5_primary_quotes VALUES (?,?,'member',?,1,0)")
      .run(gas("quote").budgetBucket, scope.communityId, wallet.toLowerCase()));
    assert.equal(await server.reconcileWalletUnlink("member", []), true);
    await start();
    await stop();
    assert.deepEqual(sql(installation), generation);
    assert.deepEqual(budgets(), before);
    sql(db => {
      assert.equal(db.prepare("SELECT withdrawn FROM pirate_v5_primary_quotes").get()?.withdrawn, 1);
      changeFixture(db, "update", "UPDATE pirate_v5_installation_state SET hold_state='held'");
      assertPublicationHeld(db);
    });
    await assert.rejects(start(), /restore_hold/);
  });
}

test("ordered snapshots initialize once, keeping earlier revisions and withdrawn keys across re-link", async t => {
  const { start, stop, sql, config, scope, stack } = await fixture(t);
  const legacy = openClaimsSqliteD1(config.sqlitePath);
  const wallet = stack.accounts.memberA.address;
  try {
    await legacy.bootstrap();
    await ensureClaimsDbScopeBound(legacy.db, scope);
    for (const id of ["member", "other"]) {
      legacy.sqlite.prepare("INSERT INTO pirate_v5_publication_wallets VALUES (?,?,'[]')").run(scope.communityId, id);
    }
    legacy.sqlite.prepare("INSERT INTO pirate_v5_publication_revisions VALUES (?,'other',9)").run(scope.communityId);
    legacy.sqlite.prepare("INSERT INTO pirate_v5_primary_quotes VALUES (?,?,'member',?,0,1)")
      .run(gas("quote").budgetBucket, scope.communityId, wallet.toLowerCase());
  } finally { legacy.close(); }
  const revisions = () => sql(db => db.prepare("SELECT * FROM pirate_v5_publication_revisions ORDER BY subject_id")
    .all().map(r => r.extra_revision));
  await start();
  assert.deepEqual(revisions(), [1, 9]);
  const server = await start();
  await server.reconcileWalletUnlink("member", []);
  assert.deepEqual(revisions(), [1, 9]);
  await server.reconcileWalletUnlink("member", [wallet]);
  await start();
  await stop();
  assert.deepEqual(revisions(), [2, 9]);
  sql(db => {
    assert.equal(db.prepare("SELECT withdrawn FROM pirate_v5_primary_quotes").get()?.withdrawn, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM pirate_v5_selected_handles").get()?.n, 0);
    db.exec("DELETE FROM pirate_v5_publication_revisions WHERE subject_id='member'");
  });
  await assert.rejects(start(), /installation/);
});

test("incomplete publication history and ineffective guards refuse startup without repairing evidence", async t => {
  const { start, stop, config, scope, sql, dir } = await fixture(t);
  for (const [index, damage] of [
    "DROP TABLE pirate_v5_primary_quotes",
    "DROP TABLE pirate_v5_publication_wallets; CREATE TABLE pirate_v5_publication_wallets(subject_id TEXT)",
    "DROP INDEX pirate_v5_primary_quotes_subject_idx",
    "INSERT INTO pirate_v5_publication_wallets VALUES ('other','member','[]')",
    "DROP TRIGGER pirate_hold_pirate_v5_primary_quotes_update",
    "DROP TABLE pirate_v5_publication_revisions",
    "PRAGMA user_version=2",
  ].entries()) {
    if (index < 4) {
      const legacy = openClaimsSqliteD1(config.sqlitePath);
      try {
        await legacy.bootstrap();
        await ensureClaimsDbScopeBound(legacy.db, scope);
      } finally { legacy.close(); }
    } else {
      await start();
      await stop();
    }
    sql(db => db.exec(damage));
    const inventory = () => sql(db => [db.prepare("PRAGMA user_version").get(), db.prepare("SELECT * FROM sqlite_master").all()]);
    const before = inventory();
    await assert.rejects(start(), /installation/, damage);
    await assert.rejects(start(), /installation/, damage);
    assert.deepEqual(inventory(), before);
    renameSync(config.sqlitePath, join(dir, index + ".sqlite"));
  }
});
