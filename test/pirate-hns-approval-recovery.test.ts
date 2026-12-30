import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createWalletClient, http, keccak256, parseAbi, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { memberPaymentApi, type MemberPaymentApiOptions } from "../services/pirate-member-payment-api.ts";

test("submitted allowances survive a lost reply, restart, competing resume, expiry and rollback", { timeout: 120_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "approval-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, memberA, memberB } = stack.accounts;
  const { registry, paymentToken, publicClient, testClient } = stack;
  const communityId: Hex = `0x${"cd".repeat(32)}`;
  const { namespaceId } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "recovery", scopeTag: "recovery", salesEnabled: true,
    premiumLabels: ["harbor", "anchor"].map(label => ({ label, price: 10_000_000n, renewalPrice: 100_000n })),
  });
  const claimsDbPath = join(dir, "claims.sqlite");
  const paymentPath = join(dir, "payments.sqlite");
  const payments = () => sqliteMemberPaymentStore(paymentPath);
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES ('fleet', ?, 0, 1, 0, 1, 0)").run(namespaceId);
  const wallet = (account: typeof admin) => createWalletClient({ account, transport: http(stack.rpcUrl), chain: testClient.chain });
  const send = (account: typeof admin, call: { to: Address; data: Hex }) =>
    wallet(account).sendTransaction({ to: call.to, data: call.data, gas: 1_500_000n });
  async function mined(hash: Hex) {
    assert.equal((await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 10_000 })).status, "success");
    return hash;
  }
  await stack.writeReg(0, "gift", [namespaceId, "anchor", memberB.address]);
  for (const account of [memberA, memberB]) {
    await mined(await wallet(admin).writeContract({
      address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]), functionName: "mint", args: [account.address, 50_000_000n],
    }));
  }
  await mined(await wallet(memberB).writeContract({
    address: paymentToken, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [registry, 1n],
  }));
  await stack.settle();

  const origin = "https://member.example";
  async function post(path: string, body: unknown, options: Partial<MemberPaymentApiOptions> = {}) {
    const response = await memberPaymentApi(new Request(origin + "/api/pirate-names/member/payments/" + path, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }), {
      claimsDbPath, communityId, sourceOptions: options.sourceOptions ?? await stack.sourceOptions(), store: payments(),
      entranceLabel: () => null,
      authenticate: async () => ({ status: "authenticated", subject: "member", linkedWallets: [memberA.address, memberB.address], csrfVerified: true }),
      ...options,
    });
    assert.ok(response);
    return JSON.parse(await response.text());
  }
  const resume = (quoteId: Hex, transactionHash?: Hex, options?: Partial<MemberPaymentApiOptions>) =>
    post("resume", { quoteId, transactionHash }, options);
  function waiting(answer: Record<string, unknown>, hash: Hex) {
    assert.equal(answer.status, "waiting");
    assert.equal(answer.call, undefined);
    assert.equal(answer.pendingTxHash, hash);
    assert.deepEqual(answer.pendingTxHashes, []);
    assert.equal(answer.claimedPaymentTxHash, null);
    assert.deepEqual(answer.confirmedSteps, []);
  }

  const buy = await post("quote", { action: "buy", tld: "fleet", label: "harbor", years: 1, signerWallet: memberA.address, deadlineSeconds: 60 });
  assert.equal(buy.call.kind, "approve");
  // Open a pre-upgrade progress row in the same two-table store.
  const legacy = new DatabaseSync(paymentPath);
  try {
    legacy.prepare("UPDATE member_payment_intent SET progress=json_set(json_remove(progress, '$.approvalAttempts', '$.pendingTxHashes'), '$.pendingTxHash', NULL) WHERE id=?").run(buy.quoteId);
  } finally { legacy.close(); }
  const signed = await memberA.signTransaction({
    type: "legacy", chainId: testClient.chain.id, gasPrice: 3_000_000_000n, gas: 100_000n,
    nonce: await publicClient.getTransactionCount({ address: memberA.address }), to: buy.call.to, data: buy.call.data,
  });
  const hash = keccak256(signed);
  const sourceOptions = await stack.sourceOptions();
  const reading = Promise.withResolvers<void>();
  const older = resume(buy.quoteId, undefined, {
    sourceOptions: { ...sourceOptions, get rpcUrl() { reading.resolve(); return sourceOptions.rpcUrl; } },
  });
  await reading.promise;
  const failed = await resume(buy.quoteId, hash, {
    sourceOptions: { ...sourceOptions, get rpcUrl(): string { throw new Error("source interrupted before receipt lookup"); } },
  });
  assert.equal(failed.error, "source_unavailable");
  const stale = await older;
  assert.equal(stale.call?.kind, undefined, "an older resume must not repeat the submitted approval");
  waiting(await resume(buy.quoteId), hash);
  assert.deepEqual(payments().get(buy.quoteId)!.progress.pendingTxHashes, []);
  await testClient.increaseTime({ seconds: 90 });
  await stack.settle();
  waiting(await resume(buy.quoteId), hash);
  assert.equal(await mined(await wallet(memberA).sendRawTransaction({ serializedTransaction: signed })), hash);
  await stack.settle();
  const late = await resume(buy.quoteId);
  assert.equal(late.status, "expired");
  assert.equal(late.residualAllowance, "10000000");
  assert.equal(late.call, undefined);
  assert.equal(payments().get(buy.quoteId)!.progress.claimedPaymentTxHash, null);

  const renew = () => post("quote", { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberB.address });
  const sign = (call: { to: Address; data: Hex }, nonce: number, gasPrice = 3_000_000_000n) =>
    memberB.signTransaction({ type: "legacy", chainId: testClient.chain.id, nonce, gasPrice, gas: 1_500_000n, to: call.to, data: call.data });
  const submit = (serializedTransaction: Hex) => wallet(memberB).sendRawTransaction({ serializedTransaction }).then(mined);
  const nonce = () => publicClient.getTransactionCount({ address: memberB.address });

  async function partialReceipt(t: TestContext, hash: Hex) {
    // Forward the disposable chain unchanged except for the selected event.
    let omit = true;
    let altered = 0;
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const rpc = JSON.parse(body);
      const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
      const reply = JSON.parse(await upstream.text());
      if (rpc.method === "eth_getTransactionReceipt" && rpc.params[0] === hash && reply.result?.logs?.length) {
        altered++;
        if (omit) reply.result.logs = [];
        else reply.result.logs[0].data = "0x" + "1".padStart(64, "0");
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => { proxy.close(); });
    const rpcUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const options = { sourceOptions: { ...await stack.sourceOptions(), rpcUrl } };
    return { options, contradict: () => { omit = false; }, get altered() { return altered; } };
  }

  await t.test("a second exact reset with missing or contradictory logs cannot release an approval", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const quote = await renew();
    assert.equal(quote.call.kind, "reset");
    const n = await nonce();
    const first = await sign(quote.call, n);
    const second = await sign(quote.call, n + 1);
    const hash = keccak256(second);
    waiting(await resume(quote.quoteId, keccak256(first)), keccak256(first));
    assert.equal((await resume(quote.quoteId, hash)).status, "waiting");
    await submit(first);
    await submit(second);
    await stack.settle();

    const proxy = await partialReceipt(t, hash);
    const { options } = proxy;
    const missing = await resume(quote.quoteId, undefined, options);
    proxy.contradict();
    const contradictory = await resume(quote.quoteId, undefined, options);
    const complete = await resume(quote.quoteId);
    assert.ok(proxy.altered >= 2);
    assert.deepEqual([missing, contradictory, complete].map(r => [r.status, r.call?.kind]), [
      ["waiting", undefined], ["waiting", undefined], ["conflict", undefined],
    ]);
  });

  await t.test("a replacement debit remains discoverable after rollback while approval was outstanding", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    async function allowance(amount: bigint) {
      await mined(await wallet(memberB).writeContract({
        address: paymentToken, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [registry, amount],
      }));
      await stack.settle();
    }
    await allowance(100_000n);
    const quote = await renew();
    assert.equal(quote.call.kind, "renew");
    await allowance(0n);
    const approval = await resume(quote.quoteId);
    assert.equal(approval.call.kind, "approve");
    await mined(await send(memberB, approval.call));
    await stack.settle();
    const n = await nonce();
    const first = await sign(quote.call, n);
    const second = await sign(quote.call, n, 4_000_000_000n);
    const a = keccak256(first), b = keccak256(second);
    for (const hash of [a, b]) {
      const pending = await resume(quote.quoteId, hash);
      assert.equal(pending.status, "waiting");
      assert.deepEqual(pending.pendingTxHashes, []);
    }
    const fork = await testClient.snapshot();
    await submit(first);
    await stack.settle();
    assert.equal((await resume(quote.quoteId)).claimedPaymentTxHash, a);
    await testClient.revert({ id: fork });
    await submit(second);
    await stack.settle();
    const recovered = await resume(quote.quoteId);
    const explicit = await resume(quote.quoteId, b);
    assert.deepEqual([recovered, explicit].map(r => [r.status, r.claimedPaymentTxHash]), [["settled", b], ["settled", b]]);
    const audit = new DatabaseSync(paymentPath, { readOnly: true });
    try {
      const claims = audit.prepare("SELECT tx_hash FROM member_payment_settlement_claim WHERE quote_id = ?").all(quote.quoteId);
      assert.deepEqual(claims.map(row => row.tx_hash).sort(), [a, b].sort());
    } finally { audit.close(); }
  });

  await t.test("a delayed reset hash leaves the lost approval instruction available", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const quote = await renew();
    assert.equal(quote.call.kind, "reset");
    const reset = await mined(await send(memberB, quote.call));
    await stack.settle();
    const lost = await resume(quote.quoteId);
    assert.equal(lost.call.kind, "approve");
    await resume(quote.quoteId, reset);
    const recovered = await resume(quote.quoteId);
    assert.deepEqual(recovered.call, lost.call);
    assert.deepEqual(recovered.pendingTxHashes, []);
    const approval = await sign(recovered.call, await nonce());
    waiting(await resume(quote.quoteId, keccak256(approval)), keccak256(approval));
    waiting(await resume(quote.quoteId, reset), keccak256(approval));
    await submit(approval);
    await stack.settle();
    assert.equal((await resume(quote.quoteId)).call.kind, "renew");
  });

  async function readyRenewal(delayReset = false, delayApproval = false) {
    const quote = await renew();
    assert.equal(quote.call.kind, "reset");
    const reset = await mined(await send(memberB, quote.call));
    await stack.settle();
    const approval = await resume(quote.quoteId, delayReset ? undefined : reset);
    assert.equal(approval.call.kind, "approve");
    if (delayReset) assert.deepEqual((await resume(quote.quoteId, reset)).call, approval.call);
    const approved = await mined(await send(memberB, approval.call));
    await stack.settle();
    const debit = await resume(quote.quoteId, delayApproval ? undefined : approved);
    assert.equal(debit.call.kind, "renew");
    return { quoteId: quote.quoteId, resetCall: quote.call, approved, debit: debit.call };
  }

  for (const interrupt of [false, true]) {
    await t.test(`late second reset stays unresolved after the renewal handout, interrupted read ${interrupt}`, async t => {
      const id = await testClient.snapshot();
      t.after(async () => { await testClient.revert({ id }); });
      const { quoteId, resetCall } = await readyRenewal();
      const second = await sign(resetCall, await nonce());
      const hash = keccak256(second);
      if (interrupt) {
        const sourceOptions = { ...await stack.sourceOptions(), get rpcUrl(): string { throw new Error("source interrupted"); } };
        assert.equal((await resume(quoteId, hash, { sourceOptions })).error, "source_unavailable");
      } else {
        assert.equal((await resume(quoteId, hash)).status, "waiting");
      }
      const before = await resume(quoteId);
      await submit(second);
      await stack.settle();
      const proxy = await partialReceipt(t, hash);
      const missing = await resume(quoteId, undefined, proxy.options);
      const restarted = await resume(quoteId, undefined, proxy.options);
      const restored = await resume(quoteId);
      assert.deepEqual([before, missing, restarted, restored].map(r => [r.status, r.call?.kind]), [
        ["waiting", undefined], ["waiting", undefined], ["waiting", undefined], ["conflict", undefined],
      ]);
      assert.ok(proxy.altered >= 2);
      for (const answer of [before, missing, restarted]) waiting(answer, hash);
      assert.equal(payments().get(quoteId)!.progress.claimedPaymentTxHash, null);
    });
  }

  await t.test("wrong hash and valid approval in either order recover the lost renewal", async t => {
    for (const wrongFirst of [true, false]) {
      const id = await testClient.snapshot();
      try {
        const { quoteId, approved, debit } = await readyRenewal(false, true);
        const wrong = await mined(await send(memberA, { to: memberA.address, data: "0x" }));
        await stack.settle();
        const order = wrongFirst ? [wrong, approved] : [approved, wrong];
        const answers = [];
        for (const candidate of order) answers.push(await resume(quoteId, candidate));
        const recovered = await resume(quoteId);
        assert.equal(answers[order.indexOf(wrong)].error, "transaction_mismatch");
        assert.deepEqual([answers[order.indexOf(approved)].call?.kind, recovered.call?.kind], ["renew", "renew"]);
        assert.deepEqual(recovered.call, debit);
        assert.deepEqual(recovered.pendingTxHashes, []);
        assert.equal(recovered.claimedPaymentTxHash, null);
      } finally { await testClient.revert({ id }); }
    }
  });

  await t.test("seven replacement renewals have independent capacity after a delayed reset", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const { quoteId, debit } = await readyRenewal(true);
    const n = await nonce();
    for (let i = 0; i < 6; i++) {
      const hash = keccak256(await sign(debit, n, BigInt(3 + i) * 1_000_000_000n));
      assert.equal((await resume(quoteId, hash)).status, "waiting");
    }
    assert.equal((await resume(quoteId)).status, "waiting");
    const paid = await submit(await sign(debit, n, 9_000_000_000n));
    await stack.settle();
    const settled = await resume(quoteId, paid);
    const reopened = await resume(quoteId);
    assert.deepEqual([settled, reopened].map(r => [r.status, r.error, r.claimedPaymentTxHash]),
      [["settled", undefined, paid], ["settled", undefined, paid]]);
    assert.deepEqual(reopened.confirmedSteps.map((proof: { txHash: Hex }) => proof.txHash), [paid]);
  });

  await t.test("eight unknown candidates survive a duplicate and an overflow without another instruction", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const { quoteId, debit } = await readyRenewal();
    const n = await nonce();
    const candidates = await Promise.all(Array.from({ length: 9 }, (_, i) =>
      sign(debit, n, BigInt(3 + i) * 1_000_000_000n)));
    const first = keccak256(candidates[0]!);
    for (const tx of candidates.slice(0, 8)) assert.equal((await resume(quoteId, keccak256(tx))).status, "waiting");
    assert.equal((await resume(quoteId, first)).status, "waiting");
    assert.equal((await resume(quoteId, keccak256(candidates[8]!))).error, "too_many_pending_transactions");
    assert.equal((await resume(quoteId)).call, undefined);
    await submit(candidates[0]!);
    await stack.settle();
    assert.equal((await resume(quoteId)).claimedPaymentTxHash, first);
  });

  async function unrelated() {
    const wrong = await mined(await send(memberA, { to: memberA.address, data: "0x" }));
    await stack.settle();
    return wrong;
  }

  for (const missingReset of [false, true]) {
    await t.test(`approval correction needs no earlier reset hash, unsigned reset ${missingReset}`, async t => {
      const id = await testClient.snapshot();
      t.after(async () => { await testClient.revert({ id }); });
      const allowance = async (amount: bigint) => {
        await mined(await wallet(memberB).writeContract({
          address: paymentToken, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [registry, amount],
        }));
        await stack.settle();
      };
      await allowance(0n);
      const zero = await testClient.snapshot();
      await allowance(1n);
      const quote = await renew();
      assert.equal(quote.call.kind, "reset");
      if (missingReset) {
        await testClient.revert({ id: zero });
        await testClient.mine({ blocks: 6 });
      } else {
        await mined(await send(memberB, quote.call));
      }
      await stack.settle();
      const approval = await resume(quote.quoteId);
      assert.equal(approval.call.kind, "approve");
      const approved = await mined(await send(memberB, approval.call));
      await stack.settle();
      const lost = await resume(quote.quoteId, approved);
      assert.equal(lost.call.kind, "renew");
      assert.equal((await resume(quote.quoteId, await unrelated())).error, "transaction_mismatch");
      const corrected = await resume(quote.quoteId, approved);
      const reopened = await resume(quote.quoteId);
      assert.deepEqual([corrected.call, reopened.call], [lost.call, lost.call]);
    });
  }

  for (const delayed of [false, true]) {
    await t.test(`eight unrelated transfers leave room for the real approval, delayed evidence ${delayed}`, async t => {
      const id = await testClient.snapshot();
      t.after(async () => { await testClient.revert({ id }); });
      const quote = await renew();
      const reset = await mined(await send(memberB, quote.call));
      await stack.settle();
      const approval = await resume(quote.quoteId, reset);
      assert.equal(approval.call.kind, "approve");
      const approved = await mined(await send(memberB, approval.call));
      await stack.settle();
      const n = await publicClient.getTransactionCount({ address: memberA.address });
      const transfers = [];
      for (let i = 0; i < 8; i++) {
        const serializedTransaction = await memberA.signTransaction({
          type: "legacy", chainId: testClient.chain.id, gasPrice: 3_000_000_000n, gas: 21_000n, nonce: n + i, to: memberA.address,
        });
        const broadcast = async () => mined(await wallet(memberA).sendRawTransaction({ serializedTransaction }));
        if (delayed) transfers.push(broadcast);
        else { await broadcast(); await stack.settle(); }
        const answer = await resume(quote.quoteId, keccak256(serializedTransaction));
        assert.equal(delayed ? answer.status : answer.error, delayed ? "waiting" : "transaction_mismatch");
      }
      for (const broadcast of transfers) await broadcast();
      await stack.settle();
      const corrected = await resume(quote.quoteId, approved);
      const reopened = await resume(quote.quoteId);
      assert.deepEqual([corrected, reopened].map(r => [r.error, r.call?.kind]), [[undefined, "renew"], [undefined, "renew"]]);
    });
  }

  await t.test("a known unrelated transfer cannot displace the eighth pending renewal", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const { quoteId, debit } = await readyRenewal();
    assert.equal((await resume(quoteId, await unrelated())).error, "transaction_mismatch");
    const n = await nonce();
    const candidates = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      sign(debit, n, BigInt(20 + i) * 1_000_000_000n)));
    const answers = [];
    for (const tx of candidates) answers.push(await resume(quoteId, keccak256(tx)));
    const paid = await submit(candidates[7]!);
    await stack.settle();
    const recovered = await resume(quoteId);
    assert.deepEqual([answers[7].status, recovered.status, recovered.claimedPaymentTxHash], ["waiting", "settled", paid]);
  });

  await t.test("a pending renewal retry takes precedence over an earlier revert through restart", async t => {
    const id = await testClient.snapshot();
    t.after(async () => { await testClient.revert({ id }); });
    const { quoteId, debit } = await readyRenewal();
    // The exact debit runs out of gas without changing allowance or expiry.
    const failed = await wallet(memberB).sendTransaction({ to: debit.to, data: debit.data, gas: 30_000n });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: failed, pollingInterval: 100, timeout: 10_000 });
    assert.equal(receipt.status, "reverted");
    await stack.settle();
    const lone = await resume(quoteId, failed);
    assert.equal(lone.error, "transaction_reverted");
    assert.equal(lone.proof.txHash, failed);
    const retry = await sign(debit, await nonce(), 31_000_000_000n);
    const hash = keccak256(retry);
    const pending = await resume(quoteId, hash);
    const reopened = await resume(quoteId);
    await submit(retry);
    await stack.settle();
    const paid = await resume(quoteId);
    assert.equal(paid.status, "settled");
    assert.equal(paid.claimedPaymentTxHash, hash);
    assert.deepEqual([pending.status, reopened.status], ["waiting", "waiting"]);
    for (const answer of [pending, reopened]) {
      waiting(answer, hash);
      assert.equal(answer.proof, undefined);
      assert.equal(answer.error, undefined);
    }
  });

  const renewal = await renew();
  const other = await renew();
  assert.equal(renewal.call.kind, "reset");
  const before = payments().get(renewal.quoteId);
  assert.equal((await resume(renewal.quoteId, hash, {
    authenticate: async () => ({ status: "authenticated", subject: "other", linkedWallets: [memberB.address], csrfVerified: true }),
  })).error, "quote_not_found");
  assert.deepEqual(payments().get(renewal.quoteId), before);
  const wrong = await renew();
  assert.equal((await resume(wrong.quoteId, hash)).error, "transaction_mismatch");
  assert.equal((await resume(wrong.quoteId)).call, undefined);
  const fork = await testClient.snapshot();
  const resetBytes = await memberB.signTransaction({
    type: "legacy", chainId: testClient.chain.id, gasPrice: 3_000_000_000n, gas: 100_000n,
    nonce: await publicClient.getTransactionCount({ address: memberB.address }), to: renewal.call.to, data: renewal.call.data,
  });
  const submitReset = () => wallet(memberB).sendRawTransaction({ serializedTransaction: resetBytes });
  await testClient.setAutomine(false);
  const reset = await submitReset();
  await resume(renewal.quoteId, reset); // Lose the reply.
  waiting(await resume(renewal.quoteId), reset);
  assert.equal((await resume(other.quoteId)).call.kind, "reset");
  const mismatch = await resume(renewal.quoteId, hash);
  assert.equal(mismatch.error, "transaction_mismatch");
  waiting(await resume(renewal.quoteId), reset);
  const unknown: Hex = `0x${"ab".repeat(32)}`;
  waiting(await resume(other.quoteId, unknown), unknown);
  await testClient.mine({ blocks: 1 });
  await testClient.setAutomine(true);
  await mined(reset);
  await stack.settle();
  // An exact alternate receipt alone cannot explain a missing original.
  waiting(await resume(other.quoteId, reset), unknown);
  waiting(await resume(other.quoteId), unknown);
  const next = await resume(renewal.quoteId);
  assert.equal(next.call.kind, "approve");
  assert.equal(next.call.amount, "100000");
  assert.deepEqual(next.pendingTxHashes, []);
  await testClient.revert({ id: fork });
  await stack.settle();
  waiting(await resume(renewal.quoteId), reset);
  assert.equal(await mined(await submitReset()), reset);
  await stack.settle();
  const approval = await resume(renewal.quoteId);
  assert.equal(approval.call.kind, "approve");
  const approved = await mined(await send(memberB, approval.call));
  await stack.settle();
  const debit = await resume(renewal.quoteId, approved);
  assert.equal(debit.call.kind, "renew");
  assert.deepEqual(debit.confirmedSteps, []);
  const paid = await mined(await send(memberB, debit.call));
  await stack.settle();
  const settled = await resume(renewal.quoteId, paid);
  assert.equal(settled.status, "settled");
  assert.equal(settled.claimedPaymentTxHash, paid);
  assert.deepEqual(settled.confirmedSteps.map((proof: { txHash: Hex }) => proof.txHash), [paid]);
  db.exec("UPDATE pirate_v4_tlds SET retired=1, claims_enabled=0, enrollment_epoch=2");
  const pending = payments().get(other.quoteId);
  const retired = await resume(other.quoteId, paid);
  assert.equal(retired.outcome, "unresolved");
  assert.equal(retired.call, undefined);
  assert.deepEqual(payments().get(other.quoteId), pending);
  t.diagnostic("Late allowance remained visible after expiry. Only the verified renewal claimed a debit.");
});
