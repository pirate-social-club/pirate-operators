// A disposable chain exercises relists, filtered gaps, stale pins, missing logs,
// wrong-wallet attribution and collections spanning several lots.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient, encodeFunctionData, http, numberToHex, parseAbi, toEventSelector,
  type Abi, type Address, type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { communityRuntime } from "./community-runtime.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { createEd25519TokenVerifier } from "../services/pirate-name-claim-auth.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sharedHighestBidAuctionV5Abi as abi, sharedHighestBidAuctionV5InitCode } from "../packages/community-names/highest-bid-auction-evidence.ts";
import { sqliteHighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import { highestBidAuctionApi, type HighestBidAuctionAuth } from "../services/pirate-highest-bid-auction-api.ts";

test("highest-bid GET walks pinned lot IDs and proves completion and wallet refunds from bounded logs", { timeout: 120_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "auction-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const claimsDbPath = join(dir, "claims.sqlite"), store = sqliteHighestBidAuctionStore(join(dir, "intent.sqlite"));
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, 31337, ?, ?, 0)")
    .run(communityId, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  const { admin, memberA, memberB } = stack.accounts;
  const wallet = (account: typeof admin) => createWalletClient({ account, chain: foundry, transport: http(stack.rpcUrl) });
  const receipt = async (hash: Hex) => {
    const r = await stack.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    return r;
  };
  const auction = (await receipt(await wallet(admin).deployContract({
    abi, bytecode: sharedHighestBidAuctionV5InitCode, args: [stack.registry],
  }))).contractAddress!;
  const write = async (account: typeof admin, address: Address, contract: Abi, functionName: string, args: unknown[]) =>
    receipt(await wallet(account).writeContract({ address, abi: contract, functionName, args }));
  const enroll = async (tld: string, order: number) => {
    const { namespaceId } = await stack.admitTld({
      tld, communityId, authTag: tld, scopeTag: tld, salesEnabled: true, royaltyBps: 500,
      premiumLabels: [{ label: "anchor", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n }],
    });
    db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES (?, ?, ?, 1, 0, ?, 0)")
      .run(tld, namespaceId, order, order === 0 ? 7 : 2);
    await stack.writeReg(0, "setSeller", [namespaceId, auction, true]);
    await stack.writeReg(0, "setReservations", [namespaceId, ["anchor"], [auction]]);
    return namespaceId;
  };
  const harbor = await enroll("harbor", 0), pier = await enroll("pier", 1);
  const token = parseAbi(["function mint(address,uint256)", "function approve(address,uint256)", "function setBlacklisted(address,bool)"]);
  const price = 10_000_000_000_000_001n;
  for (const member of [memberA, memberB]) {
    await write(admin, stack.paymentToken, token, "mint", [member.address, price * 10n]);
    await write(member, stack.paymentToken, token, "approve", [auction, price * 10n]);
  }
  const create = async (ns: Hex, id: bigint) => {
    const now = await stack.currentNow();
    await write(admin, auction, abi, "createLot", [ns, "anchor", 1, price, now, now + 3600n, 200_000n, 500]);
    return await stack.publicClient.readContract({ address: auction, abi, functionName: "getLot", args: [id] }) as { lotHash: Hex; endTime: bigint };
  };
  const bid = async (member: typeof admin, id: bigint, hash: Hex, amount: bigint) =>
    write(member, auction, abi, "bid", [id, hash, member.address, amount, 200_000n, 500, (await stack.currentNow()) + 600n]);
  const block = (blocked: boolean) => write(admin, stack.paymentToken, token, "setBlacklisted", [memberA.address, blocked]);
  const timestamp = async (blockNumber: bigint) => String((await stack.publicClient.getBlock({ blockNumber })).timestamp);

  // Simulate a provider omitting evidence and an extremely large lot counter.
  let omit = "", changedBlock = "", large = false, lotCalls = 0, widest = 0n;
  const claimTopic = toEventSelector("RefundClaimed(address,address,uint256)");
  const creditTopic = toEventSelector("RefundCredited(uint256,address,uint256)");
  let hideThirdCredit = false, mismatchClaim = false;
  let historyFault = "", changeWalletExpiry = false, logCalls = 0;
  const bidTopic = toEventSelector("BidPlaced(uint256,address,uint256,uint64)");
  const expiryTopic = toEventSelector("LotRefunded(uint256,address,uint256,bool)");
  const next = encodeFunctionData({ abi, functionName: "nextLotId" });
  const getLot = encodeFunctionData({ abi, functionName: "getLot", args: [1n] }).slice(0, 10);
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    const { method, params, id } = JSON.parse(body);
    if (method === "eth_call" && params[0].data.startsWith(getLot) && ++lotCalls > 40) {
      res.writeHead(400).end();
      return;
    }
    if (method === "eth_getLogs") {
      logCalls++;
      const width = BigInt(params[0].toBlock) - BigInt(params[0].fromBlock) + 1n;
      if (width > widest) widest = width;
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
    const rpc = JSON.parse(await upstream.text());
    if (method === "eth_getBlockByNumber" && params[0] === changedBlock) rpc.result.hash = "0x" + "11".repeat(32);
    if (large && method === "eth_call" && params[0].data === next) rpc.result = numberToHex(2n ** 80n, { size: 32 });
    if (omit && method === "eth_getLogs") rpc.result = rpc.result.filter((log: { topics: Hex[] }) => log.topics[0] !== omit);
    if (method === "eth_getLogs" && hideThirdCredit) {
      rpc.result = rpc.result.filter((log: { topics: Hex[] }) => log.topics[0] !== creditTopic || BigInt(log.topics[1]) !== 3n);
    }
    if (method === "eth_getLogs" && historyFault && Array.isArray(params[0].topics[1])) {
      const index = rpc.result.findIndex((log: { topics: Hex[] }) => log.topics[0] === bidTopic &&
        BigInt(log.topics[1]) === 3n && BigInt(log.topics[2]) === BigInt(memberA.address));
      if (index >= 0) {
        if (historyFault === "missing") rpc.result.splice(index, 1);
        else rpc.result[index].topics[2] = numberToHex(BigInt(admin.address), { size: 32 });
      }
    }
    if (method === "eth_getLogs" && changeWalletExpiry && params[0].topics[1] === null) {
      for (const log of rpc.result) if (log.topics[0] === expiryTopic) log.data = log.data.slice(0, -1) + "1";
    }
    if (method === "eth_getLogs" && mismatchClaim) {
      for (const log of rpc.result) if (log.topics[0] === claimTopic) log.transactionHash = "0x" + "ab".repeat(32);
    }
    res.setHeader("content-type", "application/json").end(JSON.stringify({ ...rpc, id }));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const rpcUrl = `http://127.0.0.1:${address.port}`;
  const origin = "https://community.example";
  let auth: HighestBidAuctionAuth | null = { subject: "member", role: "member", wallet: memberA.address };
  const list = async (query = "", status = 200) => {
    lotCalls = 0;
    logCalls = 0;
    const response = await highestBidAuctionApi(new Request(origin + "/api/pirate-names/highest-bid-auctions?" + query), {
      claimsDbPath, communityId, store, auctionAddress: auction, allowedOrigin: origin,
      sourceOptions: { ...await stack.sourceOptions(), rpcUrl }, authenticate: async () => auth, entranceLabel: () => null,
    });
    assert.ok(response);
    const result = await response.json() as {
      checkedBlock: { number: string }; nextCursor: string | null; pendingRefund: string | null;
      lots: Array<{
        lotId: string; label: string; bidCount: string; enrollmentEpoch: number; completedAt: string | null; settledPrice?: string;
        refund: { status: string; lastPaidAmount?: string | null; pendingAmount?: string; collectedAmount?: string };
      }>;
    };
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const first = await create(harbor, 1n);
  const cancelled = await write(admin, auction, abi, "cancelLot", [1n, first.lotHash]);
  const second = await create(harbor, 2n);
  const third = await create(pier, 3n);
  await stack.settle();
  await t.test("community proxy continues an empty 20-ID page into older matching lots", async (sub) => {
    const id = await stack.testClient.snapshot();
    sub.after(() => stack.testClient.revert({ id }));
    await write(admin, auction, abi, "cancelLot", [3n, third.lotHash]);
    for (let lotId = 4n; lotId <= 22n; lotId++) {
      const lot = await create(pier, lotId);
      await write(admin, auction, abi, "cancelLot", [lotId, lot.lotHash]);
    }
    await stack.settle();
    const runtime = await communityRuntime();
    sub.after(() => runtime.dispose());
    const context = { communityId, origin };
    const challenge = await loginChallenge(runtime.db, context, memberA.address);
    const signature = await memberA.signMessage({ message: challenge.message });
    const session = await loginVerify(runtime.db, context, challenge.id, signature, verifyLoginOffline);
    const cookie = session.cookie.split(";")[0];
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const issuer = "community", audience = "auction-tests";
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signingKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const verify = createEd25519TokenVerifier({ audience, issuers: [{ issuer, communityId, publicKeyPem }] }, communityId);
    let forwarded = 0;
    const viaProxy = async (query: string, route = "highest-bid-auctions", status = 200) => {
      const request = new Request(origin + "/api/pirate-names/" + route + "?" + query, { headers: { cookie } });
      const response = await pirateNamesCommunityProxyApi(request, {
        db: runtime.db, context, proxyConfig: {
          communityId, issuer, audience, signingKeyPem, claimServiceBaseUrl: "https://claims.example",
          fetch: async (input, init) => {
            forwarded++;
            const result = await highestBidAuctionApi(new Request(input, init), {
              claimsDbPath, communityId, store, auctionAddress: auction, allowedOrigin: origin,
              sourceOptions: await stack.sourceOptions(), entranceLabel: () => null,
              authenticate: async (req) => {
                const subject = await verify(req.headers.get("authorization"));
                return subject && { role: "member", subject: subject.subjectId, wallet: subject.recipient };
              },
            });
            assert.ok(result);
            return result;
          },
        },
      });
      assert.ok(response);
      const page = await response.json() as Awaited<ReturnType<typeof list>>;
      assert.equal(response.status, status, JSON.stringify(page));
      return page;
    };
    const firstPage = await viaProxy("tld=harbor");
    assert.deepEqual(firstPage.lots, []);
    assert.ok(firstPage.nextCursor);
    const nextPage = await viaProxy("tld=harbor&limit=1&cursor=" + firstPage.nextCursor);
    assert.deepEqual(nextPage.checkedBlock, firstPage.checkedBlock);
    assert.deepEqual(nextPage.lots.map((lot) => lot.lotId), ["2"]);
    assert.ok(nextPage.nextCursor);
    for (const query of ["limit=1&limit=2", "cursor=a&cursor=b", "tld=pier&tld=harbor", "extra=true", "wallet=bad"]) {
      await viaProxy(query, "highest-bid-auctions", 400);
    }
    await viaProxy("limit=1", "auctions", 400);
    await viaProxy("cursor=a", "auctions", 400);
    assert.equal(forwarded, 2);
  });
  const gap = await list("tld=harbor&limit=1");
  assert.deepEqual(gap.lots, []);
  assert.ok(gap.nextCursor);
  const query = "tld=harbor&limit=1&cursor=" + gap.nextCursor;
  await list("limit=0", 400);
  await list("limit=21", 400);
  await list("cursor=bad", 400);
  await list("tld=pier&limit=1&cursor=" + gap.nextCursor, 409);
  auth = null;
  await list(query, 401);
  auth = { subject: "member", role: "member", wallet: memberB.address };
  await list(query, 409);
  auth = { ...auth, wallet: memberA.address };
  await bid(memberA, 2n, second.lotHash, price);
  await stack.settle();
  changedBlock = numberToHex(BigInt(gap.checkedBlock.number));
  await list(query, 409);
  changedBlock = "";
  db.prepare("UPDATE pirate_v4_tlds SET retired=1 WHERE tld='harbor'").run();
  await list(query, 409);
  db.prepare("UPDATE pirate_v4_tlds SET retired=0 WHERE tld='harbor'").run();
  const relist = await list(query);
  assert.deepEqual(relist.checkedBlock, gap.checkedBlock);
  assert.equal(relist.lots[0].lotId, "2");
  assert.equal(relist.lots[0].bidCount, "0");
  assert.equal(relist.lots[0].enrollmentEpoch, 7);
  const end = await list("tld=harbor&limit=1&cursor=" + relist.nextCursor);
  assert.equal(end.nextCursor, null);
  assert.equal(end.lots[0].completedAt, await timestamp(cancelled.blockNumber));
  assert.notEqual(end.lots[0].completedAt, String(first.endTime));
  assert.equal(end.lots[0].label, relist.lots[0].label);
  await bid(memberB, 2n, second.lotHash, price + 5_000_000n);
  await bid(memberA, 2n, second.lotHash, price + 10_000_000n);
  await block(true);
  await bid(memberB, 2n, second.lotHash, price + 15_000_000n);
  await block(false);
  await stack.settle();
  const credited = await list();
  assert.deepEqual(credited.lots.map((l) => l.lotId), ["3", "2", "1"]);
  assert.equal(credited.lots[0].enrollmentEpoch, 2);
  assert.equal(credited.lots[1].enrollmentEpoch, 7);
  assert.equal(credited.lots[0].refund.status, "none");
  assert.equal(credited.lots[1].refund.status, "credited");
  assert.equal(credited.lots[1].refund.lastPaidAmount, String(price));
  assert.equal(credited.lots[1].refund.pendingAmount, String(price + 10_000_000n));
  assert.equal(credited.lots[1].completedAt, null);
  assert.equal((await list("tld=absent")).pendingRefund, String(price + 10_000_000n));
  await write(memberA, auction, abi, "claimRefund", [memberA.address]);
  const equalCredit = price + 10_000_000n;
  await bid(memberA, 3n, third.lotHash, equalCredit);
  await block(true);
  await bid(memberB, 3n, third.lotHash, equalCredit + 5_000_000n);
  await block(false);
  await stack.settle();
  const after = await list();
  assert.equal(after.pendingRefund, String(equalCredit));
  assert.equal(after.lots[0].refund.status, "credited");
  assert.equal(after.lots[1].refund.status, "collected");
  assert.equal(after.lots[1].refund.collectedAmount, String(price + 10_000_000n));
  assert.equal(after.lots[1].refund.pendingAmount, "0");
  const filtered = await list("tld=harbor");
  assert.equal(filtered.lots[0].refund.status, "collected");
  assert.equal(filtered.pendingRefund, String(equalCredit));
  omit = claimTopic;
  assert.equal((await list()).lots[1].refund.status, "unknown");
  await t.test("a hidden sweep and equal replacement credit cannot reopen the older lot", async () => {
    hideThirdCredit = true;
    const partial = await list();
    assert.equal(partial.pendingRefund, String(equalCredit));
    assert.equal(partial.lots[0].refund.status, "unknown");
    assert.equal(partial.lots[1].refund.status, "unknown");
  });
  for (const fault of ["missing", "changed bidder"]) {
    await t.test("filtered equal credits with a contradictory off-page bid: " + fault, async () => {
      historyFault = fault;
      const partial = await list("tld=harbor");
      assert.equal(partial.pendingRefund, String(equalCredit));
      assert.equal(partial.lots[0].lotId, "2");
      assert.deepEqual(partial.lots[0].refund, { status: "unknown" });
      assert.ok(logCalls <= 3 && lotCalls <= 20);
    });
  }
  historyFault = "";
  hideThirdCredit = false;
  omit = "";
  await t.test("winner sweep counts old credit separately from the winning bid", async (sub) => {
    const id = await stack.testClient.snapshot();
    sub.after(() => stack.testClient.revert({ id }));
    const winningBid = equalCredit + 10_000_000n;
    await bid(memberA, 3n, third.lotHash, winningBid);
    await stack.testClient.setNextBlockTimestamp({ timestamp: third.endTime + 604_810n });
    await stack.settle();
    const sweep = await write(memberA, auction, abi, "refundExpiredTo", [3n, memberA.address]);
    await stack.settle();
    const page = await list();
    assert.equal(page.pendingRefund, "0");
    assert.equal(page.lots[0].completedAt, await timestamp(sweep.blockNumber));
    assert.deepEqual(page.lots[0].refund, {
      status: "collected", pendingAmount: "0", collectedAmount: String(equalCredit), lastPaidAmount: null,
      expiredBidAmount: String(winningBid),
    });
    const offPage = await list("tld=harbor");
    assert.equal(offPage.pendingRefund, "0");
    assert.equal(offPage.lots[0].refund.status, "collected");
    assert.equal(offPage.lots[0].refund.collectedAmount, String(equalCredit));
    assert.ok(logCalls <= 3 && lotCalls <= 20);
    await sub.test("only the wallet response changes the expiry data", async () => {
      changeWalletExpiry = true;
      const inconsistent = await list("tld=harbor");
      assert.equal(inconsistent.pendingRefund, "0");
      assert.deepEqual(inconsistent.lots[0].refund, { status: "unknown" });
    });
    changeWalletExpiry = false;
    mismatchClaim = true;
    assert.equal((await list()).lots[0].refund.status, "unknown");
  });
  mismatchClaim = false;
  auth = { ...auth, wallet: memberB.address };
  assert.equal((await list()).lots[1].refund.lastPaidAmount, String(price + 5_000_000n));
  auth = { ...auth, wallet: null };
  const unlinked = await list();
  assert.equal(unlinked.pendingRefund, null);
  assert.equal(unlinked.lots[0].refund.status, "unknown");
  await stack.testClient.setNextBlockTimestamp({ timestamp: third.endTime + 5n });
  await stack.settle();
  auth = { ...auth, wallet: memberA.address };
  await list(query, 409);
  const sold = await write(memberB, auction, abi, "settle", [2n]);
  await stack.settle();
  const sale = (await list()).lots[1];
  assert.equal(sale.completedAt, await timestamp(sold.blockNumber));
  assert.equal(sale.settledPrice, String(price + 15_000_000n));
  omit = toEventSelector("LotSettled(uint256,uint256,address,uint256)");
  assert.equal((await list()).lots[1].completedAt, null);
  omit = "";
  await stack.testClient.setNextBlockTimestamp({ timestamp: third.endTime + 604_810n });
  await stack.settle();
  const refunded = await write(admin, auction, abi, "refundExpired", [3n]);
  await stack.settle();
  assert.equal((await list()).lots[0].completedAt, await timestamp(refunded.blockNumber));
  await stack.testClient.mine({ blocks: 10_010, interval: 0 });
  const aged = await list();
  assert.equal(aged.lots[0].completedAt, null);
  assert.equal(aged.lots[0].refund.status, "unknown");
  assert.equal(aged.pendingRefund, String(equalCredit));
  assert.ok(widest > 0n && widest <= 10_000n);
  large = true;
  assert.ok((await list("limit=2")).nextCursor);
  assert.equal(lotCalls, 2);
});
