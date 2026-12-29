// Real V5, local test accounts only. Protect against stale consent, ambiguous
// receipts, repeat payments after restart and incomplete expiry notifications.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWalletClient, decodeEventLog, decodeFunctionData, encodeFunctionResult, erc20Abi, getAddress, http, numberToHex,
  maxUint256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sharedRegistryV4Abi as abi } from "../packages/community-names/v4-source.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { claimTypedDataV4, type SharedV4QuoteSnapshot } from "../packages/community-names/v4-claims.ts";
import { paymentStore } from "../packages/community-names/member-payment-store.ts";
import { memberPaymentApi, type MemberPaymentOptions } from "../services/pirate-member-payment-api.ts";

const communityId: Hex = `0x${"ab".repeat(32)}`;
const day = 86400n, year = 365n * day;
const unit = 1_000_000n;
const origin = "https://member.example";

test("C3 private member payments and reminders", { timeout: 300_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "member-payments-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  const { paymentToken, registry, testClient, publicClient } = stack;
  const { memberA, memberB, treasury } = stack.accounts;
  const signer = memberA.address;
  const wallet = createWalletClient({ account: memberA, chain: testClient.chain, transport: http(stack.rpcUrl) });
  const { namespaceId: ns, attestation } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "fleet", scopeTag: "fixture", salesEnabled: true, authorityLifetimeSeconds: 30n * day,
    premiumLabels: ["dock", "club", "hold", "reef", "ship"].map(label =>
      ({ label, price: 25n * unit, renewalPrice: label === "ship" ? 0n : 5n * unit })),
    reservedLabels: ["hold"],
  });
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare(`INSERT INTO pirate_v4_tlds (tld,namespace_id,sort_order,claims_enabled,retired,updated_at_ms)
    VALUES ('fleet',?,0,0,0,0)`).run(ns);
  const read = (functionName: string, ...args: unknown[]) =>
    publicClient.readContract({ address: registry, abi, functionName, args });
  const id = (label: string) => sharedTokenIdFor(sharedNameKeyFor(ns, label), 1n);
  async function write(method: string, ...args: unknown[]) {
    const receipt = await stack.writeReg(0, method, [ns, ...args]);
    await stack.settle();
    return receipt.transactionHash;
  }
  async function execute(call: { data: Hex; to: Address }, revert = false) {
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data, gas: 3_000_000n });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, revert ? "reverted" : "success");
    await stack.settle();
    return hash;
  }
  async function fund(amount: bigint) {
    await wallet.writeContract({ address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]),
      functionName: "mint", args: [signer, amount] });
    await stack.settle();
  }
  async function approve(amount: bigint) {
    await wallet.writeContract({ address: paymentToken, abi: erc20Abi, functionName: "approve", args: [registry, amount] });
    await stack.settle();
  }
  async function at(timestamp: bigint) {
    await testClient.setNextBlockTimestamp({ timestamp });
    await testClient.mine({ blocks: 1 });
  }

  let forbidden = 0, requestId = 0, sequence = 0;
  // Concurrent resumes each have their own simulation count.
  const simulations = new Map<string, number>();
  let lag: Hex | undefined, corrupt: "false" | "orphan" | "transfer" | "outage" | "generation" | undefined;
  let submitted: Hex | undefined, rollbackAtFinish: Hex | undefined;
  let provisionalHeight: Hex | undefined;
  let missingBlock: Hex | undefined;
  let beforeSafeRead: (() => Promise<void>) | undefined;
  let delayAllowance: { tip: Hex; hit: () => void; release: Promise<void> } | undefined;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    const { method, params } = rpc;
    if (!/^eth_(chainId|get[A-Za-z]+|call)$/.test(method)) {
      forbidden++;
      return void res.writeHead(403).end();
    }
    // Deterministic finality, including the exact second of a boundary.
    if (method === "eth_getBlockByNumber" && params[0] === "safe") {
      const hook = beforeSafeRead;
      beforeSafeRead = undefined;
      await hook?.();
      params[0] = lag ?? "latest";
    }
    if (corrupt === "outage") return void res.writeHead(503).end("private detail");
    if (rollbackAtFinish && method === "eth_getBlockByNumber" && params[0] === provisionalHeight) {
      await testClient.revert({ id: rollbackAtFinish });
      rollbackAtFinish = undefined;
    }
    const response = await fetch(stack.rpcUrl, { method: "POST", body: JSON.stringify(rpc),
      headers: { "content-type": "application/json" } });
    const result = await response.json() as { result: any };
    if (delayAllowance && method === "eth_call" && params[0].data.startsWith("0xdd62ed3e") &&
        params[1].blockHash === delayAllowance.tip) {
      const gate = delayAllowance;
      delayAllowance = undefined;
      gate.hit();
      await gate.release;
    }
    if (missingBlock && method === "eth_getBlockByNumber" && params[0] === missingBlock) result.result = null;
    if (method === "eth_call" && params[0].from) {
      simulations.set(req.url!, (simulations.get(req.url!) ?? 0) + 1);
      assert.equal(getAddress(params[0].from), signer);
      assert.equal(params[1].requireCanonical, true);
      if (corrupt === "false") result.result = numberToHex(0, { size: 32 });
    }
    if (corrupt === "generation" && method === "eth_call" && getAddress(params[0].to) === getAddress(registry)
      && decodeFunctionData({ abi, data: params[0].data }).functionName === "currentToken") {
      result.result = encodeFunctionResult({ abi, functionName: "currentToken", result: [1n, 2n ** 64n - 1n, 3] });
    }
    if (method === "eth_getTransactionReceipt" && params[0] === submitted && result.result) {
      if (corrupt === "orphan") result.result.blockHash = communityId;
      if (corrupt === "transfer") result.result.logs = result.result.logs.filter(
        (log: { address: string }) => getAddress(log.address) !== getAddress(paymentToken));
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  const endpoint = new URL(stack.rpcUrl);
  await new Promise<void>(resolve => relay.listen(0, endpoint.hostname, resolve));
  t.after(() => { relay.close(); });
  const address = relay.address();
  assert.ok(address && typeof address !== "string");
  endpoint.port = String(address.port);
  const session = { subjectId: "member", sessionWallet: memberB.address, linkedWallets: [signer, signer],
    csrfValid: true };
  async function request(route: string, body?: unknown, code = 200, patch: Partial<MemberPaymentOptions> = {},
                         method = body === undefined ? "GET" : "POST", tld = "fleet") {
    const rpcPath = "/read-" + ++requestId;
    const options: MemberPaymentOptions = {
      claimsDbPath, paymentsDbPath: join(dir, "plans-" + sequence + ".sqlite"), communityId,
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl: new URL(rpcPath, endpoint).href, rpcRetry: { maxRetries: 0 } },
      usdm: { chainId: 31337, address: paymentToken, decimals: 6 },
      entranceLabel: () => "club", authenticate: async () => session, ...patch,
    };
    const path = route === "reminders" ? route : "tlds/" + tld + "/" + route;
    const req = new Request(origin + "/api/pirate-names/member/" + path, { method,
      headers: { origin, cookie: "session=fixture", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const before = readFileSync(claimsDbPath);
    const response = await memberPaymentApi(req, options);
    assert.ok(response);
    const text = await response.text();
    assert.equal(response.status, code, route + " " + text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    if (code === 405) assert.equal(response.headers.get("allow"), "POST");
    for (const secret of [dir, endpoint.href, stack.rpcUrl, "private detail"]) assert.ok(!text.includes(secret));
    const value = JSON.parse(text);
    if (value.status === "ready") {
      const { call } = value;
      assert.equal(simulations.get(rpcPath), 1);
      assert.deepEqual([call.from, call.to, call.chainId, call.value],
        [signer, getAddress(call.method === "approve" ? paymentToken : registry), 31337, "0"]);
      const decoded = decodeFunctionData({ abi: call.method === "approve" ? erc20Abi : abi, data: call.data });
      assert.equal(decoded.functionName, call.method);
      assert.deepEqual(decoded.args?.map(x => typeof x === "bigint" ? String(x) : x), call.args);
      assert.equal(text.match(/"data":/g)?.length, 1);
    } else assert.ok(!("call" in value));
    assert.equal(forbidden, 0);
    assert.deepEqual(readFileSync(claimsDbPath), before);
    return value;
  }
  const buy = (years = 1, label = "dock", code = 200) => request("buy-quote", { signer, label, years }, code);
  const renew = (years = 1, label = "ship", code = 200) =>
    request("renew-quote", { signer, tokenId: String(id(label)), years }, code);
  const preview = (q: { quoteId: Hex }, code = 200, action = "buy") =>
    request(action + "-preview", { quoteId: q.quoteId }, code);
  const resume = (q: { quoteId: Hex }, transactionHash?: Hex, code = 200, action = "buy") =>
    request(action + "-resume", { quoteId: q.quoteId, transactionHash }, code);
  function paymentState(q: { quoteId: Hex }) {
    const db = new DatabaseSync(join(dir, "plans-" + sequence + ".sqlite"), { readOnly: true });
    try {
      return db.prepare(`SELECT version, issued_step, held_payment IS NOT NULL AS held, json_extract(progress,'$.conflict') AS conflict,
        json_extract(progress,'$.hold') AS hold, json_extract(progress,'$.observed') AS observed,
        json_extract(progress,'$.inferred') AS inferred, json_extract(progress,'$.step') AS step,
        json_extract(progress,'$.inferredExpiry."$integer"') AS inferredExpiry,
        json_extract(progress,'$.observedExpiry."$integer"') AS observedExpiry,
        json_extract(progress,'$.pending') AS pending, (SELECT count(*) FROM member_settlement WHERE id=p.id) AS proofs
        FROM member_payment p WHERE id=?`).get(q.quoteId)!;
    } finally { db.close(); }
  }
  const scenario = (title: string, run: () => Promise<void>) => t.test(title, async () => {
    const snapshot = await testClient.snapshot();
    sequence++;
    try { await run(); } finally {
      lag = corrupt = submitted = rollbackAtFinish = undefined;
      missingBlock = provisionalHeight = beforeSafeRead = delayAllowance = undefined;
      db.exec("DELETE FROM pirate_v5_indexed_blocks; DELETE FROM pirate_v5_tokens; UPDATE pirate_v4_tlds SET backfilled_block=NULL");
      await testClient.revert({ id: snapshot });
    }
  });

  await scenario("auth, linked wallet, strict inputs, scope and verified asset", async () => {
    const body = { signer, years: 1, label: "dock" };
    await request("buy-quote", body, 401, { authenticate: async () => null });
    await request("buy-quote", body, 403, { authenticate: async () => ({ ...session, csrfValid: false }) });
    await request("buy-quote", undefined, 405);
    await request("buy-quote", { ...body, signer: treasury.address }, 403);
    for (const extra of [{ years: 6 }, { years: 0.5 }, { label: "a.b" }, { label: "a".repeat(17000) },
      { wallets: [signer] }, { receipt: {} }, { spender: registry }, { subjectId: "other" }]) {
      await request("buy-quote", { ...body, ...extra }, 400);
    }
    let linked = true;
    await request("buy-quote", body, 403, { authenticate: async () => {
      const linkedWallets = linked ? [signer] : [];
      linked = false;
      return { ...session, linkedWallets };
    } });
    assert.equal((await request("buy-quote", body, 503, { communityId: ns })).error, "indexer_scope_mismatch");
    for (const asset of [{ address: signer, decimals: 6 }, { address: paymentToken, decimals: 18 }]) {
      await request("buy-quote", body, 503, { usdm: { chainId: 31337, ...asset } });
    }
    const quote = await read("quotePaid", ns, "hold", 1) as { purchasable: boolean };
    assert.equal(quote.purchasable, true);
    await buy(1, "hold", 403);
    await write("setReservations", ["hold"], [signer]);
    assert.equal((await buy(1, "hold")).terms.recipient, signer);
    await buy(1, "club", 403);
    await buy(1, "freeclaim", 409);
    assert.equal((await preview(await buy())).status, "insufficient_funds");
    corrupt = "generation";
    await buy(1, "dock", 409);
  });
  await fund(500n * unit);

  await scenario("reset, exact approval, replay and three-year canonical settlement", async () => {
    await approve(1n);
    const q = await buy(3);
    assert.equal(q.terms.totalCost, "35000000");
    const acceptance = { quoteId: q.quoteId, makePrimary: true, selectionRevision: 0 };
    const reset = await request("buy-preview", acceptance);
    assert.deepEqual(reset.call.args, [getAddress(registry), "0"]);
    assert.deepEqual((await request("buy-preview", acceptance)).call, reset.call);
    await preview(q, 409);
    const resetHash = await execute(reset.call);
    const exact = await resume(q, resetHash);
    assert.deepEqual(exact.call.args, [getAddress(registry), "35000000"]);
    assert.deepEqual((await resume(q, resetHash)).call, exact.call);
    const hash = await execute(exact.call);
    corrupt = "outage";
    await resume(q, hash, 503);
    corrupt = undefined;
    const payment = await resume(q);
    assert.deepEqual(payment.call.args, [ns, "dock", 3, signer, "35000000", "5000000", 0, q.deadline]);
    submitted = await execute(payment.call);
    corrupt = "orphan";
    assert.equal((await resume(q, submitted)).status, "waiting");
    corrupt = "transfer";
    assert.equal((await resume(q)).status, "waiting");
    corrupt = undefined;
    const done = await resume(q);
    assert.equal(done.status, "complete");
    assert.equal(done.drift, false);
    assert.equal(done.confirmed.length, 3);
    assert.deepEqual(done.choice, { makePrimary: true, selectionRevision: 0 });
    assert.deepEqual((await resume(q, submitted)).confirmed, done.confirmed);
    await stack.writeReg(5, "transferFrom", [signer, memberB.address, id("dock")]);
    await stack.settle();
    assert.equal((await resume(q)).drift, true);
    await request("renew-quote", { tokenId: String(id("dock")), years: 1, signer }, 403);
    assert.equal((await request("renew-quote", { tokenId: String(id("dock")), years: 1,
      signer: memberB.address })).terms.annualRenewalPrice, "5000000");
  });

  await scenario("unchanged totals cannot hide lock, royalty or price mix drift", async () => {
    const edit = (primary: bigint, annual: bigint) => write("setPremiumPrices", [
      { label: "dock", primaryPrice: primary * unit, annualRenewalPrice: annual * unit },
    ]);
    const first = await buy();
    await edit(25n, 6n);
    await preview(first, 409);
    const second = await buy();
    await write("setRoyaltyBps", 100);
    await preview(second, 409);
    const third = await buy(3);
    await preview(third, 409);
    await request("buy-preview", { quoteId: third.quoteId, maxRoyaltyBps: 10001 }, 400);
    await edit(27n, 5n);
    const current = await buy(3);
    assert.equal(current.terms.totalCost, third.terms.totalCost);
    await request("buy-preview", { quoteId: third.quoteId, maxRoyaltyBps: 100 }, 409);
    const exact = await request("buy-preview", { quoteId: current.quoteId, maxRoyaltyBps: 100 });
    const payment = await resume(current, await execute(exact.call));
    assert.equal(payment.call.args[6], 100);
  });

  async function checkTermsLag(q: { quoteId: Hex, deadline: string }, action: string, fresh: () => Promise<void>) {
    const before = paymentState(q);
    const waiting = await resume(q, undefined, 200, action);
    assert.deepEqual([waiting.status, waiting.reason], ["waiting", "heads_unsettled"]);
    assert.deepEqual(paymentState(q), before);
    lag = undefined;
    assert.equal((await resume(q, undefined, 409, action)).error, "terms_changed");
    const saved = paymentState(q);
    assert.deepEqual([saved.held, saved.hold], [0, null]);
    await fresh();
    await at(BigInt(q.deadline) + 1n);
    await fresh();
    db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
    await fresh();
  }

  for (const step of ["approve", "reset", "paid", "free"]) {
    await scenario(step + " renewal across the expiry boundary stays unheld", async () => {
      const label = step === "free" ? "ship" : "reef";
      await write("gift", label, signer);
      if (step === "paid") await approve(100n * unit);
      if (step === "reset") await approve(1n);
      const expiry = await read("expiresAt", id(label)) as bigint;
      await at(expiry - 10n);
      const q = await renew(1, label);
      const { call } = await preview(q, 200, "renew");
      assert.equal(call.method, step === "paid" || step === "free" ? "renew" : "approve");
      if (call.method === "approve") assert.equal(call.args[1], step === "reset" ? "0" : q.terms.totalCost);
      lag = numberToHex((await publicClient.getBlock()).number);
      await at(expiry);
      await checkTermsLag(q, "renew", async () => {
        const current = await renew(1, label);
        assert.equal(current.terms.status, 2);
        assert.equal((await preview(current, 200, "renew")).status, "ready");
      });
    });
  }

  for (const step of ["approve", "reset", "register", "register after approval"]) {
    await scenario(step + " across an annual price change stays unheld", async () => {
      if (step === "reset") await approve(1n);
      if (step === "register") await approve(25n * unit);
      const q = await buy();
      const { call } = await preview(q);
      assert.equal(call.method, step === "register" ? "register" : "approve");
      if (call.method === "approve") assert.equal(call.args[1], step === "reset" ? "0" : q.terms.totalCost);
      if (step === "register after approval") assert.equal((await resume(q, await execute(call))).call.method, "register");
      lag = numberToHex((await publicClient.getBlock()).number);
      await write("setPremiumPrices", [{ label: "dock", primaryPrice: 25n * unit, annualRenewalPrice: 6n * unit }]);
      await checkTermsLag(q, "buy", async () => {
        const current = await buy();
        assert.equal(current.terms.annualRenewalPrice, "6000000");
        assert.equal(current.terms.totalCost, q.terms.totalCost);
        assert.equal((await preview(current)).status, "ready");
      });
    });
  }

  async function changingTerms(mode: string, approveFirst = true) {
    const action = mode === "registration" ? "buy" : "renew";
    const label = mode === "free" ? "ship" : "reef";
    if (mode !== "free" && approveFirst) await approve(100n * unit);
    if (action === "renew") {
      await write("gift", label, signer);
      await at((await read("expiresAt", id(label)) as bigint) - 60n);
    }
    const quote = () => action === "buy" ? buy(1, label) : renew(1, label);
    const q = await quote();
    let { call } = await preview(q, 200, action);
    if (call.method === "approve") call = (await resume(q, await execute(call))).call;
    assert.equal(call.method, action === "buy" ? "register" : "renew");
    const safe = numberToHex((await publicClient.getBlock()).number);
    async function change() {
      lag = safe;
      if (action === "renew") await at(BigInt(q.terms.expiry));
      else await write("setPremiumPrices", [{ label, primaryPrice: 25n * unit, annualRenewalPrice: 6n * unit }]);
    }
    const poll = (status = 200) => resume(q, undefined, status, action);
    return { action, label, quote, q, call, safe, change, poll };
  }

  for (const mode of ["paid", "free", "registration"]) {
    await scenario("polling a retired " + mode + " quote cannot claim its replacement", async () => {
      const { action, label, quote, q, call, change, poll } = await changingTerms(mode);
      const issued = paymentState(q).step;
      assert.ok(issued);
      await change();
      assert.equal((await poll()).reason, "heads_unsettled");
      lag = undefined;
      assert.equal((await poll(409)).error, "terms_changed");
      const retired = paymentState(q);
      assert.deepEqual([retired.step, retired.issued_step, retired.held, retired.hold], [null, issued, 0, null]);
      await at(BigInt(q.deadline) + 1n);
      const current = await quote();
      const replacement = await preview(current, 200, action);
      assert.notEqual(replacement.call.data, call.data);
      lag = numberToHex((await publicClient.getBlock()).number);
      const hash = await execute(replacement.call);
      if (mode === "free") {
        // Expiry alone cannot delay the conflict. Introduce balance lag separately.
        assert.equal((await poll(409)).error, "terms_changed");
        await fund(unit);
      }
      assert.equal((await poll()).reason, "heads_unsettled");
      assert.deepEqual(paymentState(q), retired);
      lag = undefined;
      const done = await resume(current, hash, 200, action);
      assert.equal(done.status, "complete");
      assert.equal(paymentState(current).proofs, 1);
      assert.equal((await poll(409)).error, "terms_changed");
      assert.deepEqual(paymentState(q), retired);
      assert.equal((await resume(q, hash, 409, action)).error, "transaction_mismatch");
      const rejected = paymentState(q);
      assert.deepEqual([rejected.pending, rejected.conflict, rejected.step, rejected.issued_step, rejected.held, rejected.proofs],
        [null, "terms_changed", null, issued, 0, 0]);
      assert.equal((await poll(409)).error, "terms_changed");
      assert.equal(paymentState(current).proofs, 1);
      async function retry() {
        const fresh = await renew(1, label);
        assert.equal(fresh.terms.expiry, done.confirmed[0].expiry);
        assert.equal((await preview(fresh, 200, "renew")).status, "ready");
      }
      await retry();
      await at(BigInt(current.deadline) + 1n);
      await retry();
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      await retry();
    });
  }

  for (const state of ["active", "retired", "held", "held after conflict"]) {
    await scenario("a mined mismatch permits the real hash when the renewal is " + state, async () => {
      const { q, call, poll, change, label } = await changingTerms("paid");
      const issued = paymentState(q).step;
      const held = state !== "retired";
      const conflict = state === "retired" || state === "held after conflict";
      if (state.startsWith("held")) {
        const fork = await testClient.snapshot();
        await execute(call);
        assert.equal((await poll()).reason, "missing_transaction_hash");
        await testClient.revert({ id: fork });
      }
      if (conflict) {
        await change();
        lag = undefined;
        assert.equal((await poll(409)).error, "terms_changed");
      }
      const wrong = await write("setSalesEnabled", false);
      const real = await execute(call);
      assert.equal((await resume(q, wrong, 409, "renew")).error, "transaction_mismatch");
      const row = paymentState(q);
      assert.deepEqual([row.pending, row.step, row.issued_step, row.held, row.hold, row.proofs],
        [null, held ? issued : null, issued, Number(held), held ? "missing_transaction_hash" : null, 0]);
      assert.equal(row.conflict, conflict ? "terms_changed" : held ? null : "transaction_mismatch");
      if (state === "active") assert.equal((await poll()).reason, "missing_transaction_hash");
      if (!held) assert.equal((await poll(409)).error, row.conflict);
      assert.equal((await resume(q, real, 200, "renew")).status, "complete");
      const done = paymentState(q);
      assert.deepEqual([done.proofs, done.held, done.pending, done.issued_step], [1, 0, null, null]);
      const retry = async () => assert.equal((await preview(await renew(1, label), 200, "renew")).status, "ready");
      await retry();
      await at(BigInt(q.deadline) + 1n);
      await retry();
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      await retry();
    });
  }

  async function unrelatedHash() {
    const hash = await wallet.writeContract({ address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]),
      functionName: "mint", args: [memberB.address, unit] });
    await stack.settle();
    return hash;
  }

  for (const mode of ["paid", "maximum allowance", "free", "registration"]) {
    for (const prior of [false, true]) {
      await scenario(mode + " wrong hash and payment above safe " + (prior ? "across enrollment" : "in place"), async () => {
        if (mode === "maximum allowance") await approve(maxUint256);
        const { q, call, action, quote, poll, safe } = await changingTerms(mode, mode !== "maximum allowance");
        const wrong = await unrelatedHash();
        const fork = await testClient.snapshot();
        lag = safe;
        const tx = await fixedTransaction(call);
        const real = await wallet.sendTransaction(tx);
        await stack.settle();
        assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
        assert.equal((await resume(q, wrong, 200, action)).reason, "receipt_unconfirmed");
        const pending = paymentState(q);
        assert.deepEqual([pending.pending, pending.held, pending.hold, pending.observed], [wrong, 1, null, "heads_unsettled"]);
        assert.equal((await poll()).reason, "receipt_unconfirmed");
        assert.deepEqual(paymentState(q), pending);

        await testClient.revert({ id: fork });
        lag = undefined;
        await at(BigInt(q.latestBlock.timestamp) + 30n);
        if (prior) db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        else assert.equal((await poll(409)).error, "transaction_mismatch");
        await testClient.setAutomine(false);
        try {
          assert.equal(await wallet.sendTransaction(tx), real);
          assert.equal(await publicClient.getTransactionCount({ address: signer, blockTag: "pending" }), tx.nonce + 1);
          assert.equal((await preview(await quote(), 200, action)).reason, "reconcile_previous_payment");
          const row = paymentState(q);
          assert.deepEqual([row.held, row.hold, row.observed], [1, "heads_unsettled", null]);
          await testClient.mine({ blocks: 1 });
        } finally { await testClient.setAutomine(true); }
        await stack.settle();
        assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
        const balance = await publicClient.readContract({ address: paymentToken, abi: erc20Abi,
          functionName: "balanceOf", args: [signer] });
        assert.equal(BigInt(q.balance) - balance, BigInt(q.terms.totalCost));
        if (prior) assert.equal((await poll(404)).error, "quote_not_found");
        else assert.equal((await resume(q, real, 200, action)).status, "complete");
      });
    }
  }

  for (const path of ["direct", "prior", "race", "unsigned"]) {
    await scenario("pending observation after attaching a wrong hash via " + path, async () => {
      const { q, call, safe, poll, quote } = await changingTerms("paid");
      lag = safe;
      const wrong = await unrelatedHash();
      assert.equal((await resume(q, wrong, 200, "renew")).reason, "receipt_unconfirmed");
      const initial = paymentState(q);
      assert.deepEqual([initial.observed, initial.hold, initial.pending], [null, null, wrong]);
      if (path === "unsigned") {
        lag = undefined;
        assert.equal((await poll(409)).error, "transaction_mismatch");
        assert.equal(paymentState(q).held, 0);
        return;
      }
      const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
      const loaded = store.get(q.quoteId)!;
      if (path === "prior") db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      const fresh = await quote();
      const fork = await testClient.snapshot();
      await execute(call);
      if (path === "prior") {
        assert.equal((await preview(fresh, 200, "renew")).reason, "reconcile_previous_payment");
        assert.equal(paymentState(q).observed, "heads_unsettled");
      } else if (path === "direct") {
        let reads = 0;
        await request("renew-resume", { quoteId: q.quoteId }, 401, {
          authenticate: async () => ++reads === 1 ? session : null,
        });
        assert.equal(paymentState(q).observed, "heads_unsettled");
      } else {
        assert.equal(String(await read("expiresAt", id("reef"))), q.terms.proposedExpiry);
      }
      await testClient.revert({ id: fork });
      lag = undefined;
      if (path !== "prior") assert.equal((await poll(409)).error, "transaction_mismatch");
      if (path === "race") {
        // The second worker retired the step before the first could store its read.
        assert.equal(paymentState(q).step, null);
        store.observe(loaded, "heads_unsettled");
      }
      assert.equal((await preview(fresh, 200, "renew")).reason, "reconcile_previous_payment");
      const held = paymentState(q);
      assert.deepEqual([held.step, held.hold, held.observed, held.conflict, held.held],
        [initial.step, "heads_unsettled", null, null, 1]);
    });
  }

  for (const pinFailure of [false, true]) {
    await scenario("shared hash releases a pending observation with pin failure " + pinFailure, async () => {
      const { first, second, call } = await matchingCalls("renew");
      lag = numberToHex((await publicClient.getBlock()).number);
      const tx = await fixedTransaction(call);
      const fork = await testClient.snapshot();
      const real = await wallet.sendTransaction(tx);
      await stack.settle();
      if (pinFailure) {
        // Both workers have the hash but its receipt has disappeared.
        await testClient.revert({ id: fork });
        await stack.settle();
      }
      const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
      for (const q of [first, second]) {
        if (pinFailure) {
          rollbackAtFinish = await testClient.snapshot();
          await stack.settle();
          provisionalHeight = numberToHex((await publicClient.getBlock()).number);
          await resume(q, real, 503, "renew");
          assert.equal(rollbackAtFinish, undefined);
        } else assert.equal((await resume(q, real, 200, "renew")).reason, "receipt_unconfirmed");
        const row = paymentState(q);
        assert.deepEqual([row.hold, row.observed, row.pending],
          [null, pinFailure ? "checkpoint_unconfirmed" : "heads_unsettled", real]);
      }
      const stale = store.get(second.quoteId)!;
      if (pinFailure) {
        assert.equal(await wallet.sendTransaction(tx), real);
        await stack.settle();
      }
      lag = undefined;
      assert.equal((await resume(first, real, 200, "renew")).status, "complete");
      assert.equal(paymentState(first).observed, null);
      const released = paymentState(second);
      assert.deepEqual([released.conflict, released.pending, released.held, released.observed],
        ["already_consumed", null, 0, null]);
      store.observe(stale, "heads_unsettled");
      assert.deepEqual(paymentState(second), released);
    });
  }

  await scenario("checkpoint observation promotes on a later mismatch", async () => {
    const { q, safe, poll } = await changingTerms("paid");
    lag = safe;
    const wrong = await unrelatedHash();
    rollbackAtFinish = await testClient.snapshot();
    await stack.settle();
    provisionalHeight = numberToHex((await publicClient.getBlock()).number);
    await resume(q, wrong, 503, "renew");
    assert.equal(paymentState(q).observed, "checkpoint_unconfirmed");
    lag = undefined;
    assert.equal((await poll(409)).error, "transaction_mismatch");
    const row = paymentState(q);
    assert.deepEqual([row.held, row.hold, row.observed, row.pending], [1, "checkpoint_unconfirmed", null, null]);
  });

  for (const mode of ["above safe", "hashless", "free", "registration", "funded pending", "funded hashless"]) {
    for (const max of mode === "registration" || mode === "free" ? [false] : [false, true]) {
      for (const reenroll of mode.startsWith("funded") ? [false] : [false, true]) {
        const title = mode + (max ? " with maximum allowance" : "") + (reenroll ? " after re-enrollment" : "");
        await scenario("alternate preview protects " + title, async () => {
          const action = mode === "registration" ? "buy" : "renew";
          const label = mode === "free" ? "ship" : "reef";
          if (action === "renew") await write("gift", label, signer);
          if (mode !== "free") await approve(max ? maxUint256 : 100n * unit);
          const quote = () => action === "buy" ? buy(1, label) : renew(1, label);
          const offer = (q: { quoteId: Hex }) => preview(q, 200, action);
          let other;
          if (mode.startsWith("funded")) {
            await wallet.writeContract({ address: paymentToken, abi: erc20Abi, functionName: "transfer",
              args: [memberB.address, 500n * unit] });
            await stack.settle();
            other = await quote();
            assert.equal((await offer(other)).status, "insufficient_funds");
            assert.equal(paymentState(other).step, null);
            assert.ok(paymentStore(join(dir, "plans-" + sequence + ".sqlite")).get(other.quoteId)?.consent);
            await fund(500n * unit);
          }
          lag = numberToHex((await publicClient.getBlock()).number);
          const above = mode === "above safe";
          if (above) await testClient.mine({ blocks: 1 });
          const q = await quote();
          assert.equal(BigInt(q.latestBlock.number), BigInt(lag) + BigInt(above));
          const { call } = await offer(q);
          assert.equal(call.method, action === "buy" ? "register" : "renew");
          const pending = above || mode === "funded pending";
          if (pending) {
            const wait = await resume(q, await unrelatedHash(), 200, action);
            assert.equal(wait.reason, above ? "checkpoint_orphaned" : "receipt_unconfirmed");
            assert.equal(paymentState(q).observed, null);
          } else await testClient.mine({ blocks: 1 });
          if (reenroll) db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
          other ??= await quote();
          assert.notEqual(other.quoteId, q.quoteId);
          const fork = await testClient.snapshot();
          const tx = await fixedTransaction(call);
          const real = await wallet.sendTransaction(tx);
          await stack.settle();
          assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
          assert.equal((await offer(other)).reason, "reconcile_previous_payment");
          const seen = paymentState(q);
          assert.deepEqual([seen.observed, seen.hold, seen.held],
            pending ? ["heads_unsettled", null, 1] : [null, "heads_unsettled", 1]);
          assert.equal((await offer(other)).reason, "reconcile_previous_payment");
          assert.deepEqual(paymentState(q), seen);

          await testClient.revert({ id: fork });
          lag = undefined;
          await at(BigInt(q.latestBlock.timestamp) + 30n);
          assert.equal((await offer(await quote())).reason, "reconcile_previous_payment");
          const held = paymentState(q);
          assert.deepEqual([held.observed, held.hold, held.held], [null, "heads_unsettled", 1]);
          assert.equal(await wallet.sendTransaction(tx), real);
          await stack.settle();
          assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
          const balance = await publicClient.readContract({ address: paymentToken, abi: erc20Abi,
            functionName: "balanceOf", args: [signer] });
          assert.equal(BigInt(q.balance) - balance, BigInt(q.terms.totalCost));
        });
      }
    }
  }

  for (const action of ["buy", "renew"]) {
    await scenario("an unrelated name cannot strand a cancelled " + action + " preview", async () => {
      if (action === "renew") {
        await write("gift", "reef", signer);
        await approve(100n * unit);
      }
      const quote = () => action === "buy" ? buy() : renew(1, "reef");
      const first = await quote();
      assert.equal((await preview(first, 200, action)).call.method, action === "buy" ? "approve" : "renew");
      const before = paymentState(first);
      if (action === "renew") await approve(0n);
      const other = await buy(1, "ship");
      const approval = await preview(other);
      assert.equal(approval.call.method, "approve");
      const payment = await resume(other, await execute(approval.call));
      if (action === "renew") assert.equal((await resume(other, await execute(payment.call))).status, "complete");
      assert.equal((await preview(await quote(), 200, action)).status, "ready");
      assert.deepEqual(paymentState(first), before);
    });
  }

  const reefQuote = (years = 1) => renew(years, "reef");
  const offerRenewal = (q: { quoteId: Hex }) => preview(q, 200, "renew");
  const pollRenewal = (q: { quoteId: Hex }, hash?: Hex) => resume(q, hash, 200, "renew");

  for (const mode of ["approval", "approval after re-enrollment", "maximum", "restored", "equal balance"]) {
    await scenario("a shorter renewal survives rollback during " + mode, async () => {
      await write("gift", "reef", signer);
      const reset = mode.startsWith("approval");
      await approve(reset ? 5n * unit : mode === "restored" ? 100n * unit : maxUint256);
      const first = await reefQuote();
      const { call } = await offerRenewal(first);
      const longer = await reefQuote(2);
      let next = await offerRenewal(longer);
      if (reset) {
        assert.equal(next.call.args[1], "0");
        next = await pollRenewal(longer, await execute(next.call));
        assert.equal(next.call.args[1], "10000000");
        next = await pollRenewal(longer, await execute(next.call));
        assert.equal(paymentState(longer).proofs, 2);
      }
      assert.equal(next.call.method, "renew");
      if (mode === "approval after re-enrollment") db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      const alternate = await reefQuote();
      lag = numberToHex((await publicClient.getBlock()).number);
      const fork = await testClient.snapshot();
      const tx = await fixedTransaction(call);
      const real = await wallet.sendTransaction(tx);
      await stack.settle();
      if (mode === "restored") await approve(100n * unit);
      if (mode === "equal balance") await fund(5n * unit);
      const check = () => reset ? offerRenewal(alternate) : pollRenewal(longer);
      assert.equal((await check()).reason, "reconcile_previous_payment");
      const seen = paymentState(first);
      assert.deepEqual([seen.hold, seen.inferred, seen.held], ["heads_unsettled", 1, 1]);
      assert.equal(paymentState(longer).held, 0);
      assert.equal((await check()).reason, "reconcile_previous_payment");
      assert.deepEqual(paymentState(first), seen);
      await testClient.revert({ id: fork });
      lag = undefined;
      await at(BigInt(alternate.latestBlock.timestamp) + 30n);
      assert.equal((await offerRenewal(await reefQuote())).reason, "reconcile_previous_payment");
      assert.equal(await wallet.sendTransaction(tx), real);
      await stack.settle();
      const after = await reefQuote();
      assert.equal(after.terms.expiry, first.terms.proposedExpiry);
      assert.equal(BigInt(first.balance) - BigInt(after.balance), 5n * unit);
    });
  }

  await scenario("a direct historical hold survives rollback after a sibling sees the renewal", async () => {
    await write("gift", "reef", signer);
    await approve(maxUint256);
    const q = await reefQuote();
    const { call } = await offerRenewal(q);
    const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
    store.hold(store.get(q.quoteId)!, "checkpoint_orphaned");
    assert.equal(paymentState(q).hold, "checkpoint_orphaned");

    const alternate = await reefQuote(2);
    lag = numberToHex((await publicClient.getBlock()).number);
    const fork = await testClient.snapshot();
    const tx = await fixedTransaction(call);
    const real = await wallet.sendTransaction(tx);
    await stack.settle();
    assert.equal((await offerRenewal(alternate)).reason, "reconcile_previous_payment");
    const seen = paymentState(q);
    assert.deepEqual([seen.hold, seen.inferred, seen.held], ["heads_unsettled", null, 1]);

    await testClient.revert({ id: fork });
    lag = undefined;
    await at(BigInt(q.latestBlock.timestamp) + 30n);
    assert.equal((await offerRenewal(await reefQuote())).reason, "reconcile_previous_payment");
    assert.deepEqual(paymentState(q), seen);
    assert.equal(await wallet.sendTransaction(tx), real);
    await stack.settle();
    const done = await pollRenewal(q, real);
    assert.equal(done.status, "complete");
    assert.equal(BigInt(q.balance) - BigInt(done.balance), 5n * unit);
    assert.equal(paymentState(q).proofs, 1);
    assert.equal(paymentState(q).held, 0);
  });

  async function renewalPair(cancelledFirst: boolean, expired = false) {
    await write("gift", "reef", signer);
    await approve(maxUint256);
    for (let i = 0; i < 40; i++) {
      const a = await reefQuote();
      if (expired) await at(BigInt(a.latestBlock.timestamp) + 30n);
      const b = await reefQuote(2);
      if ((a.quoteId < b.quoteId) === cancelledFirst) {
        const first = await offerRenewal(a);
        const { call } = await offerRenewal(b);
        if (expired) await at(BigInt(a.deadline) + 1n);
        return { a, b, call, shorter: first.call };
      }
      await stack.settle();
    }
    assert.fail("quote ordering unavailable");
  }

  for (const cancelledFirst of [false, true]) {
    for (const lagging of [false, true]) {
      await scenario("inferred hold clears after settlement, cancelled first=" + cancelledFirst + ", lag=" + lagging, async () => {
        const { a, b, call } = await renewalPair(cancelledFirst, !lagging);
        const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
        const stale = store.get(a.quoteId)!;
        await stack.settle();
        const fresh = await reefQuote();
        if (lagging) lag = numberToHex((await publicClient.getBlock()).number);
        const real = await execute(call);
        assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
        const seen = paymentState(cancelledFirst ? a : b);
        assert.deepEqual([seen.hold, seen.inferred, seen.held],
          [lagging ? "heads_unsettled" : "missing_transaction_hash", 1, 1]);
        lag = undefined;
        assert.equal((await pollRenewal(b, real)).status, "complete");
        const released = paymentState(a);
        assert.deepEqual([released.held, released.inferred, released.hold], [0, null, null]);
        store.holdPrior(stale, "heads_unsettled");
        assert.deepEqual(paymentState(a), released);
        const retry = async () => assert.equal((await offerRenewal(await reefQuote())).status, "ready");
        await retry();
        await at(BigInt(b.deadline) + 1n);
        await retry();
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        await retry();
      });
    }
  }

  for (const mode of ["rollback", "direct", "pending", "prior settlement"]) {
    await scenario("inferred hold during " + mode, async () => {
      const { a, b, call } = await renewalPair(true);
      await stack.settle();
      const fresh = await reefQuote();
      const fork = await testClient.snapshot();
      lag = numberToHex((await publicClient.getBlock()).number);
      const real = await execute(call);
      assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
      assert.equal(paymentState(a).inferred, 1);
      if (mode === "rollback") {
        await testClient.revert({ id: fork });
        lag = undefined;
        await stack.settle();
        assert.equal((await offerRenewal(await reefQuote())).reason, "reconcile_previous_payment");
        assert.equal(paymentState(a).held, 1);
        return;
      }
      if (mode === "direct") {
        assert.equal((await pollRenewal(a)).reason, "heads_unsettled");
        assert.equal(paymentState(a).inferred, null);
        assert.equal(paymentState(a).inferredExpiry, null);
      }
      if (mode === "pending") assert.equal((await pollRenewal(a, await unrelatedHash())).reason, "receipt_unconfirmed");
      if (mode === "prior settlement") assert.equal((await pollRenewal(b, real)).reason, "receipt_unconfirmed");
      lag = undefined;
      if (mode === "prior settlement") {
        assert.equal((await offerRenewal(await reefQuote())).status, "ready");
        assert.equal(paymentState(b).proofs, 1);
        assert.equal(paymentState(a).held, 0);
      } else {
        assert.equal((await pollRenewal(b, real)).status, "complete");
        assert.equal(paymentState(a).held, 1);
      }
    });
  }

  await scenario("a one-year settlement cannot clear an inferred two-year extension", async () => {
    const { a, b, call, shorter } = await renewalPair(false);
    await stack.settle();
    const fresh = await reefQuote();
    const fork = await testClient.snapshot();
    lag = numberToHex((await publicClient.getBlock()).number);
    await execute(call);
    assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
    assert.equal(paymentState(b).inferred, 1);
    await testClient.revert({ id: fork });
    lag = undefined;
    const real = await execute(shorter);
    assert.equal((await pollRenewal(a, real)).status, "complete");
    assert.equal(paymentState(b).held, 1);
  });

  for (const years of [1, 2]) {
    await scenario("wallet allowance lag leaves a cancelled approval unheld, years=" + years, async () => {
      const dock = await buy(years);
      assert.equal((await preview(dock)).call.method, "approve");
      const before = paymentState(dock);
      await stack.settle();
      const other = await buy(2, "ship");
      const approval = await preview(other);
      const fresh = await buy(years);
      lag = numberToHex((await publicClient.getBlock()).number);
      const hash = await execute(approval.call);
      assert.equal((await preview(fresh)).reason, "heads_unsettled");
      assert.deepEqual(paymentState(dock), before);
      lag = undefined;
      const pay = await resume(other, hash);
      assert.equal((await resume(other, await execute(pay.call))).status, "complete");
      await at(BigInt(dock.deadline) + 1n);
      assert.equal((await preview(await buy(years))).status, "ready");
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      assert.equal((await preview(await buy(years))).status, "ready");
      assert.deepEqual(paymentState(dock), before);
    });
  }

  for (const mode of ["pending approval", "pending unrelated hash", "receipt", "receipt prior",
    "safe rollback", "missing baseline", "missing baseline prior"]) {
    await scenario("a queued renewal remains protected through " + mode, async () => {
      await write("gift", "reef", signer);
      const approval = mode.startsWith("receipt") || mode === "safe rollback";
      if (!approval) await approve(mode === "pending approval" ? 5n * unit : maxUint256);
      const early = numberToHex((await publicClient.getBlock()).number);
      await stack.settle();
      const q = await reefQuote();
      let next = await offerRenewal(q);
      let receipt: Hex | undefined;
      if (approval) {
        receipt = await execute(next.call);
        next = await pollRenewal(q, receipt);
        await approve(10n * unit);
      }
      assert.equal(next.call.method, "renew");
      await stack.settle();
      const fresh = await reefQuote();
      assert.notEqual(q.quoteId, fresh.quoteId);
      if (mode.startsWith("pending")) {
        const sibling = await reefQuote(2);
        let other = await offerRenewal(sibling);
        if (mode === "pending approval") {
          assert.equal(other.call.args[1], "0");
          other = await pollRenewal(sibling, await execute(other.call));
          assert.equal(other.call.args[1], "10000000");
        }
        lag = numberToHex((await publicClient.getBlock()).number);
        const hint = mode === "pending approval" ? await execute(other.call) : await unrelatedHash();
        assert.equal((await pollRenewal(sibling, hint)).reason, "receipt_unconfirmed");
      }

      lag ??= numberToHex((await publicClient.getBlock()).number);
      const fork = await testClient.snapshot();
      const tx = await fixedTransaction(next.call);
      const real = await wallet.sendTransaction(tx);
      await stack.settle();
      assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
      const seen = paymentState(q);
      assert.deepEqual([seen.hold, seen.inferred, seen.held], ["heads_unsettled", 1, 1]);
      await testClient.revert({ id: fork });
      lag = undefined;
      if (!mode.startsWith("pending")) {
        if (mode === "safe rollback") lag = early;
        else if (receipt) { submitted = receipt; corrupt = "orphan"; }
        else missingBlock = numberToHex(BigInt(q.latestBlock.number));
        const prior = mode.endsWith("prior");
        const wait = prior ? await offerRenewal(fresh) : await pollRenewal(q);
        assert.equal(wait.reason, prior ? "reconcile_previous_payment" :
          mode === "receipt" ? "receipt_unconfirmed" : "checkpoint_orphaned");
        missingBlock = lag = corrupt = submitted = undefined;
        assert.deepEqual(paymentState(q), seen);
      }
      await at(BigInt(q.latestBlock.timestamp) + 30n);
      await testClient.setAutomine(false);
      try {
        assert.equal(await wallet.sendTransaction(tx), real);
        assert.equal(await publicClient.getTransactionCount({ address: signer, blockTag: "pending" }), tx.nonce + 1);
        assert.equal((await offerRenewal(await reefQuote())).reason, "reconcile_previous_payment");
        assert.deepEqual(paymentState(q), seen);
        await testClient.mine({ blocks: 1 });
      } finally { await testClient.setAutomine(true); }
      await stack.settle();
      const done = await pollRenewal(q, real);
      assert.equal(done.status, "complete");
      assert.equal(BigInt(q.balance) - BigInt(done.balance), 5n * unit);
      assert.equal(paymentState(q).held, 0);
    });
  }

  for (const action of ["buy", "renew"]) {
    for (const mode of ["inferred", "expired first", "before deadline", "other approval"]) {
      await scenario("retire a cancelled " + action + " poll after settlement, " + mode, async () => {
        if (action === "renew") await write("gift", "reef", signer);
        await approve(maxUint256);
        const quote = (years: number) => action === "renew" ? reefQuote(years) : buy(years);
        const a = await quote(1);
        await preview(a, 200, action);
        const issued = paymentState(a).issued_step;
        if (mode === "expired first") await at(BigInt(a.deadline) + 1n);
        const b = await quote(2);
        const { call } = await preview(b, 200, action);
        await stack.settle();
        const fresh = await quote(1);
        if (mode === "inferred") lag = numberToHex((await publicClient.getBlock()).number);
        const hash = await execute(call);
        if (lag) {
          assert.equal((await preview(fresh, 200, action)).reason, "reconcile_previous_payment");
          assert.equal(paymentState(a).inferred, 1);
          assert.equal(paymentState(b).inferred, 1);
          lag = undefined;
        }
        assert.equal((await resume(b, hash, 200, action)).status, "complete");
        assert.equal(paymentState(a).held, 0);
        if (mode === "inferred") await at(BigInt(a.deadline) + 1n);
        if (mode === "other approval") {
          await approve(0n);
          const other = await preview(await buy(1, "ship"));
          assert.equal(other.call.method, "approve");
          lag = numberToHex((await publicClient.getBlock()).number);
          await execute(other.call);
        }
        const stale = await resume(a, undefined, 409, action);
        assert.equal(stale.error, mode === "inferred" || mode === "expired first" ? "deadline_expired" : "terms_changed");
        lag = undefined;
        const row = paymentState(a);
        assert.deepEqual([row.held, row.step, row.issued_step], [0, null, issued]);
        assert.equal((await resume(a, hash, 409, action)).error, "transaction_mismatch");
        assert.equal(paymentState(a).held, 0);
        const retry = async () => offerRenewal(await renew(1, action === "renew" ? "reef" : "dock"));
        assert.equal((await retry()).status, "ready");
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        assert.equal((await retry()).status, "ready");
      });
    }
  }

  for (const provisional of [false, true]) {
    await scenario("a sibling receipt cannot explain a second renewal, provisional=" + provisional, async () => {
      const { a, b, call, shorter } = await renewalPair(true);
      assert.equal((await pollRenewal(b, await execute(call))).status, "complete");
      if (provisional) lag = numberToHex((await publicClient.getBlock()).number);
      await execute(shorter);
      const reason = provisional ? "heads_unsettled" : "missing_transaction_hash";
      assert.equal((await pollRenewal(a)).reason, reason);
      const held = paymentState(a);
      assert.deepEqual([held.hold, held.inferred, held.held], [reason, null, 1]);
    });
  }

  async function queuedRenewal(fresh: Awaited<ReturnType<typeof reefQuote>>,
                               tx: Awaited<ReturnType<typeof fixedTransaction>>, real: Hex, checkHold?: () => void) {
    await testClient.setAutomine(false);
    try {
      assert.equal(await wallet.sendTransaction(tx), real);
      assert.equal(await publicClient.getTransactionCount({ address: signer, blockTag: "pending" }), tx.nonce + 1);
      assert.equal((await offerRenewal(await reefQuote())).reason, "reconcile_previous_payment");
      checkHold?.();
      await testClient.mine({ blocks: 1 });
    } finally { await testClient.setAutomine(true); }
    await stack.settle();
    const after = await reefQuote();
    assert.equal(after.terms.expiry, fresh.terms.proposedExpiry);
    assert.equal(BigInt(fresh.balance) - BigInt(after.balance), 5n * unit);
  }

  for (const years of [1, 2]) {
    const modes = ["settle first", "rollback first", "unpolled duplicate"];
    if (years === 1) modes.push("both direct", "both prior", "single direct", "single prior", "owner only");
    else modes.push("inferred mismatch");
    for (const mode of modes) {
      await scenario("shared renewal hash, years=" + years + ", " + mode, async () => {
        await write("gift", "reef", signer);
        await approve(30n * unit);
        if (years === 1) await at((await read("expiresAt", id("reef")) as bigint) + 30n * day - 240n);
        const a = await reefQuote();
        const first = await offerRenewal(a);
        await stack.settle();
        const b = await reefQuote(years);
        const second = await offerRenewal(b);
        assert.notEqual(a.quoteId, b.quoteId);
        assert.equal(first.call.data === second.call.data, years === 1);
        const scan = mode === "inferred mismatch" ? await reefQuote() : undefined;
        lag = numberToHex((await publicClient.getBlock()).number);
        const paid = await execute(second.call);
        if (scan) {
          assert.equal((await offerRenewal(scan)).reason, "reconcile_previous_payment");
          assert.equal(paymentState(a).inferredExpiry, b.terms.proposedExpiry);
        }
        const settledHeight = numberToHex((await publicClient.getBlock()).number);
        const both = mode.startsWith("both") || mode.startsWith("single");
        const owners = both ? [a, b] : mode === "owner only" ? [b] : mode === "unpolled duplicate" ? [a] : [];
        for (const q of owners) {
          assert.equal((await pollRenewal(q, paid)).reason, "receipt_unconfirmed");
          assert.equal(paymentState(q).observedExpiry, b.terms.proposedExpiry);
        }
        const fork = await testClient.snapshot();
        const tx = await fixedTransaction(first.call);
        const real = mode.startsWith("single") ? undefined : await wallet.sendTransaction(tx);
        await stack.settle();
        const highest = String(BigInt(b.terms.proposedExpiry) + (real ? year : 0n));
        assert.equal(String(await read("expiresAt", id("reef"))), highest);
        if (mode !== "unpolled duplicate") {
          for (const q of owners.length ? owners : [a]) {
            assert.equal((await pollRenewal(q, paid)).reason, "receipt_unconfirmed");
            assert.equal(paymentState(q).observedExpiry, highest);
          }
        }
        const settleFirst = mode === "settle first" || mode === "unpolled duplicate";
        if (!settleFirst) await testClient.revert({ id: fork });
        lag = settledHeight;
        if (!mode.endsWith("prior")) assert.equal((await pollRenewal(b, paid)).status, "complete");
        if (settleFirst) await testClient.revert({ id: fork });
        lag = undefined;
        if (scan) assert.equal((await resume(a, paid, 409, "renew")).error, "transaction_mismatch");
        const fresh = await reefQuote();
        if (!real) {
          assert.equal((await offerRenewal(fresh)).status, "ready");
          assert.equal(Number(paymentState(a).proofs) + Number(paymentState(b).proofs), 1);
          return;
        }
        if (!mode.endsWith("prior")) {
          const held = paymentState(a);
          assert.deepEqual([held.held, held.pending, held.observedExpiry, held.inferredExpiry], [1, null, null, highest]);
        }
        await queuedRenewal(fresh, tx, real);
      });
    }
  }

  for (const mode of ["other hint", "other hint visible", "other hint prior", "delayed", "delayed control",
    "historical candidate", "historical owner", "inferred owner", "historical single", "inferred single"]) {
    await scenario("renewal evidence survives duplicate retirement, " + mode, async () => {
      await write("gift", "reef", signer);
      await approve(30n * unit);
      await at((await read("expiresAt", id("reef")) as bigint) + 30n * day - 240n);
      const a = await reefQuote();
      const first = await offerRenewal(a);
      await stack.settle();
      const b = await reefQuote();
      const second = await offerRenewal(b);
      assert.notEqual(a.quoteId, b.quoteId);
      assert.deepEqual(first.call, second.call);
      await stack.settle();
      const scan = await reefQuote();
      if (mode.startsWith("historical")) {
        missingBlock = numberToHex(BigInt(a.latestBlock.number));
        try { assert.equal((await pollRenewal(a)).reason, "checkpoint_orphaned"); }
        finally { missingBlock = undefined; }
      }
      lag = numberToHex((await publicClient.getBlock()).number);
      const wrong = mode.startsWith("other") ? await unrelatedHash() : undefined;
      const paid = await execute(second.call);
      const settled = numberToHex((await publicClient.getBlock()).number);
      if (mode.startsWith("inferred")) {
        assert.equal((await offerRenewal(scan)).reason, "reconcile_previous_payment");
        assert.equal(paymentState(a).inferredExpiry, b.terms.proposedExpiry);
      }
      assert.equal((await pollRenewal(b, paid)).reason, "receipt_unconfirmed");
      assert.equal((await pollRenewal(a, wrong ?? paid)).reason, "receipt_unconfirmed");
      const fork = await testClient.snapshot();
      const tx = await fixedTransaction(first.call);
      const real = mode.endsWith("single") ? undefined : await wallet.sendTransaction(tx);
      await stack.settle();
      const expiry = BigInt(b.terms.proposedExpiry) + (real ? year : 0n);
      assert.equal(await read("expiresAt", id("reef")), expiry);
      const settle = async () => assert.equal((await pollRenewal(b, paid)).status, "complete");
      if (mode.startsWith("delayed")) {
        // Pause after reading the extra expiry, then retire the duplicate
        // either before or after the observer discovers its pin was lost.
        const hit = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        delayAllowance = { tip: (await publicClient.getBlock()).hash, hit: hit.resolve, release: release.promise };
        const waiting = resume(a, undefined, 503, "renew");
        try {
          await Promise.race([hit.promise, waiting.then(() => assert.fail("poll did not pause"))]);
          await testClient.revert({ id: fork });
          lag = undefined;
          if (mode === "delayed") {
            await settle();
            assert.equal(paymentState(a).conflict, "already_consumed");
          }
        } finally { release.resolve(); }
        assert.equal((await waiting).error, "source_unavailable");
        if (mode === "delayed control") await settle();
      } else {
        if (mode === "other hint visible") {
          lag = settled;
          assert.equal((await pollRenewal(b, paid)).drift, true);
        } else if (real) {
          const observer = mode === "historical candidate" ? a : b;
          assert.equal((await pollRenewal(observer)).reason, "receipt_unconfirmed");
          assert.equal(paymentState(observer).observedExpiry, String(expiry));
        }
        await testClient.revert({ id: fork });
        lag = undefined;
        if (mode !== "other hint prior") {
          await settle();
          assert.equal((await resume(a, wrong ?? paid, 409, "renew")).error,
            wrong ? "transaction_mismatch" : "already_consumed");
        }
      }
      const fresh = await reefQuote();
      assert.equal(fresh.terms.expiry, b.terms.proposedExpiry);
      if (real) await queuedRenewal(fresh, tx, real);
      else assert.equal((await offerRenewal(fresh)).status, "ready");
    });
  }

  for (const action of ["buy", "renew"]) {
    for (const mode of ["before", "after", "prior", "hashless", "safe poll", "mismatch first"]) {
      await scenario(action + " expired review during sibling settlement, " + mode, async () => {
        if (action === "renew") await write("gift", "reef", signer);
        await approve(100n * unit);
        const quote = (years: number) => action === "renew" ? reefQuote(years) : buy(years);
        const a = await quote(1);
        await preview(a, 200, action);
        await at(BigInt(a.deadline) + 1n);
        const b = await quote(2);
        const { call } = await preview(b, 200, action);
        await stack.settle();
        const c = await quote(1);
        lag = numberToHex((await publicClient.getBlock()).number);
        const hash = await execute(call);
        if (mode === "before" || mode === "after") {
          assert.equal((await preview(c, 200, action)).reason, "reconcile_previous_payment");
          assert.equal(paymentState(a).inferred, 1);
        } else {
          assert.equal((await resume(b, hash, 200, action)).reason, "receipt_unconfirmed");
        }
        if (mode === "safe poll") lag = undefined;
        if (mode === "hashless" || mode === "safe poll") {
          assert.equal((await resume(a, undefined, 200, action)).reason, "reconcile_previous_payment");
          assert.equal(paymentState(a).held, 0);
        } else assert.equal((await resume(a, hash, 200, action)).reason, "receipt_unconfirmed");
        lag = undefined;
        const follow = async () => offerRenewal(await renew(1, action === "renew" ? "reef" : "dock"));
        if (mode === "before" || mode === "mismatch first") {
          assert.equal((await resume(a, hash, 409, action)).error, "transaction_mismatch");
        }
        if (mode === "safe poll" || mode === "mismatch first") {
          assert.equal(paymentState(a).held, 0);
          assert.equal(paymentState(b).pending, hash);
          assert.equal(paymentState(b).proofs, 0);
        }
        if (mode === "prior") assert.equal((await follow()).status, "ready");
        assert.equal((await resume(b, hash, 200, action)).status, "complete");
        if (mode === "after") assert.equal((await resume(a, hash, 409, action)).error, "transaction_mismatch");
        assert.equal(paymentState(a).held, 0);
        assert.equal((await follow()).status, "ready");
        await at(BigInt(b.deadline) + 1n);
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        assert.equal((await follow()).status, "ready");
      });
    }
  }

  for (const safe of [false, true]) {
    for (const action of ["renew", "buy"]) {
      await scenario(action + " pending sibling with incomplete evidence, safe=" + safe, async () => {
        if (action === "renew") await write("gift", "reef", signer);
        await approve(100n * unit);
        const make = (years: number) => action === "renew" ? reefQuote(years) : buy(years);
        const a = await make(1);
        const first = await preview(a, 200, action);
        const b = await make(2);
        const second = await preview(b, 200, action);
        lag = numberToHex((await publicClient.getBlock()).number);
        const paid = await execute(second.call);
        assert.equal((await resume(b, paid, 200, action)).reason, "receipt_unconfirmed");
        if (action === "renew") await execute(first.call);
        else { submitted = paid; corrupt = "transfer"; }
        if (safe) lag = undefined;
        const reason = safe ? "missing_transaction_hash" : "heads_unsettled";
        assert.equal((await resume(a, undefined, 200, action)).reason, reason);
        const held = paymentState(a);
        assert.deepEqual([held.held, held.inferred, held.hold], [1, null, reason]);
      });
    }
  }

  for (const mode of ["direct", "preview", "same balance preview", "settled preview", "direct settlement", "prior settlement"]) {
    await scenario("a further extension survives rollback via " + mode, async () => {
      await write("gift", "reef", signer);
      const pending = mode.endsWith("settlement");
      await approve(pending ? 20n * unit : maxUint256);
      const a = await reefQuote();
      const first = await offerRenewal(a);
      const b = await reefQuote(2);
      const second = await offerRenewal(b);
      if (pending) lag = numberToHex((await publicClient.getBlock()).number);
      const paid = await execute(second.call);
      const result = await pollRenewal(b, paid);
      if (pending) assert.equal(result.reason, "receipt_unconfirmed");
      else assert.equal(result.status, "complete");
      lag = undefined;
      const fresh = await reefQuote();
      assert.equal(fresh.terms.expiry, b.terms.proposedExpiry);
      if (mode !== "settled preview") lag = numberToHex((await publicClient.getBlock()).number);
      const fork = await testClient.snapshot();
      const tx = await fixedTransaction(first.call);
      const real = await wallet.sendTransaction(tx);
      await stack.settle();
      if (mode === "same balance preview") await fund(5n * unit);
      const wait = mode === "direct" ? await pollRenewal(a) : await offerRenewal(fresh);
      assert.equal(wait.reason, mode === "direct" ? "heads_unsettled" : "reconcile_previous_payment");
      const seen = paymentState(a);
      assert.equal(seen.held, 1);
      assert.equal(seen.inferredExpiry, mode === "direct" ? null : fresh.terms.proposedExpiry);
      await testClient.revert({ id: fork });
      lag = undefined;
      if (mode !== "prior settlement") assert.equal((await pollRenewal(b, paid)).status, "complete");
      await stack.settle();
      await queuedRenewal(fresh, tx, real, () => assert.deepEqual(paymentState(a), seen));
    });
  }

  for (const scan of [false, true]) {
    await scenario("only a matching settlement releases the highest observed expiry, scan=" + scan, async () => {
      const { a, b, call, shorter } = await renewalPair(true);
      const c = await reefQuote(3);
      const third = await offerRenewal(c);
      await stack.settle();
      const fresh = await reefQuote();
      const fork = await testClient.snapshot();
      lag = numberToHex((await publicClient.getBlock()).number);
      const paid = await execute(call);
      assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
      assert.equal(paymentState(a).inferredExpiry, b.terms.proposedExpiry);
      lag = numberToHex((await publicClient.getBlock()).number);
      await execute(shorter);
      if (scan) {
        assert.equal((await offerRenewal(fresh)).reason, "reconcile_previous_payment");
        assert.equal(paymentState(a).inferredExpiry, c.terms.proposedExpiry);
      }
      assert.equal((await pollRenewal(b, paid)).status, "complete");
      const raised = paymentState(a);
      assert.deepEqual([raised.held, raised.inferredExpiry], [1, c.terms.proposedExpiry]);
      const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
      store.holdPrior(store.get(a.quoteId)!, "heads_unsettled", BigInt(b.terms.proposedExpiry));
      assert.equal((await pollRenewal(b, paid)).status, "complete");
      assert.deepEqual(paymentState(a), raised);
      await testClient.revert({ id: fork });
      lag = undefined;
      await stack.settle();
      assert.equal((await pollRenewal(c, await execute(third.call))).status, "complete");
      const released = paymentState(a);
      assert.deepEqual([released.held, released.hold, released.inferred, released.inferredExpiry], [0, null, null, null]);
    });
  }

  for (const action of ["buy", "renew"]) {
    for (const mode of ["hint first", "receipt outage", "block outage", "historical", "historical hint", "hint outage"]) {
      await scenario(action + " stale poll with " + mode, async () => {
        if (action === "renew") await write("gift", "reef", signer);
        await approve(100n * unit);
        const quote = (years: number) => action === "renew" ? reefQuote(years) : buy(years);
        const a = await quote(1);
        await preview(a, 200, action);
        await at(BigInt(a.deadline) + 1n);
        const b = await quote(2);
        const hash = await execute((await preview(b, 200, action)).call);
        assert.equal((await resume(b, hash, 200, action)).status, "complete");
        const follow = async () => offerRenewal(await renew(1, action === "renew" ? "reef" : "dock"));
        const hint = mode === "hint outage" ? await unrelatedHash() : mode.includes("hint") ? hash : undefined;
        if (mode.startsWith("historical")) {
          const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
          store.hold(store.get(a.quoteId)!, "checkpoint_orphaned");
        }
        if (mode.endsWith("outage")) {
          await stack.settle();
          if (mode === "block outage") missingBlock = numberToHex((await publicClient.getTransactionReceipt({ hash })).blockNumber);
          else { submitted = hash; corrupt = "orphan"; }
          assert.equal((await resume(a, hint, 200, action)).reason, "reconcile_previous_payment");
          assert.equal(paymentState(b).held, 1);
          assert.equal(paymentState(a).hold, null);
          assert.equal(paymentState(a).held, hint ? 1 : 0);
          assert.equal((await follow()).reason, "reconcile_previous_payment");
          submitted = corrupt = missingBlock = undefined;
        }
        const stale = await resume(a, hint, 409, action);
        assert.equal(stale.error, hint ? "transaction_mismatch" : "deadline_expired");
        assert.equal(paymentState(a).held, 0);
        assert.equal((await follow()).status, "ready");
        assert.equal(paymentState(b).held, 0);
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        assert.equal((await follow()).status, "ready");
      });
    }
  }

  await scenario("an orphaned sibling cannot explain the same expiry on a replacement branch", async () => {
    const { a, b, call } = await renewalPair(false);
    const fork = await testClient.snapshot();
    const paid = await wallet.sendTransaction(await fixedTransaction(call));
    await stack.settle();
    assert.equal((await pollRenewal(b, paid)).status, "complete");
    await testClient.revert({ id: fork });
    await stack.settle();
    assert.notEqual(await execute(call), paid);
    assert.equal((await pollRenewal(a)).reason, "missing_transaction_hash");
    assert.equal(paymentState(a).inferred, null);
    assert.equal(paymentState(a).held, 1);
    assert.equal((await pollRenewal(b, paid)).reason, "receipt_unconfirmed");
  });

  for (const allowanceLag of [false, true]) {
    await scenario("a shorter renewal cannot hold an expired longer review, allowance lag=" + allowanceLag, async () => {
      await write("gift", "reef", signer);
      await approve(20n * unit);
      const longer = await reefQuote(2);
      await offerRenewal(longer);
      await at(BigInt(longer.deadline) + 1n);
      const shorter = await reefQuote();
      assert.equal((await pollRenewal(shorter, await execute((await offerRenewal(shorter)).call))).status, "complete");
      if (allowanceLag) {
        lag = numberToHex((await publicClient.getBlock()).number);
        await approve(5n * unit);
      }
      assert.equal((await resume(longer, undefined, 409, "renew")).error, "deadline_expired");
      assert.equal(paymentState(longer).held, 0);
      lag = undefined;
      assert.equal((await offerRenewal(await reefQuote())).status, "ready");
    });
  }

  await scenario("an unexecuted renewal retires when its allowance no longer covers the cost", async () => {
    await write("gift", "reef", signer);
    await approve(10n * unit);
    const q = await reefQuote();
    await offerRenewal(q);
    await approve(1n);
    assert.equal((await resume(q, undefined, 409, "renew")).error, "allowance_changed");
    assert.equal(paymentState(q).held, 0);
    assert.equal(paymentState(q).step, null);
  });

  await scenario("a hashless prior can settle during the final account check", async () => {
    const { q, call, quote } = await changingTerms("paid");
    const real = await execute(call);
    const fresh = await quote();
    let reads = 0;
    const retry = await request("renew-preview", { quoteId: fresh.quoteId }, 200, {
      authenticate: async () => {
        if (++reads === 2) {
          assert.equal(paymentState(q).hold, "missing_transaction_hash");
          assert.equal((await resume(q, real, 200, "renew")).status, "complete");
        }
        return session;
      },
    });
    assert.equal(retry.reason, "progress_changed");
    assert.equal(paymentState(fresh).version, 0);
    assert.equal(paymentState(q).held, 0);
    assert.equal((await preview(fresh, 200, "renew")).status, "ready");
  });

  await scenario("a later settlement supersedes a cancelled renewal but protects a newer handoff", async () => {
    await write("gift", "reef", signer);
    await approve(100n * unit);
    const quote = () => renew(1, "reef");
    const offer = (q: { quoteId: Hex }) => preview(q, 200, "renew");
    const first = await quote();
    await offer(first);
    const cancelled = paymentState(first);
    await stack.settle();
    const second = await quote();
    const paid = await execute((await offer(second)).call);
    assert.equal((await resume(second, paid, 200, "renew")).status, "complete");
    const third = await quote();
    const { call } = await offer(third);
    await stack.settle();
    const fourth = await quote();
    lag = numberToHex((await publicClient.getBlock()).number);
    const real = await execute(call);
    assert.equal((await offer(fourth)).reason, "reconcile_previous_payment");
    assert.equal(paymentState(third).hold, "heads_unsettled");
    assert.equal(paymentState(first).inferredExpiry, third.terms.proposedExpiry);
    assert.equal(paymentState(first).held, 1);
    lag = undefined;
    assert.equal((await resume(third, real, 200, "renew")).status, "complete");
    assert.equal((await offer(await quote())).status, "ready");
    assert.deepEqual({ ...paymentState(first) }, { ...cancelled, version: Number(cancelled.version) + 2 });
  });

  await scenario("a wrong hint retires an active unsigned renewal without a hold", async () => {
    const { q, quote, poll } = await changingTerms("paid");
    const issued = paymentState(q).step;
    assert.equal((await resume(q, await unrelatedHash(), 409, "renew")).error, "transaction_mismatch");
    const row = paymentState(q);
    assert.deepEqual([row.held, row.step, row.pending, row.issued_step], [0, null, null, issued]);
    assert.equal((await poll(409)).error, "transaction_mismatch");
    assert.equal((await preview(await quote(), 200, "renew")).status, "ready");
  });

  for (const mode of ["paid", "maximum allowance", "registration", "free"]) {
    for (const pollFirst of [false, true]) {
      await scenario(mode + " rollback after a wrong hint " + (pollFirst ? "with a prior poll" : "first"), async () => {
        if (mode === "maximum allowance") await approve(maxUint256);
        const { q, action, call, poll, quote } = await changingTerms(mode, mode !== "maximum allowance");
        const wrong = await unrelatedHash();
        lag = numberToHex((await publicClient.getBlock()).number);
        const fork = await testClient.snapshot();
        const tx = await fixedTransaction(call);
        const real = await wallet.sendTransaction(tx);
        await stack.settle();
        assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
        if (pollFirst) assert.equal((await poll()).reason, "heads_unsettled");
        assert.equal((await resume(q, wrong, 409, action)).error, "transaction_mismatch");
        const row = paymentState(q);
        assert.deepEqual([row.held, row.hold, row.pending, row.conflict], [1, "heads_unsettled", null, null]);
        if (!pollFirst) assert.equal((await poll()).reason, "heads_unsettled");
        await testClient.revert({ id: fork });
        lag = undefined;
        await at(BigInt(q.latestBlock.timestamp) + 30n);
        const fresh = await quote();
        assert.notEqual(fresh.quoteId, q.quoteId);
        assert.equal((await preview(fresh, 200, action)).reason, "reconcile_previous_payment");
        assert.equal(await wallet.sendTransaction(tx), real);
        await stack.settle();
        const done = await resume(q, real, 200, action);
        assert.equal(done.status, "complete");
        assert.equal(BigInt(q.balance) - BigInt(done.balance), BigInt(q.terms.totalCost));
        assert.equal(paymentState(q).proofs, 1);
      });
    }
  }

  for (const cause of ["settled", "historical", "race", "session loss", "pin rollback"]) {
    await scenario("wrong hint preserves renewal evidence through " + cause, async () => {
      const { q, call, quote } = await changingTerms("paid");
      const wrong = await unrelatedHash();
      const issued = paymentState(q).step;
      if (cause === "historical") {
        const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
        store.hold(store.get(q.quoteId)!, "checkpoint_orphaned");
      }
      const fork = await testClient.snapshot();
      if (cause !== "settled") lag = numberToHex((await publicClient.getBlock()).number);
      await execute(call);
      if (cause === "pin rollback") {
        rollbackAtFinish = fork;
        provisionalHeight = numberToHex((await publicClient.getBlock()).number);
      }
      let reads = 0;
      const code = cause === "race" ? 200 : cause === "session loss" ? 401 : cause === "pin rollback" ? 503 : 409;
      const response = await request("renew-resume", { quoteId: q.quoteId, transactionHash: wrong }, code, {
        authenticate: async () => {
          if (++reads === 2) {
            if (cause === "session loss") return null;
            if (cause === "race") {
              // A second worker sees the rollback and retires the step first.
              await testClient.revert({ id: fork });
              lag = undefined;
              assert.equal((await resume(q, wrong, 409, "renew")).error, "transaction_mismatch");
              assert.equal(paymentState(q).step, null);
            }
          }
          return session;
        },
      });
      if (cause === "race") assert.equal(response.reason, "progress_changed");
      if (code === 409) assert.equal(response.error, "transaction_mismatch");
      const row = paymentState(q);
      assert.deepEqual([row.held, row.hold, row.step, row.conflict],
        [1, cause === "settled" ? "missing_transaction_hash" : "heads_unsettled", issued, null]);
      if (cause !== "race" && cause !== "pin rollback") await testClient.revert({ id: fork });
      lag = undefined;
      await at(BigInt(q.latestBlock.timestamp) + 30n);
      assert.equal((await preview(await quote(), 200, "renew")).reason, "reconcile_previous_payment");
    });
  }

  for (const mode of ["paid", "free", "registration", "retired", "executed", "sticky"]) {
    await scenario(mode + " prior wrong hint across re-enrollment", async () => {
      const { q, call, action, change, poll, quote } = await changingTerms(mode);
      const issued = paymentState(q).step;
      if (mode === "retired") {
        await change();
        lag = undefined;
        assert.equal((await poll(409)).error, "terms_changed");
      }
      if (mode === "sticky") {
        const fork = await testClient.snapshot();
        await execute(call);
        assert.equal((await poll()).reason, "missing_transaction_hash");
        await testClient.revert({ id: fork });
      }
      const replacement = mode === "retired" ? await preview(await quote(), 200, action) : undefined;
      lag = numberToHex((await publicClient.getBlock()).number);
      const wrong = await unrelatedHash();
      assert.equal((await resume(q, wrong, 200, action)).reason, "receipt_unconfirmed");
      assert.equal(paymentState(q).pending, wrong);
      lag = undefined;
      if (mode === "executed") await execute(call);
      if (replacement) {
        const real = await execute(replacement.call);
        // The replacement is an active handoff until its own receipt settles.
        assert.equal((await preview(await quote(), 200, action)).reason, "reconcile_previous_payment");
        assert.equal(paymentState(replacement).hold, "missing_transaction_hash");
        assert.equal(paymentState(q).hold, null);
        assert.equal((await resume(replacement, real, 200, action)).status, "complete");
        assert.equal(paymentState(replacement).proofs, 1);
      }
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      assert.equal((await poll(404)).error, "quote_not_found");
      const fresh = async () => preview(await quote(), 200, action);
      const first = await fresh();
      const row = paymentState(q);
      if (mode === "executed" || mode === "sticky") {
        assert.equal(first.reason, "reconcile_previous_payment");
        assert.deepEqual([row.held, row.hold, row.step], [1, "missing_transaction_hash", issued]);
        return;
      }
      assert.equal(first.status, "ready");
      assert.deepEqual([row.pending, row.held, row.step, row.issued_step, row.conflict],
        [null, 0, null, issued, mode === "retired" ? "terms_changed" : "transaction_mismatch"]);
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await fresh()).status, "ready");
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      assert.equal((await fresh()).status, "ready");
    });
  }

  for (const executed of [false, true]) {
    await scenario("free renewal during unrelated approval " + (executed ? "with execution" : "without execution"), async () => {
      await write("gift", "ship", signer);
      const q = await renew();
      const { call } = await preview(q, 200, "renew");
      const other = await buy();
      const approval = await preview(other);
      lag = numberToHex((await publicClient.getBlock()).number);
      const hash = await execute(approval.call);
      const real = executed ? await execute(call) : undefined;
      assert.equal((await resume(q, undefined, 200, "renew")).reason, "heads_unsettled");
      const row = paymentState(q);
      assert.deepEqual([row.held, row.hold], [Number(executed), executed ? "heads_unsettled" : null]);
      lag = undefined;
      assert.equal((await resume(other, hash)).call.method, "register");
      if (real) {
        assert.equal((await resume(q, real, 200, "renew")).status, "complete");
        return;
      }
      assert.equal((await resume(q, undefined, 200, "renew")).status, "ready");
      const retry = async () => assert.equal((await preview(await renew(), 200, "renew")).status, "ready");
      await retry();
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await resume(q, undefined, 409, "renew")).error, "deadline_expired");
      await retry();
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      await retry();
    });
  }

  await scenario("a receipt above safe stays pending until it can be checked for mismatch", async () => {
    const { q, call, safe, poll } = await changingTerms("paid");
    lag = safe;
    const hash = await execute(call);
    assert.equal((await resume(q, hash, 200, "renew")).reason, "receipt_unconfirmed");
    const pending = paymentState(q);
    assert.deepEqual([pending.pending, pending.held], [hash, 1]);
    lag = undefined;
    assert.equal((await poll()).status, "complete");
  });

  for (const mode of ["registration", "paid", "free"]) {
    for (const source of ["incoming transfer", "signer top-up"]) {
      await scenario(mode + " stays unheld during " + source, async () => {
        const other = createWalletClient({ account: memberB, chain: testClient.chain, transport: http(stack.rpcUrl) });
        if (source === "incoming transfer") {
          await other.writeContract({ address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]),
            functionName: "mint", args: [memberB.address, unit] });
          await stack.settle();
        }
        const { q, action, quote, call, safe, poll } = await changingTerms(mode);
        const before = paymentState(q);
        lag = safe;
        if (source === "incoming transfer") {
          await other.writeContract({ address: paymentToken, abi: erc20Abi, functionName: "transfer", args: [signer, unit] });
          await stack.settle();
        } else await fund(unit);
        const wait = await poll();
        assert.deepEqual([wait.status, wait.reason], ["waiting", "heads_unsettled"]);
        assert.deepEqual(paymentState(q), before);
        lag = undefined;
        const retry = await poll();
        assert.deepEqual(retry.call, call);
        assert.equal(BigInt(retry.balance), BigInt(q.balance) + unit);
        const fresh = async () => assert.equal((await preview(await quote(), 200, action)).status, "ready");
        await fresh();
        await at(BigInt(q.deadline) + 1n);
        assert.equal((await poll(409)).error, "deadline_expired");
        assert.equal(paymentState(q).held, 0);
        await fresh();
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        await fresh();
      });
    }

    await scenario(mode + " execution with unchanged allowance still holds during balance lag", async () => {
      if (mode !== "free") await approve(maxUint256);
      const { q, action, call, safe, poll } = await changingTerms(mode, false);
      lag = safe;
      const hash = await execute(call);
      await fund(unit);
      const allowance = await publicClient.readContract({ address: paymentToken, abi: erc20Abi,
        functionName: "allowance", args: [signer, registry] });
      assert.equal(allowance, mode === "free" ? 0n : maxUint256);
      assert.equal((await poll()).reason, "heads_unsettled");
      const row = paymentState(q);
      assert.deepEqual([row.held, row.hold], [1, "heads_unsettled"]);
      lag = undefined;
      assert.equal((await resume(q, hash, 200, action)).status, "complete");
      assert.equal(paymentState(q).held, 0);
    });
  }

  await scenario("a failed final pin during balance lag still holds the unsigned payment", async () => {
    const { q, safe, poll } = await changingTerms("registration");
    lag = safe;
    rollbackAtFinish = await testClient.snapshot();
    await fund(unit);
    provisionalHeight = numberToHex((await publicClient.getBlock()).number);
    assert.equal((await poll(503)).error, "source_unavailable");
    assert.equal(rollbackAtFinish, undefined);
    const row = paymentState(q);
    assert.deepEqual([row.held, row.hold], [1, "checkpoint_unconfirmed"]);
  });

  for (const mode of ["registration", "paid"]) {
    for (const reason of ["checkpoint_unconfirmed", "heads_unsettled", "missing_transaction_hash"]) {
      await scenario(mode + " terms lag preserves " + reason, async () => {
        const { q, call, action, quote, change, poll, safe } = await changingTerms(mode, mode === "paid");
        if (reason !== "checkpoint_unconfirmed") {
          const fork = await testClient.snapshot();
          await execute(call);
          if (reason === "heads_unsettled") lag = safe;
          assert.equal((await poll()).reason, reason);
          assert.equal(paymentState(q).hold, reason);
          await testClient.revert({ id: fork });
        }
        const before = paymentState(q);
        const restore = await testClient.snapshot();
        await change();
        assert.equal((await poll()).reason, "heads_unsettled");
        assert.deepEqual(paymentState(q), before);
        if (reason === "checkpoint_unconfirmed") {
          rollbackAtFinish = restore;
          provisionalHeight = numberToHex((await publicClient.getBlock()).number);
          assert.equal((await poll(503)).error, "source_unavailable");
          assert.equal(rollbackAtFinish, undefined);
          assert.equal(paymentState(q).hold, reason);
          await change();
          assert.equal((await poll()).reason, "heads_unsettled");
        }
        lag = undefined;
        assert.equal((await poll(409)).error, "terms_changed");
        const held = paymentState(q);
        assert.deepEqual([held.step, held.held, held.hold, held.proofs], [before.step, 1, reason, before.proofs]);
        const retry = async () => assert.equal((await preview(await quote(), 200, action)).reason, "reconcile_previous_payment");
        await retry();
        await at(BigInt(q.deadline) + 1n);
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        await retry();
        assert.deepEqual(paymentState(q), held);
      });
    }
  }

  await scenario("a delayed observation restores a retired step and preserves its deadline conflict", async () => {
    const { q, call, poll } = await changingTerms("paid");
    const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
    const observed = store.get(q.quoteId)!;
    const fork = await testClient.snapshot();
    await at(BigInt(q.deadline) + 1n);
    assert.equal((await poll(409)).error, "deadline_expired");
    assert.equal(paymentState(q).step, null);
    await testClient.revert({ id: fork });
    const hash = await execute(call);
    store.hold(observed, "heads_unsettled");
    const held = paymentState(q);
    assert.deepEqual([held.conflict, held.hold, held.held, held.step],
      ["deadline_expired", "heads_unsettled", 1, held.issued_step]);
    assert.equal((await resume(q, hash, 200, "renew")).status, "complete");
    assert.equal(paymentState(q).issued_step, null);
    assert.equal(paymentState(q).held, 0);
  });

  await scenario("only an explicit hash can settle a renewal retired after expiry changed its terms", async () => {
    const { q, call, poll, change } = await changingTerms("paid");
    await change();
    lag = undefined;
    assert.equal((await poll(409)).error, "terms_changed");
    const retired = paymentState(q);
    const hash = await execute(call);
    assert.equal((await poll(409)).error, "terms_changed");
    assert.deepEqual(paymentState(q), retired);
    assert.equal((await resume(q, hash, 200, "renew")).status, "complete");
    assert.equal(paymentState(q).proofs, 1);
    assert.equal(paymentState(q).issued_step, null);
  });

  await scenario("an allowance conflict after a confirmed approval cannot reuse that step", async () => {
    const q = await buy();
    const hash = await execute((await preview(q)).call);
    await approve(1n);
    assert.equal((await resume(q, hash, 409)).error, "allowance_changed");
    const retired = paymentState(q);
    assert.deepEqual([retired.step, retired.issued_step, retired.proofs, retired.held], [null, null, 1, 0]);
    const reset = await execute((await preview(await buy())).call);
    assert.equal((await resume(q, reset, 409)).error, "replacement_requires_review");
    assert.equal((await resume(q, undefined, 409)).error, "allowance_changed");
    assert.deepEqual(paymentState(q), retired);
  });

  await scenario("approval exposure survives deadline and a reverted payment", async () => {
    const q = await buy();
    corrupt = "false";
    await preview(q, 503);
    corrupt = undefined;
    const approved = await execute((await preview(q)).call);
    const pay = await resume(q, approved);
    assert.equal(pay.call.args[5], "5000000");
    await at(BigInt(q.deadline));
    assert.deepEqual((await resume(q)).call, pay.call);
    await at(BigInt(q.deadline) + 1n);
    assert.equal((await resume(q, undefined, 409)).allowance, "25000000");
    const hash = await execute(pay.call, true);
    assert.equal((await resume(q, hash, 409)).error, "reverted");
    assert.equal((await resume(q, undefined, 409)).allowance, "25000000");
  });

  for (const lost of ["approval", "purchase", "renewal"]) {
    await scenario("missing " + lost + " hash stays held after latest rolls back", async () => {
      if (lost === "purchase") await approve(25n * unit);
      if (lost === "renewal") await write("gift", "ship", signer);
      const action = lost === "renewal" ? "renew" : "buy";
      const q = lost === "renewal" ? await renew() : await buy();
      const step = await preview(q, 200, action);
      const fork = await testClient.snapshot();
      lag = numberToHex((await publicClient.getBlock()).number);
      await execute(step.call);
      assert.equal((await resume(q, undefined, 200, action)).reason, "heads_unsettled");
      await testClient.revert({ id: fork });
      lag = undefined;
      assert.equal((await preview(q, 200, action)).status, "waiting");
    });
  }

  for (const mode of ["poll saves first", "hold saves first", "session expires", "wallet unlinks"]) {
    await scenario("provisional renewal survives final authentication when " + mode, async () => {
      await write("gift", "dock", signer);
      await approve(100n * unit);
      const q = await renew(1, "dock");
      const { call } = await preview(q, 200, "renew");
      const poll = (authenticate: MemberPaymentOptions["authenticate"], status = 200) =>
        request("renew-resume", { quoteId: q.quoteId }, status, { authenticate });
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let reads = 0;
      const early = mode.endsWith("saves first") ? poll(async () => {
        if (++reads === 2) {
          reached.resolve();
          await release.promise;
        }
        return session;
      }) : undefined;
      if (early) await reached.promise;
      const fork = await testClient.snapshot();
      lag = numberToHex((await publicClient.getBlock()).number);
      await execute(call);
      // The later request has loaded the plan by its first safe read. Let the
      // older poll write either here or during the later request's final check.
      const finishEarly = async () => { release.resolve(); await early; };
      if (mode === "poll saves first") beforeSafeRead = finishEarly;
      const status = mode === "session expires" ? 401 : mode === "wallet unlinks" ? 403 : 200;
      let checks = 0;
      const result = await poll(async () => {
        if (++checks === 1) return session;
        if (mode === "hold saves first") await finishEarly();
        if (status === 401) return null;
        return status === 403 ? { ...session, linkedWallets: [] } : session;
      }, status);
      assert.equal(checks, 2);
      if (early) {
        assert.equal(reads, 2);
        if (mode === "poll saves first") assert.deepEqual((await early).call, call);
        else assert.equal((await early).reason, "progress_changed");
        assert.equal(result.reason, "heads_unsettled");
      } else {
        assert.deepEqual(result, { status: "error", error: status === 401 ? "unauthenticated" : "forbidden" });
      }
      assert.equal(paymentState(q).hold, "heads_unsettled");
      assert.equal(paymentState(q).held, 1);
      await testClient.revert({ id: fork });
      lag = undefined;
      await at(BigInt(q.latestBlock.timestamp) + 30n);
      const fresh = await renew(1, "dock");
      assert.notEqual(fresh.quoteId, q.quoteId);
      assert.equal(fresh.terms.proposedExpiry, q.terms.proposedExpiry);
      assert.equal((await preview(fresh, 200, "renew")).reason, "reconcile_previous_payment");
    });
  }

  for (const path of ["direct rejection", "competing settlement", "prior reconciliation"]) {
    await scenario("late renewal observation restores the outstanding step after " + path, async () => {
      const { quote, first, second, call } = await matchingCalls("renew");
      const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
      const issued = store.get(second.quoteId)!;
      const step = paymentState(second).step;
      assert.ok(step);
      const original = await testClient.snapshot();
      const owned = await execute(call);
      const settle = () => resume(first, owned, 200, "renew");
      if (path !== "competing settlement") assert.equal((await settle()).status, "complete");
      const fork = await testClient.snapshot();
      const safe = numberToHex((await publicClient.getBlock()).number);
      const tx = await fixedTransaction(call);
      const real = await wallet.sendTransaction(tx);
      await stack.settle();
      assert.notEqual(real, owned);
      assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");

      // Pause the poll after it loads the issued step. Resolve the duplicate
      // before returning the safe block that precedes the provisional debit.
      const loaded = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeSafeRead = async () => { loaded.resolve(); await release.promise; };
      const observer = resume(second, undefined, 200, "renew");
      await loaded.promise;
      try {
        if (path === "direct rejection") {
          assert.equal((await resume(second, owned, 409, "renew")).error, "already_consumed");
        } else {
          corrupt = "outage";
          await resume(second, owned, 503, "renew");
          corrupt = undefined;
          assert.equal(paymentState(second).pending, owned);
          if (path === "competing settlement") assert.equal((await settle()).status, "complete");
          else assert.equal((await preview(await quote(), 200, "renew")).status, "ready");
        }
        if (path === "competing settlement") {
          // Settlement already saw the second renewal before the delayed poll returned.
          assert.deepEqual(store.get(second.quoteId)!.progress, { ...issued.progress, hold: "missing_transaction_hash",
            inferred: true, inferredExpiry: BigInt(second.terms.proposedExpiry) + year });
          assert.equal(paymentState(second).held, 1);
        } else {
          assert.deepEqual(store.get(second.quoteId)!.progress, { confirmed: [], conflict: "already_consumed" });
          assert.equal(paymentState(second).held, 0);
        }
        assert.equal(paymentState(second).issued_step, step);
        assert.equal(paymentState(first).proofs, 1);
      } finally {
        lag = safe;
        release.resolve();
      }
      assert.equal((await observer).reason, "heads_unsettled");
      assert.deepEqual(store.get(second.quoteId)!.progress, { ...issued.progress, hold: "heads_unsettled" });
      assert.equal(paymentState(second).held, 1);
      await testClient.revert({ id: fork });
      lag = undefined;
      await at(BigInt(second.latestBlock.timestamp) + 30n);
      assert.equal((await preview(await quote(), 200, "renew")).reason, "reconcile_previous_payment");

      // Re-include only the genuine renewal so its expiry matches the review.
      await testClient.revert({ id: original });
      await approve(100n * unit);
      assert.equal(await wallet.sendTransaction(tx), real);
      await stack.settle();
      const done = await resume(second, real, 200, "renew");
      assert.equal(done.status, "complete");
      assert.equal(done.confirmed[0].hashTx, real);
      assert.equal(done.confirmed[0].expiry, second.terms.proposedExpiry);
      assert.equal(paymentState(second).held, 0);
      assert.equal(paymentState(second).proofs, 1);
      assert.equal(paymentState(second).issued_step, null);
      const saved = store.get(second.quoteId);
      store.hold(issued, "heads_unsettled");
      assert.deepEqual(store.get(second.quoteId), saved);
    });
  }

  await scenario("a payment store created before issued steps can still open and settle a quote", async () => {
    const previous = new DatabaseSync(join(dir, "plans-" + sequence + ".sqlite"));
    try {
      previous.exec(`CREATE TABLE member_payment (id TEXT PRIMARY KEY, quote TEXT NOT NULL, consent TEXT,
        progress TEXT NOT NULL, version INTEGER NOT NULL, held_payment TEXT) STRICT`);
    } finally { previous.close(); }
    await approve(25n * unit);
    const q = await buy();
    assert.equal(paymentState(q).issued_step, null);
    const { call } = await preview(q);
    assert.equal(paymentState(q).issued_step, paymentState(q).step);
    assert.equal((await resume(q, await execute(call))).status, "complete");
    assert.equal(paymentState(q).issued_step, null);
  });

  await scenario("a delayed hold cannot replace a newer step or a settled payment", async () => {
    const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
    const q = await buy();
    const approval = await preview(q);
    const first = store.get(q.quoteId)!;
    const registration = await resume(q, await execute(approval.call));
    const second = store.get(q.quoteId)!;
    store.hold(first, "heads_unsettled");
    assert.deepEqual(store.get(q.quoteId), second);
    assert.equal((await resume(q, await execute(registration.call))).status, "complete");
    const done = store.get(q.quoteId)!;
    store.hold(second, "missing_transaction_hash");
    assert.deepEqual(store.get(q.quoteId), done);
    assert.equal(paymentState(q).held, 0);
  });

  await scenario("a delayed hold retains a concurrent duplicate hint and survives its rejection", async () => {
    const store = paymentStore(join(dir, "plans-" + sequence + ".sqlite"));
    const { first, second, call } = await matchingCalls("buy");
    const stale = store.get(second.quoteId)!;
    const owned = await execute(call);
    assert.equal((await resume(first, owned)).call.method, "register");
    corrupt = "outage";
    await resume(second, owned, 503);
    corrupt = undefined;
    store.hold(stale, "missing_transaction_hash");
    const held = paymentState(second);
    assert.equal(held.pending, owned);
    assert.equal(held.hold, "missing_transaction_hash");
    store.hold(stale, "receipt_unconfirmed");
    store.hold(stale, "heads_unsettled");
    assert.deepEqual(paymentState(second), held);
    assert.equal((await resume(second, undefined, 409)).error, "already_consumed");
    assert.equal(paymentState(second).pending, null);
    assert.equal(paymentState(second).hold, "missing_transaction_hash");
    assert.equal((await preview(await buy())).reason, "reconcile_previous_payment");
  });

  await scenario("a reorg during final verification cannot erase a provisional hold", async () => {
    const q = await buy();
    const approval = await preview(q);
    lag = numberToHex((await publicClient.getBlock()).number);
    rollbackAtFinish = await testClient.snapshot();
    await execute(approval.call);
    provisionalHeight = numberToHex((await publicClient.getBlock()).number);
    await resume(q, undefined, 503);
    assert.equal(rollbackAtFinish, undefined);
    lag = undefined;
    await stack.settle();
    assert.equal((await resume(q)).status, "waiting");
    assert.equal((await preview(await buy())).status, "waiting");
  });

  for (const action of ["buy", "renew"]) {
    await scenario("settled " + action + " with a lost hash blocks a second payment until reconciliation", async () => {
      if (action === "renew") await write("gift", "dock", signer);
      const q = action === "buy" ? await buy() : await renew(1, "dock");
      const approval = await preview(q, 200, action);
      assert.equal(approval.call.method, "approve");
      const payment = await resume(q, await execute(approval.call), 200, action);
      assert.equal(payment.call.method, action === "buy" ? "register" : "renew");
      const hash = await execute(payment.call);
      const waiting = await resume(q, undefined, 200, action);
      assert.equal(waiting.status, "waiting");
      assert.equal(waiting.reason, "missing_transaction_hash");
      const fresh = await renew(1, "dock");
      assert.equal((await preview(fresh, 200, "renew")).reason, "reconcile_previous_payment");
      assert.equal((await resume(q, hash, 200, action)).status, "complete");
      assert.equal((await preview(fresh, 200, "renew")).status, "ready");
    });
  }

  for (const action of ["buy", "renew"]) {
    await scenario("orphaned completed " + action + " blocks another handoff until history reconciles", async () => {
      if (action === "renew") await write("gift", "reef", signer);
      await approve(100n * unit);
      const quote = () => action === "buy" ? buy(1, "reef") : renew(1, "reef");
      const q = await quote();
      const step = await preview(q, 200, action);
      assert.equal(step.call.method, action === "buy" ? "register" : "renew");
      const fork = await testClient.snapshot();
      submitted = await execute(step.call);
      const done = await resume(q, submitted, 200, action);
      assert.equal(done.status, "complete");
      assert.equal(paymentState(q).held, 0);

      // Temporarily lose the canonical receipt, then restore the original proof.
      corrupt = "orphan";
      assert.equal((await resume(q, undefined, 200, action)).reason, "receipt_unconfirmed");
      assert.equal(paymentState(q).held, 1);
      corrupt = undefined;
      const restored = await resume(q, undefined, 200, action);
      assert.equal(restored.status, "complete");
      assert.deepEqual(restored.confirmed, done.confirmed);
      assert.equal(paymentState(q).held, 0);
      assert.equal(paymentState(q).proofs, 1);

      // Replace the payment block on the disposable chain and keep SQLite intact.
      await testClient.revert({ id: fork });
      await at(BigInt(q.latestBlock.timestamp) + 20n);
      await stack.settle();
      const waiting = await resume(q, undefined, 200, action);
      assert.equal(waiting.status, "waiting");
      assert.ok(["receipt_unconfirmed", "checkpoint_orphaned"].includes(waiting.reason));
      assert.equal(paymentState(q).held, 1);
      const fresh = await quote();
      assert.notEqual(fresh.quoteId, q.quoteId);
      assert.equal((await preview(fresh, 200, action)).reason, "reconcile_previous_payment");
    });
  }

  for (const first of ["old resume", "fresh preview"]) await scenario("renewal reorg before " + first, async () => {
    await write("gift", "reef", signer);
    await approve(100n * unit);
    const fork = await testClient.snapshot();
    await testClient.mine({ blocks: 8 });
    const q = await renew(1, "reef");
    const hash = await execute((await preview(q, 200, "renew")).call);
    assert.equal((await resume(q, hash, 200, "renew")).status, "complete");
    await testClient.revert({ id: fork });
    await at(BigInt(q.latestBlock.timestamp) + 20n);
    assert.ok((await publicClient.getBlock()).number < BigInt(q.latestBlock.number));
    if (first === "old resume") {
      const lost = await resume(q, undefined, 200, "renew");
      assert.equal(lost.status, "waiting");
      assert.equal(lost.reason, "checkpoint_orphaned");
      assert.equal(paymentState(q).held, 1);
    }
    await testClient.mine({ blocks: 12 });
    const fresh = await renew(1, "reef");
    assert.equal(fresh.terms.proposedExpiry, q.terms.proposedExpiry);
    const blocked = await preview(fresh, 200, "renew");
    assert.equal(blocked.status, "waiting");
    assert.equal(blocked.reason, "reconcile_previous_payment");
    assert.equal(paymentState(q).held, 1);
    assert.equal(paymentState(fresh).held, 0);
    await at(BigInt(q.deadline) + 1n);
    assert.equal((await preview(await renew(1, "reef"), 200, "renew")).reason, "reconcile_previous_payment");
    assert.equal((await preview(await buy())).status, "ready");
  });

  const reordered = { usdm: { address: paymentToken, decimals: 6, chainId: 31337 } } as const;
  await scenario("reordering asset fields preserves the quote and its accepted call", async () => {
    const q = await buy();
    const accepted = await preview(q);
    const same = await request("buy-quote", { signer, label: "dock", years: 1 }, 200, reordered);
    assert.equal(same.quoteId, q.quoteId);
    assert.deepEqual((await request("buy-resume", { quoteId: q.quoteId }, 200, reordered)).call, accepted.call);
  });

  for (const [restart, patch] of [["reordered asset", reordered], ["new entrance", { entranceLabel: () => "port" }]] as const) {
    for (const state of ["completed", "missing hash"]) {
      await scenario(restart + " preserves a " + state + " renewal across rollback", async () => {
        await write("gift", "reef", signer);
        await approve(100n * unit);
        const q = await renew(1, "reef");
        const { call } = await preview(q, 200, "renew");
        const fork = await testClient.snapshot();
        const hash = await execute(call);
        if (state === "completed") {
          assert.equal((await resume(q, hash, 200, "renew")).status, "complete");
          assert.equal(paymentState(q).held, 0);
        } else {
          assert.equal((await resume(q, undefined, 200, "renew")).reason, "missing_transaction_hash");
          assert.equal(paymentState(q).held, 1);
        }
        await testClient.revert({ id: fork });
        await at(BigInt(q.latestBlock.timestamp) + 25n);
        await stack.settle();
        const fresh = await request("renew-quote", { signer, tokenId: String(id("reef")), years: 1 }, 200, patch);
        assert.equal(fresh.terms.proposedExpiry, q.terms.proposedExpiry);
        const blocked = await request("renew-preview", { quoteId: fresh.quoteId }, 200, patch);
        assert.equal(blocked.status, "waiting");
        assert.equal(blocked.reason, "reconcile_previous_payment");
        assert.equal(paymentState(q).held, 1);
        assert.equal(paymentState(fresh).held, 0);
      });
    }
  }

  await scenario("a free renewal lost in a fork still blocks a second extension before its deadline", async () => {
    await write("gift", "ship", signer);
    const q = await renew();
    const pay = await preview(q, 200, "renew");
    const fork = await testClient.snapshot();
    assert.equal((await resume(q, await execute(pay.call), 200, "renew")).status, "complete");
    await testClient.revert({ id: fork });
    await at(BigInt(q.latestBlock.timestamp) + 20n);
    assert.equal((await preview(await renew(), 200, "renew")).reason, "reconcile_previous_payment");
    assert.equal(paymentState(q).held, 1);
  });

  async function fixedTransaction(call: { to: Address; data: Hex }) {
    return { to: call.to, data: call.data, gas: 3_000_000n, gasPrice: 10_000_000_000n,
      nonce: await publicClient.getTransactionCount({ address: signer }), type: "legacy" as const };
  }

  for (const restart of [false, true]) {
    await scenario("missing reverted renewal blocks a second debit " + (restart ? "after restart" : "in place"), async () => {
      await write("gift", "reef", signer);
      await approve(100n * unit);
      const q = await renew(1, "reef");
      const tx = await fixedTransaction((await preview(q, 200, "renew")).call);
      const fork = await testClient.snapshot();
      // Another payer takes the name to the ten-year cap on this branch only.
      const other = createWalletClient({ account: memberB, chain: testClient.chain, transport: http(stack.rpcUrl) });
      await other.writeContract({ address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]),
        functionName: "mint", args: [memberB.address, 45n * unit] });
      await other.writeContract({ address: paymentToken, abi: erc20Abi, functionName: "approve", args: [registry, 45n * unit] });
      for (const years of [5, 4]) {
        await stack.writeReg(6, "renew", [id("reef"), years, BigInt(years) * 5n * unit, BigInt(q.deadline)]);
      }
      const hash = await wallet.sendTransaction(tx);
      await stack.settle();
      assert.equal((await resume(q, hash, 409, "renew")).error, "reverted");
      assert.equal(paymentState(q).proofs, 1);
      assert.equal(paymentState(q).held, 0);
      await testClient.revert({ id: fork });
      await at(BigInt(q.latestBlock.timestamp) + 40n);
      await testClient.mine({ blocks: 16 });
      if (restart) db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      const patch = restart ? { ...reordered, entranceLabel: () => "port" } : {};
      async function retry() {
        const fresh = await request("renew-quote", { signer, tokenId: String(id("reef")), years: 1 }, 200, patch);
        return request("renew-preview", { quoteId: fresh.quoteId }, 200, patch);
      }
      assert.equal((await retry()).reason, "reconcile_previous_payment");
      assert.equal(paymentState(q).held, 1);
      // The same hash can now succeed, or revert again if mined past its deadline.
      if (restart) await at(BigInt(q.deadline) + 1n);
      assert.equal(await wallet.sendTransaction(tx), hash);
      await stack.settle();
      const receipt = await publicClient.getTransactionReceipt({ hash });
      assert.equal(receipt.status, restart ? "reverted" : "success");
      const next = await retry();
      assert.equal(next.reason ?? next.status, restart ? "ready" : "reconcile_previous_payment");
      assert.equal(paymentState(q).held, restart ? 0 : 1);
      assert.equal(paymentState(q).conflict, "reverted");
      assert.equal(paymentState(q).proofs, 1);
    });
  }

  for (const changed of ["entrance", "epoch"]) {
    await scenario("pending renewal reconciles privately after changing " + changed, async () => {
      await write("gift", "reef", signer);
      await approve(100n * unit);
      const q = await renew(1, "reef");
      const tx = await fixedTransaction((await preview(q, 200, "renew")).call);
      const fork = await testClient.snapshot();
      const hash = await wallet.sendTransaction(tx);
      await stack.settle();
      corrupt = "outage";
      await resume(q, hash, 503, "renew");
      corrupt = undefined;
      const pending = paymentState(q);
      assert.equal(pending.held, 1);
      assert.equal(pending.proofs, 0);
      if (changed === "epoch") db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      const patch = { ...reordered, entranceLabel: () => changed === "entrance" ? "port" : "club" };
      const old = { quoteId: q.quoteId, transactionHash: hash };
      assert.equal((await request("renew-resume", old, 404, patch)).error, "quote_not_found");
      const quote = () => request("renew-quote", { signer, tokenId: String(id("reef")), years: 1 }, 200, patch);
      if (changed === "epoch") {
        await testClient.revert({ id: fork });
        await at(BigInt(q.latestBlock.timestamp) + 40n);
        const blocked = await request("renew-preview", { quoteId: (await quote()).quoteId }, 200, patch);
        assert.equal(blocked.reason, "reconcile_previous_payment");
        assert.deepEqual(paymentState(q), pending);
        assert.equal(await wallet.sendTransaction(tx), hash);
        await stack.settle();
        await at(BigInt(q.deadline) + 1n);
      }
      const fresh = await quote();
      assert.equal(fresh.terms.expiry, q.terms.proposedExpiry);
      const next = await request("renew-preview", { quoteId: fresh.quoteId }, 200, patch);
      assert.equal(next.status, "ready");
      assert.equal(next.call.method, "renew");
      assert.deepEqual(next.confirmed, []);
      assert.equal(paymentState(q).proofs, 1);
      assert.equal(paymentState(q).held, 0);
      assert.equal(paymentState(fresh).proofs, 0);
      assert.equal((await request("renew-resume", old, 404, patch)).error, "quote_not_found");
    });
  }

  await scenario("a reverted renewal waits for head lag but retains a hold for an orphaned receipt", async () => {
    await write("gift", "reef", signer);
    await approve(100n * unit);
    const q = await renew(1, "reef");
    const { call } = await preview(q, 200, "renew");
    const fork = await testClient.snapshot();
    await at(BigInt(q.deadline) + 1n);
    const hash = await execute(call, true);
    assert.equal((await resume(q, hash, 409, "renew")).error, "reverted");
    const reverted = paymentState(q);
    assert.equal(reverted.held, 0);
    const retry = await renew(1, "reef");
    const next = await preview(retry, 200, "renew");
    lag = numberToHex((await publicClient.getBlock()).number);
    const paid = await execute(next.call);
    assert.equal((await resume(q, undefined, 200, "renew")).reason, "heads_unsettled");
    assert.deepEqual(paymentState(q), reverted);
    lag = undefined;
    assert.equal((await resume(retry, paid, 200, "renew")).status, "complete");
    await testClient.revert({ id: fork });
    await at(BigInt(q.deadline) + 30n);
    assert.equal((await resume(q, undefined, 200, "renew")).reason, "receipt_unconfirmed");
    assert.equal(paymentState(q).held, 1);
  });

  await scenario("a pending reverted payment settles once and permits a retry", async () => {
    await write("gift", "reef", signer);
    await approve(100n * unit);
    const q = await renew(1, "reef");
    const { call } = await preview(q, 200, "renew");
    await at(BigInt(q.deadline) + 1n);
    const hash = await execute(call, true);
    corrupt = "outage";
    await resume(q, hash, 503, "renew");
    corrupt = undefined;
    assert.equal((await preview(await renew(1, "reef"), 200, "renew")).status, "ready");
    assert.equal(paymentState(q).conflict, "reverted");
    assert.equal(paymentState(q).proofs, 1);
    assert.equal(paymentState(q).held, 0);
    assert.equal((await resume(q, hash, 409, "renew")).error, "reverted");
  });

  for (const first of ["renewal", "buy resume"]) {
    await scenario("re-included registration updates expiry on " + first, async () => {
      await approve(100n * unit);
      const q = await buy();
      const tx = await fixedTransaction((await preview(q)).call);
      const fork = await testClient.snapshot();
      const hash = await wallet.sendTransaction(tx);
      await stack.settle();
      const done = await resume(q, hash);
      assert.equal(done.status, "complete");
      await testClient.revert({ id: fork });
      await at(BigInt(q.latestBlock.timestamp) + 55n);
      assert.equal(await wallet.sendTransaction(tx), hash);
      await stack.settle();
      const receipt = await publicClient.getTransactionReceipt({ hash });
      const block = await publicClient.getBlock({ blockHash: receipt.blockHash });
      const expiry = block.timestamp + year;
      assert.ok(block.timestamp <= BigInt(q.deadline));
      assert.ok(expiry > BigInt(done.confirmed[0].expiry));
      assert.equal(await read("expiresAt", id("dock")), expiry);
      const renewal = async () => preview(await renew(1, "dock"), 200, "renew");
      if (first === "renewal") assert.equal((await renewal()).status, "ready");
      const prior = paymentState(q);
      const restored = await resume(q, hash);
      assert.equal(restored.status, "complete");
      assert.equal(restored.drift, false);
      assert.deepEqual(restored.confirmed, [{ ...done.confirmed[0], number: String(block.number),
        hash: block.hash, transactionIndex: receipt.transactionIndex, expiry: String(expiry) }]);
      if (first === "renewal") assert.deepEqual(paymentState(q), prior);
      assert.equal(paymentState(q).proofs, 1);
      assert.equal(paymentState(q).held, 0);
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await renewal()).call.method, "renew");
    });
  }

  await scenario("re-inclusion at a later height replaces only the location of a renewal proof", async () => {
    await write("gift", "reef", signer);
    await approve(100n * unit);
    const q = await renew(1, "reef");
    const { call } = await preview(q, 200, "renew");
    const fork = await testClient.snapshot();
    const tx = await fixedTransaction(call);
    const hash = await wallet.sendTransaction(tx);
    await stack.settle();
    const done = await resume(q, hash, 200, "renew");
    assert.equal(done.status, "complete");
    await testClient.revert({ id: fork });
    await at(BigInt(q.latestBlock.timestamp) + 20n);
    await stack.settle();
    assert.equal((await resume(q, undefined, 200, "renew")).status, "waiting");
    assert.equal(paymentState(q).held, 1);
    assert.equal(await wallet.sendTransaction(tx), hash);
    await stack.settle();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    assert.ok(receipt.blockNumber > BigInt(done.confirmed[0].number));
    await at(BigInt(q.deadline) + 1n);
    // A new review must reconcile the old payment even before the old quote is reopened.
    assert.equal((await preview(await renew(1, "reef"), 200, "renew")).call.method, "renew");
    const prior = paymentState(q);
    assert.equal(prior.held, 0);
    const restored = await resume(q, hash, 200, "renew");
    assert.deepEqual(paymentState(q), prior);
    assert.equal(restored.status, "complete");
    assert.deepEqual(restored.confirmed, [{ ...done.confirmed[0], number: String(receipt.blockNumber),
      hash: receipt.blockHash, transactionIndex: receipt.transactionIndex }]);
    const saved = paymentState(q);
    assert.equal(saved.proofs, 1);
    assert.equal(saved.held, 0);
    assert.deepEqual((await resume(q, undefined, 200, "renew")).confirmed, restored.confirmed);
    assert.deepEqual(paymentState(q), saved);
    assert.equal(restored.balance, String(495n * unit));
    assert.equal(String(await read("expiresAt", id("reef"))), q.terms.proposedExpiry);
  });

  for (const recovery of ["top-up", "restoration", "restoration after deadline"]) {
    await scenario("insufficient funds after approval recover on " + recovery, async () => {
      const q = await buy();
      submitted = await execute((await preview(q)).call);
      await wallet.writeContract({ address: paymentToken, abi: erc20Abi, functionName: "transfer",
        args: [treasury.address, 490n * unit] });
      await stack.settle();
      assert.equal((await resume(q, submitted)).status, "insufficient_funds");
      assert.equal(paymentState(q).proofs, 1);
      if (recovery === "top-up") {
        lag = numberToHex((await publicClient.getBlock()).number);
        await fund(20n * unit);
        assert.equal((await resume(q)).reason, "heads_unsettled");
        assert.equal(paymentState(q).held, 0);
        lag = undefined;
      } else {
        const underfunded = paymentState(q);
        assert.equal(underfunded.step, null);
        assert.equal(underfunded.held, 0);
        corrupt = "orphan";
        assert.equal((await resume(q)).reason, "receipt_unconfirmed");
        assert.deepEqual(paymentState(q), underfunded);
        corrupt = undefined;
        await fund(20n * unit);
      }
      if (recovery !== "restoration after deadline") {
        const ready = await resume(q);
        assert.equal(ready.status, "ready");
        assert.equal(ready.call.method, "register");
        assert.equal(paymentState(q).held, 0);
      }
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await resume(q, undefined, 409)).error, "deadline_expired");
      assert.equal(paymentState(q).held, 0);
      assert.equal((await preview(await buy())).call.method, "register");
    });
  }

  for (const path of ["direct", "verified", "claimed"]) {
    await scenario("polling a rejected approval after reset leaves renewals open via " + path, async () => {
      const first = await buy();
      const approval = await preview(first);
      await approve(1n);
      const second = await buy();
      const reset = await preview(second);
      assert.equal(reset.call.args[1], "0");
      assert.deepEqual((await resume(second, await execute(reset.call))).call, approval.call);
      const hash = await execute(approval.call);
      if (path !== "direct") {
        corrupt = "outage";
        await resume(second, hash, 503);
        corrupt = undefined;
      }
      // Expiry settles the approval without issuing a new step, so the
      // competing hint is released by settlement cleanup instead of preview.
      let winner = first;
      if (path === "claimed") {
        await at(BigInt(second.deadline) + 1n);
        assert.equal((await resume(first, hash, 409)).error, "deadline_expired");
        assert.equal(paymentState(first).issued_step, null);
        winner = await buy();
      }
      const next = path === "claimed" ? await preview(winner) : await resume(first, hash);
      assert.equal(next.call.method, "register");
      if (path === "direct") assert.equal((await resume(second, hash, 409)).error, "already_consumed");
      const rejected = paymentState(second);
      assert.equal(rejected.conflict, "already_consumed");
      assert.equal(rejected.proofs, 1);
      assert.equal(rejected.step, null);
      assert.equal(rejected.hold, null);
      assert.equal(rejected.held, 0);
      lag = numberToHex((await publicClient.getBlock()).number);
      const paid = await execute(next.call);
      assert.equal((await resume(second)).reason, "heads_unsettled");
      assert.deepEqual(paymentState(second), rejected);
      lag = undefined;
      assert.equal((await resume(winner, paid)).status, "complete");
      assert.equal((await resume(second, undefined, 409)).error, "already_consumed");
      const retry = async () => preview(await renew(1, "dock"), 200, "renew");
      assert.equal((await retry()).status, "ready");
      db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
      assert.equal((await retry()).status, "ready");
    });
  }

  for (const outage of [true, false]) {
    await scenario("one shared approval settles " + (outage ? "after an outage" : "across simultaneous hints"), async () => {
      const first = await buy();
      const approval = await preview(first);
      if (outage) await approve(1n);
      else await stack.settle();
      const second = await buy();
      assert.notEqual(first.quoteId, second.quoteId);
      const initial = await preview(second);
      const shared = outage ? await resume(second, await execute(initial.call)) : initial;
      assert.deepEqual(shared.call, approval.call);
      const hash = await execute(approval.call);
      let winner = first, other = second;
      if (outage) {
        corrupt = "outage";
        await resume(first, hash, 503);
        await resume(second, hash, 503);
        corrupt = undefined;
        assert.equal(paymentState(first).held, 1);
        assert.equal(paymentState(second).held, 1);
        assert.equal((await resume(first)).status, "ready");
      } else {
        const results = await Promise.all([resume(first, hash), resume(second, hash)]);
        assert.deepEqual(results.map(r => r.reason ?? r.status).sort(), ["progress_changed", "ready"]);
        if (results[1].status === "ready") [winner, other] = [second, first];
      }
      assert.equal(paymentState(winner).proofs, 1);
      // A competing receipt claim cannot erase a previously confirmed reset.
      assert.equal(paymentState(other).proofs, outage ? 1 : 0);
      assert.equal(paymentState(winner).held, 0);
      assert.equal(paymentState(other).held, 0);
      assert.equal((await resume(other, hash, 409)).error, "already_consumed");
      assert.equal((await resume(other, undefined, 409)).error, "already_consumed");
      assert.equal((await resume(winner)).call.method, "register");
    });
  }

  async function matchingCalls(action: string) {
    if (action === "renew") {
      await write("gift", "dock", signer);
      await approve(100n * unit);
      // Both quotes use the same deadline at the end of grace.
      await at((await read("expiresAt", id("dock")) as bigint) + 30n * day - 220n);
    }
    const quote = () => action === "renew" ? renew(1, "dock") : buy();
    const first = await quote();
    const { call } = await preview(first, 200, action);
    assert.equal(call.method, action === "renew" ? "renew" : "approve");
    await testClient.mine({ blocks: 2 });
    const second = await quote();
    assert.notEqual(first.quoteId, second.quoteId);
    assert.deepEqual((await preview(second, 200, action)).call, call);
    return { quote, first, second, call };
  }

  for (const action of ["renew", "buy"]) {
    for (const outage of [false, true]) {
      await scenario(action + " duplicate hash preserves a separate hold " + (outage ? "across re-enrollment" : "in place"), async () => {
        const { quote, first, second, call } = await matchingCalls(action);
        const original = await testClient.snapshot();
        const owned = await execute(call);
        assert.equal((await resume(first, owned, 200, action)).status, action === "renew" ? "complete" : "ready");
        const tx = await fixedTransaction(call);
        const fork = await testClient.snapshot();
        lag = numberToHex((await publicClient.getBlock()).number);
        const real = await wallet.sendTransaction(tx);
        await stack.settle();
        assert.notEqual(real, owned);
        assert.equal((await publicClient.getTransactionReceipt({ hash: real })).status, "success");
        const reason = action === "renew" ? "heads_unsettled" : "missing_transaction_hash";
        assert.equal((await resume(second, undefined, 200, action)).reason, reason);
        const before = paymentState(second);
        assert.equal(before.hold, reason);
        assert.ok(before.step);
        await testClient.revert({ id: fork });
        lag = undefined;
        await testClient.mine({ blocks: 3 });
        if (outage) {
          corrupt = "outage";
          await resume(second, owned, 503, action);
          corrupt = undefined;
          assert.equal(paymentState(second).pending, owned);
        }
        const rejected = await resume(second, outage ? undefined : owned, 409, action);
        assert.equal(rejected.error, "already_consumed");
        const after = paymentState(second);
        assert.equal(after.pending, null);
        assert.equal(after.hold, reason);
        assert.equal(after.held, 1);
        assert.equal(after.step, before.step);
        assert.equal(after.conflict, null);
        assert.equal(after.proofs, 0);
        assert.equal(paymentState(first).proofs, 1);
        if (outage) {
          db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
          assert.equal((await resume(second, real, 404, action)).error, "quote_not_found");
        }
        const blocked = async () => {
          const retry = await preview(await quote(), 200, action);
          assert.equal(retry.status, "waiting");
          assert.equal(retry.reason, "reconcile_previous_payment");
          assert.deepEqual(paymentState(second), after);
        };
        await blocked();
        const active = await testClient.snapshot();
        await at(BigInt(second.deadline) + 1n);
        await blocked();
        if (outage) return;

        // Only one renewal can produce the reviewed expiry. Replace the first
        // debit with an approval at its nonce before re-including the real hash.
        await testClient.revert({ id: action === "renew" ? original : active });
        if (action === "renew") await approve(100n * unit);
        assert.equal(await wallet.sendTransaction(tx), real);
        await stack.settle();
        const recovered = await resume(second, real, 200, action);
        assert.equal(recovered.confirmed[0].hashTx, real);
        assert.equal(paymentState(second).held, 0);
        assert.equal(paymentState(second).proofs, 1);
        if (action === "buy") assert.equal(recovered.call.method, "register");
        else {
          assert.equal(recovered.status, "complete");
          assert.equal(recovered.balance, String(495n * unit));
          assert.equal(recovered.confirmed[0].expiry, second.terms.proposedExpiry);
        }
      });
    }
  }

  for (const action of ["renew", "buy"]) {
    for (const claim of ["higher ID held", "both held", "already owned"]) {
      await scenario(action + " shared hash after re-enrollment with " + claim, async () => {
        const { quote, first, second, call } = await matchingCalls(action);
        const [low, high] = first.quoteId < second.quoteId ? [first, second] : [second, first];
        let owner;
        if (claim === "already owned") {
          await testClient.mine({ blocks: 2 });
          owner = await quote();
          assert.deepEqual((await preview(owner, 200, action)).call, call);
        }
        const hash = await execute(call);
        if (owner) {
          assert.equal((await resume(owner, hash, 200, action)).status, action === "renew" ? "complete" : "ready");
          assert.equal(paymentState(owner).proofs, 1);
        }
        // A settled sibling explains the first renewal. Observe a distinct
        // execution so the duplicate hint must preserve an independent hold.
        const fork = owner && action === "renew" ? await testClient.snapshot() : undefined;
        if (fork) assert.notEqual(await execute(call), hash);
        for (const q of claim === "both held" ? [high, low] : [high]) {
          assert.equal((await resume(q, undefined, 200, action)).reason, "missing_transaction_hash");
        }
        if (fork) await testClient.revert({ id: fork });
        corrupt = "outage";
        for (const q of [low, high]) await resume(q, hash, 503, action);
        corrupt = undefined;
        db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1");
        for (const q of [low, high]) {
          assert.equal(paymentState(q).held, 1);
          assert.equal(paymentState(q).proofs, 0);
          assert.equal((await resume(q, hash, 404, action)).error, "quote_not_found");
        }
        const before = [paymentState(low), paymentState(high)];
        const fresh = await quote();
        const result = await preview(fresh, 200, action);
        assert.equal(paymentState(fresh).proofs, 0);
        if (claim === "higher ID held") {
          assert.equal(result.status, "ready");
          assert.equal(result.call.method, action === "renew" ? "renew" : "register");
          assert.equal(paymentState(high).proofs, 1);
          assert.equal(paymentState(high).held, 0);
          assert.equal(paymentState(low).proofs, 0);
          assert.equal(paymentState(low).held, 0);
          assert.equal(paymentState(low).conflict, "already_consumed");
        } else {
          assert.equal(result.reason, "reconcile_previous_payment");
          assert.deepEqual([paymentState(low), paymentState(high)], before);
          if (owner) assert.equal(paymentState(owner).proofs, 1);
        }
      });
    }
  }

  await scenario("a shared hash cannot release an independent hold on the other quote", async () => {
    const first = await buy();
    const approval = await preview(first);
    await stack.settle();
    const other = await buy();
    assert.deepEqual((await preview(other)).call, approval.call);
    const hash = await execute(approval.call);
    assert.equal((await resume(other)).reason, "missing_transaction_hash");
    corrupt = "outage";
    await resume(other, hash, 503);
    corrupt = undefined;
    assert.equal((await resume(first, hash)).reason, "reconcile_previous_payment");
    assert.equal(paymentState(first).proofs, 0);
    assert.equal(paymentState(other).held, 1);
    assert.equal((await resume(other)).call.method, "register");
    assert.equal((await resume(first, undefined, 409)).error, "already_consumed");
  });

  for (const lagAt of ["quote", "approval"]) {
    await scenario("canonical one-block lag at " + lagAt + " does not strand an unsigned approval", async () => {
      const pinned = numberToHex((await publicClient.getBlock()).number);
      if (lagAt === "quote") {
        lag = pinned;
        await testClient.mine({ blocks: 1 });
      }
      const q = await buy();
      if (lagAt === "approval") {
        lag = pinned;
        await testClient.mine({ blocks: 1 });
      }
      const approval = await preview(q);
      assert.equal(approval.call.method, "approve");
      assert.equal((await resume(q)).status, "ready");
      assert.equal(paymentState(q).held, 0);
      lag = undefined;
      await stack.settle();
      assert.deepEqual((await resume(q)).call, approval.call);
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await resume(q, undefined, 409)).error, "deadline_expired");
      assert.equal((await preview(await buy())).status, "ready");
    });
  }

  for (const recovery of ["before deadline", "after deadline"]) {
    await scenario("restoring approval history " + recovery + " releases an unsigned registration", async () => {
      const q = await buy();
      submitted = await execute((await preview(q)).call);
      const registration = await resume(q, submitted);
      assert.equal(registration.call.method, "register");
      corrupt = "orphan";
      assert.equal((await resume(q)).reason, "receipt_unconfirmed");
      assert.equal(paymentState(q).held, 1);
      corrupt = undefined;
      if (recovery === "before deadline") {
        assert.deepEqual((await resume(q, submitted)).call, registration.call);
        assert.equal(paymentState(q).held, 0);
      }
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await resume(q, undefined, 409)).error, "deadline_expired");
      assert.equal(paymentState(q).held, 0);
      assert.equal((await preview(await buy())).call.method, "register");
    });
  }

  await scenario("an approval receipt outage cannot erase a missing registration hash", async () => {
    const q = await buy();
    submitted = await execute((await preview(q)).call);
    const registration = await resume(q, submitted);
    const fork = await testClient.snapshot();
    await execute(registration.call);
    assert.equal((await resume(q)).reason, "missing_transaction_hash");
    corrupt = "orphan";
    assert.equal((await resume(q)).reason, "receipt_unconfirmed");
    corrupt = undefined;
    await testClient.revert({ id: fork });
    assert.equal((await resume(q)).reason, "missing_transaction_hash");
    assert.equal(paymentState(q).held, 1);
    assert.equal((await preview(await buy(2))).reason, "reconcile_previous_payment");
  });

  for (const initial of [0n, 1n]) {
    await scenario("balance-only lag is transient during " + (initial ? "reset" : "approval"), async () => {
      if (initial) await approve(initial);
      const q = await buy();
      const approval = await preview(q);
      assert.equal(approval.call.method, "approve");
      assert.equal(approval.call.args[1], initial ? "0" : "25000000");
      lag = numberToHex((await publicClient.getBlock()).number);
      await fund(unit);
      assert.equal((await resume(q)).reason, "heads_unsettled");
      assert.equal(paymentState(q).held, 0);
      lag = undefined;
      const retry = await resume(q);
      assert.equal(retry.status, "ready");
      assert.equal(retry.allowance, String(initial));
      assert.deepEqual(retry.call, approval.call);
      await at(BigInt(q.deadline) + 1n);
      assert.equal((await resume(q, undefined, 409)).error, "deadline_expired");
      assert.equal((await preview(await buy())).status, "ready");
    });
  }

  await scenario("rejecting another quote's duplicate approval cannot strand the valid registration", async () => {
    const first = await buy();
    const approval = await preview(first);
    await stack.settle();
    const other = await buy();
    assert.notEqual(first.quoteId, other.quoteId);
    assert.deepEqual((await preview(other)).call, approval.call);
    const hash = await execute(approval.call);
    const registration = await resume(first, hash);
    assert.equal(registration.call.method, "register");
    corrupt = "outage";
    await resume(other, hash, 503);
    corrupt = undefined;
    // Reconcile the duplicate on the winner's next handoff, before the loser is reopened.
    assert.deepEqual((await resume(first)).call, registration.call);
    assert.equal(paymentState(first).held, 0);
    assert.equal(paymentState(first).proofs, 1);
    assert.equal(paymentState(other).held, 0);
    assert.equal(paymentState(other).conflict, "already_consumed");
    assert.equal((await resume(other, hash, 409)).error, "already_consumed");
    assert.equal(paymentState(other).held, 0);
    assert.equal(paymentState(other).proofs, 0);
    assert.equal((await resume(other, undefined, 409)).error, "already_consumed");
    assert.deepEqual((await resume(first)).call, registration.call);
    assert.equal((await resume(first, await execute(registration.call))).status, "complete");
  });

  await scenario("a late duplicate approval cannot retain a hold after a deadline conflict", async () => {
    const first = await buy();
    const approval = await preview(first);
    await stack.settle();
    const other = await buy();
    assert.deepEqual((await preview(other)).call, approval.call);
    const hash = await execute(approval.call);
    assert.equal((await resume(first, hash)).call.method, "register");
    await at(BigInt(other.deadline) + 1n);
    assert.equal((await resume(other, hash, 409)).error, "already_consumed");
    assert.equal(paymentState(other).held, 0);
    assert.equal(paymentState(other).conflict, "already_consumed");
    assert.equal(paymentState(other).proofs, 0);
    assert.equal((await preview(await buy())).call.method, "register");
  });

  await scenario("concurrent confirmation of one paid renewal consumes one proof and no holds", async () => {
    await write("gift", "reef", signer);
    await approve(10n * unit);
    const q = await renew(2, "reef");
    const hash = await execute((await preview(q, 200, "renew")).call);
    const submit = () => resume(q, hash, 200, "renew");
    const results = await Promise.all([submit(), submit()]);
    assert.deepEqual(results.map(r => r.reason ?? r.status).sort(), ["complete", "progress_changed"]);
    const saved = paymentState(q);
    assert.equal(saved.proofs, 1);
    assert.equal(saved.held, 0);
    for (const replay of await Promise.all([submit(), resume(q, undefined, 200, "renew")])) {
      assert.equal(replay.status, "complete");
    }
    assert.deepEqual(paymentState(q), saved);
  });

  await scenario("lost hashes are recognized even without an allowance change", async () => {
    await approve(25n * unit);
    const q = await buy();
    const hash = await execute((await preview(q)).call);
    await approve(25n * unit);
    assert.equal((await resume(q)).reason, "missing_transaction_hash");
    assert.equal((await resume(q, hash)).status, "complete");
    await write("gift", "ship", signer);
    const free = await renew();
    const extension = await execute((await preview(free, 200, "renew")).call);
    assert.equal((await resume(free, undefined, 200, "renew")).reason, "missing_transaction_hash");
    assert.equal((await resume(free, extension, 200, "renew")).status, "complete");
  });

  await scenario("settled reset and approval need their hashes before the next handoff", async () => {
    await approve(1n);
    const q = await buy();
    let next = await preview(q);
    for (const value of ["0", "25000000"]) {
      assert.equal(next.call.method, "approve");
      assert.equal(next.call.args[1], value);
      const hash = await execute(next.call);
      assert.equal((await resume(q)).reason, "missing_transaction_hash");
      next = await resume(q, hash);
    }
    assert.equal(next.call.method, "register");
  });

  await scenario("a transfer after handoff remains a conflict without a matching renewal", async () => {
    await write("gift", "ship", signer);
    const q = await renew();
    assert.equal((await preview(q, 200, "renew")).call.method, "renew");
    await stack.writeReg(5, "transferFrom", [signer, memberB.address, id("ship")]);
    await stack.settle();
    assert.equal((await resume(q, undefined, 409, "renew")).error, "terms_changed");
  });

  await scenario("a shorter intervening renewal remains a conflict", async () => {
    await write("gift", "ship", signer);
    const q = await renew(2);
    assert.equal((await preview(q, 200, "renew")).call.method, "renew");
    await stack.writeReg(6, "renew", [id("ship"), 1, 0n, BigInt(q.deadline)]);
    await stack.settle();
    assert.equal((await resume(q, undefined, 409, "renew")).error, "terms_changed");
  });

  await scenario("opening a fifth year between pins preserves a one-year review and approval", async () => {
    await write("gift", "dock", signer);
    await approve(25n * unit);
    await stack.writeReg(5, "renew", [id("dock"), 5, 25n * unit, (await stack.currentNow()) + 600n]);
    const boundary = (await read("expiresAt", id("dock")) as bigint) - 5n * year;
    await at(boundary - 100n);
    await renew(5, "dock", 409);
    const q = await renew(1, "dock");
    const approval = await preview(q, 200, "renew");
    assert.equal(approval.call.method, "approve");
    const approved = await execute(approval.call);
    lag = numberToHex((await publicClient.getBlock()).number);
    await at(boundary);
    assert.equal((await renew(5, "dock")).reason, "heads_unsettled");
    const pay = await resume(q, approved, 200, "renew");
    assert.equal(pay.call.method, "renew");
    lag = undefined;
    assert.equal((await renew(5, "dock")).status, "quote");
    assert.deepEqual((await resume(q, undefined, 200, "renew")).call, pay.call);
    assert.equal((await resume(q, await execute(pay.call), 200, "renew")).status, "complete");
  });

  await scenario("safe settlement survives later balance changes and concurrent read-only replays", async () => {
    await approve(25n * unit);
    const q = await buy();
    const hash = await execute((await preview(q)).call);
    lag = numberToHex((await publicClient.getBlock()).number);
    await fund(3n * unit);
    await approve(1n);
    const done = await resume(q, hash);
    assert.equal(done.status, "complete");
    assert.equal(done.balance, String(478n * unit));
    assert.equal(done.allowance, "1");
    const plans = new DatabaseSync(join(dir, "plans-" + sequence + ".sqlite"), { readOnly: true });
    try {
      const version = () => plans.prepare("SELECT version FROM member_payment WHERE id=?").get(q.quoteId)!.version;
      const before = version();
      const reads = await Promise.all([resume(q), resume(q, hash)]);
      for (const replay of reads) assert.deepEqual(replay, done);
      assert.equal(version(), before);
    } finally { plans.close(); }
    assert.equal((await buy(1, "reef")).reason, "heads_unsettled");
  });

  await scenario("an enrolled but unopened namespace has no paid actions", async () => {
    db.prepare(`INSERT INTO pirate_v4_tlds (tld,namespace_id,sort_order,claims_enabled,retired,updated_at_ms)
      VALUES ('staged',?,1,0,0,0)`).run(sharedNamespaceIdFor("staged"));
    try {
      const buyBody = { signer, label: "dock", years: 1 };
      const renewBody = { signer, tokenId: String(id("dock")), years: 1 };
      assert.equal((await request("buy-quote", buyBody, 409, {}, "POST", "staged")).error, "not_purchasable");
      assert.equal((await request("renew-quote", renewBody, 409, {}, "POST", "staged")).error, "not_renewable");
    } finally { db.exec("DELETE FROM pirate_v4_tlds WHERE tld='staged'"); }
  });

  await scenario("reminders reject a checkpoint committed during the enrollment read", async () => {
    const b = await publicClient.getBlock();
    db.exec("PRAGMA journal_mode=WAL");
    try {
      db.prepare("UPDATE pirate_v4_tlds SET backfilled_block=?").run(String(b.number));
      let advance = true;
      const result = await request("reminders", undefined, 409, { entranceLabel: () => {
        if (advance) {
          advance = false;
          db.prepare("INSERT INTO pirate_v5_indexed_blocks VALUES (?,31337,?,?,?,?,?,?,0)")
            .run(communityId, registry.toLowerCase(), stack.source.deployment.blockNumber,
              b.number, b.hash, b.parentHash, b.timestamp);
        }
        return "club";
      } });
      assert.equal(result.error, "index_changed");
      assert.equal((await request("reminders")).indexUpToDate, true);
    } finally { db.exec("PRAGMA journal_mode=DELETE"); }
  });

  await scenario("a sale with matching registration fields cannot settle a register call", async () => {
    await write("setSeller", signer, true);
    await approve(25n * unit);
    const q = await buy();
    assert.equal((await preview(q)).call.method, "register");
    const sale = await stack.writeReg(5, "sell", [ns, "dock", 1, signer, 25n * unit]);
    await stack.settle();
    const registered = sale.logs.filter(log => getAddress(log.address) === getAddress(registry))
      .map(log => decodeEventLog({ abi, data: log.data, topics: log.topics }))
      .find(event => event.eventName === "NameRegistered")?.args as unknown as Record<string, unknown>;
    assert.ok(registered);
    assert.deepEqual([registered.label, registered.recipient, registered.payer, registered.primaryPrice, registered.cost],
      ["dock", signer, signer, 25n * unit, 25n * unit]);
    assert.equal((await resume(q, sale.transactionHash, 409)).error, "transaction_mismatch");
  });

  await scenario("an unrelated registration event cannot settle the payment", async () => {
    await approve(25n * unit);
    const q = await buy();
    assert.equal((await preview(q)).call.method, "register");
    const gift = await write("gift", "dock", signer);
    assert.equal((await resume(q, gift, 409)).error, "transaction_mismatch");
    // The gift produced the same generation and registrant as the unsigned call.
    assert.equal((await resume(q)).reason, "missing_transaction_hash");
    const row = paymentState(q);
    assert.deepEqual([row.held, row.hold, row.pending, row.proofs], [1, "missing_transaction_hash", null, 0]);
  });

  await scenario("free claims remain renewable and paid locks settle on renewal", async () => {
    const label = "freeclaim";
    const { generation, authorityRevision, policyRevision, scopeRevision, scopeAuthorizationHash } =
      await read("quote", ns, communityId, label) as SharedV4QuoteSnapshot["quote"];
    const issuedAt = await stack.currentNow();
    const claim = { requestId: ns, communityId, namespaceId: ns, label, recipient: signer, generation,
      authorityRevision, policyRevision, scopeRevision, scopeAuthorizationHash,
      issuedAt, deadline: issuedAt + 600n, years_: 1, maxCost: 0n };
    const typed = claimTypedDataV4(abi, stack.preparationSource, claim);
    await stack.writeReg(4, "claimFreeName", [claim, await stack.accounts.grantSigner.signTypedData(typed as never)]);
    await stack.settle();
    const q = await renew(2, label);
    const exact = await preview(q, 200, "renew");
    assert.equal(exact.call.method, "approve");
    assert.equal(BigInt(exact.call.args[1]), 2n * BigInt(q.terms.annualRenewalPrice));
    const pay = await resume(q, await execute(exact.call), 200, "renew");
    assert.equal(pay.call.method, "renew");
    const hash = await execute(pay.call);
    await stack.writeReg(5, "transferFrom", [signer, memberB.address, id(label)]);
    await stack.settle();
    const done = await resume(q, hash, 200, "renew");
    assert.equal(done.status, "complete");
    assert.equal(done.drift, true);
  });

  await scenario("transfer and intervening renewal invalidate consent", async () => {
    await write("gift", "ship", signer);
    const q = await renew();
    await stack.writeReg(5, "transferFrom", [signer, memberB.address, id("ship")]);
    await stack.writeReg(6, "transferFrom", [memberB.address, signer, id("ship")]);
    await stack.settle();
    await preview(q, 409, "renew");
    const other = await renew();
    await stack.writeReg(6, "renew", [id("ship"), 1, 0n, BigInt(other.deadline)]);
    await stack.settle();
    await preview(other, 409, "renew");
  });

  await scenario("paused, disabled, lapsed and successor namespaces still allow renewal until export", async () => {
    await write("gift", "ship", signer);
    await write("setSalesEnabled", false);
    await write("setNamespaceIssuance", false);
    async function extend() {
      const q = await renew();
      const pay = await preview(q, 200, "renew");
      assert.equal(pay.call.method, "renew");
      assert.equal(pay.call.args[2], "0");
      assert.equal((await resume(q, await execute(pay.call), 200, "renew")).status, "complete");
    }
    await extend();
    const fork = await testClient.snapshot();
    const now = await stack.currentNow();
    const authority = await read("authority", ns) as { bindingRevision: bigint };
    const pause = { ...attestation, action: 4, controller: zeroAddress, validUntil: 0n,
      observedAt: now, submitBy: now + 3600n, expectedRevision: authority.bindingRevision };
    await stack.writeReg(1, "pauseNamespace", [pause, await stack.signAttestation(pause)]);
    await stack.settle();
    await extend();
    await testClient.revert({ id: fork });
    // Disposable successor receiver. Echo the import selector as bytes4.
    const receiver = stack.accounts.holderC.address;
    await testClient.setCode({ address: receiver, bytecode: "0x6004600060003760206000f3" });
    await write("proposeSuccessor", receiver);
    const successor = await read("successor", ns) as { activateAfter: bigint };
    await at(successor.activateAfter + 1n);
    await write("activateSuccessor");
    await at(attestation.validUntil + 31n * day);
    await extend();
    await stack.writeReg(5, "exportToken", [id("ship")]);
    await stack.settle();
    await renew(1, "ship", 409);
  });

  await scenario("ten-year cap includes equality and rejects one second over", async () => {
    await write("gift", "ship", signer);
    await stack.writeReg(5, "renew", [id("ship"), 5, 0n, (await stack.currentNow()) + 600n]);
    const expiry = await read("expiresAt", id("ship")) as bigint;
    await at(expiry - 5n * year - 1n);
    await renew(5, "ship", 409);
    await at(expiry - 5n * year);
    assert.equal((await preview(await renew(5), 200, "renew")).call.method, "renew");
  });

  await scenario("365-day years across leap day, grace, coverage and reminder thresholds", async () => {
    await write("gift", "ship", signer);
    const token = String(id("ship"));
    const expiry = await read("expiresAt", id("ship")) as bigint;
    const two = await renew(2);
    const march = BigInt(Date.UTC(2027, 2, 3) / 1000);
    assert.equal(march + BigInt(two.terms.proposedExpiry) - expiry, BigInt(Date.UTC(2029, 2, 2) / 1000));
    db.prepare(`INSERT INTO pirate_v5_tokens
      (namespace_id,token_id,tld,name_key,label,generation,owner,expires_at,record_version,minted_kind,
       minted_recipient,minted_payer,minted_block,minted_at_ms,updated_block)
      VALUES (?,?,'fleet',?,'ship','1',?,?,'0','gift',?,?,1,0,1)`)
      .run(ns, token, sharedNameKeyFor(ns, "ship"), signer.toLowerCase(), expiry, signer.toLowerCase(), signer.toLowerCase());
    let key: string | undefined;
    for (const [left, threshold] of [[30n * day + 1n, null], [30n * day, "30d"], [7n * day + 1n, "30d"],
      [7n * day, "7d"], [1n, "7d"], [0n, "grace"], [-9n * day, "grace"], [1n - 30n * day, "grace"],
      [-30n * day, null]] as const) {
      await at(expiry - left);
      const stale = await request("reminders");
      assert.equal(stale.indexUpToDate, false);
      assert.equal(stale.reminders, null);
      const b = await publicClient.getBlock();
      db.prepare("INSERT INTO pirate_v5_indexed_blocks VALUES (?,31337,?,?,?,?,?,?,0)")
        .run(communityId, registry.toLowerCase(), stack.source.deployment.blockNumber, b.number, b.hash, b.parentHash, b.timestamp);
      assert.equal((await request("reminders")).indexUpToDate, false);
      db.prepare("UPDATE pirate_v4_tlds SET backfilled_block=?").run(String(b.number));
      const view = await request("reminders");
      assert.equal(view.indexUpToDate, true);
      assert.deepEqual(view.reminders.map((x: { threshold: string }) => x.threshold), threshold ? [threshold] : []);
      if (threshold) {
        key ??= view.reminders[0].key;
        assert.equal(view.reminders[0].key, key);
        assert.equal(view.reminders[0].graceEnd, String(expiry + 30n * day));
        assert.deepEqual(view.reminders[0].availableYears, [1, 2, 3, 4, 5]);
      }
      if (left === 7n * day) {
        const unlinked = await request("reminders", undefined, 200,
          { authenticate: async () => ({ ...session, linkedWallets: [] }) });
        assert.deepEqual(unlinked.reminders, []);
        db.prepare("UPDATE pirate_v5_indexed_blocks SET block_hash=? WHERE block_number=?").run(ns, b.number);
        assert.equal((await request("reminders")).indexUpToDate, false);
        db.prepare("UPDATE pirate_v5_indexed_blocks SET block_hash=? WHERE block_number=?").run(b.hash, b.number);
      }
      if (left === -9n * day) {
        const late = await renew();
        assert.equal(late.terms.proposedExpiry, String(expiry + year));
        assert.equal((await preview(late, 200, "renew")).call.method, "renew");
      }
      if (left === 1n - 30n * day) assert.equal((await renew()).deadline, String(expiry + 30n * day - 1n));
      if (left === -30n * day) await renew(1, "ship", 409);
    }
  });
});
