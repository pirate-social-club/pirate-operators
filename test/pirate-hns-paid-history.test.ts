import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWalletClient, encodeErrorResult, http, parseAbi, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { decodeSimulationFailure, MEMBER_PAYMENT_V5_ABI } from "../packages/community-names/member-payment-evidence.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { memberPaymentApi, type MemberPaymentApiOptions } from "../services/pirate-member-payment-api.ts";

test("paid history follows only the original account, wallet, enrollment and canonical settlement", { timeout: 120_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "paid-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, memberA, memberB, treasury } = stack.accounts;
  const { registry, paymentToken, publicClient, testClient } = stack;
  const communityId: Hex = `0x${"cd".repeat(32)}`;
  const { namespaceId } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "history", scopeTag: "history", salesEnabled: true,
    reservedLabels: ["reserved"],
    premiumLabels: ["harbor", "anchor", "cargo"].map(label => ({ label, price: 10_000_000n, renewalPrice: 100_000n })),
  });
  const claimsDbPath = join(dir, "claims.sqlite");
  const payments = () => sqliteMemberPaymentStore(join(dir, "payments.sqlite"));
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES ('fleet', ?, 0, 1, 0, 1, 0)").run(namespaceId);
  const retire = () => db.exec("UPDATE pirate_v4_tlds SET retired=1, claims_enabled=0, enrollment_epoch=enrollment_epoch+1");
  const enroll = () => db.exec("UPDATE pirate_v4_tlds SET retired=0, claims_enabled=1");

  const wallet = (account: typeof admin) => createWalletClient({ account, transport: http(stack.rpcUrl), chain: testClient.chain });
  async function mined(hash: Hex) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 10_000 });
    assert.equal(receipt.status, "success");
    return hash;
  }
  await stack.writeReg(0, "gift", [namespaceId, "anchor", memberB.address]);
  for (const account of [memberA, memberB]) {
    await mined(await wallet(admin).writeContract({
      address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]), functionName: "mint", args: [account.address, 50_000_000n],
    }));
  }
  await stack.settle();
  const origin = "https://member.example";
  const both = [memberA.address, memberB.address];
  const session = (linkedWallets: Address[], subject = "member") => async () =>
    ({ status: "authenticated" as const, subject, linkedWallets, csrfVerified: true });
  async function post(path: string, body: unknown, options: Partial<MemberPaymentApiOptions> = {}) {
    const response = await memberPaymentApi(new Request(origin + "/api/pirate-names/member/payments/" + path, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }), {
      claimsDbPath, communityId, sourceOptions: await stack.sourceOptions(), store: payments(),
      entranceLabel: () => "club", authenticate: session(both), ...options,
    });
    assert.ok(response);
    return { ...JSON.parse(await response.text()), httpStatus: response.status };
  }
  const buy = (label: string, deadlineSeconds = 600) =>
    post("quote", { action: "buy", tld: "fleet", label, years: 1, signerWallet: memberA.address, deadlineSeconds });
  const renew = () => post("quote", { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberB.address });
  const resume = (quoteId: Hex, transactionHash?: Hex, options?: Partial<MemberPaymentApiOptions>) =>
    post("resume", { quoteId, transactionHash }, options);
  const send = (account: typeof admin, call: { to: Address; data: Hex }) =>
    wallet(account).sendTransaction({ to: call.to, data: call.data, gas: 1_500_000n });
  function reserved(answer: unknown) {
    assert.equal((answer as { error: string }).error, "name_reserved");
    assert.doesNotMatch(JSON.stringify(answer).toLowerCase(), /reservedfor/);
    assert.equal(JSON.stringify(answer).toLowerCase().includes(treasury.address.toLowerCase()), false);
  }
  reserved(await buy("reserved"));
  const data = encodeErrorResult({ abi: MEMBER_PAYMENT_V5_ABI, errorName: "Reserved", args: [treasury.address] });
  assert.deepEqual(decodeSimulationFailure({ data }), { kind: "reserved" });
  const open = await buy("cargo");
  assert.equal(open.call.kind, "approve");
  await stack.writeReg(0, "setReservations", [namespaceId, ["cargo"], [treasury.address]]);
  await stack.settle();
  reserved(await resume(open.quoteId));

  const approval = await buy("harbor");
  assert.equal(approval.call.kind, "approve");
  const approvalHash = await mined(await send(memberA, approval.call));
  const renewalApproval = await renew();
  assert.equal(renewalApproval.call.kind, "approve");
  await mined(await send(memberB, renewalApproval.call));
  await stack.settle();
  const sale = await resume(approval.quoteId, approvalHash);
  const renewal = await renew();
  assert.equal(sale.call.kind, "register");
  assert.equal(renewal.call.kind, "renew");
  const sibling = await renew();
  assert.equal(sibling.call.data, renewal.call.data);
  assert.notEqual(sibling.quoteId, renewal.quoteId);

  // Replay the same signed transaction after removing a competing registration.
  const serializedTransaction = await memberA.signTransaction({
    type: "legacy", chainId: testClient.chain.id, gasPrice: 3_000_000_000n, gas: 1_500_000n,
    nonce: await publicClient.getTransactionCount({ address: memberA.address }), to: sale.call.to, data: sale.call.data,
  });
  const submitSale = () => wallet(memberA).sendRawTransaction({ serializedTransaction });
  const losingFork = await testClient.snapshot();
  await stack.writeReg(0, "gift", [namespaceId, "harbor", memberB.address]);
  const revertedHash = await submitSale();
  await stack.settle();
  assert.equal((await resume(sale.quoteId, revertedHash)).error, "transaction_reverted");
  assert.equal(payments().get(sale.quoteId)!.progress.confirmedSteps[0]!.reverted, true);
  await testClient.revert({ id: losingFork });

  const fork = await testClient.snapshot();
  const saleHash = await mined(await submitSale());
  assert.equal(saleHash, revertedHash);
  await testClient.setAutomine(false);
  const renewHash = await send(memberB, renewal.call);
  assert.equal((await resume(sibling.quoteId, renewHash)).status, "waiting");
  await testClient.mine({ blocks: 1 });
  await testClient.setAutomine(true);
  await mined(renewHash);
  await stack.settle();
  const cases = [
    { quote: sale, hash: saleHash, other: memberB.address },
    { quote: renewal, hash: renewHash, other: memberA.address },
  ];
  for (const { quote, hash } of cases) assert.equal((await resume(quote.quoteId, hash)).status, "settled");

  const storedSale = payments().get(sale.quoteId)!.progress;
  assert.equal(storedSale.claimedPaymentTxHash, saleHash);
  assert.deepEqual(storedSale.confirmedSteps.map(p => [p.txHash, p.reverted]), [[saleHash, false]]);

  function assertUnresolved(answer: Record<string, unknown>, error: string) {
    assert.equal(answer.error, error);
    assert.equal(answer.outcome, "unresolved");
    assert.deepEqual(answer.confirmedSteps, []);
    assert.equal(answer.call, undefined);
    assert.equal(answer.executedTerms, undefined);
  }
  retire();
  for (const phase of ["tld_retired", "enrollment_changed"]) {
    if (phase === "enrollment_changed") enroll();
    for (const { quote, hash, other } of cases) {
      const before = payments().get(quote.quoteId)!;
      const answer = await resume(quote.quoteId, undefined, { entranceLabel: () => quote.label });
      assert.equal(answer.status, "settled");
      assert.equal(answer.historical, true);
      assert.equal(answer.enrollmentEpoch, 1);
      assert.equal(answer.executedTokenId, quote.tokenId);
      assert.equal(answer.confirmedSteps[0].txHash, hash);
      assert.equal(answer.confirmedSteps[0].reverted, false);
      assert.equal(answer.call, undefined);
      assert.equal(answer.currentOnChainState, undefined);
      assert.equal((await resume(quote.quoteId, hash, { authenticate: session([quote.signerWallet]) })).status, "settled");
      assert.equal((await resume(quote.quoteId, hash, { authenticate: session([other]) })).error, "wallet_not_linked");
      assert.equal((await resume(quote.quoteId, hash, { authenticate: session(both, "other") })).error, "quote_not_found");
      assert.equal((await resume(quote.quoteId, hash, { communityId: `0x${"ef".repeat(32)}` })).error, "quote_not_found");
      assertUnresolved(await resume(quote.quoteId, approvalHash), "transaction_mismatch");
      assert.deepEqual(payments().get(quote.quoteId), before);
    }
    // Same exact pending hash, but the permanent claim belongs to the other quote.
    const pending = payments().get(sibling.quoteId)!;
    assert.deepEqual(pending.progress.pendingTxHashes, [renewHash]);
    const outstanding = payments().get(open.quoteId);
    assertUnresolved(await resume(sibling.quoteId, renewHash), phase);
    assertUnresolved(await resume(sibling.quoteId), phase);
    assertUnresolved(await resume(open.quoteId, approvalHash), phase);
    assertUnresolved(await resume(open.quoteId), phase);
    assert.deepEqual(payments().get(sibling.quoteId), pending);
    assert.deepEqual(payments().get(open.quoteId), outstanding);
  }

  const original = payments().get(renewal.quoteId)!;
  const noProof = { ...original, progress: { ...original.progress, confirmedSteps: [] } };
  assert.equal((await resume(renewal.quoteId, renewHash, {
    store: { ...payments(), get: () => noProof },
  })).error, "enrollment_changed");
  for (const intent of [
    { ...original.intent, generation: 2n },
    { ...original.intent, enrollmentEpoch: 3 },
    { ...original.intent, namespaceId: communityId },
    { ...original.intent, latestPin: undefined },
  ]) {
    const result = await resume(renewal.quoteId, renewHash, { store: { ...payments(), get: () => ({ ...original, intent }) } });
    assert.equal(result.status, "conflict");
    assert.equal(result.call, undefined);
  }

  await testClient.revert({ id: fork });
  await stack.settle();
  for (const { quote, hash } of cases) {
    const missing = await resume(quote.quoteId, hash);
    assert.equal(missing.status, "waiting");
    assert.deepEqual(missing.confirmedSteps, []);
    assert.equal(missing.call, undefined);
    assert.equal(payments().get(quote.quoteId)!.progress.claimedPaymentTxHash, hash);
  }

  // The entrance lookup can retire and even re-enroll the same TLD before quote creation.
  const audit = new DatabaseSync(join(dir, "payments.sqlite"), { readOnly: true });
  const quoteRaces = [];
  try {
    const count = audit.prepare("SELECT COUNT(*) AS total FROM member_payment_intent");
    for (const reenroll of [false, true]) {
      const before = Number(count.get()!.total);
      const answer = await post("quote", {
        action: "buy", tld: "fleet", label: "harbor", years: 1, signerWallet: memberA.address, deadlineSeconds: 1200,
      }, { entranceLabel: () => {
        retire();
        if (reenroll) enroll();
        return "club";
      } });
      quoteRaces.push([answer.httpStatus, answer.error, answer.quoteId !== undefined, answer.call !== undefined, Number(count.get()!.total) - before]);
      if (!reenroll) enroll();
    }
  } finally { audit.close(); }
  assert.deepEqual(quoteRaces, [
    [409, "tld_retired", false, false, 0],
    [409, "enrollment_changed", false, false, 0],
  ]);

  // Retire after the initial enrollment read but before resume can return a call.
  const fresh = await buy("harbor", 1200);
  assert.equal(fresh.call.kind, "register");
  const interrupted = await resume(fresh.quoteId, undefined, { entranceLabel: () => { retire(); return "club"; } });
  assert.equal(interrupted.error, "tld_retired");
  assert.equal(interrupted.call, undefined);
  assert.equal(payments().get(fresh.quoteId)!.version, 0);

  // The same call can be issued again in a new enrollment without a new block.
  // Reading the old quote first must leave the new payment available to its owner.
  enroll();
  const next = await buy("harbor", 1200);
  assert.equal(next.call.data, fresh.call.data);
  const nextHash = await mined(await send(memberA, next.call));
  await stack.settle();
  const beforeOld = payments().get(fresh.quoteId);
  const beforeNew = payments().get(next.quoteId);
  assertUnresolved(await resume(fresh.quoteId, nextHash), "enrollment_changed");
  assert.deepEqual(payments().get(fresh.quoteId), beforeOld);
  assert.deepEqual(payments().get(next.quoteId), beforeNew);
  assert.equal((await resume(next.quoteId, nextHash)).status, "settled");

  // Change enrollment after the initial scope check while presenting a mined receipt for the first time.
  for (const phase of ["tld_retired", "enrollment_changed"]) {
    const candidate = await renew();
    assert.equal(candidate.call.kind, "renew");
    const before = payments().get(candidate.quoteId);
    const checkpoint = await testClient.snapshot();
    const hash = await mined(await send(memberB, candidate.call));
    await stack.settle();
    const raced = await resume(candidate.quoteId, hash, { entranceLabel: () => {
      retire();
      if (phase === "enrollment_changed") enroll();
      return "club";
    } });
    assertUnresolved(raced, phase);
    assert.deepEqual(await resume(candidate.quoteId, hash), raced);
    assert.deepEqual(payments().get(candidate.quoteId), before);
    if (phase === "tld_retired") enroll();
    await testClient.revert({ id: checkpoint });
  }
  t.diagnostic("Both original receipts remained exclusive across retirement, re-enrollment and a fork rollback.");
});
