// A stale or ambiguous review must never hand out a call. Exercise canonical
// evidence, interrupted batches, hold bypasses and gift ownership on real V5.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { decodeFunctionData, getAddress, zeroAddress, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { sqliteWritePlans } from "../packages/community-names/operator-write-store.ts";
import { planTldOpenV5 } from "../packages/community-names/tld-admission.ts";
import { claimTypedDataV4, type SharedV4QuoteSnapshot } from "../packages/community-names/v4-claims.ts";
import { sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi as abi } from "../packages/community-names/v4-source.ts";
import { operatorWriteApi, type OperatorWriteOptions } from "../services/pirate-operator-write-api.ts";

const communityId: Hex = `0x${"ab".repeat(32)}`;
const pair = (primary = "not_for_sale", renewal = "100000") => ({ primary, renewal });
const block = (label: string) => ({ label, price: pair() });

test("C2 unsigned operator writes and canonical resume", { timeout: 150_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "write-preview-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const policyDbPath = join(dir, "index.sqlite");
  const plansPath = join(dir, "plans.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  const { admin, memberA, memberB, treasury, operatorB } = stack.accounts;
  const operator = admin.address, wallet = memberA.address, seller = memberB.address;
  const { namespaceId: ns, attestation } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "fleet", scopeTag: "fixture",
    premiumLabels: [{ label: "port", price: 7n }], reservedLabels: ["hold", "club"],
  });
  const split = await stack.admitTld({ tld: "reef", communityId, authTag: "reef",
    scopeTag: "split", operatorIndex: 7 });
  for (const [i, tld] of ["fleet", "reef", "staged"].entries()) {
    db.prepare(`INSERT INTO pirate_v4_tlds
      (tld, namespace_id, sort_order, claims_enabled, retired, updated_at_ms) VALUES (?, ?, ?, 1, 0, 0)`)
      .run(tld, sharedNamespaceIdFor(tld), i);
  }

  // Relay only reads from the handler. The driver alone uses the fixture wallet.
  let simulations = 0, forbidden = 0;
  let corrupt: "orphan" | "truncate" | "outage" | "hideLogs" | "hideBoth" | "badBloom" | "fallback" | undefined;
  let lag: string | undefined;
  let submitted: string | undefined;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const rpc = JSON.parse(body);
    const { method, params } = rpc;
    if (method === "eth_getBlockByNumber" && params[0] === "safe" && lag) params[0] = lag;
    if (!/^eth_(chainId|get[A-Za-z]+|call)$/.test(method)) {
      forbidden++;
      res.writeHead(403).end();
      return;
    }
    if (method === "eth_call" && params[0].from) {
      simulations++;
      assert.equal(getAddress(params[0].from), operator);
      assert.equal(params[1].requireCanonical, true);
    }
    if (corrupt === "outage") return void res.writeHead(503).end("private detail");
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc) });
    const result = JSON.parse(await upstream.text());
    if (method === "eth_getLogs" && (corrupt === "hideLogs" || corrupt === "hideBoth")) result.result = [];
    if (method === "eth_getBlockReceipts" && result.result?.length) {
      if (corrupt === "hideBoth") for (const receipt of result.result) receipt.logs = [];
      if (corrupt === "badBloom") result.result[0].logsBloom = "0x" + "00".repeat(256);
      if (corrupt === "fallback") result.result = null;
    }
    if (method === "eth_getTransactionReceipt" && submitted && params[0] === submitted) {
      if (corrupt === "orphan") result.result.blockHash = communityId;
      if (corrupt === "truncate") result.result.logs.pop();
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  const endpoint = new URL(stack.rpcUrl);
  await new Promise<void>(resolve => server.listen(0, endpoint.hostname, resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  endpoint.port = String(address.port);
  async function options(): Promise<OperatorWriteOptions> {
    return {
      claimsDbPath, policyDbPath, communityId, surface: "manage",
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl: endpoint.href, rpcRetry: { maxRetries: 0 } },
      entranceLabel: tld => tld === "fleet" ? "club" : null,
      authenticate: async req => req.headers.get("authorization") === "operator" ? "operator"
        : req.headers.has("authorization") ? "forbidden" : "unauthenticated",
      // Open a fresh handle for every request to exercise durable restart.
      plans: sqliteWritePlans(plansPath),
    };
  }
  async function post(body: unknown, code = 200, route = "preview", tld = "fleet",
                      patch: Partial<OperatorWriteOptions> = {}, auth = "operator", method = "POST") {
    const request = new Request("https://operator.example/api/pirate-names/operator/tlds/" + tld + "/write-" + route, {
      method, headers: { "content-type": "application/json", ...(auth && { authorization: auth }) },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    });
    const before = simulations;
    const response = await operatorWriteApi(request, { ...await options(), ...patch });
    assert.ok(response);
    const text = await response.text();
    assert.equal(response.status, code, text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    if (code === 405) assert.equal(response.headers.get("allow"), "POST");
    for (const secret of [dir, endpoint.href, stack.rpcUrl, "private detail"]) assert.ok(!text.includes(secret));
    const value = JSON.parse(text);
    if (value.status === "ready") {
      const { call } = value;
      assert.equal(simulations, before + 1);
      assert.deepEqual([call.from, call.to, call.chainId, call.value], [operator, getAddress(stack.registry), 31337, "0"]);
      const decoded = decodeFunctionData({ abi, data: call.data });
      assert.equal(decoded.functionName, call.method);
      assert.equal(decoded.args?.[0], sharedNamespaceIdFor(tld));
      assert.equal(text.match(/"data":/g)?.length, 1);
      assert.equal(value.freshPreSignCheckRequired, true);
    } else {
      assert.ok(!("call" in value));
    }
    assert.equal(forbidden, 0);
    return value;
  }
  async function snapshot(tld = "fleet") {
    const opts = await options();
    const index = { ...opts, sourceOptions: await stack.sourceOptions() };
    let tip = await syncOperatorPolicyIndex(index, tld);
    while (!tip.snapshotReady) tip = await syncOperatorPolicyIndex(index, tld);
    const safe = await stack.publicClient.getBlock({ blockTag: "safe" });
    const row = db.prepare("SELECT enrollment_epoch FROM pirate_v4_tlds WHERE tld=?").get(tld)!;
    return { safeBlockHash: safe.hash, safeBlockNumber: String(safe.number),
      operator: tld === "reef" ? operatorB.address : operator, enrollmentEpoch: row.enrollment_epoch };
  }
  const preview = async (changes: unknown, code = 200, patch: Partial<OperatorWriteOptions> = {}) =>
    post({ review: await snapshot(), changes }, code, "preview", "fleet", patch);
  const resume = (planId: string, transactionHash?: string, code = 200) =>
    post({ planId, transactionHash }, code, "resume");
  const execute = async (call: { data: Hex; method: string }, method: string, tld = "fleet") => {
    const decoded = decodeFunctionData({ abi, data: call.data });
    assert.equal(decoded.functionName, method);
    const tx = await stack.writeReg(0, method, decoded.args!);
    await stack.settle();
    await snapshot(tld);
    return tx.transactionHash;
  };
  const apply = async (changes: unknown, method: string) => {
    const plan = await preview(changes);
    const hash = await execute(plan.call, method);
    const done = await resume(plan.planId, hash);
    assert.equal(done.status, "complete");
    return done;
  };
  const royalty = { royaltyBps: 10000 };
  const gift = (label: string, recipient: string = wallet) => ({ gift: { label, recipient } });
  const sellerEdit = (allowed: boolean, address = seller) => ({ sellers: [{ address, allowed }] });

  await t.test("strict boundaries, canonical aliases, scope and surface", async () => {
    const review = await snapshot();
    for (const route of ["preview", "resume"]) {
      await post({}, 401, route, "fleet", {}, "");
      await post({}, 403, route, "fleet", {}, "member");
      await post({}, 405, route, "fleet", {}, "operator", "GET");
      for (const tld of ["%ZZ", "%2f", "%2566leet"]) await post({}, 400, route, tld);
    }
    await post({ review, changes: royalty }, 404, "preview", "absent");
    await resume(communityId, undefined, 404);
    for (const changes of [{ ...royalty, approved: true }, { rpcUrl: endpoint.href }, { role: "operator" },
      { royaltyBps: 1.5 }, { royaltyBps: 10001 }, { premiums: [block("🌊"), block("xn--qg8h")] },
      { reservations: Array(65).fill({ label: "x", claimant: null }) }, { ...royalty, ...gift("port") },
      { tiers: [pair("0")] }, { tiers: [pair("2", String(1n << 128n))] }, { tiers: [pair("1.1")] },
      { tiers: [pair("1"), pair("2")] }, gift("port", zeroAddress), { junk: "x".repeat(40000) }]) {
      await post({ review, changes }, 400);
    }
    await post({ planId: communityId, step: 1 }, 400, "resume");
    for (const changes of [gift("dock"), { premiums: [{ label: "dock", price: pair("5") }] }]) {
      await preview(changes, 403, { surface: "setup" });
    }
    assert.equal((await preview(royalty, 503, { communityId: ns })).error, "indexer_scope_mismatch");
    await preview(royalty, 503, { entranceLabel: undefined });
    corrupt = "outage";
    await post({ review, changes: royalty }, 503);
    corrupt = undefined;
    const held = await post({ review: await snapshot("reef"), changes: gift("dock") }, 200, "preview", "reef");
    assert.equal(held.ownerApprovalRequired, true);
    assert.equal(held.expectedSigner, operatorB.address);
    assert.equal(held.status, "blocked");
    assert.equal(split.namespaceId, held.scope.namespaceId);
  });

  await t.test("configure a new namespace before its first issuance", async () => {
    const tld = "staged", namespaceId = sharedNamespaceIdFor(tld);
    const att = { ...attestation, namespaceId, authorizationHash: communityId };
    const open = await planTldOpenV5(await stack.sourceOptions(), {
      tld, controller: operator, operator, payee: treasury.address, maxPirateFeeBps: 10000,
      annualRenewalPrice: 100000n, namespaceClaimLimit: 80n, reservedLabels: ["gate"],
      issuanceEnabled: false, salesEnabled: false, attestation: att, checkerSignatures: await stack.signAttestation(att),
    });
    assert.equal(open.status, "ready");
    await stack.writeReg(0, "openNamespace", open.actions[0].args);
    await stack.settle();
    const authority = await stack.publicClient.readContract({ address: stack.registry, abi, functionName: "authority",
      args: [namespaceId] }) as { opened: boolean; issuanceEnabled: boolean };
    assert.deepEqual([authority.opened, authority.issuanceEnabled], [false, false]);
    const tiers = Array.from({ length: 8 }, () => pair("not_for_sale", "33"));
    const setup = { surface: "setup" } as const;
    const first = await post({ review: await snapshot(tld), changes: { tiers, ...royalty } }, 200, "preview", tld, setup);
    const advance = async (transactionHash: Hex) =>
      post({ planId: first.planId, transactionHash }, 200, "resume", tld, setup);
    const second = await advance(await execute(first.call, "setLengthPrices", tld));
    const done = await advance(await execute(second.call, "setRoyaltyBps", tld));
    assert.deepEqual([done.status, done.drift], ["complete", false]);
  });

  await t.test("entrance requires a real block before widening eligibility", async () => {
    await preview(royalty, 409);
    for (const changes of [gift("Club"), { premiums: [block("dock"), { label: "CLUB", price: null }] },
      { premiums: [{ label: "club", price: pair("1") }] }, { reservations: [{ label: "club", claimant: null }] },
      { reservations: [{ label: "club", claimant: wallet }] }, { reservations: [{ label: "hold", claimant: null }] }]) {
      await preview(changes, 409);
    }
    await preview({ premiums: [{ label: "port", price: null }] }, 403, { surface: "setup" });
    await stack.writeReg(0, "setPremiumPrices", [ns, [{ label: "club", primaryPrice: 97n, annualRenewalPrice: 33n }]]);
    await stack.settle();
    const initial = await preview({ ...royalty, premiums: [block("club")] }, 200, { surface: "setup" });
    const hash = await execute(initial.call, "setPremiumPrices");
    const next = await resume(initial.planId, hash);
    assert.equal(next.call.method, "setRoyaltyBps");
    await preview(sellerEdit(true, treasury.address), 409);
    await stack.writeReg(0, "setSeller", [ns, treasury.address, true]);
    await stack.settle();
    await snapshot();
    await resume(initial.planId, undefined, 409);
    await preview(royalty, 409);
    await apply(sellerEdit(false, treasury.address), "setSeller");
  });

  await t.test("Setup cannot erase a paid premium through a block or a Manage resume", async () => {
    const changes = { premiums: [{ label: "port", price: pair("not_for_sale", "55") }] };
    const setup = { surface: "setup" } as const;
    const managed = await preview(changes);
    assert.equal((await preview(changes, 403, setup)).error, "forbidden");
    await post({ planId: managed.planId, transactionHash: communityId }, 403, "resume", "fleet", setup);
    assert.equal((await resume(managed.planId)).status, "ready");
  });

  await t.test("a member free claim does not invalidate unrelated operator steps", async context => {
    // Use the original scope before the issuance toggle changes authority.
    const fork = await stack.testClient.snapshot();
    context.after(() => stack.testClient.revert({ id: fork }));
    const first = await preview({ premiums: [block("bay")], royaltyBps: 321 });
    const hash = await execute(first.call, "setPremiumPrices");
    const label = "freeclaim";
    const quote = async () => await stack.publicClient.readContract({ address: stack.registry, abi,
      functionName: "quote", args: [ns, communityId, label] }) as SharedV4QuoteSnapshot["quote"];
    const before = await quote();
    const { generation, authorityRevision, policyRevision, scopeRevision, scopeAuthorizationHash } = before;
    const issuedAt = await stack.currentNow();
    const claim = { requestId: ns, communityId, namespaceId: ns, label, recipient: wallet, generation,
      authorityRevision, policyRevision, scopeRevision, scopeAuthorizationHash,
      issuedAt, deadline: issuedAt + 600n, years_: 1, maxCost: 0n };
    const typed = claimTypedDataV4(abi, stack.preparationSource, claim);
    await stack.writeReg(4, "claimFreeName", [claim, await stack.accounts.grantSigner.signTypedData(typed as never)]);
    await stack.settle();
    await snapshot();
    const after = await quote();
    assert.equal(after.namespaceClaimsRemaining, before.namespaceClaimsRemaining - 1n);
    assert.equal(after.scopeClaimsRemaining, before.scopeClaimsRemaining - 1n);
    const second = await resume(first.planId, hash);
    const done = await resume(first.planId, await execute(second.call, "setRoyaltyBps"));
    assert.deepEqual([done.status, done.completed, done.drift], ["complete", 2, false]);
  });

  await t.test("stage ten tiers with issuance off and keep the free threshold and long renewals", async () => {
    await stack.writeReg(0, "setNamespaceIssuance", [ns, false]);
    await stack.settle();
    const tiers = Array.from({ length: 10 }, (_, i) => pair(i < 7 ? String(10 - i) : undefined, String(i + 1)));
    await apply({ tiers }, "setLengthPrices");
    await preview({ tiers: tiers.slice(0, 8) }, 400);
    await preview({ tiers: tiers.map((p, i) => i === 7 ? pair("1") : p) }, 400);
    const plan = await preview({ tiers: [pair("100"), ...tiers.slice(1)] });
    const prices = decodeFunctionData({ abi, data: plan.call.data }).args![1] as { primaryPrice: bigint; annualRenewalPrice: bigint }[];
    assert.deepEqual(prices.slice(7).map(p => [p.primaryPrice, p.annualRenewalPrice]),
      [8n, 9n, 10n].map(n => [stack.NOT_FOR_SALE, n]));
    await apply(royalty, "setRoyaltyBps");
    assert.equal((await preview(royalty)).status, "noop");
    await apply({ royaltyBps: 0 }, "setRoyaltyBps");
    await preview(gift("harbor"), 409);
    await stack.writeReg(0, "setNamespaceIssuance", [ns, true]);
    await stack.settle();
  });

  await t.test("batch, seller and royalty restart only on exact canonical effects", async () => {
    await stack.writeReg(0, "setSeller", [ns, seller, true]);
    await stack.settle();
    const changes = { premiums: [block("🌊"), block("port")], ...sellerEdit(false), ...royalty };
    const body = { review: await snapshot(), changes };
    const first = await post(body);
    assert.equal(first.planId, (await post(body)).planId);
    // Explicit revocation precedes pricing. No change to the policy revision.
    const hash = await execute(first.call, "setSeller");
    const second = await resume(first.planId, hash);
    const duplicate = await resume(first.planId, hash);
    assert.deepEqual(duplicate.call, second.call);
    assert.equal(second.completed, 1);
    assert.equal(second.effects[1].before[0].primary, "7");
    submitted = await execute(second.call, "setPremiumPrices");
    assert.equal((await resume(first.planId)).status, "waiting");
    corrupt = "orphan";
    assert.equal((await resume(first.planId, submitted)).status, "waiting");
    corrupt = "truncate";
    assert.equal((await resume(first.planId, submitted)).status, "waiting");
    corrupt = undefined;
    const third = await resume(first.planId, submitted);
    assert.equal(third.completed, 2);
    assert.equal(BigInt(third.policyRevision), BigInt(first.policyRevision) + 1n);
    const last = await execute(third.call, "setRoyaltyBps");
    const done = await resume(first.planId, last);
    assert.equal(done.status, "complete");
    assert.equal(BigInt(done.policyRevision), BigInt(first.policyRevision) + 2n);
    assert.equal((await resume(first.planId, last)).status, "complete");
    assert.equal((await post(body)).status, "complete");
    submitted = undefined;
    await apply(sellerEdit(true), "setSeller");
    assert.equal((await resume(first.planId)).drift, true);
  });

  await t.test("release and clear are independent and restore the exact inherited pair", async () => {
    const restrict = (claimant: string | null) => ({ reservations: [{ label: "port", claimant }] });
    await apply(restrict(operator), "setReservations");
    const clear = { premiums: [{ label: "port", price: null }] };
    const cleared = await apply(clear, "clearPremiumPrices");
    assert.deepEqual(cleared.effects[0].after[0].inherited, pair("7", "4"));
    assert.equal(cleared.effects[0].after[0].claimant, operator);
    await apply({ premiums: [block("port")] }, "setPremiumPrices");
    const released = await apply(restrict(null), "setReservations");
    assert.equal(released.effects[0].after[0].primary, "not_for_sale");
    const blocked = await preview(gift("port"), 409);
    assert.equal(blocked.blockedPrice.primary, "not_for_sale");
    assert.equal(blocked.blockedPrice.renewal, "100000");
    await apply({ premiums: [{ label: "port", price: pair("5", "0") }] }, "setPremiumPrices");
    await apply({ salesEnabled: true }, "setSalesEnabled");
    await apply({ salesEnabled: false }, "setSalesEnabled");
  });

  await t.test("pending, replacement, unrelated and reverted receipts never unlock a retry", async () => {
    const plan = await preview({ royaltyBps: 123 });
    assert.equal((await post({ planId: plan.planId }, 503, "resume", "fleet",
      { communityId: ns })).error, "indexer_scope_mismatch");
    assert.equal((await resume(plan.planId, communityId)).status, "waiting");
    assert.equal((await resume(plan.planId)).status, "waiting");
    const unrelated = await stack.writeReg(0, "setSeller", [ns, wallet, true]);
    await stack.settle();
    await snapshot();
    await resume(plan.planId, unrelated.transactionHash, 409);
    const other = await preview({ royaltyBps: 321 });
    await resume(other.planId, unrelated.transactionHash, 409);
    const failing = await preview({ royaltyBps: 1 });
    await stack.testClient.setAutomine(false);
    try {
      const hash = await stack.publicClient.request({ method: "eth_sendTransaction",
        params: [{ from: wallet, to: stack.registry, data: failing.call.data, gas: "0x100000" }] } as never) as Hex;
      await stack.settle();
      assert.equal((await stack.publicClient.getTransactionReceipt({ hash })).status, "reverted");
      await snapshot();
      await resume(failing.planId, hash, 409);
    } finally {
      await stack.testClient.setAutomine(true);
    }
  });

  await t.test("sales-off gifts bind the live version, skip grace and respect the last slot", async () => {
    const done = await apply(gift("anchor"), "gift");
    assert.equal(done.drift, false);
    assert.equal(done.effects[0].after.wallet, wallet);
    assert.equal(done.effects[0].after.annualRenewalPrice, "6");
    assert.equal(done.effects[0].after.royaltyBps, 10000);
    await preview(gift("anchor"), 409);
    const named = await preview(gift("vessel", "anchor.fleet"));
    const id = BigInt(done.effects[0].after.tokenId);
    await stack.writeReg(5, "transferFrom", [wallet, seller, id]);
    await stack.writeReg(6, "transferFrom", [seller, wallet, id]);
    await stack.settle();
    await snapshot();
    await resume(named.planId, undefined, 409);
    await apply(gift("vessel", "anchor.fleet"), "gift");
    await stack.writeReg(0, "configurePolicy", [ns, 2n, 8]);
    await stack.settle();
    await preview(gift("full"), 409);
    await stack.writeReg(0, "configurePolicy", [ns, 100n, 8]);
    await stack.settle();
    assert.equal((await resume(done.planId)).status, "complete");
  });

  await t.test("a transfer before first gift confirmation reports drift without reissuing", async () => {
    const first = await preview(gift("cargo", "anchor.fleet"));
    const transactionHash = await execute(first.call, "gift");
    const target = BigInt(first.effects[0].after.tokenId);
    await stack.writeReg(5, "transferFrom", [wallet, seller, target]);
    await stack.settle();
    await snapshot();
    for (const hint of [transactionHash, undefined, transactionHash]) {
      const result = await resume(first.planId, hint);
      assert.deepEqual([result.status, result.completed, result.drift], ["complete", 1, true]);
      assert.deepEqual(result.effects[0].after.recipient, first.effects[0].after.recipient);
    }
    await stack.writeReg(6, "transferFrom", [seller, wallet, target]);
    await stack.settle();
    await snapshot();
    assert.equal((await resume(first.planId)).drift, true);
  });

  await t.test("a latest-only lost submission stays held after rollback and restart", async () => {
    const body = { review: await snapshot(), changes: { royaltyBps: 804 } };
    const plan = await post(body);
    const fork = await stack.testClient.snapshot();
    lag = "0x" + BigInt(plan.checkedBlock.number).toString(16);
    const tx = await stack.writeReg(0, "setRoyaltyBps", [ns, 804]);
    try {
      const observed = await resume(plan.planId);
      assert.deepEqual([observed.status, observed.reason], ["waiting", "heads_unsettled"]);
    } finally {
      lag = undefined;
      await stack.testClient.revert({ id: fork });
    }
    await stack.testClient.mine({ blocks: 5 });
    await snapshot();
    assert.notEqual((await stack.publicClient.getBlock({ blockNumber: tx.blockNumber })).hash, tx.blockHash);
    assert.equal((await resume(plan.planId)).status, "waiting");
    assert.equal((await post(body)).status, "waiting");
  });

  await t.test("a payee change and reversal above safe withhold sales even with intact logs", async () => {
    const plan = await preview({ salesEnabled: true });
    assert.equal(plan.call.method, "setSalesEnabled");
    lag = "0x" + BigInt(plan.checkedBlock.number).toString(16);
    try {
      await stack.writeReg(0, "setNamespacePayee", [ns, stack.accounts.payeeB.address]);
      await stack.writeReg(0, "setNamespacePayee", [ns, treasury.address]);
      const pending = await resume(plan.planId);
      assert.deepEqual([pending.status, pending.reason], ["waiting", "heads_unsettled"]);
    } finally {
      lag = undefined;
      await stack.settle();
      await snapshot();
    }
    assert.equal((await resume(plan.planId, undefined, 409)).error, "intervening_change");
  });

  await t.test("a hidden new seller above safe withholds sales", async () => {
    const plan = await preview({ salesEnabled: true });
    assert.equal(plan.call.method, "setSalesEnabled");
    lag = "0x" + BigInt(plan.checkedBlock.number).toString(16);
    try {
      await stack.writeReg(0, "setSeller", [ns, stack.accounts.holderC.address, true]);
      corrupt = "hideLogs";
      const pending = await resume(plan.planId);
      assert.deepEqual([pending.status, pending.reason], ["waiting", "heads_unsettled"]);
    } finally {
      lag = undefined;
      corrupt = undefined;
      await stack.settle();
    }
  });

  await t.test("stripped range and receipt logs cannot hide a settled seller reversal", async () => {
    const plan = await preview({ salesEnabled: true });
    assert.equal(plan.call.method, "setSalesEnabled");
    await stack.writeReg(0, "setSeller", [ns, seller, false]);
    await stack.writeReg(0, "setSeller", [ns, seller, true]);
    await stack.settle();
    await snapshot();
    corrupt = "hideBoth";
    try {
      const pending = await resume(plan.planId);
      assert.deepEqual([pending.status, pending.reason], ["waiting", "incomplete_logs"]);
    } finally {
      corrupt = undefined;
    }
    assert.equal((await resume(plan.planId, undefined, 409)).error, "intervening_change");
  });

  await t.test("stale policy, enrollment, same-revision handover and orphaned checkpoints", async () => {
    const change = { royaltyBps: 333 };
    const old = await preview(change);
    await stack.writeReg(0, "setRoyaltyBps", [ns, 777]);
    await stack.settle();
    await snapshot();
    await resume(old.planId, undefined, 409);
    const moved = await preview(change);
    db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1 WHERE tld='fleet'");
    await resume(moved.planId, undefined, 409);
    const before = await preview(change);
    const fork = await stack.testClient.snapshot();
    await stack.writeReg(0, "proposeNamespaceOperator", [ns, operatorB.address]);
    await stack.writeReg(7, "acceptNamespaceOperator", [ns]);
    await stack.settle();
    await snapshot();
    await resume(before.planId, undefined, 409);
    await stack.testClient.revert({ id: fork });
    const lostFork = await stack.testClient.snapshot();
    const lost = await preview(sellerEdit(false));
    await execute(lost.call, "setSeller");
    assert.equal((await resume(lost.planId)).status, "waiting");
    await stack.testClient.revert({ id: lostFork });
    await stack.testClient.mine({ blocks: 4 });
    await snapshot();
    assert.equal((await resume(lost.planId)).status, "waiting");
    const roundTrip = await preview({ royaltyBps: 654 });
    await stack.writeReg(0, "setSeller", [ns, seller, false]);
    await stack.writeReg(0, "setSeller", [ns, seller, true]);
    await stack.settle();
    await snapshot();
    try {
      for (const fault of ["hideLogs", "badBloom"] as const) {
        corrupt = fault;
        const uncertain = await resume(roundTrip.planId);
        assert.deepEqual([uncertain.status, uncertain.reason], ["waiting", "incomplete_logs"]);
      }
      corrupt = "fallback";
      await resume(roundTrip.planId, undefined, 409);
    } finally {
      corrupt = undefined;
    }
    const rollback = await stack.testClient.snapshot();
    const plan = await preview({ ...sellerEdit(false), royaltyBps: 555 });
    const hash = await execute(plan.call, "setSeller");
    assert.equal((await resume(plan.planId, hash)).completed, 1);
    await stack.testClient.revert({ id: rollback });
    await stack.testClient.mine({ blocks: 4 });
    await snapshot();
    assert.equal((await resume(plan.planId)).status, "waiting");
  });

  await t.test("authority lapse permits only reductions, grace and active successor exclude gifts", async () => {
    await stack.testClient.increaseTime({ seconds: 366 * 86400 });
    await stack.settle();
    await preview(royalty, 409);
    await apply(sellerEdit(false), "setSeller");
    const now = await stack.currentNow();
    const refresh = { ...attestation, action: 2, expectedRevision: 1n, observedAt: now,
      submitBy: now + 3600n, validUntil: now + 30n * 86400n };
    await stack.writeReg(1, "refreshNamespace", [refresh, await stack.signAttestation(refresh)]);
    await stack.settle();
    await preview(gift("anchor"), 409);
    const normalReady = await preview(gift("other"));
    assert.equal(normalReady.status, "ready");
    assert.equal(normalReady.expiresInSeconds, 60);
    const shortFork = await stack.testClient.snapshot();
    try {
      const nearNow = await stack.currentNow();
      const shortAuth = { ...refresh, expectedRevision: 2n, observedAt: nearNow,
        submitBy: nearNow + 3600n, validUntil: nearNow + 25n };
      await stack.writeReg(1, "refreshNamespace", [shortAuth, await stack.signAttestation(shortAuth)]);
      await stack.settle();
      const capped = await preview(royalty);
      assert.equal(capped.status, "ready");
      assert.equal(typeof capped.expiresInSeconds, "number");
      assert.ok(capped.expiresInSeconds > 0 && capped.expiresInSeconds <= 25);
    } finally {
      await stack.testClient.revert({ id: shortFork });
    }
    await stack.testClient.increaseTime({ seconds: 31 * 86400 });
    await stack.settle();
    const renewedAt = await stack.currentNow();
    const refreshed = { ...refresh, observedAt: renewedAt, submitBy: renewedAt + 3600n,
      validUntil: renewedAt + 30n * 86400n };
    await stack.writeReg(1, "refreshNamespace", [refreshed, await stack.signAttestation(refreshed)]);
    await stack.settle();
    assert.equal((await apply(gift("anchor"), "gift")).effects[0].after.generation, "2");
    await stack.writeReg(0, "proposeSuccessor", [ns, stack.paymentToken]);
    const successor = await stack.publicClient.readContract({ address: stack.registry, abi,
      functionName: "successor", args: [ns] }) as { activateAfter: bigint };
    await stack.testClient.setNextBlockTimestamp({ timestamp: successor.activateAfter + 1n });
    await stack.writeReg(0, "activateSuccessor", [ns]);
    await stack.settle();
    await preview(gift("other"), 409);
    await preview(sellerEdit(true), 409);
  });
});
