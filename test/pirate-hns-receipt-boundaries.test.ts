import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWalletClient, getAddress, http, parseAbi, toHex, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  ERC20_MIN_ABI, encodeCancelLotCall, sharedFallingAuctionV5Abi, sharedFallingAuctionV5InitCode, verifyCanonicalAuctionTx,
} from "../packages/community-names/falling-auction-evidence.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { PinnedV4Reader } from "../packages/community-names/v4-source.ts";
import { fallingAuctionApi } from "../services/pirate-falling-auction-api.ts";
import { memberPaymentApi } from "../services/pirate-member-payment-api.ts";

test("Anvil rejects old approvals, resets and cancelled lot creations at both heads and between them", { timeout: 120_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "receipt-boundaries-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, memberA, memberB } = stack.accounts;
  const { publicClient, testClient, registry, paymentToken } = stack;
  const wallet = (account: typeof admin) => createWalletClient({
    account, transport: http(stack.rpcUrl), chain: testClient.chain,
  });
  const mined = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 10_000 });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  const communityId: Hex = `0x${"cd".repeat(32)}`;
  const { namespaceId } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "receipt", scopeTag: "receipt", salesEnabled: true,
    premiumLabels: [
      { label: "harbor", price: 10_000_000n, renewalPrice: 100_000n },
      { label: "anchor", price: 10_000_000n, renewalPrice: 100_000n },
      { label: "cargo", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
    ],
  });
  const claimsDbPath = join(dir, "claims.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  try {
    db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
    db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
      .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
    db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES ('fleet', ?, 0, 1, 0, 1, 0)").run(namespaceId);
  } finally { db.close(); }

  const auctionAddress = getAddress((await mined(await wallet(admin).deployContract({
    abi: sharedFallingAuctionV5Abi, bytecode: sharedFallingAuctionV5InitCode, args: [registry],
  }))).contractAddress!);
  await stack.writeReg(0, "setSeller", [namespaceId, auctionAddress, true]);
  await stack.writeReg(0, "setReservations", [namespaceId, ["cargo"], [auctionAddress]]);
  await stack.writeReg(0, "gift", [namespaceId, "anchor", memberB.address]);
  for (const account of [memberA, memberB]) {
    await mined(await wallet(admin).writeContract({
      address: paymentToken, abi: parseAbi(["function mint(address,uint256)"]), functionName: "mint", args: [account.address, 50_000_000n],
    }));
  }
  const allowance = (account: typeof admin, amount: bigint, nonce?: number) => wallet(account).writeContract({
    address: paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [registry, amount], nonce, gas: 100_000n,
  });
  await mined(await allowance(memberB, 1n));
  await stack.settle();

  // Delay the safe tag or withhold a header. All other RPCs go to Anvil.
  let safe: bigint | undefined;
  let missingBlock: bigint | undefined;
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (rpc.method === "eth_getBlockByNumber" && rpc.params[0] === "safe" && safe !== undefined) rpc.params[0] = toHex(safe);
    if (missingBlock !== undefined && rpc.method === "eth_getBlockByNumber" && rpc.params[0] === toHex(missingBlock)) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: null }));
      return;
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc) });
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => { proxy.close(); });
  const rpcUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const origin = "https://community.example";
  const now = await stack.currentNow();
  const terms = {
    enrollmentEpoch: 1, label: "cargo", years: 1, startPrice: "10000000", floorPrice: "2000000",
    startTime: String(now), endTime: String(now + 1000n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  };
  function stores(id: string) {
    const payments = sqliteMemberPaymentStore(join(dir, id + "-payments.sqlite"));
    const auctions = sqliteFallingAuctionStore(join(dir, id + "-auctions.sqlite"));
    async function post(path: string, body: unknown) {
      const request = new Request(origin + "/api/pirate-names/" + path, {
        method: "POST", headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
        body: JSON.stringify(body),
      });
      const options = { claimsDbPath, communityId, sourceOptions: { ...await stack.sourceOptions(), rpcUrl }, entranceLabel: () => "club" };
      const result = path.startsWith("member/") ? await memberPaymentApi(request, {
        ...options, store: payments, expectedOrigin: origin,
        authenticate: async () => ({ status: "authenticated", subject: "member", linkedWallets: [memberA.address, memberB.address], csrfVerified: true }),
      }) : await fallingAuctionApi(request, {
        ...options, store: auctions, allowedOrigin: origin, auctionAddress,
        authenticate: async () => ({ subject: "operator", role: "operator", wallet: admin.address, csrfVerified: true }),
      });
      assert.ok(result);
      return { status: result.status, body: JSON.parse(await result.text()) };
    }
    return {
      payments, auctions,
      buy: () => post("member/payments/quote", { action: "buy", tld: "fleet", label: "harbor", years: 1, signerWallet: memberA.address, choice: { mode: "select_after_confirm", selectionRevision: 1 } }),
      renew: () => post("member/payments/quote", { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberB.address }),
      create: () => post("operator/tlds/fleet/auctions/create", terms),
      payment: (quoteId: Hex, transactionHash: Hex) => post("member/payments/resume", { quoteId, transactionHash }),
      auction: (intentId: Hex, transactionHash: Hex) => post("auctions/resume", { intentId, transactionHash }),
    };
  }
  const send = (account: typeof admin, call: { to: Address; data: Hex }, nonce?: number) =>
    wallet(account).sendTransaction({ to: call.to, data: call.data, gas: 1_500_000n, nonce });

  // Learn the lot commitment on a disposable fork, then mine creation and cancellation
  // together. Both allowance pairs also restore their original state in that block.
  const snapshot = await testClient.snapshot();
  await testClient.mine({ blocks: 1 });
  const initial = stores("initial");
  const create = (await initial.create()).body;
  const buy = (await initial.buy()).body;
  const renew = (await initial.renew()).body;
  assert.equal(create.step, "createLot");
  assert.equal(buy.call.kind, "approve");
  assert.equal(renew.call.kind, "reset");
  // Also keep an intent that saw this same empty block as the parent of latest.
  const empty = await publicClient.getBlock();
  await testClient.mine({ blocks: 1 });
  safe = empty.number;
  const replacedSafe = stores("replaced-safe");
  const safeLot = (await replacedSafe.create()).body;
  const safeBuy = (await replacedSafe.buy()).body;
  assert.equal(safeLot.checkedBlock.hash, empty.hash);
  safe = empty.number - 1n;
  const replaced = stores("replaced");
  const replacedLot = (await replaced.create()).body;
  const replacedBuy = (await replaced.buy()).body;
  assert.equal(BigInt(replacedLot.latestBlock.number), empty.number + 1n);
  assert.equal(BigInt(replacedLot.checkedBlock.number), empty.number - 1n);
  safe = undefined;
  await mined(await send(admin, create.call));
  const lotHash = await publicClient.readContract({ address: auctionAddress, abi: sharedFallingAuctionV5Abi, functionName: "lotHash", args: [1n] }) as Hex;
  await testClient.revert({ id: snapshot });
  const cancel = encodeCancelLotCall(auctionAddress, 31337, admin.address, 1n, lotHash);
  const pair = async (account: typeof admin, first: { to: Address; data: Hex }, second: (nonce: number) => Promise<Hex>) => {
    const nonce = await publicClient.getTransactionCount({ address: account.address });
    return [await send(account, first, nonce), await second(nonce + 1)] as const;
  };
  await testClient.setAutomine(false);
  const [created, cancelled] = await pair(admin, create.call, (n) => send(admin, cancel, n));
  const [approved, cleared] = await pair(memberA, buy.call, (n) => allowance(memberA, 0n, n));
  const [reset, restored] = await pair(memberB, renew.call, (n) => allowance(memberB, 1n, n));
  await testClient.mine({ blocks: 1 });
  await testClient.setAutomine(true);
  const block = (await mined(created)).blockNumber;
  for (const hash of [cancelled, approved, cleared, reset, restored]) assert.equal((await mined(hash)).blockNumber, block);

  // These original intents saw an empty block that the batch replaced at the same height.
  assert.equal(BigInt(create.latestBlock.number), block);
  assert.notEqual(create.latestBlock.hash, (await mined(created)).blockHash);
  const afterBatch = await testClient.snapshot();
  const results = [];
  for (const position of ["latest", "between", "safe"]) {
    if (position !== "latest") await testClient.mine({ blocks: 1 });
    safe = position === "safe" ? block : block - 1n;
    const api = stores(position);
    const b = (await api.buy()).body;
    const r = (await api.renew()).body;
    const c = (await api.create()).body;
    for (const preview of [b, r, c]) {
      assert.equal(preview.status, "ready", JSON.stringify(preview));
      assert.equal(BigInt(preview.checkedBlock.number), safe);
      assert.equal(BigInt(preview.latestBlock.number), (await publicClient.getBlock()).number);
    }
    assert.equal(b.call.data, buy.call.data);
    assert.equal(r.call.data, renew.call.data);
    assert.equal(c.call.data, create.call.data);
    results.push({ position, api, b, r, c });
  }
  // At this distance neither pin nor the latest parent identifies the receipt block.
  safe = block - 1n;
  const gap = stores("gap");
  const gapLot = (await gap.create()).body;
  const gapBuy = (await gap.buy()).body;
  assert.equal(BigInt(gapLot.latestBlock.number), block + 2n);
  assert.equal(BigInt(gapLot.checkedBlock.number), block - 1n);
  safe = undefined;
  await stack.settle();
  assert.equal((await initial.auction(create.intentId, created)).body.status, "settled");
  assert.equal((await initial.payment(buy.quoteId, approved)).body.status, "ready");
  const stale = results.slice(1);
  const rejectOldReceipts = async (phase: string, candidates: typeof stale) => {
    const outcomes = [];
    for (const { position, api, b, r, c } of candidates) {
      assert.equal(api.auctions.hasTxClaim(31337, created), false);
      for (const response of [await api.payment(b.quoteId, approved), await api.payment(r.quoteId, reset), await api.auction(c.intentId, created)]) {
        outcomes.push([position, response.status, response.body.error, response.body.call?.kind, response.body.executedTerms?.lotId]);
      }
    }
    t.diagnostic(JSON.stringify({ receiptBlock: String(block), phase, outcomes }));
    for (const [position, status, error, nextCall, lotId] of outcomes) {
      assert.equal(status, 409, String(position));
      assert.equal(error, "transaction_mismatch");
      assert.equal(nextCall, undefined);
      assert.equal(lotId, undefined);
    }
    for (const { api } of candidates) assert.equal(api.auctions.hasTxClaim(31337, created), false);
  };
  await rejectOldReceipts("original", results);

  // An unavailable creation head must keep the decision open until it can be checked.
  const { api: between, b: quote, c: lot } = results[1]!;
  assert.notEqual(lot.intentId, results[0]!.c.intentId, "advancing latest alone creates a distinct intent");
  missingBlock = block + 1n;
  for (const waiting of [await between.payment(quote.quoteId, approved), await between.auction(lot.intentId, created)]) {
    assert.equal(waiting.body.status, "waiting");
    assert.equal(waiting.body.call, undefined);
  }
  missingBlock = undefined;
  assert.equal((await between.payment(quote.quoteId, approved)).status, 409);
  assert.equal((await between.auction(lot.intentId, created)).status, 409);
  assert.equal(between.auctions.hasTxClaim(31337, created), false);

  // Replace only descendants of the batch. Its transactions are still old, even
  // though the latest headers at quote creation are no longer canonical.
  await testClient.revert({ id: afterBatch });
  await testClient.increaseTime({ seconds: 12 });
  await testClient.mine({ blocks: 2 });
  await stack.settle();
  const unchanged = (await publicClient.getBlock({ blockNumber: block })).hash;
  assert.equal(unchanged, (await mined(created)).blockHash);
  assert.equal(unchanged, results[2]!.c.checkedBlock.hash);
  assert.notEqual(unchanged, empty.hash);
  for (const { c } of stale) {
    const current = await publicClient.getBlock({ blockNumber: BigInt(c.latestBlock.number) });
    assert.notEqual(current.hash, c.latestBlock.hash);
  }
  await rejectOldReceipts("replaced latest", stale);
  for (const response of [await gap.payment(gapBuy.quoteId, approved), await gap.auction(gapLot.intentId, created)]) {
    assert.equal(response.body.status, "waiting");
    assert.equal(response.body.call, undefined);
  }
  assert.equal(gap.auctions.hasTxClaim(31337, created), false);

  // On the original fork the saved parent really was replaced by the batch.
  assert.equal((await replacedSafe.auction(safeLot.intentId, created)).body.status, "settled");
  assert.equal((await replacedSafe.payment(safeBuy.quoteId, approved)).body.status, "ready");
  assert.equal((await replaced.auction(replacedLot.intentId, created)).body.status, "settled");
  assert.equal((await replaced.payment(replacedBuy.quoteId, approved)).body.status, "ready");
  const { api, b, r, c } = results[2]!;

  // A later receipt for each single eligible intent in this store still works.
  const newLot = await send(admin, c.call);
  const newApproval = await send(memberA, b.call);
  const newReset = await send(memberB, r.call);
  await stack.settle();
  // Combining two histories would make this receipt ambiguous. Per-intent checks
  // alone can admit both candidates. Neither read may claim the transaction.
  const reader = await PinnedV4Reader.open(stack.rpcUrl, "safe", 31337n);
  for (const candidate of results.slice(0, 2)) {
    const intent = candidate.api.auctions.get(candidate.c.intentId)!;
    const evidence = await verifyCanonicalAuctionTx(reader, {
      hash: newLot, intent, candidates: [{ step: "createLot", call: candidate.c.call }],
    });
    assert.equal(evidence.status, "confirmed");
    assert.equal(candidate.api.auctions.hasTxClaim(31337, newLot), false);
  }
  await reader.verifyCanonical();
  const settledLot = (await api.auction(c.intentId, newLot)).body;
  assert.equal(settledLot.status, "settled");
  assert.equal(settledLot.executedTerms.lotId, "2");
  assert.deepEqual(api.auctions.listClaims(c.intentId), [newLot]);
  const register = (await api.payment(b.quoteId, newApproval)).body.call;
  const approveRenew = (await api.payment(r.quoteId, newReset)).body.call;
  assert.equal(register.kind, "register");
  assert.equal(approveRenew.kind, "approve");
  const registration = await send(memberA, register);
  const renewalApproval = await send(memberB, approveRenew);
  await stack.settle();
  const registered = (await api.payment(b.quoteId, registration)).body;
  assert.equal(registered.status, "settled");
  assert.equal(registered.generation, "1");
  assert.equal(registered.executedTokenId, b.tokenId);
  const renewal = (await api.payment(r.quoteId, renewalApproval)).body.call;
  assert.equal(renewal.kind, "renew");
  const renewedHash = await send(memberB, renewal);
  await stack.settle();
  const renewed = (await api.payment(r.quoteId, renewedHash)).body;
  assert.equal(renewed.status, "settled");
  assert.equal(BigInt(renewed.executedExpiry), BigInt(r.expectedExpiry) + 365n * 86_400n);
});
