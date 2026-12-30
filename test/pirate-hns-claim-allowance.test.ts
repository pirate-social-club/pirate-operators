import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { keccak256, stringToHex, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  startPirateNameClaimServer, type PirateClaimServerTldConfig, type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";

const cost = 1_600_000_000_000_000n;
const gas = (id: string, limit: bigint) => ({
  gasLimit: 800_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
  budgetBucket: keccak256(stringToHex(id)), budgetLimitWei: limit,
});
const low = "claim_server_allowance_low";
const exhausted = "claim_server_allowance_exhausted";

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "claim-allowance-"));
  const sqlitePath = join(dir, "claims.sqlite");
  const stack = await startLocalV4Stack();
  let server: RunningClaimServer | undefined;
  t.after(async () => {
    await server?.close();
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const communityId = keccak256(stringToHex("allowance-community"));
  async function admit(tld: string) {
    const { scopeAuth: authorization } = await stack.admitTld({ tld, communityId, authTag: tld, scopeTag: tld });
    return { tld, authorization };
  }
  const reef = await admit("reef");
  const dock = await admit("dock");
  const fleet = await admit("fleet");
  const recoveryClock: { afterProof: boolean; wait?: () => Promise<void> } = { afterProof: false };
  const proofsByTld = Object.fromEntries([reef, dock, fleet].map(({ tld, authorization }) => [tld, {
    async verifyNamespace() {
      return { namespaceAuthorizationHash: authorization.namespaceAuthorizationHash,
        validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
    async verifyScope() {
      if (tld === "dock" && recoveryClock.wait) recoveryClock.afterProof = true;
      return { evidenceHash: authorization.evidenceHash, validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
  }]));
  const events: { event: string; bucket: Hex; remainingWei: string; wholeClaimsByTld: Record<string, string> }[] = [];
  const faults = { grant: false, log: false };
  const members = [stack.accounts.memberA, stack.accounts.memberB, stack.accounts.holderC];
  async function start(global: ReturnType<typeof gas>, tlds: PirateClaimServerTldConfig[] = [reef], startRecoveryOnLaunch = false) {
    await server?.close();
    server = undefined;
    events.length = 0;
    server = await startPirateNameClaimServer({
      config: {
        ...reef, tlds, sqlitePath, gas: global, host: new URL(stack.rpcUrl).hostname, port: 0,
        rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900, timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, suggestMaxAttempts: 4,
      },
      proofsByTld, indexerIntervalSeconds: 0, startRecoveryOnLaunch,
      sourceOptions: async () => {
        if (recoveryClock.afterProof) await recoveryClock.wait?.();
        return stack.sourceOptions();
      },
      authenticate: async req => {
        const index = Number(req.headers.get("authorization"));
        return { subjectId: "member-" + index, recipient: members[index]!.address };
      },
      signGrant: async data => {
        if (faults.grant) throw new Error("grant unavailable");
        return stack.accounts.grantSigner.signTypedData(data as never);
      },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async tx => await stack.accounts.submitter.signTransaction(tx) as `0x02${string}`,
      afterBroadcast: async () => { await stack.settle(); },
      logError(line) {
        const entry = JSON.parse(line);
        if (entry.event !== low && entry.event !== exhausted) return;
        events.push(entry);
        if (faults.log) throw new Error("log unavailable");
      },
    });
    return server;
  }
  function sql<T>(run: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(sqlitePath);
    try { return run(db); } finally { db.close(); }
  }
  const budget = (bucket: Hex) => sql(db => db.prepare(
    "SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?",
  ).get(bucket));
  async function claim(tld: string, member: number, label: string, expected = 200, resume?: string) {
    const route = resume ? "/" + resume + "/resume?tld=" + tld : "";
    const response = await fetch(server!.url + "/api/pirate-names/claims" + route, {
      method: "POST", headers: { "content-type": "application/json", authorization: String(member) },
      body: resume ? undefined : JSON.stringify({ tld, label, idempotencyKey: "allowance-" + label, selectAsPrimary: false }),
    });
    const data = await response.json() as { error?: string; state?: string; requestId: Hex; transactionHash?: Hex };
    assert.equal(response.status, expected, data.error);
    return data;
  }
  async function dropClaim(tld: string, label: string) {
    await stack.testClient.setAutomine(false);
    const pending = claim(tld, 0, label);
    const deadline = Date.now() + 10_000;
    let hash: Hex | undefined;
    while (!hash) {
      assert.ok(Date.now() < deadline, "signed claim must enter the mempool");
      await sleep(50);
      const candidate = sql(db => db.prepare("SELECT transaction_hash FROM pirate_v4_active_nonces").get()?.transaction_hash) as Hex;
      if (candidate && await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [candidate] })) hash = candidate;
    }
    await stack.testClient.dropTransaction({ hash });
    assert.equal((await pending).state, "pending");
    return hash;
  }
  return { start, reef, dock, fleet, events, faults, sql, budget, claim, stack, dropClaim, recoveryClock };
}

test("dynamic overrides survive restart, inheritance follows rotation and missing or corrupt settings cannot spend", async t => {
  const { start, dock, fleet, reef, events, sql, budget, claim } = await fixture(t);
  const global = gas("global", 10n * cost);
  const local = gas("local", cost);
  const first = await start(global);
  await assert.rejects(first.addTld({ ...dock, gas: { ...local, budgetLimitWei: cost - 1n } }), /invalid_config/);
  await first.addTld({ ...dock, gas: local });
  await first.addTld(fleet);
  assert.equal((await claim("dock", 0, "anchor100")).state, "consumed");
  const next = gas("next", 10n * cost);
  await start(next);
  assert.equal((await claim("dock", 1, "anchor101", 409)).error, "budget_exhausted");
  assert.deepEqual(events.map(e => [e.event, e.bucket]), [[low, local.budgetBucket], [exhausted, local.budgetBucket]]);
  assert.equal(budget(global.budgetBucket), undefined);
  assert.equal(budget(next.budgetBucket), undefined);
  assert.equal((await claim("fleet", 1, "anchor102")).state, "consumed");
  assert.equal(budget(next.budgetBucket)?.reserved_wei, String(cost));

  for (const expression of ["json_set(authorization_json, '$.claimGas.gasLimit', 'bad')",
    "json_remove(authorization_json, '$.claimGas')"]) {
    sql(db => db.exec("UPDATE pirate_v4_tlds SET authorization_json=" + expression + " WHERE tld='dock'"));
    await start(next);
    assert.equal((await claim("dock", 1, "anchor101", 503)).error, "service_unavailable");
    assert.equal(budget(next.budgetBucket)?.revision, 1);
  }
  await start(next, [reef, { ...dock, gas: global }]);
  assert.equal((await claim("dock", 1, "anchor101")).state, "consumed");
  assert.equal(budget(global.budgetBucket)?.revision, 1);
  assert.equal(budget(local.budgetBucket)?.revision, 1);
});

test("rotation retains signed and unsigned work, rollback and replay never advance allowance warnings", { timeout: 90_000 }, async t => {
  const { start, reef, dock, events, sql, budget, claim, stack, faults, dropClaim } = await fixture(t);
  const old = gas("two", 2n * cost);
  const next = gas("replacement", 2n * cost + 1n);
  await start(old, [reef, dock]);
  sql(db => db.exec(`CREATE TRIGGER fail_reservation AFTER INSERT ON pirate_v4_claim_budgets
    BEGIN SELECT RAISE(ABORT,'rollback'); END`));
  await claim("reef", 0, "harbor100", 503);
  assert.equal(budget(old.budgetBucket), undefined);
  assert.equal(events.length, 0);
  sql(db => db.exec("DROP TRIGGER fail_reservation"));

  faults.log = true;
  const hash = await dropClaim("reef", "harbor100");
  faults.grant = true;
  await claim("dock", 1, "harbor101", 503);
  const unsigned = sql(db => db.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='harbor101'").get()!.request_id) as Hex;
  assert.equal(sql(db => db.prepare("SELECT count(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='transaction'").get()!.n), 1);
  assert.deepEqual(events.map(e => e.event), [low, exhausted]);
  assert.deepEqual(events[0], { event: low, bucket: old.budgetBucket, limitWei: String(2n * cost),
    reservedWei: String(cost), remainingWei: String(cost), wholeClaimsByTld: { reef: "1", dock: "1" } });
  assert.equal(budget(old.budgetBucket)?.reserved_wei, String(2n * cost));
  await start(old, [reef, dock]);
  assert.deepEqual(events.map(e => e.event), [low, exhausted]);
  assert.deepEqual(events[1]!.wholeClaimsByTld, { reef: "0", dock: "0" });

  await stack.testClient.setAutomine(true);
  faults.grant = false;
  const rotated = await start(next, [reef, dock]);
  await rotated.recoverPendingClaims();
  const recovered = await claim("reef", 0, "harbor100");
  assert.equal(recovered.state, "consumed");
  assert.equal(recovered.transactionHash, hash);
  const resumed = await claim("dock", 1, "harbor101", 200, unsigned);
  assert.equal(resumed.state, "consumed");
  assert.equal(resumed.requestId, unsigned);
  assert.equal(budget(next.budgetBucket), undefined);
  assert.equal(events.length, 0);
  const fresh = await claim("reef", 2, "harbor102");
  assert.equal(fresh.state, "consumed");
  assert.equal((await claim("reef", 2, "harbor102")).requestId, fresh.requestId);
  assert.equal(budget(next.budgetBucket)?.reserved_wei, String(cost));
  assert.equal(budget(next.budgetBucket)?.revision, 1);
  assert.equal(budget(old.budgetBucket)?.revision, 2);
  assert.deepEqual(events.map(e => [e.event, e.bucket]), [[low, next.budgetBucket]]);
});

test("a shared remainder uses each fee cap and warns at exactly one tenth with multiple claims left", async t => {
  const { start, reef, dock, fleet, events, faults, claim } = await fixture(t);
  const shared = gas("shared", 40n * cost);
  const double = { ...dock, gas: { ...shared, maxFeePerGas: 4_000_000_000n } };
  const large = { ...fleet, gas: { ...shared, gasLimit: 28_800_000n } };
  const server = await start(shared, [reef, double, large]);
  faults.grant = true;
  await claim("fleet", 0, "anchor200", 503);
  await server.retireTld("fleet");
  await start(shared, [reef, double]);
  assert.deepEqual(events.map(e => e.event), [low]);
  assert.equal(events[0]!.remainingWei, String(4n * cost));
  assert.deepEqual(events[0]!.wholeClaimsByTld, { reef: "4", dock: "2" });
  await claim("dock", 1, "anchor201", 503);
  await claim("reef", 0, "anchor202", 503);
  assert.deepEqual(events.map(e => e.event), [low]);
  await claim("reef", 1, "anchor203", 503);
  assert.deepEqual(events.map(e => e.event), [low, exhausted]);
});

test("legacy signed claims need trusted gas settings before another TLD can spend", { timeout: 90_000 }, async t => {
  const { start, reef, dock, sql, budget, claim, stack, dropClaim } = await fixture(t);
  const global = gas("global", 10n * cost);
  const local = { ...gas("local", 2n * cost), maxFeePerGas: 4_000_000_000n };
  const first = await start(global);
  await first.addTld({ ...dock, gas: local });
  const hash = await dropClaim("dock", "anchor300");
  sql(db => db.exec("UPDATE pirate_v4_tlds SET authorization_json=json_remove(authorization_json, '$.claimGas') WHERE tld='dock'"));
  await stack.testClient.setAutomine(true);

  const guidance = /invalid_config.*\.dock.*tlds\[\]\.gas.*original/i;
  await assert.rejects(start(global), guidance);
  await assert.rejects(start(global, [reef, dock]), guidance);
  await assert.rejects(start(local), guidance);
  const restarted = await start(global, [reef, { ...dock, gas: { ...local, maxFeePerGas: global.maxFeePerGas } }]);
  const summary = await restarted.recoverPendingClaims();
  assert.equal(summary.skippedCount, 1);
  assert.equal(await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [hash] }), null);
  assert.equal((await claim("reef", 1, "anchor301", 503)).error, "service_unavailable");
  assert.equal(budget(global.budgetBucket), undefined);

  await stack.testClient.setAutomine(false);
  const corrected = await start(global, [reef, { ...dock, gas: local }]);
  const recovery = corrected.recoverPendingClaims();
  await claim("reef", 1, "anchor301", 503);
  assert.equal(budget(global.budgetBucket), undefined);
  assert.equal((await recovery).rebroadcastCount, 1);
  await stack.settle();
  await stack.testClient.setAutomine(true);
  const recovered = await claim("dock", 0, "anchor300");
  assert.equal(recovered.transactionHash, hash);
  assert.equal(recovered.state, "consumed");
  assert.equal((await claim("reef", 1, "anchor301")).state, "consumed");
  await start(global);
  assert.equal((await claim("dock", 0, "anchor300")).state, "consumed");
  assert.equal((await claim("dock", 1, "anchor302", 503)).error, "service_unavailable");
  assert.equal((await claim("reef", 1, "anchor301")).state, "consumed");
  assert.equal(budget(global.budgetBucket)?.revision, 1);
  assert.equal(budget(local.budgetBucket)?.reserved_wei, String(2n * cost));
  assert.equal(budget(local.budgetBucket)?.revision, 1);
});

test("an unsigned legacy reservation stays on hold without preventing other TLDs from spending", async t => {
  const { start, reef, dock, sql, budget, claim, faults } = await fixture(t);
  const global = gas("global", 10n * cost);
  const local = gas("local", cost);
  const first = await start(global);
  await first.addTld({ ...dock, gas: local });
  faults.grant = true;
  await claim("dock", 0, "anchor400", 503);
  faults.grant = false;
  const id = sql(db => db.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='anchor400'").get()!.request_id) as Hex;
  sql(db => db.exec("UPDATE pirate_v4_tlds SET authorization_json=json_remove(authorization_json, '$.claimGas') WHERE tld='dock'"));
  await start(global);
  await claim("dock", 0, "anchor400", 503, id);
  assert.equal(sql(db => db.prepare("SELECT count(*) AS n FROM pirate_v4_claim_artifacts").get()!.n), 0);
  assert.equal((await claim("reef", 1, "anchor401")).state, "consumed");
  await start(global, [reef, { ...dock, gas: local }]);
  assert.equal((await claim("dock", 0, "anchor400", 200, id)).state, "consumed");
  assert.equal(budget(local.budgetBucket)?.revision, 1);
  assert.equal(budget(global.budgetBucket)?.revision, 1);
});

for (const scenario of ["late confirmation", "retired confirmation", "retired expiry"]) {
  test("legacy nonce recovery without a timer after " + scenario, { timeout: 90_000 }, async t => {
    const { start, reef, dock, sql, budget, claim, stack, dropClaim } = await fixture(t);
    const global = gas("shared", 10n * cost);
    const local = { ...gas("original", 2n * cost), maxFeePerGas: 4_000_000_000n };
    const first = await start(global);
    await first.addTld({ ...dock, gas: local });
    const hash = await dropClaim("dock", "anchor500");
    sql(db => db.exec("UPDATE pirate_v4_tlds SET authorization_json=json_remove(authorization_json, '$.claimGas') WHERE tld='dock'"));
    // A new block makes the startup pass's pending observation distinct from the original.
    await stack.settle();
    const pendingCount = () => sql(db => db.prepare(
      "SELECT count(*) AS n FROM pirate_v4_claim_observations WHERE state='pending' AND json_extract(observation_json, '$.expectedTransactionHash')=?",
    ).get(hash)!.n);
    const before = pendingCount();
    const restarted = await start(global, [reef, { ...dock, gas: local }], true);
    const transaction = () => stack.publicClient.request({ method: "eth_getTransactionByHash", params: [hash] });
    const deadline = Date.now() + 10_000;
    while (!await transaction()) {
      assert.ok(Date.now() < deadline, "startup must rebroadcast the original transaction");
      await sleep(50);
    }
    if (scenario.startsWith("retired")) {
      await restarted.retireTld("dock");
      assert.equal(restarted.services.has("dock"), false);
    }
    while (pendingCount() === before) {
      assert.ok(Date.now() < deadline, "startup must finish its receipt wait with the transaction still pending");
      await sleep(50);
    }
    if (scenario === "retired expiry") {
      await stack.testClient.dropTransaction({ hash });
      await claim("reef", 1, "anchor501", 503);
      assert.equal(budget(global.budgetBucket), undefined);
      await sleep(500);
      assert.equal(await transaction(), null);
      await stack.testClient.increaseTime({ seconds: 1200 });
    }
    await stack.settle();
    await stack.testClient.setAutomine(true);
    const terminal = scenario === "retired expiry" ? "expired-unconsumed" : "consumed";
    const observed = () => sql(db => db.prepare(
      "SELECT 1 FROM pirate_v4_claim_observations WHERE state=?",
    ).get(terminal));
    assert.equal(observed(), undefined);
    await claim("reef", 1, "anchor501", 503);
    assert.equal(budget(global.budgetBucket), undefined);
    const until = Date.now() + 5_000;
    while (!observed()) {
      assert.ok(Date.now() < until, "the blocked TLD must trigger reconciliation through " + terminal);
      await sleep(50);
    }
    assert.equal((await claim("reef", 1, "anchor501")).state, "consumed");
    assert.equal(budget(global.budgetBucket)?.revision, 1);
    assert.equal(budget(local.budgetBucket)?.revision, 1);
    if (scenario === "retired expiry") assert.equal(await transaction(), null);
  });
}

async function droppedLegacy(t: TestContext) {
  const f = await fixture(t);
  const global = gas("shared", 10n * cost);
  const local = { ...gas("original", 2n * cost), maxFeePerGas: 4_000_000_000n };
  const first = await f.start(global);
  const original = { ...f.dock, gas: local };
  await first.addTld(original);
  const hash = await f.dropClaim("dock", "anchor600");
  f.sql(db => db.exec("UPDATE pirate_v4_tlds SET authorization_json=json_remove(authorization_json, '$.claimGas') WHERE tld='dock'"));
  const restart = () => f.start(global, [f.reef, original]);
  return { ...f, global, original, hash, restart };
}

for (const restartBeforeExpiry of [false, true]) {
  test("legacy replacement waits for verified expiry " + (restartBeforeExpiry ? "across restart" : "with lower caps"), async t => {
    const { restart, dock, original, stack, sql, claim, global, budget } = await droppedLegacy(t);
    let server = await restart();
    await server.retireTld("dock");
    const replacement = restartBeforeExpiry ? original : dock;
    const attempt = await Promise.allSettled([server.addTld(replacement)]);
    if (restartBeforeExpiry) {
      server = await restart();
      await claim("reef", 1, "anchor601", 503);
      assert.equal(budget(global.budgetBucket), undefined);
    }
    // Finish any on-demand pass before advancing the chain through expiry.
    assert.equal((await server.recoverPendingClaims()).rebroadcastCount, 0);
    await stack.testClient.increaseTime({ seconds: 1200 });
    await stack.settle();
    await stack.testClient.setAutomine(true);
    await server.recoverPendingClaims();
    assert.ok(sql(db => db.prepare("SELECT 1 FROM pirate_v4_claim_observations WHERE state='expired-unconsumed'").get()),
      "the original caps must remain available to verify expiry");
    assert.equal(attempt[0].status, "rejected");
    assert.match(attempt[0].reason.message, /legacy signed claim/);
    assert.equal(server.services.has("dock"), false);
    assert.equal(budget(global.budgetBucket), undefined);
    await server.addTld(replacement);
    assert.equal((await claim("reef", 1, "anchor601")).state, "consumed");
    assert.equal(budget(global.budgetBucket)?.revision, 1);
    assert.equal(budget(original.gas.budgetBucket)?.revision, 1);
  });
}

for (const action of ["retire", "pause"]) {
  test("legacy dispatch honors " + action + " during the last clock read", { timeout: 45_000 }, async t => {
    const { restart, recoveryClock, hash, claim, stack, global, budget } = await droppedLegacy(t);
    const server = await restart();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    recoveryClock.wait = async () => {
      entered.resolve();
      await release.promise;
    };
    const timeout = sleep(10_000, false, { ref: false });
    try {
      await claim("reef", 1, "anchor601", 503);
      assert.ok(await Promise.race([entered.promise.then(() => true), timeout]), "recovery must reach its clock read");
      const write = action === "retire" ? server.retireTld("dock") : server.setClaimsEnabled("dock", false);
      assert.ok(await Promise.race([write.then(() => true), timeout]), "the pending clock must not block enrollment writes");
      assert.equal(server.services.has("dock"), action === "pause");
    } finally {
      release.resolve();
    }
    const result = await server.recoverPendingClaims();
    const tx = await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [hash] });
    assert.equal(tx?.hash ?? null, action === "pause" ? hash : null);
    assert.equal(result.rebroadcastCount, action === "pause" ? 1 : 0);
    assert.equal(budget(global.budgetBucket), undefined);
  });
}
