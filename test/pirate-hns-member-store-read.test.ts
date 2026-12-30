// Exercise the real registry, policy replay and read boundary. Guard against
// stale listings, hidden holds leaking through pagination, free/closed confusion,
// rounded terms, stale entrance policy and accepting an unlinked payer.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWalletClient, http, parseAbi, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { memberStoreReadApi, type MemberStoreReadOptions } from "../services/pirate-member-store-read-api.ts";

test("member Store discovery and exact terms on disposable V5", { timeout: 90_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "store-read-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const policyDbPath = join(dir, "policy.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const { memberA, memberB, treasury } = stack.accounts;
  const wallet = memberA.address;
  const large = 9007199254740993n;
  const { namespaceId: ns, attestation } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "fleet", scopeTag: "local", salesEnabled: true,
    reservedLabels: ["anchorage"],
    premiumLabels: [
      { label: "anchorage", price: 8791n }, { label: "blocked", price: stack.NOT_FOR_SALE },
      { label: "club", price: 87n }, { label: "port", price: large, renewalPrice: 33n },
      { label: "xn--qg8h", price: 70n }, { label: "zero", price: 0n },
    ],
  });
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(communityId, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare(`INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
    VALUES ('fleet', ?, 0, 1, 0, 2, 0)`).run(ns);
  const options: MemberStoreReadOptions = {
    claimsDbPath, policyDbPath, communityId, sourceOptions: await stack.sourceOptions(),
    entrancePolicy: () => ({ enrollmentEpoch: 2, label: "club" }),
    authenticate: async () => ({ status: "authenticated", subject: "member", linkedWallets: [wallet, treasury.address] }),
  };
  async function settle() {
    await stack.settle();
    options.sourceOptions = await stack.sourceOptions();
  }
  const sync = (limit?: number) => syncOperatorPolicyIndex({ ...options, entranceLabel: () => "club" }, "fleet", limit);
  const list = "listings?tld=fleet";
  const terms = (label: string, payer = wallet) => "terms?tld=fleet&label=" + label + "&signerWallet=" + payer;
  const request = (path: string, method = "GET") => new Request("https://member.example/api/pirate-names/member/store/" + path, { method });
  async function read(path: string, code = 200, changes: Partial<MemberStoreReadOptions> = {}, method = "GET") {
    const res = await memberStoreReadApi(request(path, method), { ...options, ...changes });
    assert.ok(res);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.equal(res.status, code, text);
    for (const hidden of [dir, stack.rpcUrl, treasury.address, wallet, "reservedFor", "claimant", "entranceLabel"]) {
      assert.ok(!text.toLowerCase().includes(hidden.toLowerCase()));
    }
    if (path.startsWith("listings")) assert.doesNotMatch(text, /anchorage|club|blocked|"8791"/);
    return JSON.parse(text);
  }

  await t.test("authentication, bounds, chain refusal and explicit entrance policy", async () => {
    assert.equal(await memberStoreReadApi(request("buy"), options), null);
    for (const path of [list, terms("port")]) {
      await read(path, 401, { authenticate: async () => ({ status: "unauthenticated" }) });
      await read(path, 403, { authenticate: async () => ({ status: "forbidden" }) });
      await read(path, 405, {}, "POST");
      await read(path + "&tld=fleet", 400);
      await read(path + "&unknown=1", 400);
      await read(path, 503, { entrancePolicy: () => undefined });
      await read(path, 503, { entrancePolicy: () => ({ enrollmentEpoch: 1, label: null }) });
      const source = { ...stack.source, chainId: 4326 as const };
      assert.equal((await read(path, 503, { sourceOptions: {
        ...options.sourceOptions, source, expectedSourceSha256: sharedSourceSha256V4(source),
      } })).error, "invalid_config");
    }
    for (const path of [list + "&limit=21", list + "&cursor=bad", terms("a.b"), terms("port") + "&years=6",
      terms("port") + "&label=port", terms("x".repeat(2100))]) await read(path, 400);
    await read(terms("port", memberB.address), 403);
    let checks = 0;
    await read(terms("club"), 409, { entrancePolicy: () => ({ enrollmentEpoch: 2, label: ++checks === 1 ? null : "club" }) });
    await read(terms("club"), 503, { sourceOptions: { ...options.sourceOptions, now: () => 0n } });
    assert.equal((await read(terms("club"))).status, "not_for_sale");
    assert.equal((await read(terms("club"), 200, { entrancePolicy: () => ({ enrollmentEpoch: 2, label: null }) })).status, "for_sale");
  });

  await t.test("exact reads work without the index and do not create an order", async () => {
    const missing = await read(list);
    assert.deepEqual([missing.status, missing.items, missing.nextCursor], ["incomplete", [], null]);
    const terms3 = await read(terms("PORT") + "&years=3");
    assert.equal(terms3.status, "for_sale");
    assert.deepEqual([terms3.firstYearPrice, terms3.annualRenewalPrice, terms3.totalCost, terms3.balance,
      terms3.paymentTokenDecimals, terms3.enrollmentEpoch], ["9007199254740993", "33", "9007199254741059", "0", 6, 2]);
    const pin = await stack.publicClient.getBlock({ blockNumber: BigInt(terms3.safeBlockNumber) });
    assert.equal(terms3.safeBlockHash, pin.hash);
    assert.equal(BigInt(terms3.proposedExpiry), pin.timestamp + 3n * 365n * 86400n);
    assert.equal(BigInt(terms3.deadline), pin.timestamp + 600n);
    for (const label of ["zero", "blocked", "x"]) assert.equal((await read(terms(label))).status, "not_for_sale");
    const reserved = await read(terms("anchorage"));
    assert.equal(reserved.status, "reserved");
    assert.equal(reserved.firstYearPrice, undefined);
    assert.equal((await read(terms("anchorage", treasury.address))).firstYearPrice, "8791");
    assert.ok(!existsSync(policyDbPath));
    assert.equal((await read(terms("port"), 503, { communityId: ns })).error, "indexer_scope_mismatch");
  });

  await t.test("private skipped keys, bounded continuation, invalidation and live pricing", async () => {
    await sync(1);
    assert.equal((await read(list)).status, "incomplete");
    await sync();
    const page = await read(list);
    assert.deepEqual([page.status, page.enrollmentEpoch, page.paymentTokenDecimals], ["ready", 2, 6]);
    assert.deepEqual(page.items.map((item: { label: string }) => item.label), ["port", "xn--qg8h"]);
    assert.equal(page.items[0].firstYearPrice, String(large));
    const first = await read(list + "&limit=1");
    assert.deepEqual(first.items, []);
    assert.match(first.nextCursor, /^[a-f0-9]{48}$/);
    const current = await read(list + "&cursor=" + first.nextCursor);
    assert.deepEqual(current.items, page.items);
    assert.equal(current.nextCursor, null);
    const next = list + "&cursor=" + first.nextCursor;
    await read(next, 409, { authenticate: async () => ({ status: "authenticated", subject: "other", linkedWallets: [] }) });
    await stack.writeReg(0, "setPremiumPrices", [ns, [{ label: "port", primaryPrice: 102n, annualRenewalPrice: 11n }]]);
    await stack.writeReg(0, "setLengthPrices", [ns, Array.from({ length: 8 }, (_, i) => ({
      primaryPrice: i < 7 ? 91n : stack.NOT_FOR_SALE, annualRenewalPrice: 5n,
    }))]);
    await settle();
    const stale = await read(next);
    assert.equal(stale.status, "incomplete");
    assert.equal(stale.items[0].firstYearPrice, "102");
    assert.equal((await read(terms("x"))).firstYearPrice, "91");
    assert.equal((await read(terms("port"))).firstYearPrice, "102");
    await stack.writeReg(0, "setSalesEnabled", [ns, false]);
    await settle();
    assert.equal((await read(list)).status, "disabled");
    assert.equal((await read(terms("port"))).status, "disabled");
    await stack.writeReg(0, "setSalesEnabled", [ns, true]);
    await stack.writeReg(0, "setReservations", [ns, ["port"], [memberB.address]]);
    await settle();
    assert.equal((await read(list)).items.length, 1);
    assert.equal((await read(terms("port"))).status, "reserved");
    await read(next, 409, { policyDbPath: join(dir, "missing") });
    const index = new DatabaseSync(policyDbPath);
    try {
      index.prepare("UPDATE policy_tip SET block_hash=?").run(ns);
      assert.equal((await read(list)).status, "invalidated");
      await read(next, 409);
    } finally {
      index.close();
    }
    await sync();
  });

  await t.test("a still-priced registration disappears through grace and returns after release", async () => {
    const payer = createWalletClient({ account: memberA, chain: stack.testClient.chain, transport: http(stack.rpcUrl) });
    const abi = parseAbi(["function mint(address,uint256)", "function approve(address,uint256) returns (bool)"]);
    for (const [functionName, address] of [["mint", wallet], ["approve", stack.registry]] as const) {
      const hash = await payer.writeContract({ address: stack.paymentToken, abi, functionName, args: [address, 100n] });
      await stack.publicClient.waitForTransactionReceipt({ hash });
    }
    await stack.writeReg(5, "register", [ns, "xn--qg8h", 1, wallet, 70n, 1000000n, 0, await stack.currentNow() + 600n]);
    await settle();
    await sync();
    assert.deepEqual((await read(list)).items, []);
    assert.equal((await read(terms("xn--qg8h"))).status, "taken");
    await stack.testClient.increaseTime({ seconds: 394 * 86400 });
    await settle();
    assert.equal((await read(list)).status, "disabled");
    const now = await stack.currentNow();
    const refresh = { ...attestation, action: 2 as const, observedAt: now, expectedRevision: 1n,
      validUntil: now + 7n * 86400n, submitBy: now + 3600n };
    await stack.writeReg(1, "refreshNamespace", [refresh, await stack.signAttestation(refresh)]);
    await settle();
    assert.deepEqual((await read(list)).items, []);
    assert.equal((await read(terms("xn--qg8h"))).status, "taken");

    // Cross the end of grace with no new policy event, transaction or replay.
    await stack.testClient.increaseTime({ seconds: 2 * 86400 });
    await settle();
    const released = await read(list);
    assert.equal(released.items.length, 1);
    assert.equal(released.items[0].label, "xn--qg8h");
    assert.equal((await read(terms("xn--qg8h"))).status, "for_sale");
    db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=3");
    await read(list, 503);
    const changed = { entrancePolicy: () => ({ enrollmentEpoch: 3, label: "club" }) };
    assert.equal((await read(list, 200, changed)).status, "invalidated");
    assert.equal((await read(terms("xn--qg8h"), 200, changed)).enrollmentEpoch, 3);
    db.exec("UPDATE pirate_v4_tlds SET retired=1");
    await read(list, 409, changed);
  });
});
