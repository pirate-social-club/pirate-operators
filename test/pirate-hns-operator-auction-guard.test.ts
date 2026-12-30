// A partial listing, a newer bid or a new lot between signatures must never
// expose an unsafe call. Receipts and repairs must survive an auction outage.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWalletClient, decodeFunctionData, decodeFunctionResult, encodeFunctionData,
  encodeFunctionResult, getAddress, http, numberToHex,
  parseAbi, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sharedFallingAuctionV5Abi as fallingAbi, sharedFallingAuctionV5InitCode } from "../packages/community-names/falling-auction-evidence.ts";
import { sharedHighestBidAuctionV5Abi as highestAbi, sharedHighestBidAuctionV5InitCode } from "../packages/community-names/highest-bid-auction-evidence.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { sqliteWritePlans } from "../packages/community-names/operator-write-store.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { operatorWriteApi, type OperatorWriteOptions } from "../services/pirate-operator-write-api.ts";

test("Settings protects both auction contracts across signatures", { timeout: 120_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const { publicClient, testClient, registry, accounts: { admin, memberA } } = stack;
  const wallet = (account: typeof admin) => createWalletClient({ chain: testClient.chain, transport: http(stack.rpcUrl), account });
  async function mined(hash: Hex) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt;
  }
  async function deploy(abi: Abi, bytecode: Hex) {
    const receipt = await mined(await wallet(admin).deployContract({ abi, bytecode, args: [registry] }));
    return getAddress(receipt.contractAddress!);
  }
  const falling = await deploy(fallingAbi, sharedFallingAuctionV5InitCode);
  const highestBid = await deploy(highestAbi, sharedHighestBidAuctionV5InitCode);
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const tld = "fleet";
  const labels = ["dock", "port", "sail"];
  const { namespaceId: ns } = await stack.admitTld({
    tld, communityId, authTag: tld, scopeTag: "fixture", salesEnabled: true, royaltyBps: 200,
    authorityLifetimeSeconds: 30n * 86_400n,
    premiumLabels: labels.map(label => ({ label, price: stack.NOT_FOR_SALE, renewalPrice: 100n })),
  });
  for (const seller of [falling, highestBid]) await stack.writeReg(0, "setSeller", [ns, seller, true]);
  await stack.writeReg(0, "setReservations", [ns, labels, [falling, falling, highestBid]]);
  const dir = mkdtempSync(join(tmpdir(), "auction-guard-"));
  const paths = { claimsDbPath: join(dir, "claims.sqlite"), policyDbPath: join(dir, "policy.sqlite"), communityId };
  const plans = () => sqliteWritePlans(join(dir, "writes.sqlite"));
  const db = new DatabaseSync(paths.claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare(`INSERT INTO pirate_v4_tlds
    (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
    VALUES (?, ?, 0, 1, 0, 1, 0)`).run(tld, ns);

  // Relay only reads. Substitute real returned rows without changing the counter or slot mapping.
  const getLot = (id: bigint) => encodeFunctionData({ abi: fallingAbi, functionName: "getLot", args: [id] });
  let substitute: { address: Address; rows: Map<Hex, Hex>; pin?: Hex } | undefined;
  let changeClosedStatusAt: Hex | undefined;
  let fault: "gap" | "limit" | undefined;
  let lag: Hex | undefined;
  const second = getLot(2n);
  const counter = encodeFunctionData({ abi: fallingAbi, functionName: "nextLotId" });
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    const { method, params } = rpc;
    assert.match(method, /^eth_(chainId|get[A-Za-z]+|call)$/);
    if (lag && method === "eth_getBlockByNumber" && params[0] === "safe") params[0] = lag;
    if (substitute && method === "eth_call" && getAddress(params[0].to) === substitute.address &&
        (!substitute.pin || params[1].blockHash === substitute.pin)) {
      params[0].data = substitute.rows.get(params[0].data) ?? params[0].data;
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc) });
    const reply = JSON.parse(await upstream.text());
    if (method === "eth_call" && getAddress(params[0].to) === falling) {
      if (changeClosedStatusAt && params[1].blockHash === changeClosedStatusAt && params[0].data === getLot(4n)) {
        const lot = decodeFunctionResult({ abi: fallingAbi, functionName: "getLot", data: reply.result }) as object;
        reply.result = encodeFunctionResult({ abi: fallingAbi, functionName: "getLot", result: { ...lot, status: 2 } });
      }
      if (fault === "gap" && params[0].data === second) reply.result = "0x";
      if (fault === "limit" && params[0].data === counter) reply.result = numberToHex(10_000n, { size: 32 });
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  const endpoint = new URL(stack.rpcUrl);
  await new Promise<void>(resolve => relay.listen(0, endpoint.hostname, resolve));
  t.after(() => { relay.close(); });
  const addr = relay.address();
  assert.ok(addr && typeof addr !== "string");
  endpoint.port = String(addr.port);
  async function snapshot() {
    await stack.settle();
    const index = { ...paths, entranceLabel: () => null, sourceOptions: await stack.sourceOptions() };
    let tip = await syncOperatorPolicyIndex(index, tld);
    while (!tip.snapshotReady) tip = await syncOperatorPolicyIndex(index, tld);
    const safe = await publicClient.getBlock({ blockTag: "safe" });
    return { safeBlockHash: safe.hash, safeBlockNumber: String(safe.number), operator: admin.address, enrollmentEpoch: 1 };
  }
  async function post(body: unknown, code = 200, route = "preview") {
    const options = { ...paths, plans: plans(), surface: "manage", entranceLabel: () => null,
      authenticate: async () => "operator" as const, auctions: { falling, highestBid },
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl: endpoint.href, rpcRetry: { maxRetries: 0 } },
    } as const;
    const request = new Request(`https://operator.example/api/pirate-names/operator/tlds/${tld}/write-${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await operatorWriteApi(request, options satisfies OperatorWriteOptions);
    assert.ok(response);
    const result = JSON.parse(await response.text());
    assert.equal(response.status, code, result.error ?? result.status);
    if (result.status !== "ready") assert.ok(!("call" in result));
    return result;
  }
  const preview = async (changes: unknown, code = 200) => post({ review: await snapshot(), changes }, code);
  const revoke = (address: Address) => ({ sellers: [{ address, allowed: false }] });
  const off = { salesEnabled: false };
  const royalty = (royaltyBps: number) => ({ royaltyBps });
  const tiers = (renewal: string) => Array.from({ length: 8 }, () => ({ primary: "not_for_sale", renewal }));
  async function execute(call: { data: Hex }) {
    const { functionName, args } = decodeFunctionData({ abi: sharedRegistryV4Abi, data: call.data });
    const tx = await stack.writeReg(0, functionName, args!);
    await snapshot();
    return tx.transactionHash;
  }
  async function cancel(address: Address, abi: Abi, id: bigint) {
    const { lotHash } = await publicClient.readContract({ address, abi, functionName: "getLot", args: [id] }) as { lotHash: Hex };
    await mined(await wallet(admin).writeContract({ address, abi, functionName: "cancelLot", args: [id, lotHash] }));
  }
  async function expectGap(address: Address, changes: unknown, rows: Map<Hex, Hex>, at?: "safe" | "latest") {
    const review = await snapshot();
    await stack.settle();
    lag = numberToHex(BigInt(review.safeBlockNumber));
    const latest = await publicClient.getBlock();
    assert.notEqual(latest.hash, review.safeBlockHash);
    substitute = { address, rows, pin: at === "safe" ? review.safeBlockHash : at === "latest" ? latest.hash : undefined };
    try {
      const result = await post({ review, changes }, 503);
      assert.equal(result.reason, "auction_coverage_incomplete");
      assert.ok(!("call" in result));
    } finally { substitute = undefined; lag = undefined; }
  }
  const first = await preview({ tiers: tiers("100"), ...royalty(650) });
  assert.equal(first.call.method, "setLengthPrices");
  const transactionHash = await execute(first.call);
  const start = await stack.currentNow();
  const end = start + 3600n;
  for (const [label, cap] of [["dock", 700], ["port", 500]] as const) {
    await mined(await wallet(admin).writeContract({ address: falling, abi: fallingAbi, functionName: "createLot",
      args: [ns, label, 1, 20_000_000n, 10_000_000n, start, end, 200n, cap] }));
  }
  await snapshot();

  await t.test("a delayed second part saves the first receipt but cannot raise the royalty past lot two", async () => {
    const result = await post({ planId: first.planId, transactionHash }, 409, "resume");
    assert.equal(result.error, "auction_royalty_limit");
    assert.equal(result.auction.label, "port");
    assert.equal(result.auction.maxRoyaltyBps, 500);
    assert.equal(plans().get(first.planId)?.confirmed[0]?.hashTx, transactionHash);
  });
  await t.test("paid names, seller, locked price and reservation are protected", async () => {
    assert.equal((await preview(off, 409)).error, "auction_sales_required");
    assert.equal((await preview(revoke(falling), 409)).error, "auction_seller_required");
    assert.equal((await preview({ premiums: [{ label: "port", price: null }] }, 409)).error, "protected_hold");
    assert.equal((await preview({ reservations: [{ label: "port", claimant: null }] }, 409)).error, "protected_hold");
    assert.equal((await preview(royalty(500))).status, "ready");
    assert.equal((await preview(revoke(highestBid))).status, "ready");
    assert.equal((await post({ review: await snapshot(), changes: off, auctions: {} }, 400)).error, "invalid_request");
  });
  await t.test("a missing lot or excessive count cannot look empty", async () => {
    try {
      fault = "gap";
      assert.equal((await preview(royalty(400), 503)).reason, "auction_coverage_incomplete");
      fault = "limit";
      assert.equal((await preview(off, 503)).reason, "auction_read_limit");
    } finally { fault = undefined; }
  });

  await cancel(falling, fallingAbi, 2n);
  await mined(await wallet(admin).writeContract({ address: falling, abi: fallingAbi, functionName: "createLot",
    args: [ns, "port", 1, 20_000_000n, 10_000_000n, start, end, 200n, 500] }));
  await t.test("a cancelled falling lot cannot replace its live relisting at both pins", async () => {
    assert.equal((await preview(royalty(650), 409)).auction.lotId, "3");
    await expectGap(falling, royalty(650), new Map([[getLot(3n), second]]));
  });

  const list = () => wallet(admin).writeContract({ address: highestBid, abi: highestAbi, functionName: "createLot",
    args: [ns, "sail", 1, 10_000_000n, start, end, 200n, 450] });
  await mined(await list());
  await cancel(highestBid, highestAbi, 1n);
  await mined(await list());
  const { lotHash } = await publicClient.readContract({ address: highestBid, abi: highestAbi,
    functionName: "getLot", args: [2n] }) as { lotHash: Hex };
  const token = { address: stack.paymentToken, abi: parseAbi(["function mint(address,uint256)", "function approve(address,uint256) returns (bool)"]) };
  await mined(await wallet(admin).writeContract({ ...token, functionName: "mint", args: [memberA.address, 10_000_000n] }));
  await mined(await wallet(memberA).writeContract({ ...token, functionName: "approve", args: [highestBid, 10_000_000n] }));
  const review = await snapshot();
  await mined(await wallet(memberA).writeContract({ address: highestBid, abi: highestAbi, functionName: "bid",
    args: [2n, lotHash, memberA.address, 10_000_000n, 120n, 300, start + 1800n] }));
  await t.test("a bid only at latest withholds a new call", async () => {
    lag = numberToHex(BigInt(review.safeBlockNumber));
    try {
      const result = await post({ review, changes: royalty(350) });
      assert.equal(result.reason, "auction_heads_unsettled");
    } finally { lag = undefined; }
  });
  await t.test("winner limits apply immediately and allow partial repairs", async () => {
    const result = await preview(royalty(301), 409);
    assert.equal(result.auction.label, "sail");
    assert.equal(result.auction.maxRoyaltyBps, 300);
    assert.equal(result.auction.maxRenewalPrice, "120");
    await stack.writeReg(0, "setRoyaltyBps", [ns, 800]);
    const repair = await preview(royalty(600));
    const hash = await execute(repair.call);
    fault = "gap";
    try {
      assert.equal((await post({ planId: repair.planId, transactionHash: hash }, 200, "resume")).status, "complete");
    } finally { fault = undefined; }
    await stack.writeReg(0, "setRoyaltyBps", [ns, 200]);
  });
  await testClient.setNextBlockTimestamp({ timestamp: end + 1n });
  await t.test("only the winner still needs the seller during settlement", async () => {
    assert.equal((await preview(revoke(falling))).status, "ready");
    assert.equal((await preview(revoke(highestBid), 409)).error, "auction_seller_required");
    assert.equal((await preview(off, 409)).auction.label, "sail");
    assert.equal((await preview(royalty(301), 409)).error, "auction_royalty_limit");
  });
  await t.test("a repeated cancelled lot cannot hide a winner during settlement", async () => {
    assert.equal((await preview(royalty(301), 409)).auction.lotId, "2");
    await expectGap(highestBid, royalty(301), new Map([[second, getLot(1n)]]));
  });
  await stack.writeReg(0, "setReservations", [ns, ["sail"], [zeroAddress]]);
  await t.test("an externally removed hold cannot expose the name or exceed the winning renewal", async () => {
    const price = (renewal: string) => ({ premiums: [{ label: "sail", price: { primary: "not_for_sale", renewal } }] });
    assert.equal((await preview(price("121"), 409)).error, "auction_renewal_limit");
    assert.equal((await preview(price("120"))).status, "ready");
    assert.equal((await preview({ reservations: [{ label: "sail", claimant: admin.address }] }, 409)).error, "auction_hold_required");
    assert.equal((await preview({ reservations: [{ label: "sail", claimant: highestBid }] })).status, "ready");
    assert.equal((await preview({ premiums: [{ label: "sail", price: null }] }, 409)).error, "auction_price_required");
    await stack.writeReg(0, "clearPremiumPrices", [ns, ["sail"]]);
    assert.equal((await preview({ tiers: tiers("121") }, 409)).error, "auction_renewal_limit");
    assert.equal((await preview({ tiers: tiers("120") })).status, "ready");
  });
  await testClient.setNextBlockTimestamp({ timestamp: end + 604_801n });
  await t.test("after expiry ordinary edits resume and existing holds stay protected", async () => {
    for (const edit of [off, revoke(highestBid), royalty(900)]) assert.equal((await preview(edit)).status, "ready");
    assert.equal((await preview({ premiums: [{ label: "port", price: null }] }, 409)).error, "protected_hold");
  });

  // IDs 4 through 9 have identical creation terms in another namespace.
  const { namespaceId: other } = await stack.admitTld({
    tld: "reef", communityId, authTag: "reef", scopeTag: "other", salesEnabled: true,
    premiumLabels: [{ label: "port", price: stack.NOT_FOR_SALE, renewalPrice: 100n }],
  });
  await stack.writeReg(0, "setSeller", [other, falling, true]);
  await stack.writeReg(0, "setReservations", [other, ["port"], [falling]]);
  const relist = await stack.currentNow();
  for (let id = 4n; id <= 9n; id++) {
    await mined(await wallet(admin).writeContract({ address: falling, abi: fallingAbi, functionName: "createLot",
      args: [other, "port", 1, 20_000_000n, 10_000_000n, relist, relist + 3600n, 200n, 500] }));
    await cancel(falling, fallingAbi, id);
  }
  await t.test("distinct closed lots in another namespace cannot swap IDs across batches", async () => {
    assert.equal((await preview(off)).status, "ready");
    await expectGap(falling, off, new Map([[getLot(4n), getLot(9n)], [getLot(9n), getLot(4n)]]));
  });
  for (const pin of ["safe", "latest"] as const) {
    await t.test(`a repeated slot across batches at ${pin} alone invalidates coverage`, async () => {
      await expectGap(falling, off, new Map([[getLot(9n), getLot(4n)]]), pin);
    });
  }
  await t.test("even a closed out-of-scope row must agree at safe and latest", async () => {
    const review = await snapshot();
    await stack.settle();
    lag = numberToHex(BigInt(review.safeBlockNumber));
    changeClosedStatusAt = (await publicClient.getBlock()).hash;
    try {
      const result = await post({ review, changes: off });
      assert.equal(result.reason, "auction_heads_unsettled");
      assert.ok(!("call" in result));
    } finally { changeClosedStatusAt = undefined; lag = undefined; }
  });
});
