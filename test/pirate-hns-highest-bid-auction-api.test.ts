// Live Anvil V5 + SharedNameHighestBidAuctionV5 integration tests for the unmounted highest-bid auction API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, toEventSelector,
  type Abi, type Address, type Hex,
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  ERC20_MIN_ABI, SETTLE_WINDOW, sharedHighestBidAuctionV5Abi, sharedHighestBidAuctionV5Build,
  sharedHighestBidAuctionV5InitCode, v5HighestBidAuctionArtifact,
} from "../packages/community-names/highest-bid-auction-evidence.ts";
import { sqliteHighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import { buildSafeLengthTiers } from "../packages/community-names/tld-admission.ts";
import { attestationTypedDataV5 } from "../packages/community-names/v4-claims.ts";
import { AttestationActionV5, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import {
  sharedRegistryV4Abi, sharedRegistryV4Build, sharedRegistryV4InitCode, sharedSourceSha256V4, v4RegistryArtifact,
  type SharedRegistrySourceV4,
} from "../packages/community-names/v4-source.ts";
import {
  highestBidAuctionApi, type HighestBidAuctionApiOptions, type HighestBidAuctionAuth,
} from "../services/pirate-highest-bid-auction-api.ts";

const COMMUNITY_ID: Hex = `0x${"ab".repeat(32)}`;
const ORIGIN = "https://community.example";
const MOCK_ERC20_MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"]);
const require = createRequire(import.meta.url);

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function compileTestErc20_18(): { abi: Abi; bytecode: Hex } {
  const solc = require("solc") as { compile: (input: string) => string };
  const source = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
contract TestUSDm18 {
  mapping(address => uint256) public balanceOf;
  mapping(address => mapping(address => uint256)) public allowance;
  mapping(address => bool) public blockRecipient;
  event Transfer(address indexed from, address indexed to, uint256 value);
  event Approval(address indexed owner, address indexed spender, uint256 value);
  function decimals() external pure returns (uint8) { return 18; }
  function mint(address to, uint256 amount) external { balanceOf[to] += amount; emit Transfer(address(0), to, amount); }
  function setBlockRecipient(address who, bool blocked) external { blockRecipient[who] = blocked; }
  function approve(address spender, uint256 amount) external returns (bool) {
    allowance[msg.sender][spender] = amount; emit Approval(msg.sender, spender, amount); return true;
  }
  function transfer(address to, uint256 amount) external returns (bool) {
    require(!blockRecipient[to], "blocked");
    require(balanceOf[msg.sender] >= amount, "bal");
    balanceOf[msg.sender] -= amount; balanceOf[to] += amount;
    emit Transfer(msg.sender, to, amount); return true;
  }
  function transferFrom(address from, address to, uint256 amount) external returns (bool) {
    require(!blockRecipient[to], "blocked");
    require(allowance[from][msg.sender] >= amount, "allow");
    require(balanceOf[from] >= amount, "bal");
    allowance[from][msg.sender] -= amount; balanceOf[from] -= amount; balanceOf[to] += amount;
    emit Transfer(from, to, amount); return true;
  }
}`;
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: { "TestUSDm18.sol": { content: source } },
    settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  const c = out.contracts["TestUSDm18.sol"].TestUSDm18;
  return { abi: c.abi as Abi, bytecode: `0x${c.evm.bytecode.object}` as Hex };
}

test("Highest-bid auction V5 API: full lifecycle, anti-sniping, settleTo, refundExpiredTo, waiting vs paidNothing, reorg, and 18-decimal + RefundCredited -> claimRefund", { timeout: 180_000 }, async (t) => {
  // 1. Verify vendored artifact provenance & sizes from pirate-registry PR #8.
  assert.equal(v5HighestBidAuctionArtifact.provenance.commit, "f47d89f9828afecab2b895b908815567682b3a60");
  assert.equal(v5HighestBidAuctionArtifact.provenance.tree, "e298602e5ee751afa36222d2285aabbd1814ec81");
  assert.equal(sharedHighestBidAuctionV5Build.initCodeBytes, 18790);
  assert.equal(sharedHighestBidAuctionV5Build.runtimeBytes, 17730);

  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());

  const dir = mkdtempSync(join(tmpdir(), "highest-bid-auction-api-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const storeDbPath = join(dir, "auction-store.sqlite");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  const db = new DatabaseSync(claimsDbPath);
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(COMMUNITY_ID, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);

  const { admin, memberA, memberB, holderC, checker1, checker2, treasury } = stack.accounts;
  const { namespaceId: ns } = await stack.admitTld({
    tld: "harbor",
    communityId: COMMUNITY_ID,
    authTag: "harbor-auth",
    scopeTag: "harbor-scope",
    salesEnabled: true,
    royaltyBps: 500,
    premiumLabels: [
      { label: "alpha", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
      { label: "beta", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
      { label: "gamma", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
      { label: "delta", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
      { label: "epsilon", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n },
    ],
  });
  db.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES (?, ?, 0, 1, 0, 1, 0)")
    .run("harbor", ns);
  db.close();
  const initialClaimsDigest = sha256File(claimsDbPath);

  // Dedicated store guard refuses claims DB.
  assert.throws(() => sqliteHighestBidAuctionStore(claimsDbPath).get(`0x${"11".repeat(32)}`), /dedicated_auction_store_required/);
  const store = sqliteHighestBidAuctionStore(storeDbPath);

  const chain = {
    id: 31337, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [stack.rpcUrl] } },
  } as const;
  const walletClient = (acct: typeof admin) => createWalletClient({ chain, account: acct, transport: http(stack.rpcUrl) });

  // Deploy SharedNameHighestBidAuctionV5 against 6-decimal MockUSDC registry.
  const deployHash = await walletClient(admin).deployContract({
    abi: sharedHighestBidAuctionV5Abi, bytecode: sharedHighestBidAuctionV5InitCode, args: [stack.registry],
  });
  const deployReceipt = await stack.publicClient.waitForTransactionReceipt({ hash: deployHash });
  assert.equal(deployReceipt.status, "success");
  const auction = getAddress(deployReceipt.contractAddress!);

  await stack.writeReg(0, "setSeller", [ns, auction, true]);
  await stack.writeReg(0, "setReservations", [
    ns, ["alpha", "beta", "gamma", "delta", "epsilon"], [auction, auction, auction, auction, auction],
  ]);
  for (const m of [memberA, memberB, holderC]) {
    const h = await walletClient(admin).writeContract({
      address: stack.paymentToken, abi: MOCK_ERC20_MINT_ABI, functionName: "mint", args: [m.address, 500_000_000n],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: h });
  }
  // Set partial pre-existing allowance on memberA to exercise resetAllowance(0) -> approveAllowance(amount) -> bid.
  const partialHash = await walletClient(memberA).writeContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 77_777n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: partialHash });
  await stack.settle();

  // Read-only RPC proxy for safe lag, receipt tamper, and write-RPC guard.
  let safeLagBlockHex: string | null = null;
  let failGetLogs = false;
  let receiptTamper: { txHash: string; mode: "reverted" | "badTransfer" } | null = null;
  let forbiddenRpcCount = 0;
  const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!/^eth_(chainId|get[A-Za-z]+|call|blockNumber)$/.test(rpc.method)) {
      forbiddenRpcCount += 1; res.writeHead(403).end(); return;
    }
    if (rpc.method === "eth_getLogs" && failGetLogs) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "logs unavailable" } }));
      return;
    }
    if (rpc.method === "eth_getBlockByNumber" && rpc.params?.[0] === "safe" && safeLagBlockHex) rpc.params[0] = safeLagBlockHex;
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc) });
    const text = await upstream.text();
    if (rpc.method === "eth_getTransactionReceipt" && receiptTamper && String(rpc.params?.[0] ?? "").toLowerCase() === receiptTamper.txHash.toLowerCase()) {
      const parsed = JSON.parse(text);
      if (parsed.result) {
        if (receiptTamper.mode === "reverted") parsed.result.status = "0x0";
        else if (receiptTamper.mode === "badTransfer") {
          const tLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase());
          if (tLog) tLog.data = encodeAbiParameters([{ type: "uint256" }], [1n]);
        }
      }
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(parsed));
      return;
    }
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => proxy.close());
  const proxyAddr = proxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== "string");
  const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

  let currentAuth: HighestBidAuctionAuth | null = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  let sourceOverride: SharedRegistrySourceV4 | null = null;
  const makeOptions = async (overrides?: Partial<HighestBidAuctionApiOptions>): Promise<HighestBidAuctionApiOptions> => {
    const now = await stack.currentNow();
    const src = sourceOverride ?? stack.source;
    return {
      claimsDbPath, communityId: COMMUNITY_ID, auctionAddress: auction, allowedOrigin: ORIGIN,
      sourceOptions: { rpcUrl: proxyUrl, source: src, expectedSourceSha256: sourceOverride ? sharedSourceSha256V4(src) : stack.expectedSourceSha256, maxAgeSeconds: 3600, now: () => now },
      store, authenticate: async () => currentAuth, entranceLabel: () => "lobby",
      ...overrides,
    };
  };

  const callApi = async (method: string, path: string, body?: unknown, headers?: Record<string, string>, opts?: Partial<HighestBidAuctionApiOptions>) => {
    const req = new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    const res = await highestBidAuctionApi(req, await makeOptions(opts));
    assert.ok(res, `expected matched route for ${method} ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const sendPrepared = async (acct: typeof admin, call: { to: Address; data: Hex }) => {
    const hash = await walletClient(acct).sendTransaction({ to: call.to, data: call.data, value: 0n });
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return hash;
  };

  // 2. Security & guard checks.
  currentAuth = null;
  assert.equal((await callApi("GET", "/api/pirate-names/highest-bid-auctions")).status, 401);
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: false };
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {})).body.error, "csrf_failed");
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {}, { origin: "https://evil.example" })).body.error, "invalid_origin");
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {}, { "sec-fetch-site": "cross-site" })).body.error, "invalid_fetch_site");
  sourceOverride = { ...stack.source, chainId: 4326 };
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {})).body.error, "prelaunch_chain_blocked");
  sourceOverride = null;
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "club", years: 1, startPrice: "10000000", startTime: "1", endTime: "9999999999", maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  })).body.error, "entrance_label_forbidden");
  assert.equal((await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "lobby", years: 1, startPrice: "10000000", startTime: "1", endTime: "9999999999", maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  })).body.error, "entrance_label_forbidden");
  // Input-limit hygiene: 2^256 rejected with 400 (not 503), multi-byte UTF-8 > 32 KiB rejected with 413.
  const u256Overflow = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "alpha", years: 1, startPrice: String(1n << 256n), startTime: "1", endTime: "9999999999", maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(u256Overflow.status, 400);
  assert.equal(u256Overflow.body.error, "invalid_start_price");
  const bigUtf8 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", JSON.stringify({ pad: "€".repeat(12_000) }));
  assert.equal(bigUtf8.status, 413);
  assert.equal(bigUtf8.body.error, "payload_too_large");

  // 3. Create & Cancel lot 1 ("alpha") before any bids.
  const nowBlock = await stack.publicClient.getBlock();
  const startTime1 = nowBlock.timestamp;
  const endTime1 = startTime1 + 3600n;
  const create1 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "alpha", years: 1, startPrice: "20000000",
    startTime: String(startTime1), endTime: String(endTime1), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(create1.status, 200, JSON.stringify(create1.body));
  assert.equal(create1.body.status, "ready");
  const create1Tx = await sendPrepared(admin, create1.body.call as { to: Address; data: Hex });
  await stack.settle();
  const create1Res = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: create1.body.intentId, transactionHash: create1Tx });
  assert.equal(create1Res.body.status, "settled");
  const lot1Terms = create1Res.body.executedTerms as { lotId: string; lotHash: Hex };
  assert.equal(lot1Terms.lotId, "1");

  const cancel1 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/1/cancel", {
    enrollmentEpoch: 1, expectedLotHash: lot1Terms.lotHash,
  });
  assert.equal(cancel1.body.status, "ready");
  const cancel1Tx = await sendPrepared(admin, cancel1.body.call as { to: Address; data: Hex });
  await stack.settle();
  const cancel1Res = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: cancel1.body.intentId, transactionHash: cancel1Tx });
  assert.equal(cancel1Res.body.status, "settled");
  assert.equal((cancel1Res.body.executedTerms as { kind: string }).kind, "cancel");

  // 4. Create lot 2 ("beta"), test 3-step resetAllowance -> approveAllowance -> bid, cancel rejected after bid,
  // anti-sniping extension updating endTime + settleDeadline without changing lotHash, immediate RefundPaid on outbid,
  // and settleTo redirection + settledByOther!
  const b2 = await stack.publicClient.getBlock();
  const start2 = b2.timestamp;
  const end2 = start2 + 300n; // within 10-minute EXTENSION_WINDOW so bidding extends endTime!
  const create2 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "beta", years: 2, startPrice: "20000000",
    startTime: String(start2), endTime: String(end2), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(create2.body.status, "ready");
  const create2Tx = await sendPrepared(admin, create2.body.call as { to: Address; data: Hex });
  await stack.settle();
  const create2Res = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: create2.body.intentId, transactionHash: create2Tx });
  const lot2Hash = (create2Res.body.executedTerms as { lotHash: Hex }).lotHash;

  // MemberA bids 20_000_000 (20 USDm, 6 decimals): partial allowance -> resetAllowance -> approveAllowance -> bid.
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const curTs2 = (await stack.publicClient.getBlock()).timestamp;
  const bid2a = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash, amount: "20000000",
    maxRenewalPrice: "150000", maxRoyaltyBps: 500, deadline: String(curTs2 + 600n),
  });
  assert.equal(bid2a.body.status, "ready");
  assert.equal(bid2a.body.step, "resetAllowance");
  const resetTx = await sendPrepared(memberA, bid2a.body.call as { to: Address; data: Hex });
  await stack.settle();

  const bid2aStep2 = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid2a.body.intentId, transactionHash: resetTx });
  assert.equal(bid2aStep2.body.status, "ready");
  assert.equal(bid2aStep2.body.step, "approveAllowance");
  const approveTx = await sendPrepared(memberA, bid2aStep2.body.call as { to: Address; data: Hex });
  await stack.settle();

  const bid2aStep3 = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid2a.body.intentId, transactionHash: approveTx });
  assert.equal(bid2aStep3.body.status, "ready");
  assert.equal(bid2aStep3.body.step, "bid");
  const bid2aTx = await sendPrepared(memberA, bid2aStep3.body.call as { to: Address; data: Hex });
  await stack.settle();

  // Receipt tamper check: bad Transfer delta must return 409 transaction_mismatch.
  receiptTamper = { txHash: bid2aTx, mode: "badTransfer" };
  assert.equal((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid2a.body.intentId, transactionHash: bid2aTx })).body.error, "transaction_mismatch");
  receiptTamper = null;

  const bid2aSettled = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid2a.body.intentId, transactionHash: bid2aTx });
  assert.equal(bid2aSettled.body.status, "settled");
  const bid2aTerms = bid2aSettled.body.executedTerms as { endTime: string; settleDeadline: string; refundMode: string };
  assert.ok(BigInt(bid2aTerms.endTime) > end2, "anti-sniping extension should extend endTime");
  assert.equal(BigInt(bid2aTerms.settleDeadline), BigInt(bid2aTerms.endTime) + SETTLE_WINDOW);
  assert.equal(bid2aTerms.refundMode, "none");

  // Operator cancel must be rejected with 409 bids_already_placed now that bidCount > 0!
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const cancelAfterBid = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/2/cancel", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash,
  });
  assert.equal(cancelAfterBid.status, 409);
  assert.equal(cancelAfterBid.body.error, "bids_already_placed");

  // GET listing verifies lotHash unchanged, endTime extended, minNextBid = 25_000_000, paymentTokenDecimals = 6.
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const listRes = await callApi("GET", "/api/pirate-names/highest-bid-auctions?tld=harbor");
  assert.equal(listRes.body.status, "ok");
  assert.equal(listRes.body.paymentTokenDecimals, 6);
  assert.equal(listRes.body.minBidIncrement, "5000000");
  const listedLot2 = (listRes.body.lots as Array<Record<string, unknown>>).find((l) => l.lotId === "2")!;
  assert.equal(listedLot2.lotHash, lot2Hash);
  assert.equal(listedLot2.minNextBid, "25000000");
  assert.equal(listedLot2.endTime, bid2aTerms.endTime);
  assert.equal(listedLot2.settleDeadline, bid2aTerms.settleDeadline);

  // MemberB outbids memberA at 25_000_000 (triggers immediate RefundPaid to memberA!).
  const approveB = await walletClient(memberB).writeContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 25_000_000n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: approveB });
  await stack.settle();
  const curTs2b = (await stack.publicClient.getBlock()).timestamp;
  const bid2b = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash, amount: "25000000",
    maxRenewalPrice: "150000", maxRoyaltyBps: 500, deadline: String(curTs2b + 600n),
  });
  assert.equal(bid2b.body.step, "bid");
  const bid2bTx = await sendPrepared(memberB, bid2b.body.call as { to: Address; data: Hex });
  await stack.settle();
  const bid2bSettled = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid2b.body.intentId, transactionHash: bid2bTx });
  assert.equal(bid2bSettled.body.status, "settled");
  const bid2bTerms = bid2bSettled.body.executedTerms as { refundMode: string; refundedBidder: Address; refundedAmount: string; endTime: string };
  assert.equal(bid2bTerms.refundMode, "paid");
  assert.equal(bid2bTerms.refundedBidder, memberA.address);
  assert.equal(bid2bTerms.refundedAmount, "20000000");

  // Advance past endTime of lot 2. Non-winner cannot call settleTo with different recipient (403); winner CAN call settleTo(holderC).
  await stack.testClient.setNextBlockTimestamp({ timestamp: BigInt(bid2bTerms.endTime) + 10n });
  await stack.settle();
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  assert.equal((await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/settle", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash, recipient: holderC.address,
  })).status, 403);

  // MemberA prepares permissionless settle(2), then MemberB (winner) runs settleTo(2, holderC)!
  const settleByA = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/settle", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash,
  });
  assert.equal(settleByA.body.step, "settle");

  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const settleToC = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/settle", {
    enrollmentEpoch: 1, expectedLotHash: lot2Hash, recipient: holderC.address,
  });
  assert.equal(settleToC.body.step, "settleTo");
  const settleTx = await sendPrepared(memberB, settleToC.body.call as { to: Address; data: Hex });
  await stack.settle();
  const settleRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: settleToC.body.intentId, transactionHash: settleTx });
  assert.equal(settleRes.body.status, "settled");
  assert.equal((settleRes.body.executedTerms as { recipient: Address; price: string }).recipient, holderC.address);
  assert.equal((settleRes.body.executedTerms as { price: string }).price, "25000000");

  // 5. Create lot 3 ("gamma"): test permissionless settle + settledByOther on resume.
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const b3 = await stack.publicClient.getBlock();
  const create3 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "gamma", years: 1, startPrice: "10000000",
    startTime: String(b3.timestamp), endTime: String(b3.timestamp + 1200n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  const create3Tx = await sendPrepared(admin, create3.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot3Hash = ((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: create3.body.intentId, transactionHash: create3Tx })).body.executedTerms as { lotHash: Hex }).lotHash;

  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }) });
  await stack.settle();
  const bid3 = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/3/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot3Hash, amount: "10000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  });
  const bid3Tx = await sendPrepared(memberA, bid3.body.call as { to: Address; data: Hex });
  await stack.settle();
  const bid3End = BigInt(((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid3.body.intentId, transactionHash: bid3Tx })).body.executedTerms as { endTime: string }).endTime);
  await stack.testClient.setNextBlockTimestamp({ timestamp: bid3End + 10n });
  await stack.settle();
  const settle3ByA = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/3/settle", { enrollmentEpoch: 1, expectedLotHash: lot3Hash });
  // MemberB settles permissionlessly on-chain.
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(memberB).writeContract({ address: auction, abi: sharedHighestBidAuctionV5Abi, functionName: "settle", args: [3n] }) });
  await stack.settle();
  const settle3Resume = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: settle3ByA.body.intentId });
  assert.equal(settle3Resume.body.status, "settled");
  assert.equal(settle3Resume.body.settledByOther, true);

  // 6. Create lot 4 ("delta"): test waiting before deadline vs paidNothing after safe deadline, AND post-7-day refundExpiredTo with ZERO V5 dependency!
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const b4 = await stack.publicClient.getBlock();
  const create4 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "delta", years: 1, startPrice: "10000000",
    startTime: String(b4.timestamp), endTime: String(b4.timestamp + 1200n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  const create4Tx = await sendPrepared(admin, create4.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot4Hash = ((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: create4.body.intentId, transactionHash: create4Tx })).body.executedTerms as { lotHash: Hex }).lotHash;

  // MemberA creates a bid intent that NEVER lands on-chain (simulating reverted tx before deadline -> waiting, after deadline -> failed + paidNothing: true).
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }) });
  await stack.settle();
  const deadline4 = (await stack.publicClient.getBlock()).timestamp + 120n;
  const bid4aUnlanded = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/4/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot4Hash, amount: "10000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String(deadline4),
  });

  // MemberB creates a bid intent and lands it on-chain, but WITHHOLDS the tx hash!
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(memberB).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }) });
  await stack.settle();
  const bid4b = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/4/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot4Hash, amount: "10000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String(deadline4),
  });
  const bid4bTx = await sendPrepared(memberB, bid4b.body.call as { to: Address; data: Hex });
  await stack.settle();

  // MemberA sends bid4aUnlanded.call which REVERTS on-chain (bid too low now that memberB bid 10_000_000)!
  const bid4aRevertHash = await walletClient(memberA).sendTransaction({
    to: (bid4aUnlanded.body.call as { to: Address }).to, data: (bid4aUnlanded.body.call as { data: Hex }).data, value: 0n, gas: 300_000n,
  });
  const bid4aRevertRec = await stack.publicClient.waitForTransactionReceipt({ hash: bid4aRevertHash });
  assert.equal(bid4aRevertRec.status, "reverted");
  await stack.settle();

  // Before deadline: reverted unlanded bid returns waiting (deadline_not_elapsed), NO paidNothing!
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const waitBeforeDeadline = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid4aUnlanded.body.intentId, transactionHash: bid4aRevertHash });
  assert.equal(waitBeforeDeadline.body.status, "waiting");
  assert.equal(waitBeforeDeadline.body.reason, "deadline_not_elapsed");
  assert.equal(waitBeforeDeadline.body.paidNothing, undefined);

  // Advance past deadline4:
  // (a) Unlanded reverted bid4a now proves paidNothing: true!
  await stack.testClient.setNextBlockTimestamp({ timestamp: deadline4 + 10n });
  await stack.settle();
  const failAfterDeadline = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid4aUnlanded.body.intentId, transactionHash: bid4aRevertHash });
  assert.equal(failAfterDeadline.body.status, "failed");
  assert.equal(failAfterDeadline.body.paidNothing, true);

  // (b) Failing eth_getLogs during lost-hash lookup MUST return waiting (NEVER paidNothing: true)!
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  failGetLogs = true;
  const withheldLogFail = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid4b.body.intentId });
  failGetLogs = false;
  assert.equal(withheldLogFail.body.status, "waiting");
  assert.equal(withheldLogFail.body.paidNothing, undefined);

  // (c) Landed bid4b with lost hash after deadline auto-discovers canonical BidPlaced and settles cleanly!
  const bid4bAutoSettled = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid4b.body.intentId });
  assert.equal(bid4bAutoSettled.body.status, "settled");
  assert.equal((bid4bAutoSettled.body.confirmedSteps as Array<{ txHash: Hex }>)[0]!.txHash, bid4bTx.toLowerCase());

  // 7. Reorg / orphaned pin re-inclusion below intent.pin.number on lot 5 ("epsilon") before 7-day warp.
  const snapId = await stack.testClient.snapshot();
  // Mine 2 extra blocks so pin.number is higher than the reorged inclusion block.
  await stack.settle();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const b5 = await stack.publicClient.getBlock();
  const create5 = await callApi("POST", "/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "epsilon", years: 1, startPrice: "10000000",
    startTime: String(b5.timestamp), endTime: String(b5.timestamp + 3600n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(create5.body.status, "ready");
  // Revert to snapshot (orphaning intent.pin.hash), submit tx at a LOWER block number, then mine past pin.number!
  await stack.testClient.revert({ id: snapId });
  const create5Tx = await sendPrepared(admin, create5.body.call as { to: Address; data: Hex });
  await stack.testClient.mine({ blocks: 5 });
  const create5Res = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: create5.body.intentId, transactionHash: create5Tx });
  assert.equal(create5Res.body.status, "settled");

  // Now advance past endTime + SETTLE_WINDOW (7 days), disable sales on V5 registry (authority also expires!), and verify refundExpiredTo still works with ZERO V5 dependency!
  const lot4OnChain = (await stack.publicClient.readContract({ address: auction, abi: sharedHighestBidAuctionV5Abi, functionName: "getLot", args: [4n] })) as { endTime: bigint };
  await stack.writeReg(0, "setSalesEnabled", [ns, false]);
  await stack.testClient.setNextBlockTimestamp({ timestamp: lot4OnChain.endTime + SETTLE_WINDOW + 10n });
  await stack.settle();
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  // Caller-supplied `to` on refund-expired is rejected with 400 invalid_to!
  const refExpBadTo = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/4/refund-expired", {
    expectedLotHash: lot4Hash, to: holderC.address,
  });
  assert.equal(refExpBadTo.status, 400);
  assert.equal(refExpBadTo.body.error, "invalid_to");

  const refExp = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/4/refund-expired", {
    expectedLotHash: lot4Hash,
  });
  assert.equal(refExp.body.status, "ready");
  assert.equal(refExp.body.step, "refundExpiredTo");
  assert.equal(refExp.body.to, memberB.address);
  assert.equal(refExp.body.bidAmount, "10000000");
  assert.equal(refExp.body.pendingRefund, "0");
  assert.equal(refExp.body.amount, "10000000");
  assert.equal(refExp.body.sweepsAllPendingRefunds, true);
  const refExpTx = await sendPrepared(memberB, refExp.body.call as { to: Address; data: Hex });
  await stack.settle();
  // Without hash, refundExpiredTo returns waiting (never hashless shortcut on Refunded)!
  const refExpNoHash = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: refExp.body.intentId });
  assert.equal(refExpNoHash.body.status, "waiting");
  assert.equal(refExpNoHash.body.reason, "transaction_hash_required");
  const refExpRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: refExp.body.intentId, transactionHash: refExpTx });
  assert.equal(refExpRes.body.status, "settled");
  assert.equal((refExpRes.body.executedTerms as { claimedTo: Address; claimedAmount: string }).claimedTo, memberB.address);
  assert.equal((refExpRes.body.executedTerms as { claimedAmount: string }).claimedAmount, "10000000");

  // 8. 18-decimal $USDm + failed-push RefundCredited -> claimRefund(to) completely independent of lots/V5!
  const token18Art = compileTestErc20_18();
  const token18Hash = await walletClient(admin).deployContract({ abi: token18Art.abi, bytecode: token18Art.bytecode, args: [] });
  const token18 = getAddress((await stack.publicClient.waitForTransactionReceipt({ hash: token18Hash })).contractAddress!);
  const reg18Hash = await walletClient(admin).deployContract({
    abi: sharedRegistryV4Abi, bytecode: sharedRegistryV4InitCode,
    args: [admin.address, token18, treasury.address, [checker1.address, checker2.address], 2],
  });
  const reg18Rec = await stack.publicClient.waitForTransactionReceipt({ hash: reg18Hash });
  const reg18 = getAddress(reg18Rec.contractAddress!);
  const auc18Hash = await walletClient(admin).deployContract({
    abi: sharedHighestBidAuctionV5Abi, bytecode: sharedHighestBidAuctionV5InitCode, args: [reg18],
  });
  const auc18 = getAddress((await stack.publicClient.waitForTransactionReceipt({ hash: auc18Hash })).contractAddress!);
  await stack.settle();

  const reg18Code = await stack.publicClient.getCode({ address: reg18 });
  const source18: SharedRegistrySourceV4 = {
    schema: "pirate.shared-registry-source/5", protocolVersion: 5, sourceCommit: v4RegistryArtifact.provenance.commit,
    sourceSha256: sharedRegistryV4Build.sourceSha256, abiSha256: sharedRegistryV4Build.abiSha256, chainId: 31337,
    registry: reg18, runtimeCodeHash: keccak256(reg18Code!),
    deployment: { blockNumber: reg18Rec.blockNumber.toString(), blockHash: reg18Rec.blockHash, transactionHash: reg18Rec.transactionHash },
    constructor: { admin: admin.address, paymentToken: token18, treasury: treasury.address, checkers: [checker1.address, checker2.address], threshold: 2 },
  };
  const ns18 = sharedNamespaceIdFor("reef");
  const curBlock18 = await stack.publicClient.getBlock();
  const att18 = {
    action: AttestationActionV5.Open, namespaceId: ns18, controller: admin.address,
    authorizationHash: keccak256("0x1234"), evidenceHash: keccak256("0x5678"),
    observedAt: curBlock18.timestamp - 60n, validUntil: curBlock18.timestamp + 10n * 86_400n,
    submitBy: curBlock18.timestamp + 3600n, checkerEpoch: 1n, expectedRevision: 0n,
  };
  const sel18 = { ...source18, schema: "pirate.shared-registry-v5-preparation/1" as const };
  const orderedCheckers = [checker1, checker2].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  const sig1 = await orderedCheckers[0]!.signTypedData(attestationTypedDataV5(sharedRegistryV4Abi, sel18, att18));
  const sig2 = await orderedCheckers[1]!.signTypedData(attestationTypedDataV5(sharedRegistryV4Abi, sel18, att18));
  const E18 = 10n ** 18n;
  const zeroBytes32 = `0x${"00".repeat(32)}` as Hex;
  const zeroAddr = "0x0000000000000000000000000000000000000000" as Address;
  const open18 = await walletClient(admin).writeContract({
    address: reg18, abi: sharedRegistryV4Abi, functionName: "openNamespace",
    args: ["reef", att18, [sig1, sig2], {
      operator: admin.address, payee: treasury.address, maxPirateFeeBps: 10_000, royaltyBps: 500,
      totalClaimLimit: 100n, minFreeLabelLength: 8,
      lengthPrices: buildSafeLengthTiers({ minFreeLabelLength: 8, defaultAnnualRenewalPrice: E18 }),
      premiumPrices: [
        { label: "whale", primaryPrice: stack.NOT_FOR_SALE, annualRenewalPrice: E18 },
        { label: "coral", primaryPrice: stack.NOT_FOR_SALE, annualRenewalPrice: E18 },
        { label: "kelp", primaryPrice: stack.NOT_FOR_SALE, annualRenewalPrice: E18 },
      ],
      reservations: [
        { label: "whale", claimant: auc18 },
        { label: "coral", claimant: auc18 },
        { label: "kelp", claimant: auc18 },
      ],
      enableScope: false,
      initialScope: {
        authorization: { namespaceId: ns18, communityId: zeroBytes32, installationId: zeroBytes32, controller: zeroAddr, namespaceAuthorizationHash: zeroBytes32, namespaceAuthorizationRevision: 0n, evidenceHash: zeroBytes32 },
        submitter: zeroAddr, grantSigner: zeroAddr, totalClaimLimit: 0n,
      },
      issuanceEnabled: true, salesEnabled: true,
    }],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: open18 });
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: reg18, abi: sharedRegistryV4Abi, functionName: "setSeller", args: [ns18, auc18, true] }) });
  for (const m of [memberA, memberB]) {
    await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "mint", args: [m.address, 1000n * E18] }) });
    await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(m).writeContract({ address: token18, abi: token18Art.abi, functionName: "approve", args: [auc18, 500n * E18] }) });
  }
  await stack.settle();
  const claimsDb18 = join(dir, "claims18.sqlite");
  const db18 = new DatabaseSync(claimsDb18);
  db18.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db18.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)").run(COMMUNITY_ID, 31337, reg18.toLowerCase(), source18.deployment.blockNumber);
  db18.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES (?, ?, 0, 1, 0, 1, 0)").run("reef", ns18);
  db18.close();
  const makeOpts18 = async (): Promise<Partial<HighestBidAuctionApiOptions>> => {
    const now = await stack.currentNow();
    return {
      claimsDbPath: claimsDb18, auctionAddress: auc18,
      sourceOptions: { rpcUrl: proxyUrl, source: source18, expectedSourceSha256: sharedSourceSha256V4(source18), maxAgeSeconds: 3600, now: () => now },
    };
  };

  // Create 18-decimal lot: startPrice = 100e18, minBidIncrement = 5e18!
  const b18 = await stack.publicClient.getBlock();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const c18 = await callApi("POST", "/api/pirate-names/operator/tlds/reef/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "whale", years: 1, startPrice: String(100n * E18),
    startTime: String(b18.timestamp), endTime: String(b18.timestamp + 3600n), maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500,
  }, {}, await makeOpts18());
  assert.equal(c18.body.status, "ready", JSON.stringify(c18.body));
  const c18Tx = await sendPrepared(admin, c18.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot18Hash = ((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: c18.body.intentId, transactionHash: c18Tx }, {}, await makeOpts18())).body.executedTerms as { lotHash: Hex }).lotHash;

  // MemberA bids 100e18 with WITHHELD hash, then we block transfers to memberA and MemberB outbids at 105e18 (emitting RefundCredited!).
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const deadline18a = (await stack.publicClient.getBlock()).timestamp + 120n;
  const bid18a = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/1/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18Hash, amount: String(100n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String(deadline18a),
  }, {}, await makeOpts18());
  const bid18aTx = await sendPrepared(memberA, bid18a.body.call as { to: Address; data: Hex });
  await stack.settle();

  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, true] }) });
  await stack.settle();

  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const bid18b = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/1/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18Hash, amount: String(105n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  const bid18bTx = await sendPrepared(memberB, bid18b.body.call as { to: Address; data: Hex });
  await stack.settle();
  const bid18bRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid18b.body.intentId, transactionHash: bid18bTx }, {}, await makeOpts18());
  assert.equal(bid18bRes.body.status, "settled");
  assert.equal((bid18bRes.body.executedTerms as { refundMode: string; refundedAmount: string }).refundMode, "credited");
  assert.equal((bid18bRes.body.executedTerms as { refundedAmount: string }).refundedAmount, String(100n * E18));

  // Regression 1 (outbid lost hash): advance past deadline18a while memberA is NO LONGER highestBidder -> auto-discovers canonical BidPlaced and settles cleanly (NEVER paidNothing)!
  await stack.testClient.setNextBlockTimestamp({ timestamp: deadline18a + 10n });
  await stack.settle();
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const withheldOutbid = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: bid18a.body.intentId }, {}, await makeOpts18());
  assert.equal(withheldOutbid.body.status, "settled");
  assert.equal((withheldOutbid.body.confirmedSteps as Array<{ txHash: Hex }>)[0]!.txHash, bid18aTx.toLowerCase());

  // Unblock memberA now so claimRefund(memberA) and refundExpiredTo(lotId, memberA) can transfer back to memberA's own wallet.
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, false] }) });
  await stack.settle();

  // MemberA checks GET listing -> paymentTokenDecimals === 18, minBidIncrement === 5e18, pendingRefund === 100e18.
  const list18 = await callApi("GET", "/api/pirate-names/highest-bid-auctions", undefined, {}, await makeOpts18());
  assert.equal(list18.body.paymentTokenDecimals, 18);
  assert.equal(list18.body.minBidIncrement, String(5n * E18));
  assert.equal(list18.body.pendingRefund, String(100n * E18));

  // Regression 2: caller-supplied `to` on claim-refund is rejected with 400 invalid_to; valid claimRefund(wallet) succeeds; hashless resume stays waiting (no pendingRefunds===0 shortcut)!
  const claimBadTo = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/claim-refund", { to: holderC.address }, {}, await makeOpts18());
  assert.equal(claimBadTo.status, 400);
  assert.equal(claimBadTo.body.error, "invalid_to");

  const claim = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/claim-refund", {}, {}, await makeOpts18());
  assert.equal(claim.body.status, "ready");
  assert.equal(claim.body.step, "claimRefund");
  assert.equal(claim.body.to, memberA.address);
  assert.equal(claim.body.amount, String(100n * E18));
  assert.equal(claim.body.sweepsAllPendingRefunds, true);
  const claimTx = await sendPrepared(memberA, claim.body.call as { to: Address; data: Hex });
  await stack.settle();
  const claimNoHash = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: claim.body.intentId }, {}, await makeOpts18());
  assert.equal(claimNoHash.body.status, "waiting");
  assert.equal(claimNoHash.body.reason, "transaction_hash_required");
  const claimRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: claim.body.intentId, transactionHash: claimTx }, {}, await makeOpts18());
  assert.equal(claimRes.body.status, "settled");
  assert.equal((claimRes.body.executedTerms as { to: Address; amount: string }).to, memberA.address);
  assert.equal((claimRes.body.executedTerms as { amount: string }).amount, String(100n * E18));

  // Create 18-decimal lot 2 ("coral") to test (a) earlier claimTx <= pin.number rejected (409 transaction_mismatch), (b) orphaned pin on claimRefund returns failed / preview_replaced (NO paidNothing), and (c) refundExpiredTo sweeping prior pendingRefund + bidAmount!
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const b18_2 = await stack.publicClient.getBlock();
  const c18_2 = await callApi("POST", "/api/pirate-names/operator/tlds/reef/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "coral", years: 1, startPrice: String(110n * E18),
    startTime: String(b18_2.timestamp), endTime: String(b18_2.timestamp + 3600n), maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500,
  }, {}, await makeOpts18());
  const c18_2Tx = await sendPrepared(admin, c18_2.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot18_2Hash = ((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: c18_2.body.intentId, transactionHash: c18_2Tx }, {}, await makeOpts18())).body.executedTerms as { lotHash: Hex }).lotHash;

  // Block memberA briefly so outbid credits 110e18 to pendingRefunds, then unblock memberA for claiming/sweeping.
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, true] }) });
  await stack.settle();
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const b2a = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18_2Hash, amount: String(110n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  await sendPrepared(memberA, b2a.body.call as { to: Address; data: Hex });
  await stack.settle();
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const b2b = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18_2Hash, amount: String(115n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  await sendPrepared(memberB, b2b.body.call as { to: Address; data: Hex });
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, false] }) });
  await stack.settle();

  // MemberA previews a new 110e18 claimRefund(memberA):
  // (a) Submitting the earlier 100e18 claimTx MUST return 409 transaction_mismatch (receipt_at_or_before_pin)!
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const claim2 = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/claim-refund", {}, {}, await makeOpts18());
  assert.equal(claim2.body.status, "ready");
  assert.equal(claim2.body.amount, String(110n * E18));
  await stack.settle();
  const replayEarlierClaim = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: claim2.body.intentId, transactionHash: claimTx }, {}, await makeOpts18());
  assert.equal(replayEarlierClaim.status, 409);
  assert.equal(replayEarlierClaim.body.error, "transaction_mismatch");

  // (b) Orphaned pin on claimRefund ends cleanly with failed / preview_replaced (NO paidNothing)!
  const snapClaim = await stack.testClient.snapshot();
  await stack.settle();
  const claimOrphan = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/claim-refund", {}, {}, await makeOpts18());
  assert.equal(claimOrphan.body.status, "ready");
  await stack.testClient.revert({ id: snapClaim });
  await stack.testClient.increaseTime({ seconds: 17 });
  await stack.testClient.mine({ blocks: 5 });
  const claimOrphanRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: claimOrphan.body.intentId }, {}, await makeOpts18());
  assert.equal(claimOrphanRes.body.status, "failed");
  assert.equal(claimOrphanRes.body.reason, "preview_replaced");
  assert.equal(claimOrphanRes.body.paidNothing, undefined);

  // (c) MemberA also wins lot 2 at 120e18 (while still holding 110e18 pendingRefund!), warps 7 days, and calls refundExpiredTo -> sweeps 120e18 + 110e18 = 230e18 to memberA!
  const b2aWin = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18_2Hash, amount: String(120n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  await sendPrepared(memberA, b2aWin.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot18_2End = ((await stack.publicClient.readContract({ address: auc18, abi: sharedHighestBidAuctionV5Abi, functionName: "getLot", args: [2n] })) as { endTime: bigint }).endTime;
  await stack.testClient.setNextBlockTimestamp({ timestamp: lot18_2End + SETTLE_WINDOW + 10n });
  await stack.settle();

  const refSweep = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/refund-expired", {
    expectedLotHash: lot18_2Hash,
  }, {}, await makeOpts18());
  assert.equal(refSweep.body.status, "ready");
  assert.equal(refSweep.body.to, memberA.address);
  assert.equal(refSweep.body.bidAmount, String(120n * E18));
  assert.equal(refSweep.body.pendingRefund, String(110n * E18));
  assert.equal(refSweep.body.amount, String(230n * E18));
  assert.equal(refSweep.body.sweepsAllPendingRefunds, true);

  // Competing-refund regression 1: separate claimRefund clears expectedPending (110e18) BEFORE refundExpiredTo executes -> refundExpiredTo sweeps 120e18 and settles cleanly!
  const snapCompete = await stack.testClient.snapshot();
  await sendPrepared(memberA, claim2.body.call as { to: Address; data: Hex });
  const refAfterClaimTx = await sendPrepared(memberA, refSweep.body.call as { to: Address; data: Hex });
  await stack.settle();
  const refAfterClaimRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: refSweep.body.intentId, transactionHash: refAfterClaimTx }, {}, await makeOpts18());
  assert.equal(refAfterClaimRes.body.status, "settled");
  assert.equal((refAfterClaimRes.body.executedTerms as { claimedAmount: string }).claimedAmount, String(120n * E18));

  // Revert to snapCompete, execute full 230e18 sweep on a fresh refundExpiredTo intent, then test competing-refund regression 2!
  await stack.testClient.revert({ id: snapCompete });
  await stack.testClient.increaseTime({ seconds: 5 });
  await stack.settle();
  const refSweep2 = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/2/refund-expired", {
    expectedLotHash: lot18_2Hash,
  }, {}, await makeOpts18());
  const refSweepTx = await sendPrepared(memberA, refSweep2.body.call as { to: Address; data: Hex });
  await stack.settle();
  const refSweepRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: refSweep2.body.intentId, transactionHash: refSweepTx }, {}, await makeOpts18());
  assert.equal(refSweepRes.body.status, "settled");
  assert.equal((refSweepRes.body.executedTerms as { claimedAmount: string; claimedTo: Address }).claimedAmount, String(230n * E18));
  assert.equal((refSweepRes.body.executedTerms as { claimedTo: Address }).claimedTo, memberA.address);

  // Competing-refund regression 2: refSweep2 cleared claim2's original 110e18 pendingRefund; a new smaller 50e18 credit arrives, and executing claim2 (previewed for 110e18) settles cleanly with actual 50e18!
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const b18_3 = await stack.publicClient.getBlock();
  const c18_3 = await callApi("POST", "/api/pirate-names/operator/tlds/reef/highest-bid-auctions/create", {
    enrollmentEpoch: 1, label: "kelp", years: 1, startPrice: String(50n * E18),
    startTime: String(b18_3.timestamp), endTime: String(b18_3.timestamp + 3600n), maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500,
  }, {}, await makeOpts18());
  const c18_3Tx = await sendPrepared(admin, c18_3.body.call as { to: Address; data: Hex });
  await stack.settle();
  const lot18_3Hash = ((await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: c18_3.body.intentId, transactionHash: c18_3Tx }, {}, await makeOpts18())).body.executedTerms as { lotHash: Hex }).lotHash;
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, true] }) });
  await stack.settle();
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const b3a = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/3/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18_3Hash, amount: String(50n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  await sendPrepared(memberA, b3a.body.call as { to: Address; data: Hex });
  await stack.settle();
  currentAuth = { subject: "mem-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const b3b = await callApi("POST", "/api/pirate-names/member/highest-bid-auctions/3/bid", {
    enrollmentEpoch: 1, expectedLotHash: lot18_3Hash, amount: String(55n * E18),
    maxRenewalPrice: String(2n * E18), maxRoyaltyBps: 500, deadline: String((await stack.publicClient.getBlock()).timestamp + 600n),
  }, {}, await makeOpts18());
  await sendPrepared(memberB, b3b.body.call as { to: Address; data: Hex });
  await stack.publicClient.waitForTransactionReceipt({ hash: await walletClient(admin).writeContract({ address: token18, abi: token18Art.abi, functionName: "setBlockRecipient", args: [memberA.address, false] }) });
  await stack.settle();
  currentAuth = { subject: "mem-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const claim2SmallerTx = await sendPrepared(memberA, claim2.body.call as { to: Address; data: Hex });
  await stack.settle();
  const claim2SmallerRes = await callApi("POST", "/api/pirate-names/highest-bid-auctions/resume", { intentId: claim2.body.intentId, transactionHash: claim2SmallerTx }, {}, await makeOpts18());
  assert.equal(claim2SmallerRes.body.status, "settled");
  assert.equal((claim2SmallerRes.body.executedTerms as { amount: string }).amount, String(50n * E18));

  // Verify claims DB was NEVER mutated and handler NEVER sent a write RPC.
  assert.equal(sha256File(claimsDbPath), initialClaimsDigest);
  assert.equal(forbiddenRpcCount, 0);
});
