import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient, encodeFunctionData, http, numberToHex, toEventSelector,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { communityRuntime } from "./community-runtime.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { createEd25519TokenVerifier } from "../services/pirate-name-claim-auth.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sharedFallingAuctionV5Abi as abi, sharedFallingAuctionV5InitCode } from "../packages/community-names/falling-auction-evidence.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { fallingAuctionApi } from "../services/pirate-falling-auction-api.ts";

test("falling GET walks pinned lot IDs and proves completion from bounded logs", { timeout: 120_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "falling-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const claimsDbPath = join(dir, "claims.sqlite"), store = sqliteFallingAuctionStore(join(dir, "intent.sqlite"));
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, 31337, ?, ?, 0)")
    .run(communityId, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  const { admin, memberA } = stack.accounts;
  const operator = createWalletClient({ account: admin, chain: foundry, transport: http(stack.rpcUrl) });
  const receipt = async (hash: Hex) => {
    const r = await stack.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    return r;
  };
  const auction = (await receipt(await operator.deployContract({
    abi, bytecode: sharedFallingAuctionV5InitCode, args: [stack.registry],
  }))).contractAddress!;
  const write = async (functionName: string, args: unknown[]) =>
    receipt(await operator.writeContract({ address: auction, abi, functionName, args }));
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

  const create = async (ns: Hex) => {
    const now = await stack.currentNow();
    return write("createLot", [ns, "anchor", 1, 10_000_000n, 2_000_000n, now, now + 3600n, 200_000n, 500]);
  };
  const cancel = async (id: bigint) => {
    const hash = await stack.publicClient.readContract({ address: auction, abi, functionName: "lotHash", args: [id] });
    return write("cancelLot", [id, hash]);
  };
  await create(harbor);
  const cancelled = await cancel(1n);
  const relisted = await create(harbor);
  for (let i = 3n; i <= 22n; i++) {
    await create(pier);
    await cancel(i);
  }
  await stack.settle();

  // Mutate only the read provider. The signed session, token, database and lots are real.
  let fault = "", changedBlock = "", lotCalls = 0, logCalls = 0, widest = 0n;
  const getLot = encodeFunctionData({ abi, functionName: "getLot", args: [1n] }).slice(0, 10);
  const cancelledTopic = toEventSelector("LotCancelled(uint256,address,bool)");
  const replace = () => db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1 WHERE tld='harbor'");
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { method, params } = JSON.parse(body);
    if (method === "eth_call" && params[0].data.startsWith(getLot)) lotCalls++;
    const upstream = await fetch(stack.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
    const rpc = JSON.parse(await upstream.text());
    if (method === "eth_getBlockByNumber" && params[0] === changedBlock) rpc.result.hash = "0x" + "11".repeat(32);
    if (method === "eth_getLogs") {
      logCalls++;
      const width = BigInt(params[0].toBlock) - BigInt(params[0].fromBlock) + 1n;
      if (width > widest) widest = width;
      if (fault === "replace") replace();
      if (fault === "missing") rpc.result = [];
      const event = rpc.result.find((log: { topics: Hex[] }) => log.topics[0] === cancelledTopic);
      if (event && fault === "wrong transaction") event.transactionHash = relisted.transactionHash;
      if (event && fault === "duplicate") rpc.result.push(event);
    }
    if (method === "eth_getTransactionReceipt" && params[0] === cancelled.transactionHash && fault === "failed") {
      rpc.result.status = "0x0";
    }
    res.setHeader("content-type", "application/json").end(JSON.stringify(rpc));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const rpcUrl = `http://127.0.0.1:${address.port}`;
  const origin = "https://community.example";
  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());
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
  const viaProxy = async (query: string, status = 200, signedIn = true) => {
    lotCalls = logCalls = 0;
    const request = new Request(origin + "/api/pirate-names/auctions?" + query, { headers: signedIn ? { cookie } : {} });
    const response = await pirateNamesCommunityProxyApi(request, {
      db: runtime.db, context, proxyConfig: {
        communityId, issuer, audience, signingKeyPem, claimServiceBaseUrl: "https://claims.example",
        fetch: async (input, init) => {
          forwarded++;
          const result = await fallingAuctionApi(new Request(input, init), {
            claimsDbPath, communityId, store, auctionAddress: auction, allowedOrigin: origin,
            sourceOptions: { ...await stack.sourceOptions(), rpcUrl }, entranceLabel: () => null,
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
    const page = await response.json() as {
      checkedBlock: { number: string }; nextCursor: string | null;
      lots: Array<{ lotId: string; label: string; enrollmentEpoch: number; lotState: string; completedAt: string | null; createdTxHash: Hex | null }>;
    };
    assert.equal(response.status, status, JSON.stringify(page));
    return page;
  };

  await t.test("only authenticated, single-valued listing parameters reach the service", async () => {
    const before = forwarded;
    await viaProxy("limit=1", 401, false);
    for (const query of ["wallet=x", "extra=1", "tld=", "tld=pier&tld=harbor", "limit=1&limit=2", "cursor=x&cursor=y"]) {
      await viaProxy(query, 400);
    }
    assert.equal(forwarded, before);
    for (const query of ["limit=0", "limit=21", "limit=01", "cursor=bad"]) await viaProxy(query, 400);
  });
  await t.test("a filtered gap continues at the same checked block through a relist and head advance", async () => {
    const gap = await viaProxy("tld=HARBOR");
    assert.deepEqual(gap.lots, []);
    assert.ok(gap.nextCursor);
    assert.equal(lotCalls, 20);
    assert.equal(logCalls, 0);
    const query = "tld=harbor&limit=1&cursor=" + gap.nextCursor;
    await cancel(2n);
    await stack.settle();
    const page = await viaProxy(query);
    assert.deepEqual(page.checkedBlock, gap.checkedBlock);
    assert.equal(lotCalls, 1);
    assert.deepEqual(page.lots.map(l => [l.lotId, l.label, l.enrollmentEpoch, l.lotState, l.completedAt, l.createdTxHash]),
      [["2", "anchor", 7, "active", null, relisted.transactionHash]]);
    assert.ok(page.nextCursor);
    const endQuery = "tld=harbor&cursor=" + page.nextCursor;
    const end = await viaProxy(endQuery);
    assert.deepEqual(end.checkedBlock, gap.checkedBlock);
    assert.equal(end.nextCursor, null);
    const timestamp = (await stack.publicClient.getBlock({ blockNumber: cancelled.blockNumber })).timestamp;
    assert.deepEqual(end.lots.map(l => [l.lotId, l.label, l.enrollmentEpoch, l.lotState, l.completedAt]),
      [["1", "anchor", 7, "cancelled", String(timestamp)]]);
    for (fault of ["missing", "wrong transaction", "duplicate", "failed"]) {
      const [lot] = (await viaProxy(endQuery)).lots;
      assert.equal(lot.lotState, "cancelled");
      assert.equal(lot.completedAt, null, fault);
    }
    fault = "";
    await viaProxy("tld=pier&cursor=" + gap.nextCursor, 409);
    await viaProxy(query.replace("cursor=2.", "cursor=1."), 409);
    changedBlock = numberToHex(BigInt(gap.checkedBlock.number));
    await viaProxy(query, 409);
    changedBlock = "";
    replace();
    await viaProxy(query, 409);
    const fresh = await viaProxy("tld=harbor");
    const both = await viaProxy("tld=harbor&cursor=" + fresh.nextCursor);
    assert.deepEqual(both.lots.map(l => [l.lotId, l.enrollmentEpoch, l.lotState]), [["2", 8, "cancelled"], ["1", 8, "cancelled"]]);
    fault = "replace";
    await viaProxy("tld=harbor&cursor=" + fresh.nextCursor, 409);
    fault = "";
  });
  await t.test("expired pins fail and aged history never expands the lookup or supplies a date", async () => {
    const first = await viaProxy("limit=1");
    assert.equal(first.lots[0].lotId, "22");
    assert.equal(first.lots[0].enrollmentEpoch, 2);
    await stack.testClient.setNextBlockTimestamp({ timestamp: (await stack.currentNow()) + 400n });
    await stack.settle();
    await viaProxy("cursor=" + first.nextCursor, 409);
    await stack.testClient.mine({ blocks: 10_010, interval: 0 });
    const aged = await viaProxy("limit=1");
    assert.equal(aged.lots[0].completedAt, null);
    assert.equal(aged.lots[0].createdTxHash, null);
    assert.equal(logCalls, 1);
    assert.ok(widest > 0n && widest <= 10_000n);
  });
});
