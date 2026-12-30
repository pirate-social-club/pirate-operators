// Missing, unreadable or unrelated transactions cannot resolve a save. A stale
// read cannot restore a pending step or attach evidence to a different scope.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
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
  let fault: "receipt" | "lookup" | "orphan" | "status" | "missing" | "absent" | "count" | undefined;
  let alter: Record<string, unknown> | undefined;
  let fork: { hash: Hex; number: Hex; numbered?: boolean } | undefined;
  let omit: { hash: Hex; field: string } | undefined;
  let pause: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    const { method, params } = rpc;
    assert.match(method, /^eth_(chainId|get[A-Za-z]+|call)$/);
    if (method === "eth_getBlockByNumber" && params[0] === "safe" && lag) params[0] = lag;
    const receipt = method === "eth_getTransactionReceipt" && params[0] !== stack.source.deployment.transactionHash;
    const lookup = method === "eth_getTransactionByHash";
    if ((receipt && fault === "receipt") || (lookup && fault === "lookup")) return void res.writeHead(503).end();
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc) });
    const reply = JSON.parse(await upstream.text());
    // The receipt and its full block agree with each other. Safe and ordinary
    // numbered reads keep the actual Anvil chain.
    if (receipt && fork && params[0] === fork.hash) reply.result.blockHash = communityId;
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
    if (receipt && fault === "orphan") reply.result.blockHash = communityId;
    if (receipt && fault === "status") delete reply.result.status;
    if (receipt && fault === "missing") reply.result = null;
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
  async function post(route: string, body: unknown, status = 200) {
    const request = new Request(`https://operator.example/api/pirate-names/operator/tlds/${tld}/write-${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await operatorWriteApi(request, { ...paths, entranceLabel, surface: "manage",
      authenticate: async () => "operator", plans: plans(),
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl: endpoint.href, rpcRetry: { maxRetries: 0, attemptTimeoutMs: 15_000, maxTotalMs: 15_000 } } });
    assert.ok(response);
    const value = JSON.parse(await response.text());
    assert.equal(response.status, status, JSON.stringify(value));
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
