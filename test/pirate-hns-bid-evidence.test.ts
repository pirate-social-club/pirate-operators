import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient, encodeFunctionData, getAddress, http, numberToHex, parseAbi, toEventSelector,
  type Abi, type Address, type Hex, type RpcLog,
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sharedHighestBidAuctionV5Abi as abi, sharedHighestBidAuctionV5InitCode } from "../packages/community-names/highest-bid-auction-evidence.ts";
import { sqliteHighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import { highestBidAuctionApi } from "../services/pirate-highest-bid-auction-api.ts";

test("highest-bid recovery requires evidence for this listing and the full bid history", { timeout: 120_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "bid-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, memberA, memberB } = stack.accounts;
  const { testClient, publicClient, paymentToken, registry } = stack;
  const wallet = (account: typeof admin) => createWalletClient({ account, chain: testClient.chain, transport: http(stack.rpcUrl) });
  const mined = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  const auction = getAddress((await mined(await wallet(admin).deployContract({
    abi, bytecode: sharedHighestBidAuctionV5InitCode, args: [registry],
  }))).contractAddress!);
  const write = async (account: typeof admin, address: Address, contract: Abi, functionName: string, args: unknown[]) =>
    mined(await wallet(account).writeContract({ address, abi: contract, functionName, args }));
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const { namespaceId } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "bids", scopeTag: "bids", salesEnabled: true, royaltyBps: 500,
    premiumLabels: [{ label: "anchor", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n }],
  });
  const claimsDbPath = join(dir, "claims.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  try {
    db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
    db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, 31337, ?, ?, 0)")
      .run(communityId, registry.toLowerCase(), stack.source.deployment.blockNumber);
    db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES ('fleet', ?, 0, 1, 0, 1, 0)").run(namespaceId);
  } finally { db.close(); }
  await stack.writeReg(0, "setSeller", [namespaceId, auction, true]);
  await stack.writeReg(0, "setReservations", [namespaceId, ["anchor"], [auction]]);
  const token = parseAbi(["function mint(address,uint256)", "function approve(address,uint256)", "function setBlacklisted(address,bool)"]);
  const price = 10_000_000n;
  for (const member of [memberA, memberB]) {
    await write(admin, paymentToken, token, "mint", [member.address, price * 10n]);
    await write(member, paymentToken, token, "approve", [auction, price * 10n]);
  }
  await stack.settle();

  // Simulate conflicting preview headers and provider errors in discovery and receipts.
  const bidTopic = toEventSelector("BidPlaced(uint256,address,uint256,uint64)");
  const creditTopic = toEventSelector("RefundCredited(uint256,address,uint256)");
  const transferTopic = toEventSelector("Transfer(address,address,uint256)");
  const readLot = encodeFunctionData({ abi, functionName: "getLot", args: [2n] });
  let emptyLot: Hex | undefined, unavailablePin: Hex | undefined, creditReads = 0;
  const substitute = numberToHex(BigInt(admin.address), { size: 32 });
  let latest: bigint | undefined, safe: bigint | undefined, fault = "", queries = 0, widest = 0n;
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (rpc.method === "eth_getBlockByNumber" && rpc.params[0] === "safe" && safe !== undefined) rpc.params[0] = numberToHex(safe);
    const latestTag = rpc.method === "eth_getBlockByNumber" && rpc.params[0] === "latest";
    if (latestTag && latest !== undefined) rpc.params[0] = numberToHex(latest);
    // A duplicate winner can conceal an omitted deposit while preserving the count.
    if (fault === "duplicate" && rpc.method === "eth_getLogs" && rpc.params[0].topics[0] === bidTopic) {
      rpc.params[0].topics.length = 2;
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc) });
    const reply = JSON.parse(await upstream.text());
    if (rpc.method === "eth_call" && rpc.params[0].to.toLowerCase() === auction.toLowerCase() && rpc.params[0].data === readLot) {
      emptyLot ??= reply.result;
      if (fault === "cached empty lot") reply.result = emptyLot;
      if (unavailablePin && rpc.params[1].blockHash === unavailablePin) reply.result = "0x";
    }
    if (latestTag && fault === "wrong parent") reply.result.parentHash = numberToHex(1n, { size: 32 });
    if (rpc.method === "eth_getTransactionReceipt" && reply.result) {
      const logs: RpcLog[] = reply.result.logs;
      const first = logs.find((log) => log.topics[0] === bidTopic && BigInt(log.topics[2]!) === BigInt(memberA.address));
      if (first && fault === "misreported in both views") first.topics[2] = substitute;
      if (first && fault === "wrong sender") reply.result.from = admin.address;
      if (first && fault === "wrong deposit") logs.find((log) => log.topics[0] === transferTopic)!.topics[1] = substitute;
      const credit = logs.find((log) => log.topics[0] === creditTopic);
      if (credit && fault === "missing credit") logs.splice(logs.indexOf(credit), 1);
      if (credit && (fault === "wrong credit" || (fault === "changed credit" && ++creditReads === 2))) credit.topics[2] = substitute;
    }
    if (rpc.method === "eth_getLogs") {
      queries++;
      const width = BigInt(rpc.params[0].toBlock) - BigInt(rpc.params[0].fromBlock) + 1n;
      if (width > widest) widest = width;
      const logs: RpcLog[] = reply.result;
      const i = logs.findIndex((log) => log.topics[0] === bidTopic && BigInt(log.topics[2]!) === BigInt(memberA.address));
      if (i >= 0 && fault === "omitted") logs.splice(i, 1);
      if (i >= 0 && fault === "duplicate") {
        const winner = logs.find((log) => log.topics[0] === bidTopic && BigInt(log.topics[2]!) === BigInt(memberB.address));
        if (winner) logs[i] = winner;
      }
      if (i >= 0 && (fault === "wrong bidder" || fault === "misreported in both views")) logs[i].topics[2] = substitute;
    }
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => { proxy.close(); });
  const rpcUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const origin = "https://community.example";
  let store = sqliteHighestBidAuctionStore(join(dir, "intents.sqlite"));
  async function api(path: string, body?: unknown, operator = false, member: typeof admin = memberA) {
    const request = new Request(origin + "/api/pirate-names/" + path, {
      method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body),
    });
    const result = await highestBidAuctionApi(request, {
      claimsDbPath, communityId, store, auctionAddress: auction, allowedOrigin: origin,
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl }, entranceLabel: () => null,
      authenticate: async () => operator ? { subject: "operator", role: "operator", wallet: admin.address, csrfVerified: true }
        : { subject: member === memberA ? "member" : "other", role: "member", wallet: member.address, csrfVerified: true },
    });
    assert.ok(result);
    return JSON.parse(await result.text());
  }

  const start = await stack.currentNow() + 120n, end = start + 30_000n;
  const caps = { maxRenewalPrice: "200000", maxRoyaltyBps: 500 };
  const terms = { ...caps, enrollmentEpoch: 1, label: "anchor", years: 1, startPrice: String(price), startTime: String(start), endTime: String(end) };
  const create = () => api("operator/tlds/fleet/highest-bid-auctions/create", terms, true);
  const resume = "highest-bid-auctions/resume";
  const lot = (id: bigint) => publicClient.readContract({ address: auction, abi, functionName: "getLot", args: [id] }) as Promise<{ lotHash: Hex }>;
  const old = await create();
  assert.equal(old.status, "ready");
  const created = await mined(await wallet(admin).sendTransaction({ to: auction, data: old.call.data }));
  const afterCreation = await testClient.snapshot();
  const cancel = async () => write(admin, auction, abi, "cancelLot", [1n, (await lot(1n)).lotHash]);
  const firstCancel = await cancel();
  const initial = store;
  store = sqliteHighestBidAuctionStore(join(dir, "parent.sqlite"));
  safe = created.blockNumber - 1n;
  latest = firstCancel.blockNumber;
  fault = "wrong parent";
  const bad = await create();
  fault = "";
  const good = await create();
  assert.equal(good.latestBlock.parentHash, created.blockHash);
  assert.equal(good.call.data, old.call.data);
  safe = latest = undefined;
  await testClient.revert({ id: afterCreation });
  await testClient.increaseTime({ seconds: 12 });
  const cancelled = await cancel();
  await testClient.mine({ blocks: 5 });
  assert.notEqual(cancelled.blockHash, firstCancel.blockHash);
  assert.equal((await mined(created.transactionHash)).blockHash, created.blockHash);
  await t.test("a false latest parent across a two-block gap cannot prove a cancelled creation is new", async () => {
    if (bad.intentId) {
      const result = await api(resume, { intentId: bad.intentId, transactionHash: created.transactionHash }, true);
      assert.notEqual(result.status, "settled", JSON.stringify(result));
    }
    assert.equal(bad.status, "waiting");
    assert.equal(bad.call, undefined);
    assert.equal(bad.intentId, undefined);
  });
  await t.test("a contradictory stored parent cannot establish replacement of the receipt block", async () => {
    const row = store.get(good.intentId)!;
    store = sqliteHighestBidAuctionStore(join(dir, "stored-parent.sqlite"));
    store.create({ ...row, pin: { ...row.pin, parentHash: numberToHex(1n, { size: 32 }) } });
    const result = await api(resume, { intentId: row.intentId, transactionHash: created.transactionHash }, true);
    assert.notEqual(result.status, "settled", JSON.stringify(result));
    assert.equal(result.call, undefined);
    assert.equal(store.hasTxClaim(31337, created.transactionHash), false);
  });
  store = initial;
  const snapshot = await testClient.snapshot();
  await stack.settle();
  safe = cancelled.blockNumber;
  for (const issue of ["latest below safe", "wrong parent"]) {
    await t.test(issue + " cannot authorize a new creation", async () => {
      latest = issue === "latest below safe" ? created.blockNumber - 1n : cancelled.blockNumber + 1n;
      fault = issue;
      const result = await create();
      assert.equal(result.status, "waiting", result.status);
      assert.equal(result.call, undefined);
      assert.equal(result.intentId, undefined);
    });
  }
  latest = undefined;
  fault = "";
  const fresh = await create();
  assert.equal(fresh.call.data, old.call.data);
  assert.equal(fresh.checkedBlock.hash, cancelled.blockHash);
  safe = created.blockNumber - 1n;
  const gap = await create();
  assert.equal(gap.call.data, old.call.data);
  assert.equal(gap.latestBlock.hash, fresh.latestBlock.hash);
  safe = undefined;
  await testClient.revert({ id: snapshot });
  await testClient.increaseTime({ seconds: 12 });
  await testClient.mine({ blocks: 5 });
  assert.equal((await mined(created.transactionHash)).blockHash, created.blockHash);
  assert.notEqual((await publicClient.getBlock({ blockNumber: BigInt(fresh.latestBlock.number) })).hash, fresh.latestBlock.hash);

  await t.test("replacing only descendants of a cancelled creation cannot settle identical terms", async () => {
    const result = await api(resume, { intentId: fresh.intentId, transactionHash: created.transactionHash }, true);
    assert.equal(result.error, "transaction_mismatch", JSON.stringify(result));
    assert.equal(store.hasTxClaim(31337, created.transactionHash), false);
  });
  await t.test("an ambiguous receipt between the two preview blocks stays unassigned", async () => {
    assert.notEqual(gap.intentId, fresh.intentId);
    const result = await api(resume, { intentId: gap.intentId, transactionHash: created.transactionHash }, true);
    assert.equal(result.status, "waiting");
    assert.equal(result.call, undefined);
    assert.equal(store.hasTxClaim(31337, created.transactionHash), false);
  });
  await t.test("an already stored inverted preview cannot claim the surviving receipt", async () => {
    const original = store;
    try {
      store = sqliteHighestBidAuctionStore(join(dir, "inverted.sqlite"));
      const before = await publicClient.getBlock({ blockNumber: created.blockNumber - 1n });
      const inverted = store.create({ ...original.get(fresh.intentId)!, pin: { number: before.number, hash: before.hash } });
      const result = await api(resume, { intentId: inverted.intentId, transactionHash: created.transactionHash }, true);
      assert.equal(result.status, "waiting", result.status);
      assert.equal(result.call, undefined);
      assert.equal(store.hasTxClaim(31337, created.transactionHash), false);
    } finally { store = original; }
  });
  const newLot = await mined(await wallet(admin).sendTransaction({ to: auction, data: fresh.call.data }));
  await testClient.setNextBlockTimestamp({ timestamp: start + 1n });
  await stack.settle();
  await t.test("the actual relisting can settle", async () => {
    const result = await api(resume, { intentId: fresh.intentId, transactionHash: newLot.transactionHash }, true);
    assert.equal(result.executedTerms.lotId, "2");
  });

  const expectedLotHash = (await lot(2n)).lotHash, deadline = start + 600n;
  const beforeBids = await testClient.snapshot();
  const bid = await api("member/highest-bid-auctions/2/bid", { ...caps, enrollmentEpoch: 1, expectedLotHash, amount: String(price), deadline: String(deadline) });
  assert.equal(bid.step, "bid", JSON.stringify(bid));
  const originalStore = store;
  const saved = store.get(bid.intentId)!;
  const larger = await api("member/highest-bid-auctions/2/bid", {
    ...caps, enrollmentEpoch: 1, expectedLotHash, amount: String(price * 3n), deadline: String(deadline),
  });
  assert.equal(larger.step, "bid");
  const deposit = await mined(await wallet(memberA).sendTransaction({ to: auction, data: bid.call.data }));
  await write(admin, paymentToken, token, "setBlacklisted", [memberA.address, true]);
  await stack.settle();
  const winning = await api("member/highest-bid-auctions/2/bid", {
    ...caps, enrollmentEpoch: 1, expectedLotHash, amount: String(price * 2n), deadline: String(deadline),
  }, false, memberB);
  assert.equal(winning.step, "bid", JSON.stringify(winning));
  const winner = await mined(await wallet(memberB).sendTransaction({ to: auction, data: winning.call.data }));
  await write(admin, paymentToken, token, "setBlacklisted", [memberA.address, false]);
  await stack.settle();
  await t.test("an incomplete nonempty history cannot authorize a fresh send while bidding is open", async () => {
    fault = "omitted";
    const result = await api(resume, { intentId: larger.intentId });
    assert.equal(result.status, "waiting");
    assert.equal(result.call, undefined);
    assert.equal(result.paidNothing, undefined);
  });
  await testClient.setNextBlockTimestamp({ timestamp: end + 1n });
  await stack.settle();
  await t.test("a second receipt answer cannot change the credited bidder during a hashless claim", async () => {
    fault = "changed credit";
    const result = await api(resume, { intentId: winning.intentId }, false, memberB);
    assert.equal(result.status, "settled", JSON.stringify(result));
    assert.equal(result.executedTerms.refundedBidder, memberA.address);
    assert.equal(result.executedTerms.refundedAmount, String(price));
    assert.equal(result.executedTerms.refundMode, "credited");
    assert.equal(store.hasTxClaim(31337, winner.transactionHash), true);
    assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));
  });
  for (const replay of [true, false]) await t.test("omitted credit blocks " + (replay ? "replay after reopening" : "the first supplied hash"), async () => {
    const file = join(dir, replay ? "intents.sqlite" : "missing-credit.sqlite");
    store = sqliteHighestBidAuctionStore(file);
    if (!replay) store.create(originalStore.get(winning.intentId)!);
    assert.equal(store.hasTxClaim(31337, winner.transactionHash), replay);
    fault = "missing credit";
    const result = await api(resume, { intentId: winning.intentId, transactionHash: replay ? undefined : winner.transactionHash }, false, memberB);
    assert.equal(result.status, "waiting", JSON.stringify(result));
    assert.equal(result.call, undefined);
    assert.equal(result.executedTerms, undefined);
    assert.equal(store.hasTxClaim(31337, winner.transactionHash), replay);
    assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));
    fault = "";
    store = sqliteHighestBidAuctionStore(file);
    const recovered = await api(resume, { intentId: winning.intentId }, false, memberB);
    assert.equal(recovered.status, "settled", JSON.stringify(recovered));
    assert.equal(recovered.executedTerms.refundMode, "credited");
    assert.equal(recovered.executedTerms.refundedBidder, memberA.address);
    assert.equal(recovered.executedTerms.refundedAmount, String(price));
  });
  await t.test("a supplied winning hash cannot attribute a credit to a different wallet", async () => {
    const row = originalStore.get(winning.intentId)!;
    store = sqliteHighestBidAuctionStore(join(dir, "supplied.sqlite"));
    store.create(row);
    fault = "wrong credit";
    const result = await api(resume, { intentId: winning.intentId, transactionHash: winner.transactionHash }, false, memberB);
    assert.notEqual(result.status, "settled", JSON.stringify(result));
    assert.equal(result.call, undefined);
    assert.equal(store.hasTxClaim(31337, winner.transactionHash), false);
    assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));
  });
  assert.ok(emptyLot);
  for (const issue of ["cached empty lot", "omitted", "duplicate", "wrong bidder", "misreported in both views", "wrong sender", "wrong deposit", "wrong credit"]) {
    await t.test(issue + " bid evidence cannot disprove a deposit after closing", async () => {
      store = sqliteHighestBidAuctionStore(join(dir, issue + ".sqlite"));
      store.create(saved);
      fault = issue;
      queries = 0;
      const result = await api(resume, { intentId: bid.intentId });
      assert.ok(queries <= 2 && widest <= 10_000n);
      assert.equal(result.paidNothing, undefined, JSON.stringify(result));
      assert.equal(result.status, "waiting");
      assert.equal(result.call, undefined);
      assert.equal(store.hasTxClaim(31337, deposit.transactionHash), false);
      assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));
    });
  }
  store = originalStore;
  fault = "";
  const recovered = await api(resume, { intentId: bid.intentId });
  assert.equal(recovered.status, "settled");
  assert.equal(recovered.confirmedSteps[0].txHash, deposit.transactionHash);
  assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));

  await testClient.revert({ id: beforeBids });
  // The token can block both transfer directions. Order the blocklist change
  // between the two approved deposits so the repayment becomes a credit.
  const empty = await testClient.snapshot();
  const sameBlock = await api("member/highest-bid-auctions/2/bid", {
    ...caps, enrollmentEpoch: 1, expectedLotHash, amount: String(price * 2n), deadline: String(deadline),
  }, false, memberB);
  assert.equal(sameBlock.step, "bid", JSON.stringify(sameBlock));
  const submit = (account: typeof admin, to: Address, data: Hex, priority: bigint) => wallet(account).sendTransaction({
    to, data, gas: 1_500_000n, maxPriorityFeePerGas: priority * 1_000_000_000n, maxFeePerGas: 20_000_000_000n,
  });
  await testClient.setAutomine(false);
  const firstHash = await submit(memberA, auction, bid.call.data, 3n);
  const blockedHash = await submit(admin, paymentToken, encodeFunctionData({
    abi: token, functionName: "setBlacklisted", args: [memberA.address, true],
  }), 2n);
  const secondHash = await submit(memberB, auction, sameBlock.call.data, 1n);
  await testClient.mine({ blocks: 1 });
  await testClient.setAutomine(true);
  const [firstInBlock, blocked, lastInBlock] = await Promise.all([mined(firstHash), mined(blockedHash), mined(secondHash)]);
  assert.equal(firstInBlock.blockHash, lastInBlock.blockHash);
  assert.equal(blocked.blockHash, firstInBlock.blockHash);
  assert.ok(firstInBlock.transactionIndex < blocked.transactionIndex && blocked.transactionIndex < lastInBlock.transactionIndex);
  assert.ok(lastInBlock.logs.some((log) => log.topics[0] === creditTopic));
  await stack.settle();
  for (const supplied of [false, true]) await t.test("same-block credit stays settled after " + (supplied ? "a supplied hash" : "discovery") + " and reopen", async () => {
    const file = join(dir, supplied ? "same-supplied.sqlite" : "same-discovery.sqlite");
    store = sqliteHighestBidAuctionStore(file);
    store.create(originalStore.get(sameBlock.intentId)!);
    const first = await api(resume, { intentId: sameBlock.intentId, transactionHash: supplied ? secondHash : undefined }, false, memberB);
    assert.equal(first.status, "settled", JSON.stringify(first));
    assert.equal(first.executedTerms.refundMode, "credited");
    assert.equal(first.executedTerms.refundedBidder, memberA.address);
    assert.equal(first.executedTerms.refundedAmount, String(price));
    store = sqliteHighestBidAuctionStore(file);
    const replay = await api(resume, { intentId: sameBlock.intentId }, false, memberB);
    assert.equal(replay.status, "settled", JSON.stringify(replay));
    assert.deepEqual(replay.executedTerms, first.executedTerms);
    assert.deepEqual(store.listClaims(sameBlock.intentId), [secondHash]);
    assert.equal((await api("highest-bid-auctions")).pendingRefund, String(price));
  });
  await t.test("omitting an earlier same-block bid cannot certify a supplied winner", async () => {
    store = sqliteHighestBidAuctionStore(join(dir, "same-missing.sqlite"));
    store.create(originalStore.get(sameBlock.intentId)!);
    fault = "omitted";
    const result = await api(resume, { intentId: sameBlock.intentId, transactionHash: secondHash }, false, memberB);
    assert.equal(result.status, "waiting");
    assert.equal(result.call, undefined);
    assert.equal(store.hasTxClaim(31337, secondHash), false);
  });
  fault = "";
  store = originalStore;
  await testClient.revert({ id: empty });
  for (const count of [0, 1]) await t.test("a confirmed approval advances on an older listing with " + count + " prior bids", async (sub) => {
    if (count) await write(memberB, auction, abi, "bid", [
      2n, expectedLotHash, memberB.address, price, 200_000n, 500, await stack.currentNow() + 600n,
    ]);
    await write(memberA, paymentToken, token, "approve", [auction, 0n]);
    await testClient.mine({ blocks: 10_010, interval: 1 });
    const preview = await api("member/highest-bid-auctions/2/bid", {
      ...caps, enrollmentEpoch: 1, expectedLotHash, amount: String(price * BigInt(count + 1)), deadline: String(await stack.currentNow() + 600n),
    });
    assert.equal(preview.step, "approveAllowance", JSON.stringify(preview));
    const approval = await mined(await wallet(memberA).sendTransaction({ to: paymentToken, data: preview.call.data }));
    await stack.settle();
    queries = 0;
    const result = await api(resume, { intentId: preview.intentId, transactionHash: approval.transactionHash });
    assert.ok(queries <= 2 && widest <= 10_000n);
    assert.equal(result.step, "bid", JSON.stringify(result));
    assert.equal(result.call.to, auction);
    assert.equal(result.paidNothing, undefined);
    if (count === 0) await sub.test("a pre-upgrade approval uses its surviving original pin after reopen", async () => {
      const { scope, pin, payload, createdAtMs } = originalStore.get(preview.intentId)!;
      assert.equal(payload.kind, "bid");
      // Recreate the pre-observation row with the actual preview block and old ID format.
      const { observed, ...legacy } = payload;
      const identity = JSON.stringify([scope, legacy, pin.number, pin.hash], (_, v) => typeof v === "bigint" ? String(v) : v);
      const intentId: Hex = `0x${createHash("sha256").update(identity).digest("hex")}`;
      const file = join(dir, "legacy.sqlite");
      sqliteHighestBidAuctionStore(file).create({ scope, pin, payload: legacy, createdAtMs, intentId });
      try {
        store = sqliteHighestBidAuctionStore(file);
        unavailablePin = pin.hash;
        const missing = await api(resume, { intentId, transactionHash: approval.transactionHash });
        assert.equal(missing.status, "waiting");
        assert.equal(missing.call, undefined);
        assert.equal(missing.paidNothing, undefined);
        unavailablePin = undefined;
        for (const transactionHash of [approval.transactionHash, undefined]) {
          queries = 0;
          store = sqliteHighestBidAuctionStore(file);
          const resumed = await api(resume, { intentId, transactionHash });
          assert.equal(resumed.step, "bid", JSON.stringify(resumed));
          assert.deepEqual(resumed.call, result.call);
          assert.ok(queries <= 2 && widest <= 10_000n);
        }
      } finally { unavailablePin = undefined; store = originalStore; }
    });
  });
});
