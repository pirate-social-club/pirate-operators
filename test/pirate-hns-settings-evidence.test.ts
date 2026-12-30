// Missing, unreadable or unrelated transactions cannot resolve a save. A stale
// read cannot restore a pending step or attach evidence to a different scope.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { numberToHex, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { sqliteWritePlans } from "../packages/community-names/operator-write-store.ts";
import { operatorWriteApi } from "../services/pirate-operator-write-api.ts";

test("settings evidence on the existing write routes", { timeout: 120_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const { publicClient, testClient, registry } = stack;
  const operator = stack.accounts.admin.address;
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const tld = "fleet";
  const { namespaceId } = await stack.admitTld({ tld, communityId, authTag: tld, scopeTag: "fixture" });
  const dir = mkdtempSync(join(tmpdir(), "settings-evidence-"));
  const paths = { claimsDbPath: join(dir, "claims.sqlite"), policyDbPath: join(dir, "policy.sqlite"), communityId };
  const plans = () => sqliteWritePlans(join(dir, "writes.sqlite"));
  const db = new DatabaseSync(paths.claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare(`INSERT INTO pirate_v4_tlds
    (tld, namespace_id, sort_order, claims_enabled, retired, updated_at_ms) VALUES (?, ?, 0, 1, 0, 0)`)
    .run(tld, namespaceId);

  // Only the driver sends to Anvil. The read relay can delay or obscure one answer.
  let lag: Hex | undefined;
  let checkpoint: { number: Hex; missing: "block" | "transaction" } | undefined;
  let stale: { number: Hex; block: unknown } | undefined;
  let fault: "safe" | "receipt" | "lookup" | "orphan" | "status" | "missing" | "absent" | "count" | undefined;
  let alter: Record<string, unknown> | undefined;
  let fork: { hash: Hex; number: Hex; numbered?: boolean } | undefined;
  let omit: { hash: Hex; field: string } | undefined;
  let history: { from: bigint; reads: Set<bigint>; ms: number; replace?: bigint; pauseAt?: bigint;
    failLogsThrough?: bigint; sever?: bigint; fallback?: bigint; receipts?: Set<Hex>; dropReceipt?: Hex; truncateOnce?: Hex } | undefined;
  let pause: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    const { method, params } = rpc;
    assert.match(method, /^eth_(chainId|get[A-Za-z]+|call)$/);
    const numbered = method === "eth_getBlockByNumber" && params[0].startsWith("0x") && !params[1];
    if (method === "eth_getBlockByNumber" && params[0] === "safe" && lag) params[0] = lag;
    const receipt = method === "eth_getTransactionReceipt" && params[0] !== stack.source.deployment.transactionHash;
    const lookup = method === "eth_getTransactionByHash";
    if (receipt) history?.receipts?.add(params[0]);
    if ((receipt && fault === "receipt") || (lookup && fault === "lookup")) return void res.writeHead(503).end();
    if (method === "eth_getLogs" && history?.failLogsThrough && BigInt(params[0].toBlock) <= history.failLogsThrough) {
      return void res.writeHead(503).end();
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc) });
    const reply = JSON.parse(await upstream.text());
    if (method === "eth_getBlockByNumber" && params[0] === "safe" && fault === "safe") reply.result = null;
    // Only the first numbered read is stale. Safe and the final check agree.
    if (numbered && stale && params[0] === stale.number) {
      reply.result = stale.block;
      stale = undefined;
    }
    if (method === "eth_getBlockReceipts" && history?.fallback && BigInt(params[0]) === history.fallback) {
      reply.result = null;
    }
    // The receipt and its full block agree with each other. Safe and ordinary
    // numbered reads keep the actual Anvil chain.
    if (receipt && fork && params[0] === fork.hash) {
      reply.result.blockHash = communityId;
      for (const log of reply.result.logs) log.blockHash = communityId;
    }
    if (history && method === "eth_getBlockByNumber" && params[0].startsWith("0x")) {
      const height = BigInt(params[0]);
      if (height >= history.from) {
        history.reads.add(height);
        if (height === history.sever) reply.result.parentHash = communityId;
        if (height === history.replace) reply.result.hash = communityId;
        if (history.ms) await delay(history.ms);
        if (height === history?.pauseAt && pause) await pause();
      }
    }
    if (method === "eth_getBlockByNumber" && checkpoint && params[0] === checkpoint.number) {
      if (checkpoint.missing === "block") reply.result = null;
      else reply.result.transactions = [];
    }
    if (method === "eth_getBlockByNumber" && fork?.numbered && params[0] === fork.number && !params[1]) {
      reply.result.hash = communityId;
    }
    if (method === "eth_getBlockByNumber" && params[1]) {
      if (fork && params[0] === fork.number) {
        reply.result.hash = communityId;
        for (const tx of reply.result.transactions) tx.blockHash = communityId;
      }
      if (omit) for (const tx of reply.result.transactions) {
        if (tx.hash === omit.hash) delete tx[omit.field];
      }
    }
    if (receipt && history?.truncateOnce && params[0] === history.truncateOnce) {
      reply.result.logs.pop();
      history.truncateOnce = undefined;
    }
    if (receipt && fault === "orphan") reply.result.blockHash = communityId;
    if (receipt && fault === "status") delete reply.result.status;
    if (receipt && (fault === "missing" || history?.dropReceipt === params[0])) reply.result = null;
    if (lookup && alter) Object.assign(reply.result, alter);
    if (lookup && fault === "absent") reply.result = null;
    if (method === "eth_getTransactionCount" && fault === "count") reply.result = null;
    if (lookup && pause) await pause();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  const endpoint = new URL(stack.rpcUrl);
  await new Promise<void>(resolve => server.listen(0, endpoint.hostname, resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  endpoint.port = String(address.port);
  const entranceLabel = () => null;
  async function post(route: string, body: unknown, status: number | null = 200) {
    const request = new Request(`https://operator.example/api/pirate-names/operator/tlds/${tld}/write-${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await operatorWriteApi(request, { ...paths, entranceLabel, surface: "manage",
      authenticate: async () => "operator", plans: plans(),
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl: endpoint.href, rpcRetry: { maxRetries: 0, attemptTimeoutMs: 15_000, maxTotalMs: 15_000 } } });
    assert.ok(response);
    const value = JSON.parse(await response.text());
    if (status === null) assert.ok(response.status === 200 || response.status === 409, JSON.stringify(value));
    else assert.equal(response.status, status, JSON.stringify(value));
    if (value.status !== "ready") assert.equal(value.call, undefined);
    if (value.evidence) assert.ok(["waiting", "conflict"].includes(value.status));
    return value;
  }
  async function review() {
    const options = { ...paths, entranceLabel, sourceOptions: await stack.sourceOptions() };
    while (!(await syncOperatorPolicyIndex(options, tld)).snapshotReady) { /* catch up */ }
    const safe = await publicClient.getBlock({ blockTag: "safe" });
    return { operator, enrollmentEpoch: 1, safeBlockNumber: String(safe.number), safeBlockHash: safe.hash };
  }
  const preview = async (changes: unknown) => post("preview", { changes, review: await review() });
  const resume = (planId: Hex, transactionHash?: Hex, status = 200) => post("resume", { planId, transactionHash }, status);
  const send = (data: Hex, gas = "0x100000") => publicClient.request({ method: "eth_sendTransaction",
    params: [{ from: operator, to: registry, data, gas }] } as never) as Promise<Hex>;
  function delayLookup() {
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pause = () => { pause = undefined; paused.resolve(); return release.promise; };
    return { paused: paused.promise, release: release.resolve };
  }
  await testClient.setAutomine(false);

  await t.test("only the exact call supplies a nonce and spending it elsewhere settles nothing", async () => {
    const { planId, call } = await preview({ royaltyBps: 120 });
    const hash = await send(call.data);
    const tx = await publicClient.getTransaction({ hash });
    const attempt = { transactionHash: hash, stepIndex: 0 };
    for (fault of ["receipt", "lookup"] as const) {
      assert.deepEqual((await resume(planId, hash)).evidence, { ...attempt, state: "unknown" });
    }
    fault = undefined;
    for (alter of [{ hash: communityId }, { chainId: "0x1" }, { value: "0x1" }, { input: "0x" },
      { to: operator }, { from: registry }, { nonce: null }, { blockNumber: "0x1" }]) {
      assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "unknown" });
    }
    alter = undefined;
    fault = "absent";
    assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "absent" });
    fault = undefined;
    const nonce = String(tx.nonce);
    assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "unmined", nonce });
    await testClient.dropTransaction({ hash });
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "absent", nonce, nonceSpent: false });
    }
    fault = "count";
    assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "absent", nonce });
    fault = undefined;
    const replacement = await send("0x");
    await stack.settle();
    assert.equal((await publicClient.getTransaction({ hash: replacement })).nonce, tx.nonce);
    assert.deepEqual((await resume(planId)).evidence, { ...attempt, state: "absent", nonce, nonceSpent: true });
    assert.equal(plans().get(planId)?.pending, hash);
    assert.equal((await resume(planId, replacement, 409)).error, "replacement_requires_review");
  });

  await t.test("late lookup cannot overwrite a canonical step or lend its nonce to the next step", async () => {
    const { planId, call } = await preview({ royaltyBps: 250, salesEnabled: true });
    lag = numberToHex((await publicClient.getBlock({ blockTag: "safe" })).number);
    const hash = await send(call.data);
    const { paused, release } = delayLookup();
    const slow = resume(planId, hash);
    await paused;
    try {
      await stack.settle();
      const nonce = String((await publicClient.getTransaction({ hash })).nonce);
      const included = { transactionHash: hash, stepIndex: 0, state: "included", nonce };
      assert.deepEqual((await resume(planId)).evidence, included);
      lag = undefined;
      fault = "missing";
      assert.deepEqual((await resume(planId)).evidence, included);
      fault = undefined;
      await review();
      const second = await resume(planId);
      assert.equal(second.completed, 1);
      assert.equal(second.call.method, "setSalesEnabled");
      release();
      assert.equal((await slow).evidence, undefined);
      assert.equal(plans().get(planId)?.pending, null);
      const next = await send(second.call.data);
      fault = "lookup";
      assert.deepEqual((await resume(planId, next)).evidence, { transactionHash: next, stepIndex: 1, state: "unknown" });
      fault = undefined;
      assert.equal((await resume(planId, hash)).evidence, undefined);
      await stack.settle();
      await review();
      const done = await resume(planId);
      assert.equal(done.status, "complete");
      assert.deepEqual(done.confirmed.map((pin: { hashTx: Hex }) => pin.hashTx), [hash, next]);
      assert.equal(done.evidence, undefined);
    } finally { release(); }
  });

  await t.test("only the exact safe revert gets evidence and the original conflict remains", async () => {
    const body = { review: await review(), changes: { royaltyBps: 310 } };
    const { planId, call } = await post("preview", body);
    const other = await preview({ royaltyBps: 311 });
    lag = numberToHex((await publicClient.getBlock({ blockTag: "safe" })).number);
    const hash = await send(call.data, "0x6000");
    await stack.settle();
    assert.equal((await publicClient.getTransactionReceipt({ hash })).status, "reverted");
    assert.equal((await resume(planId, hash)).evidence.state, "included");
    lag = undefined;
    for (fault of ["orphan", "status"] as const) {
      assert.equal((await resume(planId)).evidence.state, "unknown");
    }
    fault = undefined;
    assert.equal((await resume(other.planId, hash, 409)).evidence, undefined);
    for (let i = 0; i < 2; i++) {
      const result = i === 0 ? await resume(planId, undefined, 409) : await post("preview", body, 409);
      assert.equal(result.error, "transaction_mismatch");
      assert.deepEqual(result.evidence, { transactionHash: hash, stepIndex: 0, state: "reverted",
        nonce: String((await publicClient.getTransaction({ hash })).nonce) });
    }
    assert.equal(plans().get(planId)?.pending, hash);
  });

  for (const earlier of [false, true]) {
    await t.test(`a forked receipt and full block cannot prove a revert ${earlier ? "below" : "at"} safe`, async context => {
      context.after(() => { fork = undefined; lag = undefined; });
      const { planId, call } = await preview({ royaltyBps: earlier ? 321 : 320 });
      const hash = await send(call.data, "0x6000");
      await stack.settle();
      const receipt = await publicClient.getTransactionReceipt({ hash });
      assert.equal(receipt.status, "reverted");
      if (earlier) await stack.settle();
      const height = earlier ? receipt.blockNumber + 2n : receipt.blockNumber;
      lag = numberToHex(height);
      fork = { hash, number: numberToHex(receipt.blockNumber) };
      assert.deepEqual((await resume(planId, hash)).evidence, { transactionHash: hash, stepIndex: 0, state: "unknown" });
      assert.equal(plans().get(planId)?.pending, hash);
      assert.equal(plans().get(planId)?.conflict, undefined);
      if (earlier) {
        // Even if the numbered block joins the fork, its child still points at the real parent.
        fork.numbered = true;
        assert.equal((await resume(planId)).evidence.state, "unknown");
        assert.equal(plans().get(planId)?.conflict, undefined);
      }
      fork = undefined;
      assert.equal((await resume(planId, undefined, 409)).evidence.state, "reverted");
    });
  }

  for (const revert of [true, false]) {
    await t.test(`incomplete transaction identity can recover after restart on ${revert ? "revert" : "success"}`, async context => {
      context.after(() => { omit = undefined; });
      const { planId, call } = await preview({ royaltyBps: revert ? 330 : 331 });
      const hash = await send(call.data, revert ? "0x6000" : undefined);
      await stack.settle();
      const receipt = await publicClient.getTransactionReceipt({ hash });
      assert.equal(receipt.status, revert ? "reverted" : "success");
      for (const field of ["chainId", "from", "to", "value", "input", "nonce"]) {
        omit = { hash, field };
        assert.deepEqual((await resume(planId, hash)).evidence, { transactionHash: hash, stepIndex: 0, state: "unknown" });
        assert.equal(plans().get(planId)?.pending, hash);
        assert.equal(plans().get(planId)?.conflict, undefined);
      }
      omit = undefined;
      await review();
      const corrected = await resume(planId, undefined, revert ? 409 : 200);
      if (revert) assert.equal(corrected.evidence.state, "reverted");
      else {
        assert.equal(corrected.status, "complete");
        assert.equal(corrected.confirmed[0].hashTx, hash);
      }
    });
  }

  await t.test("a delayed old revert makes bounded progress across restarts and a growing safe head", async context => {
    const { planId, call } = await preview({ royaltyBps: 341 });
    const snapshot = await testClient.snapshot();
    context.after(async () => { history = undefined; await testClient.revert({ id: snapshot }); });
    const hash = await send(call.data, "0x6000");
    await stack.settle();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    assert.equal(receipt.status, "reverted");
    await testClient.mine({ blocks: 602 });
    const target = await publicClient.getBlock({ blockTag: "safe" });
    assert.ok(target.number > receipt.blockNumber + 600n);
    const reads = new Set<bigint>();
    history = { from: receipt.blockNumber, reads, ms: 0 };
    async function visit() {
      reads.clear();
      const start = performance.now();
      const result = await post("resume", { planId, transactionHash: hash }, null);
      const elapsed = Math.round(performance.now() - start);
      assert.ok(reads.size <= 70, `${reads.size} heights in ${elapsed} ms`);
      assert.ok(elapsed < 10_000, `poll took ${elapsed} ms`);
      assert.equal(plans().get(planId)?.pending, hash);
      return result;
    }
    const first = await visit();
    assert.equal(first.status, "waiting");
    const cursor = [...reads].filter(n => n < target.number).reduce((a, b) => a > b ? a : b);
    assert.ok(cursor > receipt.blockNumber);
    await stack.settle();
    // Interrupt the next visit after two more links. A later handle
    // must revalidate that new checkpoint, not restart the entire proof.
    history.pauseAt = cursor + 3n;
    const { paused, release } = delayLookup();
    const interrupted = visit();
    try {
      await Promise.race([paused, interrupted.then(() => assert.fail("did not reach the next link"))]);
      assert.equal((await interrupted).evidence.state, "unknown");
    } finally { release(); }
    history.replace = cursor + 2n;
    assert.equal((await visit()).evidence.state, "unknown");
    assert.ok(reads.has(history.replace));
    assert.equal(plans().get(planId)?.conflict, undefined);
    history.replace = undefined;
    history.ms = 20;
    let done;
    let anchor = target.number;
    for (let i = 0; i < 16; i++) {
      await stack.settle();
      if (i === 0) anchor = (await publicClient.getBlock({ blockTag: "safe" })).number;
      done = await visit();
      if (done.status === "conflict") break;
      assert.equal(done.status, "waiting");
    }
    assert.equal(done.evidence.state, "reverted");
    const version = plans().get(planId)?.version;
    await stack.settle();
    assert.equal((await visit()).evidence.state, "reverted");
    assert.equal(plans().get(planId)?.version, version);
    assert.ok(reads.size < 10);
    history.replace = anchor;
    assert.equal((await visit()).evidence, undefined);
  });

  await t.test("a forked successful receipt with matching logs cannot complete the plan", async context => {
    context.after(() => { fork = undefined; });
    const { planId, call } = await preview({ royaltyBps: 342 });
    const hash = await send(call.data);
    await stack.settle();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    await review();
    fork = { hash, number: numberToHex(receipt.blockNumber) };
    const result = await resume(planId, hash);
    assert.equal(result.status, "waiting");
    assert.equal(result.evidence.state, "unknown");
    assert.equal(plans().get(planId)?.pending, hash);
    fork = undefined;
    assert.equal((await resume(planId)).status, "complete");
  });

  await t.test("a lost final reply cannot settle an orphaned royalty change", async context => {
    context.after(() => {
      fault = undefined;
      lag = undefined;
      stale = undefined;
      db.exec("UPDATE pirate_v4_tlds SET claims_enabled=1");
    });
    const body = { review: await review(), changes: { royaltyBps: 401 } };
    const { planId, call } = await post("preview", body);
    const id = await testClient.snapshot();
    const hash = await send(call.data);
    await stack.settle();
    await resume(planId, hash); // The caller never received the final reply.
    const saved = plans().get(planId)!;
    const last = saved.confirmed[0];
    assert.equal(last.hashTx, hash);
    const number = numberToHex(last.number);
    const block = await publicClient.request({ method: "eth_getBlockByNumber", params: [number, false] });
    assert.ok(block);
    assert.equal(block.hash, last.hash);
    assert.equal(block.transactions[last.transactionIndex], hash);
    await testClient.revert({ id });
    await stack.settle();
    assert.equal((await publicClient.getBlock({ blockNumber: saved.pin.number })).hash, saved.pin.hash);
    assert.notEqual((await publicClient.getBlock({ blockNumber: last.number })).hash, last.hash);
    for (const result of [await resume(planId, hash), await resume(planId), await post("preview", body)]) {
      assert.deepEqual([result.status, result.reason], ["waiting", "checkpoint_orphaned"]);
      assert.equal(result.planId, planId);
    }
    await context.test("an outage after the orphan check cannot restore completion", async () => {
      fault = "safe";
      const result = await resume(planId, hash, 503);
      fault = undefined;
      assert.equal(result.status, "waiting");
      assert.equal(result.planId, planId);
      assert.equal(result.confirmed[0].hashTx, hash);
    });

    db.exec("UPDATE pirate_v4_tlds SET claims_enabled=0");
    for (const height of [last.number, last.number + 1n]) {
      const equal = height === last.number;
      await context.test(`a stale numbered block cannot override the safe ${equal ? "hash" : "parent"}`, async () => {
        const safe = await publicClient.getBlock({ blockNumber: height });
        assert.notEqual(equal ? safe.hash : safe.parentHash, last.hash);
        lag = numberToHex(height);
        stale = { number, block };
        const result = await resume(planId, hash);
        assert.deepEqual([result.status, result.reason], ["waiting", "checkpoint_orphaned"]);
        assert.equal(result.planId, planId);
      });
    }
    assert.deepEqual(plans().get(planId), saved);
  });

  await t.test("a completed save waits for its checkpoint and still reports later policy drift", async context => {
    context.after(() => { lag = undefined; checkpoint = undefined; db.exec("UPDATE pirate_v4_tlds SET claims_enabled=1"); });
    const { planId, call } = await preview({ royaltyBps: 402 });
    const hash = await send(call.data);
    await stack.settle();
    await stack.settle();
    await review();
    await resume(planId, hash);
    const saved = plans().get(planId)!;
    assert.equal(saved.confirmed[0].hashTx, hash);
    lag = numberToHex(saved.pin.number);
    const behind = await resume(planId);
    lag = undefined;
    const number = numberToHex(saved.confirmed[0].number);
    checkpoint = { number, missing: "block" };
    const missing = await resume(planId, hash);
    checkpoint = { number, missing: "transaction" };
    const empty = await resume(planId);
    db.exec("UPDATE pirate_v4_tlds SET claims_enabled=0");
    const changed = await resume(planId);
    checkpoint = undefined;
    for (const result of [behind, missing, empty, changed]) {
      assert.equal(result.status, "waiting");
      assert.equal(result.planId, planId);
    }
    assert.deepEqual(plans().get(planId), saved);
    const drift = await resume(planId);
    assert.deepEqual([drift.status, drift.drift, drift.confirmed[0].hashTx], ["complete", true, hash]);
    db.exec("UPDATE pirate_v4_tlds SET claims_enabled=1");
    const recovered = await resume(planId, hash);
    assert.deepEqual([recovered.status, recovered.drift, recovered.confirmed[0].hashTx], ["complete", false, hash]);
  });

  await t.test("a long first step stays held until the intervening event scan succeeds", async context => {
    context.after(() => { history = undefined; });
    const first = await preview({ royaltyBps: 343, sellers: [{ address: stack.accounts.memberB.address, allowed: true }] });
    assert.equal(first.call.method, "setRoyaltyBps");
    const hash = await send(first.call.data);
    await stack.settle();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    await testClient.mine({ blocks: 80 });
    const safe = await review();
    const reads = new Set<bigint>();
    history = { from: receipt.blockNumber, reads, ms: 0, pauseAt: receipt.blockNumber + 1n };
    const { paused, release } = delayLookup();
    const late = resume(first.planId, hash);
    try {
      await Promise.race([paused, late.then(() => assert.fail("did not start the parent walk"))]);
      const next = await resume(first.planId);
      assert.equal(next.status, "waiting");
      assert.equal(next.evidence.state, "included");
    } finally { release(); }
    assert.equal((await late).reason, "progress_changed");
    reads.clear();
    history.failLogsThrough = BigInt(safe.safeBlockNumber);
    const held = await resume(first.planId);
    assert.equal(held.reason, "incomplete_logs");
    assert.equal(held.call, undefined);
    assert.equal(plans().get(first.planId)?.pending, hash);
    assert.ok(reads.has(receipt.blockNumber + 1n));
    history.failLogsThrough = undefined;
    reads.clear();
    const partial = await resume(first.planId);
    assert.equal(partial.status, "waiting");
    assert.equal(plans().get(first.planId)?.pending, hash);
    assert.ok(reads.size <= 70);
    assert.ok(!reads.has(receipt.blockNumber + 1n), "retry the missing logs without losing the verified receipts");
    reads.clear();
    const next = await resume(first.planId);
    assert.equal(next.completed, 1);
    assert.equal(next.confirmed[0].hashTx, hash);
    assert.equal(next.call.method, "setSeller");
    assert.equal(plans().get(first.planId)?.pending, null);
    assert.ok(!reads.has(receipt.blockNumber + 1n));
    assert.ok(reads.size < 70);

    // Lose the ready response. Neither form of resume may have to repeat the scan.
    for (const hint of [hash, undefined]) {
      reads.clear();
      const retry = await resume(first.planId, hint);
      assert.deepEqual(retry.call, next.call);
      assert.ok(reads.size < 10, `ready replay read ${reads.size} heights`);
    }

    // Even one 16-block range at this latency takes longer than a poll.
    await testClient.mine({ blocks: 24 });
    await review();
    history.ms = 130;
    let refreshed;
    for (let i = 0; i < 6; i++) {
      reads.clear();
      const start = performance.now();
      refreshed = await resume(first.planId, hash);
      assert.ok(performance.now() - start < 10_000);
      assert.ok(reads.size <= 20);
      if (i === 0) assert.equal(refreshed.reason, "incomplete_logs");
      if (refreshed.status === "ready") break;
      assert.equal(refreshed.status, "waiting");
    }
    assert.deepEqual(refreshed.call, next.call);

    // A different step must start with its own proof, even on the same plan.
    history = undefined;
    const last = await send(next.call.data);
    await stack.settle();
    await testClient.mine({ blocks: 150 });
    await review();
    const height = (await publicClient.getTransactionReceipt({ hash: last })).blockNumber;
    history = { from: height, reads, ms: 0 };
    let result;
    for (let i = 0; i < 5; i++) {
      reads.clear();
      result = await resume(first.planId, last);
      assert.ok(reads.size <= 70);
      if (result.status === "complete") break;
      assert.equal(result.status, "waiting");
      assert.equal(plans().get(first.planId)?.pending, last);
    }
    assert.equal(result.status, "complete");
    assert.deepEqual(result.confirmed.map((pin: { hashTx: Hex }) => pin.hashTx), [hash, last]);
  });

  await t.test("a reversed seller change in an earlier chunk still blocks the next call", async context => {
    const seller = stack.accounts.memberB.address;
    const plan = await preview({ sellers: [{ address: seller, allowed: false }], royaltyBps: 344 });
    assert.equal(plan.call.method, "setSeller");
    const hash = await send(plan.call.data);
    await stack.settle();
    await testClient.setAutomine(true);
    context.after(() => testClient.setAutomine(false));
    await stack.writeReg(0, "setSeller", [namespaceId, seller, true]);
    await stack.writeReg(0, "setSeller", [namespaceId, seller, false]);
    await testClient.mine({ blocks: 90 });
    await review();
    assert.equal((await resume(plan.planId, hash)).status, "waiting");
    assert.equal((await resume(plan.planId)).status, "waiting");
    const blocked = await resume(plan.planId, undefined, 409);
    assert.equal(blocked.error, "intervening_change");
    assert.equal(plans().get(plan.planId)?.pending, hash);
  });

  await t.test("a truncated repeated log cannot strand the next settings call", async context => {
    context.after(() => { history = undefined; });
    const plan = await preview({ royaltyBps: 354, sellers: [{ address: stack.accounts.memberB.address, allowed: true }] });
    // Anvil creation code emits two identical LOG0 events. Omitting the
    // second event leaves the receipt bloom unchanged.
    const other = await publicClient.request({ method: "eth_sendTransaction",
      params: [{ from: operator, data: "0x60006000a060006000a000", gas: "0x100000" }] } as never) as Hex;
    const hash = await send(plan.call.data);
    await stack.settle();
    const { blockNumber, logs } = await publicClient.getTransactionReceipt({ hash: other });
    const royalty = await publicClient.getTransactionReceipt({ hash });
    assert.equal(royalty.blockNumber, blockNumber);
    assert.deepEqual(logs.map(log => log.logIndex), [0, 1]);
    assert.equal(royalty.logs[0].logIndex, 2);
    await review();
    const receipts = new Set<Hex>();
    history = { from: blockNumber, reads: new Set(), ms: 0, fallback: blockNumber, receipts, truncateOnce: other };
    const held = await resume(plan.planId, hash);
    assert.equal(held.reason, "incomplete_logs");
    assert.equal(plans().get(plan.planId)?.pending, hash);
    assert.equal(history.truncateOnce, undefined);
    receipts.clear();
    const ready = await resume(plan.planId);
    assert.equal(ready.call?.method, "setSeller");
    assert.equal(ready.confirmed[0].hashTx, hash);
    assert.ok(receipts.has(other));
  });

  await t.test("a busy block can finish via individual receipts across polls", async context => {
    context.after(() => { history = undefined; });
    const plan = await preview({ royaltyBps: 355, sellers: [{ address: stack.accounts.memberB.address, allowed: true }] });
    const hash = await send(plan.call.data);
    const hashes = [hash];
    for (let i = 0; i < 63; i++) {
      hashes.push(await publicClient.request({ method: "eth_sendTransaction",
        params: [{ from: operator, to: operator, value: "0x0", gas: "0x5208" }] } as never) as Hex);
    }
    await stack.settle();
    const { blockNumber } = await publicClient.getTransactionReceipt({ hash });
    assert.equal((await publicClient.getBlock({ blockNumber })).transactions.length, 64);
    await review();
    const receipts = new Set<Hex>();
    history = { from: blockNumber, reads: new Set(), ms: 0, fallback: blockNumber, receipts };
    const pending = await resume(plan.planId, hash);
    assert.equal(pending.reason, "incomplete_logs");
    assert.ok(receipts.size < hashes.length);
    // Interrupt the remaining individual receipts, then make one already
    // checked slot unavailable. Recovery must not depend on re-reading it.
    history.dropReceipt = hashes.at(-1);
    assert.equal((await resume(plan.planId)).reason, "incomplete_logs");
    assert.ok(receipts.has(hashes.at(-1)!));
    history.dropReceipt = hashes[1];
    let ready;
    for (let i = 0; i < 4; i++) {
      ready = await resume(plan.planId);
      if (ready.status === "ready") break;
      assert.equal(ready.reason, "incomplete_logs");
    }
    assert.equal(ready.call?.method, "setSeller");
    assert.deepEqual(receipts, new Set(hashes));
  });

  for (const revert of [false, true]) {
    await t.test(`a disconnected new safe head cannot prove an old ${revert ? "revert" : "success"}`, async context => {
      context.after(() => { history = undefined; });
      const { planId, call } = await preview({ royaltyBps: revert ? 357 : 356 });
      const hash = await send(call.data, revert ? "0x6000" : undefined);
      await stack.settle();
      await testClient.mine({ blocks: 70 });
      const { blockNumber } = await publicClient.getTransactionReceipt({ hash });
      const anchor = (await publicClient.getBlock({ blockTag: "safe" })).number;
      assert.equal((await resume(planId, hash)).status, "waiting");
      await stack.settle();
      const safe = await review();
      assert.equal(BigInt(safe.safeBlockNumber), anchor + 2n);
      history = { from: blockNumber, reads: new Set(), ms: 0, sever: anchor + 1n };
      const waiting = await resume(planId);
      assert.equal(waiting.status, "waiting");
      assert.equal(waiting.evidence.state, "unknown");
      assert.equal(plans().get(planId)?.pending, hash);
      assert.equal(plans().get(planId)?.conflict, undefined);
      history.sever = undefined;
      assert.equal((await resume(planId)).status, "waiting");
      const result = await resume(planId, undefined, revert ? 409 : 200);
      if (revert) assert.equal(result.evidence.state, "reverted");
      else assert.equal(result.status, "complete");
    });
  }

  await t.test("one fixed newer witness finishes even if later heads grow faster than polls", async () => {
    const plan = await preview({ royaltyBps: 360 });
    const hash = await send(plan.call.data, "0x6000");
    await stack.settle();
    await testClient.mine({ blocks: 70 });
    assert.equal((await resume(plan.planId, hash)).status, "waiting");
    await testClient.mine({ blocks: 100 });
    assert.equal((await resume(plan.planId)).status, "waiting");
    await testClient.mine({ blocks: 100 });
    assert.equal((await resume(plan.planId, undefined, 409)).evidence.state, "reverted");
  });

  await t.test("a late mismatch cannot report a stale conflict", async context => {
    context.after(() => { history = undefined; });
    const plan = await preview({ royaltyBps: 358 });
    const hash = await send("0x");
    await stack.settle();
    const { blockNumber } = await publicClient.getTransactionReceipt({ hash });
    history = { from: blockNumber, reads: new Set(), ms: 0, pauseAt: blockNumber };
    const { paused, release } = delayLookup();
    const late = resume(plan.planId, hash);
    try {
      await Promise.race([paused, late.then(() => assert.fail("no block read"))]);
      assert.equal((await resume(plan.planId, communityId, 409)).error, "replacement_requires_review");
    } finally { release(); }
    assert.equal((await late).reason, "progress_changed");
    assert.equal(plans().get(plan.planId)?.conflict, "replacement_requires_review");
  });

  await t.test("gifts have no settings evidence and an enrollment change discards an in-flight observation", async () => {
    const gift = await preview({ gift: { label: "cargo", recipient: stack.accounts.memberA.address } });
    assert.equal((await resume(gift.planId, communityId)).evidence, undefined);
    const { planId, call } = await preview({ royaltyBps: 410 });
    const hash = await send(call.data);
    const { paused, release } = delayLookup();
    const slow = resume(planId, hash, 409);
    await paused;
    db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
    release();
    const result = await slow;
    assert.equal(result.error, "snapshot_changed");
    assert.equal(result.evidence, undefined);
    assert.equal(plans().get(planId)?.pending, hash);
  });
});
