// Live Anvil V5 + SharedNameFallingAuctionV5 integration tests for the unmounted falling auction API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient, decodeErrorResult, encodeAbiParameters, getAddress, http, keccak256, pad, parseAbi, stringToHex, toEventSelector, type Address, type Hex,
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  ERC20_MIN_ABI, sharedFallingAuctionV5Abi, sharedFallingAuctionV5Build, sharedFallingAuctionV5InitCode,
  v5FallingAuctionArtifact,
} from "../packages/community-names/falling-auction-evidence.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { AttestationActionV5, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import {
  fallingAuctionApi, type FallingAuctionApiOptions, type FallingAuctionAuth,
} from "../services/pirate-falling-auction-api.ts";

const COMMUNITY_ID: Hex = `0x${"cd".repeat(32)}`;
const OTHER_COMMUNITY_ID: Hex = `0x${"ef".repeat(32)}`;
const ORIGIN = "https://community.example";
const MOCK_ERC20_MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"]);

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("Falling auction V5 API: lifecycle, rollback LotMismatch, safe lag, rebind cancel, and security guards", { timeout: 180_000 }, async (t) => {
  // Verify vendored artifact provenance and byte lengths match dual-reviewed PR #7 (803f26643).
  assert.equal(v5FallingAuctionArtifact.provenance.commit, "803f2664352db8900e241ddc4151973ce50ae266");
  assert.equal(v5FallingAuctionArtifact.provenance.tree, "b1565abf4924cfcb755c3c4da614320867e7d92f");
  assert.equal(sharedFallingAuctionV5Build.initCodeBytes, 14575);
  assert.equal(sharedFallingAuctionV5Build.runtimeBytes, 14092);

  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());

  const dir = mkdtempSync(join(tmpdir(), "falling-auction-api-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const storeDbPath = join(dir, "auction-store.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(COMMUNITY_ID, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);

  const { admin, memberA, memberB } = stack.accounts;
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
    ],
  });
  db.prepare(
    "INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES (?, ?, 0, 1, 0, 1, 0)",
  ).run("harbor", ns);
  db.close();

  const initialClaimsDigest = sha256File(claimsDbPath);

  // Dedicated store guard must refuse claims DB.
  assert.throws(() => sqliteFallingAuctionStore(claimsDbPath).get(`0x${"11".repeat(32)}`), /dedicated_auction_store_required/);
  const store = sqliteFallingAuctionStore(storeDbPath);

  const chain = {
    id: 31337,
    name: "anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [stack.rpcUrl] } },
  } as const;
  const walletClient = (acct: typeof admin) => createWalletClient({ chain, account: acct, transport: http(stack.rpcUrl) });

  // Deploy SharedNameFallingAuctionV5 from vendored artifact.
  const deployHash = await walletClient(admin).deployContract({
    abi: sharedFallingAuctionV5Abi,
    bytecode: sharedFallingAuctionV5InitCode,
    args: [stack.registry],
  });
  const deployReceipt = await stack.publicClient.waitForTransactionReceipt({ hash: deployHash });
  assert.equal(deployReceipt.status, "success");
  const auction = getAddress(deployReceipt.contractAddress!);

  // Approve auction as seller and reserve labels to auction on V5 registry.
  await stack.writeReg(0, "setSeller", [ns, auction, true]);
  await stack.writeReg(0, "setReservations", [
    ns,
    ["alpha", "beta", "gamma", "delta"],
    [auction, auction, auction, auction],
  ]);
  // Mint $USDm to memberA and set a partial pre-existing allowance to exercise reset(0) -> approve(maxPrice) -> buy.
  const mintHash = await walletClient(admin).writeContract({
    address: stack.paymentToken, abi: MOCK_ERC20_MINT_ABI, functionName: "mint", args: [memberA.address, 50_000_000n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: mintHash });
  const partialApproveHash = await walletClient(memberA).writeContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 123_456n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: partialApproveHash });
  await stack.settle();

  // Read-only RPC proxy to test safe head lag, placeholder/reverted/mutated receipts, and confirm handler never sends write RPCs.
  let safeLagBlockHex: string | null = null;
  let forkEvent: { height: string; tx: Hex; shiftTime: boolean; served: boolean } | null = null;
  let blockTimestampOverride: { blockNumberHex: string; timestampHex: string } | null = null;
  let receiptOverride: { txHash: string; mode: "placeholder" | "reverted" | "partialLeg2" | "splitLeg1" | "reversedLegs" | "wrongYears" | "wrongLabelHash" | "wrongPrice" | "wrongLotRenewal" | "wrongLotRoyalty" | "refundTransfer" } | null = null;
  let onRpcHook: ((method: string) => void) | null = null;
  let forbiddenRpcCount = 0;
  const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
  const LOT_SETTLED_TOPIC = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotSettled") as never);
  const LOT_CREATED_TOPIC = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotCreated") as never);
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!/^eth_(chainId|get[A-Za-z]+|call|blockNumber)$/.test(rpc.method)) {
      forbiddenRpcCount += 1;
      res.writeHead(403).end();
      return;
    }
    onRpcHook?.(rpc.method);
    const numericHeader = rpc.method === "eth_getBlockByNumber" && rpc.params[0] !== "safe";
    if (rpc.method === "eth_getBlockByNumber" && rpc.params?.[0] === "safe" && safeLagBlockHex) {
      rpc.params[0] = safeLagBlockHex;
    }
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc) });
    const text = await upstream.text();
    // Make the log, receipt and event header agree on a fork, leaving the
    // original safe pin and the final canonicality check untouched.
    if (forkEvent) {
      const forkHash = "0x" + "11".repeat(32);
      const parsed = JSON.parse(text);
      const { result } = parsed;
      if (numericHeader && rpc.params[0] === forkEvent.height && !forkEvent.served) {
        forkEvent.served = true;
        result.hash = forkHash;
        if (forkEvent.shiftTime) result.timestamp = "0x" + (BigInt(result.timestamp) - 1n).toString(16);
      } else if (rpc.method === "eth_getLogs") {
        for (const log of result) if (log.transactionHash === forkEvent.tx) log.blockHash = forkHash;
      } else if (rpc.method === "eth_getTransactionReceipt" && rpc.params[0] === forkEvent.tx) {
        result.blockHash = forkHash;
        for (const log of result.logs) log.blockHash = forkHash;
      }
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(parsed));
      return;
    }
    if (rpc.method === "eth_getBlockByNumber" && blockTimestampOverride && String(rpc.params?.[0] ?? "").toLowerCase() === blockTimestampOverride.blockNumberHex.toLowerCase()) {
      const parsed = JSON.parse(text);
      if (parsed.result) parsed.result.timestamp = blockTimestampOverride.timestampHex;
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(parsed));
      return;
    }
    if (rpc.method === "eth_getTransactionReceipt" && receiptOverride && String(rpc.params?.[0] ?? "").toLowerCase() === receiptOverride.txHash.toLowerCase()) {
      const parsed = JSON.parse(text);
      if (parsed.result) {
        const mode = receiptOverride.mode;
        if (mode === "placeholder") parsed.result.blockHash = `0x${"f".repeat(64)}`;
        else if (mode === "reverted") parsed.result.status = "0x0";
        else if (mode === "partialLeg2") {
          const tLogs = parsed.result.logs.filter((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase());
          if (tLogs.length >= 2) tLogs[1].data = encodeAbiParameters([{ type: "uint256" }], [1n]);
        } else if (mode === "splitLeg1") {
          const tLogs = parsed.result.logs.filter((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase());
          if (tLogs.length >= 1) {
            const orig = BigInt(tLogs[0].data);
            tLogs[0].data = encodeAbiParameters([{ type: "uint256" }], [1n]);
            const extra = { ...tLogs[0], topics: [tLogs[0].topics[0], tLogs[0].topics[1], pad(memberB.address, { size: 32 })], data: encodeAbiParameters([{ type: "uint256" }], [orig - 1n]), logIndex: `0x${(parsed.result.logs.length + 5).toString(16)}` };
            parsed.result.logs.push(extra);
          }
        } else if (mode === "reversedLegs") {
          const idxs = parsed.result.logs.map((l: { topics: string[] }, idx: number) => (l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase() ? idx : -1)).filter((i: number) => i >= 0);
          if (idxs.length >= 2) {
            const a = parsed.result.logs[idxs[0]], b = parsed.result.logs[idxs[1]];
            const [la, lb] = [a.logIndex, b.logIndex];
            parsed.result.logs[idxs[0]] = { ...b, logIndex: la };
            parsed.result.logs[idxs[1]] = { ...a, logIndex: lb };
          }
        } else if (mode === "wrongYears") {
          const sLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === LOT_SETTLED_TOPIC.toLowerCase());
          if (sLog) {
            // years_ is the 5th 32-byte word in LotSettled non-indexed data (tokenId, buyer, recipient, price, years_, annualRenewalPrice, royaltyBps).
            const hex = String(sLog.data).slice(2);
            sLog.data = `0x${hex.slice(0, 4 * 64)}${"0".repeat(63)}5${hex.slice(5 * 64)}`;
          }
        } else if (mode === "wrongLabelHash") {
          const cLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === LOT_CREATED_TOPIC.toLowerCase());
          if (cLog) cLog.topics[3] = `0x${"99".repeat(32)}`;
        } else if (mode === "wrongPrice") {
          const tLogs = parsed.result.logs.filter((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase());
          for (const t of tLogs) t.data = encodeAbiParameters([{ type: "uint256" }], [1n]);
          const sLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === LOT_SETTLED_TOPIC.toLowerCase());
          if (sLog) {
            const hex = String(sLog.data).slice(2);
            sLog.data = `0x${hex.slice(0, 3 * 64)}${"0".repeat(63)}1${hex.slice(4 * 64)}`;
          }
        } else if (mode === "wrongLotRenewal") {
          const sLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === LOT_SETTLED_TOPIC.toLowerCase());
          if (sLog) {
            const hex = String(sLog.data).slice(2);
            sLog.data = `0x${hex.slice(0, 5 * 64)}${(250_000n).toString(16).padStart(64, "0")}${hex.slice(6 * 64)}`;
          }
        } else if (mode === "wrongLotRoyalty") {
          const sLog = parsed.result.logs.find((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === LOT_SETTLED_TOPIC.toLowerCase());
          if (sLog) {
            const hex = String(sLog.data).slice(2);
            sLog.data = `0x${hex.slice(0, 6 * 64)}${(501n).toString(16).padStart(64, "0")}`;
          }
        } else if (mode === "refundTransfer") {
          const tLogs = parsed.result.logs.filter((l: { topics: string[] }) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase());
          if (tLogs.length >= 2) {
            const refund = { ...tLogs[1], topics: [tLogs[1].topics[0], pad(stack.registry, { size: 32 }), pad(memberA.address, { size: 32 })], data: encodeAbiParameters([{ type: "uint256" }], [1n]), logIndex: `0x${(parsed.result.logs.length + 5).toString(16)}` };
            parsed.result.logs.push(refund);
          }
        }
      }
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(parsed));
      return;
    }
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const proxyPort = (proxy.address() as { port: number }).port;
  const proxyRpcUrl = `http://127.0.0.1:${proxyPort}`;

  let currentAuth: FallingAuctionAuth | null = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  let customVerifyCsrf: ((req: Request) => boolean) | undefined;

  const makeOptions = async (overrides: Partial<FallingAuctionApiOptions> = {}): Promise<FallingAuctionApiOptions> => {
    const now = await stack.currentNow();
    return {
      claimsDbPath,
      communityId: COMMUNITY_ID,
      auctionAddress: auction,
      allowedOrigin: ORIGIN,
      sourceOptions: { source: stack.source, expectedSourceSha256: stack.expectedSourceSha256, rpcUrl: proxyRpcUrl, maxAgeSeconds: 3600, now: () => now },
      store,
      authenticate: async () => currentAuth,
      ...(customVerifyCsrf ? { verifyCsrf: customVerifyCsrf } : {}),
      entranceLabel: () => "club",
      ...overrides,
    };
  };

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}, optsOverride: Partial<FallingAuctionApiOptions> = {}) => {
    const req = new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...headers },
      body: JSON.stringify(body),
    });
    const res = await fallingAuctionApi(req, await makeOptions(optsOverride));
    assert.ok(res);
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
  };

  const get = async (path: string, optsOverride: Partial<FallingAuctionApiOptions> = {}) => {
    const req = new Request(`${ORIGIN}${path}`, { method: "GET" });
    const res = await fallingAuctionApi(req, await makeOptions(optsOverride));
    assert.ok(res);
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
  };

  const signAndSend = async (acct: typeof admin, call: { to: Address; data: Hex }) => {
    const hash = await walletClient(acct).sendTransaction({ to: call.to, data: call.data, value: 0n });
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
    return { hash, receipt };
  };
  const getLotHash = async (lotId: bigint) =>
    ((await stack.publicClient.readContract({ address: auction, abi: sharedFallingAuctionV5Abi, functionName: "lotHash", args: [lotId] })) as Hex).toLowerCase() as Hex;

  // 1. Fail-closed CSRF & entrance label ("club") guard.
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address }; // csrfVerified omitted, no verifyCsrf hook
  const csrfFail = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", { enrollmentEpoch: 1, label: "alpha" });
  assert.equal(csrfFail.status, 403);
  assert.equal(csrfFail.body.error, "csrf_failed");

  customVerifyCsrf = () => false;
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const csrfHookFail = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", { enrollmentEpoch: 1, label: "alpha" });
  assert.equal(csrfHookFail.status, 403);
  assert.equal(csrfHookFail.body.error, "csrf_failed");
  customVerifyCsrf = undefined;

  const clubRes = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "club", years: 1, startPrice: "10000000", floorPrice: "2000000",
    startTime: String((await stack.currentNow()) + 10n), endTime: String((await stack.currentNow()) + 1000n),
    maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(clubRes.status, 403);
  assert.equal(clubRes.body.error, "entrance_label_forbidden");

  // 2. Full lifecycle: list (empty) -> createLot preview + sign + resume -> list (1 active) -> member buy (reset -> approve -> buy at midpoint) -> historical settle after endTime.
  const listEmpty = await get("/api/pirate-names/auctions");
  assert.equal(listEmpty.status, 200);
  assert.equal(listEmpty.headers.get("cache-control"), "no-store");
  assert.deepEqual(listEmpty.body.lots, []);

  const now0 = await stack.currentNow();
  const startTime = now0;
  const endTime = now0 + 1000n;
  const startPrice = 10_000_000n;
  const floorPrice = 2_000_000n;

  const createPreview = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "alpha", years: 2, startPrice: String(startPrice), floorPrice: String(floorPrice),
    startTime: String(startTime), endTime: String(endTime), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(createPreview.status, 200);
  assert.equal(createPreview.body.status, "ready");
  assert.equal(createPreview.body.step, "createLot");
  const createIntentId = createPreview.body.intentId as Hex;

  // Test unconfirmed replacement hash preservation before mining safe.
  const fakeUnconfirmed1 = `0x${"aa".repeat(32)}` as Hex;
  const fakeUnconfirmed2 = `0x${"bb".repeat(32)}` as Hex;
  const wait1 = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: fakeUnconfirmed1 });
  assert.equal(wait1.status, 200);
  assert.equal(wait1.body.status, "waiting");
  const wait2 = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: fakeUnconfirmed2 });
  assert.equal(wait2.status, 200);
  assert.deepEqual(wait2.body.pendingTxHashes, [fakeUnconfirmed1, fakeUnconfirmed2]);

  // Explicit mismatched canonical txHash (e.g. partialApproveHash from before pin / wrong contract) returns 409 transaction_mismatch WITHOUT dropping waiting hashes.
  const mismatchRes = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: partialApproveHash });
  assert.equal(mismatchRes.status, 409);
  assert.equal(mismatchRes.body.error, "transaction_mismatch");
  assert.deepEqual(store.get(createIntentId)?.progress.pendingTxHashes, [fakeUnconfirmed1, fakeUnconfirmed2]);

  // Sign & settle createLot.
  const createTx = await signAndSend(admin, createPreview.body.call as { to: Address; data: Hex });
  assert.equal(createTx.receipt.status, "success");
  await stack.settle();

  // Cross-community scope mismatch on resume must return 404 without mutating progress.
  const crossComm = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: createTx.hash }, {}, { communityId: OTHER_COMMUNITY_ID });
  assert.equal(crossComm.status, 404);
  assert.equal(crossComm.body.error, "intent_not_found");

  // Resume createLot on correct scope -> settled with LotCreated executedTerms.
  const createSettled = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: createTx.hash });
  assert.equal(createSettled.status, 200);
  assert.equal(createSettled.body.status, "settled");
  const createdTerms = createSettled.body.executedTerms as Record<string, unknown>;
  assert.equal(createdTerms.kind, "create");
  assert.equal(createdTerms.lotId, "1");
  assert.equal(createdTerms.label, "alpha");
  assert.ok(store.hasTxClaim(31337, createTx.hash));

  // List lots -> shows lot 1 active.
  const listOne = await get("/api/pirate-names/auctions");
  assert.equal(listOne.status, 200);
  assert.equal((listOne.body.lots as unknown[]).length, 1);

  // Advance to falling midpoint (~500s into 1000s auction -> price ~6,000,000).
  await stack.testClient.setNextBlockTimestamp({ timestamp: startTime + 500n });
  await stack.settle();

  // Member buy preview with partial allowance (123,456) -> must return resetAllowance first!
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const nowMid = await stack.currentNow();
  const maxPrice = 7_000_000n;
  const buyDeadline = nowMid + 600n;

  const lot1Hash = await getLotHash(1n);
  // Missing expectedLotHash must fail 400 invalid_expected_lot_hash.
  const missingHashBuy = await post("/api/pirate-names/member/auctions/1/buy", {
    enrollmentEpoch: 1, maxPrice: String(maxPrice), maxRenewalPrice: "300000", maxRoyaltyBps: 600, deadline: String(buyDeadline),
  });
  assert.equal(missingHashBuy.status, 400);
  assert.equal(missingHashBuy.body.error, "invalid_expected_lot_hash");

  const buyPreview1 = await post("/api/pirate-names/member/auctions/1/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot1Hash, maxPrice: String(maxPrice), maxRenewalPrice: "300000", maxRoyaltyBps: 600, deadline: String(buyDeadline),
  });
  assert.equal(buyPreview1.status, 200);
  assert.equal(buyPreview1.body.status, "ready");
  assert.equal(buyPreview1.body.step, "resetAllowance");
  assert.equal(buyPreview1.body.label, "alpha");
  assert.equal(buyPreview1.body.years, 2);
  assert.equal(buyPreview1.body.published, false);
  const buyIntentId = buyPreview1.body.intentId as Hex;

  // Execute reset(0) -> resume -> should return approveAllowance(maxPrice), and NEVER store or claim approval tx!
  const resetTx = await signAndSend(memberA, buyPreview1.body.call as { to: Address; data: Hex });
  assert.equal(resetTx.receipt.status, "success");
  await stack.settle();
  const afterReset = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId, transactionHash: resetTx.hash });
  assert.equal(afterReset.status, 200);
  assert.equal(afterReset.body.status, "ready");
  assert.equal(afterReset.body.step, "approveAllowance");
  assert.equal(store.hasTxClaim(31337, resetTx.hash), false, "reset approval must never be claimed");

  // Execute approve(auction, maxPrice) -> resume -> should return buy call, and NEVER store or claim approval tx!
  const approveTx = await signAndSend(memberA, afterReset.body.call as { to: Address; data: Hex });
  assert.equal(approveTx.receipt.status, "success");
  await stack.settle();
  const afterApprove = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId, transactionHash: approveTx.hash });
  assert.equal(afterApprove.status, 200);
  assert.equal(afterApprove.body.status, "ready");
  assert.equal(afterApprove.body.step, "buy");
  assert.equal(store.hasTxClaim(31337, approveTx.hash), false, "approve tx must never be claimed");

  // Execute buy at falling midpoint, then advance past endTime AND deadline before resuming (historical settlement!).
  const buyTx = await signAndSend(memberA, afterApprove.body.call as { to: Address; data: Hex });
  assert.equal(buyTx.receipt.status, "success");
  const buyBlockBeforeLag = buyTx.receipt.blockNumber;
  await stack.testClient.setNextBlockTimestamp({ timestamp: endTime + 1200n });
  await stack.settle();

  const buySettled = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId, transactionHash: buyTx.hash });
  assert.equal(buySettled.status, 200);
  assert.equal(buySettled.body.status, "settled");
  assert.equal(buySettled.body.published, false);
  assert.equal(buySettled.body.actualBuyer, memberA.address);
  const buyTerms = buySettled.body.executedTerms as Record<string, unknown>;
  assert.equal(buyTerms.kind, "buy");
  assert.equal(buyTerms.buyer, memberA.address);
  assert.equal(buyTerms.recipient, memberA.address);
  assert.equal(buyTerms.published, false);
  const executedPrice = BigInt(buyTerms.price as string);
  assert.ok(executedPrice > floorPrice && executedPrice < startPrice && executedPrice <= maxPrice);

  // Verify residual allowance == maxPrice - executedPrice.
  const residualAllowance = (await stack.publicClient.readContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "allowance", args: [memberA.address, auction],
  })) as bigint;
  assert.equal(residualAllowance, maxPrice - executedPrice);

  // Lagging safe head must re-verify fresh and return waiting (confirmedSteps: []) while preserving permanent claim.
  safeLagBlockHex = `0x${(buyBlockBeforeLag - 1n).toString(16)}`;
  const laggedResume = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(laggedResume.status, 200);
  assert.equal(laggedResume.body.status, "waiting");
  assert.equal(laggedResume.body.outcome, "waiting");
  assert.equal(laggedResume.body.reason, "heads_unsettled");
  assert.deepEqual(laggedResume.body.confirmedSteps, []);
  assert.ok(store.hasTxClaim(31337, buyTx.hash), "lagging safe head must NOT release permanent tx claim");
  safeLagBlockHex = null;

  // Unclosed placeholder blockHash on claimed final tx must also return waiting (NEVER settled!).
  receiptOverride = { txHash: buyTx.hash, mode: "placeholder" };
  const placeholderResume = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(placeholderResume.status, 200);
  assert.equal(placeholderResume.body.status, "waiting");
  assert.equal(placeholderResume.body.outcome, "waiting");
  assert.deepEqual(placeholderResume.body.confirmedSteps, []);

  // Re-inclusion revert on claimed final buy tx when signer actually won lot 1 on-chain MUST return waiting/transaction_hash_required (NEVER failed/paidNothing: true!).
  receiptOverride = { txHash: buyTx.hash, mode: "reverted" };
  const revertedForkResume = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(revertedForkResume.status, 200);
  assert.equal(revertedForkResume.body.status, "waiting");
  assert.equal(revertedForkResume.body.outcome, "waiting");
  assert.equal(revertedForkResume.body.reason, "transaction_hash_required");
  assert.equal(revertedForkResume.body.paidNothing, undefined);
  assert.deepEqual(revertedForkResume.body.confirmedSteps, []);
  receiptOverride = null;

  // Subsequent resume readback after safe catches up re-verifies fresh and returns executedTerms and actualBuyer.
  const readbackSettled = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(readbackSettled.status, 200);
  assert.equal(readbackSettled.body.status, "settled");
  assert.equal(readbackSettled.body.outcome, "done");
  assert.equal(readbackSettled.body.actualBuyer, memberA.address);
  assert.equal((readbackSettled.body.executedTerms as Record<string, unknown>).price, String(executedPrice));

  // 3. Rollback ID-reuse (evm_snapshot / evm_revert): lot 2 for "beta" -> rollback -> lot 2 for "gamma" -> prepared buy & cancelLot for "beta" both revert LotMismatch with zero debit.
  const snapId = (await stack.publicClient.request({ method: "evm_snapshot" as never })) as Hex;
  const t2 = await stack.currentNow();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const betaCreatePrev = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "beta", years: 1, startPrice: "5000000", floorPrice: "1000000",
    startTime: String(t2), endTime: String(t2 + 1000n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(betaCreatePrev.status, 200);
  await signAndSend(admin, betaCreatePrev.body.call as { to: Address; data: Hex });
  await stack.settle();

  // Prepare cancelLot and buy calls for lot 2 ("beta").
  const betaLotHash = await getLotHash(2n);
  const betaCancelPrev = await post("/api/pirate-names/operator/tlds/harbor/auctions/2/cancel", { enrollmentEpoch: 1, expectedLotHash: betaLotHash });
  assert.equal(betaCancelPrev.status, 200);
  const preparedBetaCancelCall = betaCancelPrev.body.call as { to: Address; data: Hex };

  // Give memberB funds + full allowance so member buy preview returns the buy call directly.
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(admin).writeContract({ address: stack.paymentToken, abi: MOCK_ERC20_MINT_ABI, functionName: "mint", args: [memberB.address, 20_000_000n] }),
  });
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberB).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }),
  });
  await stack.settle();

  currentAuth = { subject: "member-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const betaBuyPrev = await post("/api/pirate-names/member/auctions/2/buy", {
    enrollmentEpoch: 1, expectedLotHash: betaLotHash, maxPrice: "6000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(betaBuyPrev.status, 200);
  assert.equal(betaBuyPrev.body.step, "buy");
  const preparedBetaBuyCall = betaBuyPrev.body.call as { to: Address; data: Hex };

  // Revert chain to before lot 2 ("beta") and create lot 2 for "gamma" instead!
  await stack.publicClient.request({ method: "evm_revert" as never, params: [snapId] as never });
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(admin).writeContract({ address: stack.paymentToken, abi: MOCK_ERC20_MINT_ABI, functionName: "mint", args: [memberB.address, 20_000_000n] }),
  });
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberB).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }),
  });
  const t3 = await stack.currentNow();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const gammaCreatePrev = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "gamma", years: 1, startPrice: "5000000", floorPrice: "1000000",
    startTime: String(t3), endTime: String(t3 + 5000n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(gammaCreatePrev.status, 200);
  await signAndSend(admin, gammaCreatePrev.body.call as { to: Address; data: Hex });
  await stack.settle();

  // Stale expectedLotHash ("beta") on reused lot 2 ("gamma") MUST reject 409 lot_mismatch on BOTH buy preview and cancel preview!
  const staleCancelPrev = await post("/api/pirate-names/operator/tlds/harbor/auctions/2/cancel", { enrollmentEpoch: 1, expectedLotHash: betaLotHash });
  assert.equal(staleCancelPrev.status, 409);
  assert.equal(staleCancelPrev.body.error, "lot_mismatch");
  currentAuth = { subject: "member-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const staleBuyPrev = await post("/api/pirate-names/member/auctions/2/buy", {
    enrollmentEpoch: 1, expectedLotHash: betaLotHash, maxPrice: "6000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(staleBuyPrev.status, 409);
  assert.equal(staleBuyPrev.body.error, "lot_mismatch");

  const balBefore = (await stack.publicClient.readContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [memberB.address],
  })) as bigint;

  // Both prepared buy and cancelLot for lot 2 ("beta") MUST revert with exact LotMismatch and zero debit!
  for (const [acctAddr, call] of [[memberB.address, preparedBetaBuyCall], [admin.address, preparedBetaCancelCall]] as const) {
    let errData: Hex | undefined;
    try {
      await stack.publicClient.call({ account: acctAddr, to: call.to, data: call.data });
      assert.fail("expected LotMismatch revert");
    } catch (e) {
      let cur: unknown = e;
      while (cur && typeof cur === "object") {
        const obj = cur as Record<string, unknown>;
        if (typeof obj.data === "string" && /^0x[0-9a-fA-F]{136}$/.test(obj.data)) { errData = obj.data as Hex; break; }
        cur = obj.cause;
      }
      if (!errData) {
        const m = /(0x[0-9a-fA-F]{136})/.exec(String(e));
        errData = m?.[1] as Hex | undefined;
      }
    }
    assert.ok(errData, "expected 68-byte LotMismatch revert data");
    assert.equal(decodeErrorResult({ abi: sharedFallingAuctionV5Abi, data: errData }).errorName, "LotMismatch");
  }
  const balAfter = (await stack.publicClient.readContract({
    address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [memberB.address],
  })) as bigint;
  assert.equal(balAfter, balBefore);

  // 4. BuyingSheet outcomes (late vs failed vs waiting invariant) on lots 3 ("delta") and 4 ("beta").
  const t4 = await stack.currentNow();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const deltaCreate = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "delta", years: 1, startPrice: "4000000", floorPrice: "1000000",
    startTime: String(t4), endTime: String(t4 + 1000n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(deltaCreate.status, 200);
  await signAndSend(admin, deltaCreate.body.call as { to: Address; data: Hex });
  // Ensure memberA has allowance >= 5,000,000 for lot 3.
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }),
  });
  await stack.settle();

  const lot3Hash = await getLotHash(3n);
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const memberADeltaBuy = await post("/api/pirate-names/member/auctions/3/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot3Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(memberADeltaBuy.status, 200);
  const memberADeltaIntentId = memberADeltaBuy.body.intentId as Hex;

  // Member B buys lot 3 first!
  currentAuth = { subject: "member-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const memberBDeltaBuy = await post("/api/pirate-names/member/auctions/3/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot3Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(memberBDeltaBuy.status, 200);
  const memberBDeltaTx = await signAndSend(memberB, memberBDeltaBuy.body.call as { to: Address; data: Hex });
  assert.equal(memberBDeltaTx.receipt.status, "success");

  // While safe lags behind memberB's buy block, memberA resume MUST return waiting/heads_unsettled (NEVER late!).
  safeLagBlockHex = `0x${(memberBDeltaTx.receipt.blockNumber - 1n).toString(16)}`;
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const lateWhileSafeLagged = await post("/api/pirate-names/auctions/resume", { intentId: memberADeltaIntentId });
  assert.equal(lateWhileSafeLagged.status, 200);
  assert.equal(lateWhileSafeLagged.body.status, "waiting");
  assert.equal(lateWhileSafeLagged.body.outcome, "waiting");
  assert.equal(lateWhileSafeLagged.body.reason, "heads_unsettled");
  safeLagBlockHex = null;
  await stack.settle();

  // Once lot 3 is canonically sold to memberB at safe with zero pending buy txs, memberA resume returns late with actualBuyer and paidNothing: true.
  const lateCanonical = await post("/api/pirate-names/auctions/resume", { intentId: memberADeltaIntentId });
  assert.equal(lateCanonical.status, 200);
  assert.equal(lateCanonical.body.status, "late");
  assert.equal(lateCanonical.body.outcome, "late");
  assert.equal(lateCanonical.body.actualBuyer, memberB.address);
  assert.equal(lateCanonical.body.paidNothing, true);

  // Even after lot 3 is sold at safe, if memberA has an unverified pending buy tx, resume MUST stay waiting!
  const fakePendingBuy = `0x${"cc".repeat(32)}` as Hex;
  const lateWhilePendingTx = await post("/api/pirate-names/auctions/resume", { intentId: memberADeltaIntentId, transactionHash: fakePendingBuy });
  assert.equal(lateWhilePendingTx.status, 200);
  assert.equal(lateWhilePendingTx.body.status, "waiting");
  assert.equal(lateWhilePendingTx.body.outcome, "waiting");
  assert.equal(lateWhilePendingTx.body.reason, "receipt_unconfirmed");

  // Create lot 4 for "beta" that expires unsold -> test not_sold in GET /auctions and failed/paidNothing in resume.
  const t5 = await stack.currentNow();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const betaExpireCreate = await post("/api/pirate-names/operator/tlds/harbor/auctions/create", {
    enrollmentEpoch: 1, label: "beta", years: 1, startPrice: "4000000", floorPrice: "1000000",
    startTime: String(t5), endTime: String(t5 + 200n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(betaExpireCreate.status, 200);
  await signAndSend(admin, betaExpireCreate.body.call as { to: Address; data: Hex });
  await stack.settle();

  const lot4Hash = await getLotHash(4n);
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const memberABetaBuy = await post("/api/pirate-names/member/auctions/4/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot4Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(memberABetaBuy.status, 200);
  const memberABetaIntentId = memberABetaBuy.body.intentId as Hex;

  // Test expired-buy resume blocking BEFORE handing out approveAllowance (409 deadline_passed).
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 0n] }),
  });
  await stack.settle();
  const shortDeadline = (await stack.currentNow()) + 65n;
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const expiredBuyPrev = await post("/api/pirate-names/member/auctions/4/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot4Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String(shortDeadline),
  });
  assert.equal(expiredBuyPrev.status, 200);
  assert.equal(expiredBuyPrev.body.step, "approveAllowance");
  const expiredBuyIntentId = expiredBuyPrev.body.intentId as Hex;

  // Advance past shortDeadline while lot 4 is STILL active (t5 + 100 < t5 + 200): resume MUST block approveAllowance handoff and return failed/deadline_passed/paidNothing: true once safe passes deadline!
  await stack.testClient.setNextBlockTimestamp({ timestamp: shortDeadline + 10n });
  await stack.settle();
  const expiredResume = await post("/api/pirate-names/auctions/resume", { intentId: expiredBuyIntentId });
  assert.equal(expiredResume.status, 200);
  assert.equal(expiredResume.body.status, "failed");
  assert.equal(expiredResume.body.outcome, "failed");
  assert.equal(expiredResume.body.reason, "deadline_passed");
  assert.equal(expiredResume.body.paidNothing, true);
  assert.equal(expiredResume.body.call, undefined);

  // Advance past lot 4 endTime so it ends unsold (lot 2 "gamma" remains active until t3 + 5000).
  await stack.testClient.setNextBlockTimestamp({ timestamp: t5 + 300n });
  await stack.settle();

  const failedExpired = await post("/api/pirate-names/auctions/resume", { intentId: memberABetaIntentId });
  assert.equal(failedExpired.status, 200);
  assert.equal(failedExpired.body.status, "failed");
  assert.equal(failedExpired.body.outcome, "failed");
  assert.equal(failedExpired.body.reason, "auction_ended");
  assert.equal(failedExpired.body.paidNothing, true);

  // 5. Rebind namespace -> old lot 2 ("gamma") rejected with 409 binding_changed on member buy, YET operator cancelLot still succeeds!
  const nowRebind = await stack.currentNow();
  const checkerEpoch = (await stack.publicClient.readContract({
    address: stack.registry, abi: (await stack.sourceOptions()).abi ?? (await import("../packages/community-names/v4-source.ts")).sharedRegistryV4Abi,
    functionName: "checkerEpoch",
  } as never)) as bigint;
  const rebindAtt = {
    action: AttestationActionV5.Rebind,
    namespaceId: ns,
    controller: admin.address,
    authorizationHash: keccak256(stringToHex("harbor-rebind-2")),
    evidenceHash: keccak256(stringToHex("harbor-rebind-2-ev")),
    observedAt: nowRebind,
    validUntil: nowRebind + 7n * 86400n,
    submitBy: nowRebind + 3600n,
    checkerEpoch,
    expectedRevision: 1n,
  };
  const rebindSigs = await stack.signAttestation(rebindAtt);
  await stack.writeReg(0, "rebindNamespace", [rebindAtt, rebindSigs, admin.address, stack.accounts.treasury.address, 100_000n]);
  await stack.settle();

  const gammaLotHash = await getLotHash(2n);
  currentAuth = { subject: "member-b", role: "member", wallet: memberB.address, csrfVerified: true };
  const buyAfterRebind = await post("/api/pirate-names/member/auctions/2/buy", {
    enrollmentEpoch: 1, expectedLotHash: gammaLotHash, maxPrice: "6000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 600n),
  });
  assert.equal(buyAfterRebind.status, 409);
  assert.equal(buyAfterRebind.body.error, "binding_changed");

  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const cancelAfterRebind = await post("/api/pirate-names/operator/tlds/harbor/auctions/2/cancel", { enrollmentEpoch: 1, expectedLotHash: gammaLotHash });
  assert.equal(cancelAfterRebind.status, 200);
  assert.equal(cancelAfterRebind.body.status, "ready");
  assert.equal(cancelAfterRebind.body.step, "cancelLot");
  const cancelTx = await signAndSend(admin, cancelAfterRebind.body.call as { to: Address; data: Hex });
  assert.equal(cancelTx.receipt.status, "success");
  await stack.settle();
  const cancelSettled = await post("/api/pirate-names/auctions/resume", {
    intentId: cancelAfterRebind.body.intentId, transactionHash: cancelTx.hash,
  });
  assert.equal(cancelSettled.status, 200);
  assert.equal(cancelSettled.body.status, "settled");
  assert.equal((cancelSettled.body.executedTerms as Record<string, unknown>).kind, "cancel");

  // Verify GET /api/pirate-names/auctions reports all ended lot states accurately:
  // lot 1: sold (actualBuyer = memberA), lot 2: cancelled, lot 3: sold (actualBuyer = memberB), lot 4: not_sold.
  const finalList = await get("/api/pirate-names/auctions");
  assert.equal(finalList.status, 200);
  const lots = finalList.body.lots as Array<Record<string, unknown>>;
  const byId = new Map(lots.map((l) => [String(l.lotId), l]));
  assert.equal(byId.get("1")?.lotState, "sold");
  assert.equal(byId.get("1")?.actualBuyer, memberA.address);
  assert.equal(byId.get("2")?.lotState, "cancelled");
  assert.equal(byId.get("2")?.actualBuyer, null);
  assert.equal(byId.get("3")?.lotState, "sold");
  assert.equal(byId.get("3")?.actualBuyer, memberB.address);
  assert.equal(byId.get("4")?.lotState, "not_sold");
  assert.equal(byId.get("4")?.actualBuyer, null);

  assert.equal(byId.get("1")?.completedAt, String((await stack.publicClient.getBlock({ blockNumber: buyBlockBeforeLag })).timestamp));
  assert.equal(byId.get("4")?.completedAt, null);
  receiptOverride = { txHash: buyTx.hash, mode: "wrongPrice" };
  const disputed = await get("/api/pirate-names/auctions");
  receiptOverride = null;
  const sale = (disputed.body.lots as Array<Record<string, unknown>>).find(l => l.lotId === "1");
  assert.equal(sale?.lotState, "sold");
  assert.equal(sale?.actualBuyer, null);
  assert.equal(sale?.completedAt, null);

  const listingAt = async (height: bigint) => {
    safeLagBlockHex = "0x" + height.toString(16);
    try {
      const response = await get("/api/pirate-names/auctions?tld=harbor");
      assert.equal(response.status, 200);
      assert.equal((response.body.checkedBlock as { number: string }).number, String(height));
      const rows = response.body.lots as Array<Record<string, unknown>>;
      return new Map(rows.map(row => [String(row.lotId), row]));
    } finally {
      safeLagBlockHex = null;
      blockTimestampOverride = null;
      forkEvent = null;
    }
  };
  const cancelHeight = cancelTx.receipt.blockNumber;
  const cancelHeader = await stack.publicClient.getBlock({ blockNumber: cancelHeight });
  const canonical = await listingAt(cancelHeight + 1n);
  assert.equal(canonical.get("2")?.completedAt, String(cancelHeader.timestamp));
  assert.ok(canonical.get("2")?.createdBlockNumber);
  await t.test("a cancellation before verified creation cannot supply a date", async () => {
    blockTimestampOverride = { blockNumberHex: "0x" + cancelHeight.toString(16), timestampHex: "0x1" };
    const rows = await listingAt(cancelHeight + 1n);
    assert.deepEqual(rows.get("1"), canonical.get("1"));
    assert.deepEqual(rows.get("2"), { ...canonical.get("2"), completedAt: null });
  });
  await t.test("a cancellation on a conflicting parent cannot supply a date", async () => {
    forkEvent = { height: "0x" + cancelHeight.toString(16), tx: cancelTx.hash, shiftTime: true, served: false };
    const rows = await listingAt(cancelHeight + 1n);
    assert.deepEqual(rows.get("1"), canonical.get("1"));
    assert.deepEqual(rows.get("2"), { ...canonical.get("2"), completedAt: null });
  });
  const saleHeight = memberBDeltaTx.receipt.blockNumber;
  for (const pin of [saleHeight, saleHeight + 1n]) {
    await t.test(`a fork at the ${pin === saleHeight ? "pin" : "parent"} cannot identify a buyer or change an active lot`, async () => {
      const sound = await listingAt(pin);
      assert.equal(sound.get("2")?.lotState, "active");
      assert.equal(sound.get("3")?.actualBuyer, memberB.address);
      assert.equal(sound.get("3")?.completedAt, String((await stack.publicClient.getBlock({ blockNumber: saleHeight })).timestamp));
      forkEvent = { height: "0x" + saleHeight.toString(16), tx: memberBDeltaTx.hash, shiftTime: false, served: false };
      const rows = await listingAt(pin);
      assert.deepEqual(rows.get("2"), sound.get("2"));
      assert.deepEqual(rows.get("3"), { ...sound.get("3"), actualBuyer: null, completedAt: null });
    });
  }

  // 6. Round 1 & Round 2 review regression checks:
  // (a) Invalid runtime auth.role rejected with 403 forbidden on BOTH POST and GET /auctions.
  currentAuth = { subject: "bad-role", role: "superuser" as never, wallet: memberA.address, csrfVerified: true };
  const badRoleRes = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(badRoleRes.status, 403);
  assert.equal(badRoleRes.body.error, "forbidden");
  const badRoleGet = await get("/api/pirate-names/auctions");
  assert.equal(badRoleGet.status, 403);
  assert.equal(badRoleGet.body.error, "forbidden");

  // (b) Exact ordered two-leg Transfer, net-delta refund rejection, falling-price schedule, lot caps, LotSettled.years_, & LotCreated.labelHash rejection.
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  for (const mode of ["partialLeg2", "splitLeg1", "reversedLegs", "refundTransfer", "wrongYears", "wrongPrice", "wrongLotRenewal", "wrongLotRoyalty"] as const) {
    receiptOverride = { txHash: buyTx.hash, mode };
    const badReceipt = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
    assert.equal(badReceipt.status, 409, `expected 409 for ${mode}`);
    assert.equal(badReceipt.body.error, "transaction_mismatch");
  }
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  receiptOverride = { txHash: createTx.hash, mode: "wrongLabelHash" };
  const badLabelHash = await post("/api/pirate-names/auctions/resume", { intentId: createIntentId, transactionHash: createTx.hash });
  assert.equal(badLabelHash.status, 409);
  assert.equal(badLabelHash.body.error, "transaction_mismatch");
  // Operator cancelLot canonical revert returns failed (not waiting).
  receiptOverride = { txHash: cancelTx.hash, mode: "reverted" };
  const revertedCancel = await post("/api/pirate-names/auctions/resume", { intentId: cancelAfterRebind.body.intentId });
  assert.equal(revertedCancel.status, 200);
  assert.equal(revertedCancel.body.status, "failed");
  assert.equal(revertedCancel.body.reason, "transaction_reverted");
  receiptOverride = null;

  // (c) Multi-rollback alternating winner A -> B -> A (listClaims) & concurrent version_conflict when saving waiting hash during settled A.
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const altWaitingHash = `0x${"dd".repeat(32)}` as Hex;
  receiptOverride = { txHash: buyTx.hash, mode: "reverted" };
  const revertedWithAlt = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId, transactionHash: altWaitingHash });
  assert.equal(revertedWithAlt.status, 200);
  assert.equal(revertedWithAlt.body.status, "waiting");
  assert.deepEqual(revertedWithAlt.body.pendingTxHashes, [altWaitingHash]);
  receiptOverride = null;

  // Simulate B claimed after A (both claims on disk), then B reverts while A is confirmed again -> listClaims recovers A and returns settled!
  const fakeClaimB = `0x${"fe".repeat(32)}` as Hex;
  const curBuySnap = store.get(buyIntentId)!;
  const claimBAdv = store.advance(curBuySnap, { pendingTxHashes: [], claimedFinalTxHash: fakeClaimB }, { chainId: 31337, txHash: fakeClaimB, kind: "buy" });
  assert.equal(claimBAdv.ok, true);
  assert.equal(store.listClaims(buyIntentId).length, 2);
  const recoverARes = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(recoverARes.status, 200);
  assert.equal(recoverARes.body.status, "settled");
  assert.equal(store.get(buyIntentId)?.progress.claimedFinalTxHash, buyTx.hash.toLowerCase());

  // Concurrent version_conflict while saving waiting hash during settled A MUST return 409 version_conflict (not silently drop!).
  let bumpedDuringSettled = false;
  onRpcHook = (method) => {
    if (!bumpedDuringSettled && method === "eth_getTransactionReceipt") {
      bumpedDuringSettled = true;
      const s = store.get(buyIntentId)!;
      store.advance(s, { pendingTxHashes: [`0x${"f1".repeat(32)}` as Hex], claimedFinalTxHash: s.progress.claimedFinalTxHash });
    }
  };
  const conflictSaveRes = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId, transactionHash: `0x${"f2".repeat(32)}` });
  onRpcHook = null;
  assert.equal(conflictSaveRes.status, 409);
  assert.equal(conflictSaveRes.body.error, "version_conflict");

  // Historical readback for same subject still works even after relinking wallet to memberB!
  currentAuth = { subject: "member-a", role: "member", wallet: memberB.address, csrfVerified: true };
  const relinkedReadback = await post("/api/pirate-names/auctions/resume", { intentId: buyIntentId });
  assert.equal(relinkedReadback.status, 200);
  assert.equal(relinkedReadback.body.status, "settled");

  // (d) Concurrent store mutation during resume blocks false paidNothing (returns waiting / progress_changed).
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  let mutatedOnce = false;
  onRpcHook = (method) => {
    if (!mutatedOnce && method === "eth_getBlockByNumber") {
      mutatedOnce = true;
      const snap = store.get(memberABetaIntentId);
      if (snap && snap.progress.pendingTxHashes.length === 0) {
        store.advance(snap, { pendingTxHashes: [`0x${"ee".repeat(32)}` as Hex], claimedFinalTxHash: null });
      }
    }
  };
  const concurrentRes = await post("/api/pirate-names/auctions/resume", { intentId: memberABetaIntentId });
  onRpcHook = null;
  assert.equal(concurrentRes.status, 200);
  assert.equal(concurrentRes.body.status, "waiting");
  assert.equal(concurrentRes.body.reason, "progress_changed");

  // Verify claims DB bytes completely untouched by all API calls so far before adding cove test fixture.
  assert.equal(sha256File(claimsDbPath), initialClaimsDigest);

  // (e) Relinked wallet blocked from receiving fresh call (403 wallet_mismatch), and disabled sales blocks approveAllowance (409 sales_disabled).
  const { namespaceId: ns2 } = await stack.admitTld({
    tld: "cove", communityId: COMMUNITY_ID, authTag: "cove-auth", scopeTag: "cove-scope", salesEnabled: true, royaltyBps: 500,
    premiumLabels: [{ label: "wave", price: stack.NOT_FOR_SALE, renewalPrice: 100_000n }],
  });
  const db2 = new DatabaseSync(claimsDbPath);
  db2.prepare("INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES (?, ?, 1, 1, 0, 1, 0)").run("cove", ns2);
  db2.close();
  const postCoveClaimsDigest = sha256File(claimsDbPath);
  await stack.writeReg(0, "setSeller", [ns2, auction, true]);
  await stack.writeReg(0, "setReservations", [ns2, ["wave"], [auction]]);
  await stack.settle();
  const t6 = await stack.currentNow();
  currentAuth = { subject: "op-1", role: "operator", wallet: admin.address, csrfVerified: true };
  const waveCreate = await post("/api/pirate-names/operator/tlds/cove/auctions/create", {
    enrollmentEpoch: 1, label: "wave", years: 1, startPrice: "4000000", floorPrice: "1000000",
    startTime: String(t6), endTime: String(t6 + 2000n), maxRenewalPrice: "200000", maxRoyaltyBps: 500,
  });
  assert.equal(waveCreate.status, 200);
  await signAndSend(admin, waveCreate.body.call as { to: Address; data: Hex });
  await stack.settle();

  const lot5Hash = await getLotHash(5n);
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const waveBuyPrev = await post("/api/pirate-names/member/auctions/5/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot5Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 1000n),
  });
  assert.equal(waveBuyPrev.status, 200);
  assert.equal(waveBuyPrev.body.step, "approveAllowance");
  const waveIntentId = waveBuyPrev.body.intentId as Hex;

  // Relinked wallet cannot receive fresh approveAllowance call for memberA's intent.
  currentAuth = { subject: "member-a", role: "member", wallet: memberB.address, csrfVerified: true };
  const relinkedCallRes = await post("/api/pirate-names/auctions/resume", { intentId: waveIntentId });
  assert.equal(relinkedCallRes.status, 403);
  assert.equal(relinkedCallRes.body.error, "wallet_mismatch");

  // Disable sales on cove -> both buy preview and buy resume MUST reject 409 sales_disabled BEFORE handing out approveAllowance!
  await stack.writeReg(0, "setSalesEnabled", [ns2, false]);
  await stack.settle();
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const disabledPreview = await post("/api/pirate-names/member/auctions/5/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot5Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String((await stack.currentNow()) + 1000n),
  });
  assert.equal(disabledPreview.status, 409);
  assert.equal(disabledPreview.body.error, "sales_disabled");
  const disabledResume = await post("/api/pirate-names/auctions/resume", { intentId: waveIntentId });
  assert.equal(disabledResume.status, 409);
  assert.equal(disabledResume.body.error, "sales_disabled");

  // (f) Chain-proven paidNothing rule: reverted buy while lot 5 is Active and safe.timestamp <= deadline returns waiting/deadline_not_elapsed (no paidNothing); after safe passes deadline returns failed + paidNothing: true.
  await stack.writeReg(0, "setSalesEnabled", [ns2, true]);
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 10_000_000n] }),
  });
  await stack.settle();
  const revDeadline = (await stack.currentNow()) + 120n;
  currentAuth = { subject: "member-a", role: "member", wallet: memberA.address, csrfVerified: true };
  const revBuyPrev = await post("/api/pirate-names/member/auctions/5/buy", {
    enrollmentEpoch: 1, expectedLotHash: lot5Hash, maxPrice: "5000000", maxRenewalPrice: "200000", maxRoyaltyBps: 500, deadline: String(revDeadline),
  });
  assert.equal(revBuyPrev.status, 200);
  assert.equal(revBuyPrev.body.step, "buy");
  const revBuyIntentId = revBuyPrev.body.intentId as Hex;
  // Drop allowance to 0 so the signed buy tx reverts on-chain while lot 5 remains Active and safe.timestamp <= revDeadline.
  await stack.publicClient.waitForTransactionReceipt({
    hash: await walletClient(memberA).writeContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "approve", args: [auction, 0n] }),
  });
  const revCall = revBuyPrev.body.call as { to: Address; data: Hex };
  const revHash = await walletClient(memberA).sendTransaction({ to: revCall.to, data: revCall.data, value: 0n, gas: 500_000n });
  const revReceipt = await stack.publicClient.waitForTransactionReceipt({ hash: revHash });
  assert.equal(revReceipt.status, "reverted");
  await stack.settle();

  const beforeDeadlineRes = await post("/api/pirate-names/auctions/resume", { intentId: revBuyIntentId, transactionHash: revHash });
  assert.equal(beforeDeadlineRes.status, 200);
  assert.equal(beforeDeadlineRes.body.status, "waiting");
  assert.equal(beforeDeadlineRes.body.outcome, "waiting");
  assert.equal(beforeDeadlineRes.body.reason, "deadline_not_elapsed");
  assert.equal(beforeDeadlineRes.body.paidNothing, undefined);

  // Advance safe past revDeadline (lot 5 still Active until t6 + 2000): now chain proves buy can never succeed -> failed + paidNothing: true.
  await stack.testClient.setNextBlockTimestamp({ timestamp: revDeadline + 10n });
  await stack.settle();
  const afterDeadlineRes = await post("/api/pirate-names/auctions/resume", { intentId: revBuyIntentId });
  assert.equal(afterDeadlineRes.status, 200);
  assert.equal(afterDeadlineRes.body.status, "failed");
  assert.equal(afterDeadlineRes.body.outcome, "failed");
  assert.equal(afterDeadlineRes.body.reason, "deadline_passed");
  assert.equal(afterDeadlineRes.body.paidNothing, true);

  // (g) Final closing regressions:
  // 1. Absent lot (LOT_STATUS.None) before deadline returns waiting/lot_not_confirmed (no paidNothing), then settles once lot & tx confirm!
  const absentIntentId = `0x${"77".repeat(32)}` as Hex;
  const curHead = await stack.publicClient.getBlock({ blockTag: "safe" });
  const revStored = store.get(revBuyIntentId)!;
  assert.equal(revStored.payload.kind, "buy");
  const absentIntent = store.create({
    intentId: absentIntentId,
    scope: revStored.scope,
    payload: { ...revStored.payload, lotId: 99n, deadline: curHead.timestamp + 600n, lotEndTime: curHead.timestamp + 1000n },
    pin: { number: curHead.number, hash: curHead.hash },
    createdAtMs: Date.now(),
  });
  const absentRes = await post("/api/pirate-names/auctions/resume", { intentId: absentIntent.intentId });
  assert.equal(absentRes.status, 200);
  assert.equal(absentRes.body.status, "waiting");
  assert.equal(absentRes.body.reason, "lot_not_confirmed");
  assert.equal(absentRes.body.paidNothing, undefined);

  // 2. Orphaned pin re-inclusion below intent.pin.number proceeds to full verification & settles; canonical pin below rejects 409.
  const buyIntentStored = store.get(buyIntentId)!;
  const orphanStore = sqliteFallingAuctionStore(join(dir, "orphan-store.sqlite"));
  const orphanedPinId = `0x${"88".repeat(32)}` as Hex;
  const orphanTargetBlock = buyTx.receipt.blockNumber + 1n;
  orphanStore.create({
    intentId: orphanedPinId,
    scope: buyIntentStored.scope,
    payload: buyIntentStored.payload,
    pin: { number: orphanTargetBlock, hash: `0x${"12".repeat(32)}` as Hex }, // differs from canonical block hash -> proven orphaned pin!
    createdAtMs: Date.now(),
  });
  const orphanReincRes = await post("/api/pirate-names/auctions/resume", { intentId: orphanedPinId, transactionHash: buyTx.hash }, {}, { store: orphanStore });
  assert.equal(orphanReincRes.status, 200);
  assert.equal(orphanReincRes.body.status, "settled");

  // 3. Receipt with execTs > payload.deadline rejected with 409 transaction_mismatch (even though historical safe reads after deadline pass!).
  blockTimestampOverride = { blockNumberHex: `0x${buyTx.receipt.blockNumber.toString(16)}`, timestampHex: `0x${(buyDeadline + 1n).toString(16)}` };
  const pastDeadlineRes = await post("/api/pirate-names/auctions/resume", { intentId: orphanedPinId }, {}, { store: orphanStore });
  blockTimestampOverride = null;
  assert.equal(pastDeadlineRes.status, 409);
  assert.equal(pastDeadlineRes.body.error, "transaction_mismatch");

  // 7. Verify zero write RPCs from API handler and claims DB bytes untouched after cove fixture setup.
  assert.equal(forbiddenRpcCount, 0);
  assert.equal(sha256File(claimsDbPath), postCoveClaimsDigest);
});
