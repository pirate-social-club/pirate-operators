// Protect the operator boundary, lossless pricing, canonical replay and gift privacy.
// A partial or orphaned index must never look empty, and an old selection must
// never caption a gift after a transfer, unlink, new enrollment or provider failure.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getAddress, zeroAddress, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { planTldOpenV5 } from "../packages/community-names/tld-admission.ts";
import { AttestationActionV5, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { operatorPolicyApi, type OperatorPolicyOptions } from "../services/pirate-operator-policy-api.ts";

const communityId: Hex = `0x${"ab".repeat(32)}`;
const wave = "xn--qg8h";
const policy = "tlds/fleet/policy";
const overrides = "tlds/fleet/overrides";
const gift = "gift-recipient";

test("operator policy, snapshot pagination and single gift destination", { timeout: 90_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "operator-policy-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const policyDbPath = join(dir, "policy.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  const add = db.prepare(`INSERT INTO pirate_v4_tlds
    (tld, namespace_id, sort_order, claims_enabled, retired, updated_at_ms) VALUES (?, ?, ?, 1, 0, 0)`);
  for (const [i, tld] of ["fleet", wave, "reef"].entries()) add.run(tld, sharedNamespaceIdFor(tld), i);
  const { admin, treasury, memberA, memberB, operatorB, controllerB } = stack.accounts;
  const wallet = memberA.address;
  const payer = treasury.address;
  const closed = stack.NOT_FOR_SALE;
  const { namespaceId: ns, attestation } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "fleet", scopeTag: "fixture", salesEnabled: true,
    premiumLabels: [{ label: "club", price: closed }, { label: wave, price: 0n }, { label: "port", price: 70n }],
    reservedLabels: ["club", "port"],
  });
  const staged = { ...attestation, namespaceId: sharedNamespaceIdFor(wave), authorizationHash: communityId };
  const plan = await planTldOpenV5(await stack.sourceOptions(), {
    tld: wave, controller: admin.address, operator: admin.address, payee: payer, maxPirateFeeBps: 10000,
    annualRenewalPrice: 100000n, namespaceClaimLimit: 80n, reservedLabels: ["gate"],
    issuanceEnabled: false, salesEnabled: false, attestation: staged, checkerSignatures: await stack.signAttestation(staged),
    lengthTiers: Array.from({ length: 10 }, (_, i) => ({
      primaryPrice: closed, annualRenewalPrice: i < 7 ? 0n : BigInt(i - 6) * 100000n,
    })),
  });
  assert.equal(plan.status, "ready");
  await stack.writeReg(0, "openNamespace", plan.actions[0].args);
  await stack.writeReg(0, "setSeller", [ns, memberB.address, true]);
  await stack.settle();

  // Relay real local RPC. Exercise split heads, duplicate delivery and unavailable history.
  let frozen: string | undefined;
  let outage = false;
  let gap = false;
  let orphanLog = false;
  let truncate = false;
  let receipts: "normal" | "fallback" | "mismatch" = "normal";
  let receiptScans = 0;
  let singles = 0;
  let scans = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const { method, params } = body;
    if (method === "eth_getBlockByNumber" && params[0] === "safe" && frozen) params[0] = frozen;
    if (method === "eth_getBlockReceipts") receiptScans++;
    if (method === "eth_getTransactionReceipt" && params[0] !== stack.source.deployment.transactionHash) singles++;
    if (receipts === "fallback" && method === "eth_getBlockReceipts" ||
        outage && method === "eth_call" && params[0].data.includes(ns.slice(2)) ||
        gap && method === "eth_getLogs") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "private provider detail" },
      }));
      return;
    }
    const upstream = await fetch(stack.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await upstream.json() as { result?: unknown[] };
    if (method === "eth_getBlockReceipts" && receipts === "mismatch" && result.result?.length) {
      Object.assign(result.result[0] as object, { transactionIndex: "0x9" });
    }
    if (method === "eth_getLogs") {
      scans++;
      if (result.result?.length) {
        if (truncate) result.result = result.result.slice(0, 1);
        if (orphanLog) Object.assign(result.result[0] as object, { blockHash: communityId });
        result.result = [...result.result.reverse(), result.result[0]];
      }
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  const endpoint = new URL(stack.rpcUrl);
  await new Promise<void>(resolve => server.listen(0, endpoint.hostname, resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  endpoint.port = String(address.port);
  let linked = true;
  const options: OperatorPolicyOptions = {
    claimsDbPath, policyDbPath, communityId,
    sourceOptions: { ...await stack.sourceOptions(), now: () => attestation.observedAt + 120n, rpcUrl: endpoint.href },
    entranceLabel: tld => tld === wave ? "gate" : "club",
    isWalletLinked: async () => linked,
    authenticate: async req => req.headers.get("authorization") === "operator" ? "operator"
      : req.headers.has("authorization") ? "forbidden" : "unauthenticated",
  };
  function request(path: string, method = "GET", auth = "operator", body?: string) {
    return new Request("https://operator.example/api/pirate-names/operator/" + path, {
      method, headers: { ...(auth ? { authorization: auth } : {}), "content-type": "application/json" }, body,
    });
  }
  async function read(path: string, status = 200, changes: Partial<OperatorPolicyOptions> = {},
                      method = "GET", auth = "operator", body?: string) {
    const res = await operatorPolicyApi(request(path, method, auth, body), { ...options, ...changes });
    assert.ok(res);
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    if (status === 405) assert.equal(res.headers.get("allow"), path === gift ? "POST" : "GET");
    for (const secret of [dir, stack.rpcUrl, endpoint.href, "private provider detail", "subject_id", "subjectId"]) {
      assert.ok(!text.includes(secret));
    }
    return JSON.parse(text);
  }
  const lookup = (query: string) => read(gift, 200, {}, "POST", "operator", JSON.stringify({ query }));
  const sync = (maxBlocks = 128) => syncOperatorPolicyIndex(options, "fleet", maxBlocks);
  function unknown(row: Awaited<ReturnType<typeof read>>) {
    assert.deepEqual([row.snapshotReady, row.indexUpToDate, row.countsKnown, row.overrides, row.sellers],
      [false, false, false, [], null]);
    for (const key of ["totalOverrides", "pricedCount", "reservedCount", "blockedCount", "claimantReservedCount"]) {
      assert.equal(row[key], null);
    }
  }

  await t.test("gate every route and reject unbound or mismatched stores without writing", async () => {
    const unbound = readFileSync(claimsDbPath);
    assert.equal(await operatorPolicyApi(request("tlds/fleet"), options), null);
    for (const path of [policy, overrides, gift]) {
      await read(path, 401, {}, "GET", "");
      await read(path, 403, {}, "GET", "member");
      await read(path, 405, {}, path === gift ? "GET" : "POST");
    }
    assert.equal((await read(policy, 503)).error, "indexer_scope_mismatch");
    await assert.rejects(sync(), /indexer_scope_mismatch/);
    assert.deepEqual(readFileSync(claimsDbPath), unbound);
    db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
      .run(communityId, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
    const bound = readFileSync(claimsDbPath);
    assert.equal((await read(overrides, 503, { communityId: ns })).error, "indexer_scope_mismatch");
    await assert.rejects(syncOperatorPolicyIndex({ ...options, policyDbPath: claimsDbPath }, "fleet"), /scope_mismatch/);
    await read("tlds/absent/policy", 404);
    for (const bad of ["%ZZ", "%2F", "%2566leet"]) assert.equal((await read("tlds/" + bad + "/policy", 400)).error, "invalid_tld");
    assert.deepEqual(readFileSync(claimsDbPath), bound);
  });

  await t.test("retain staged settings, closed tiers, long renewals and configured entrance", async () => {
    const row = await read("tlds/" + encodeURIComponent("🌊") + "/policy");
    assert.deepEqual([row.tld, row.displayTld, row.authorityStatus, row.issuanceEnabled, row.salesEnabled,
      row.minFreeLabelLength, row.hasExtraTiers, row.distinctLongRenewals, row.entranceProtectionDrift],
      [wave, "🌊\ufe0f", "open", false, false, 8, true, true, false]);
    assert.deepEqual(row.lengthPrices.slice(6).map((p: { annualRenewalPrice: string }) => p.annualRenewalPrice),
      ["0", "100000", "200000", "300000"]);
    assert.equal(row.lengthPrices[6].primaryPrice, "not_for_sale");
    const book = await read(policy);
    assert.deepEqual([book.issuanceEnabled, book.salesEnabled, book.scopeEnabled, book.paymentToken,
      book.lengthPrices.length, book.lengthPrices[7].repeats, book.hasExtraTiers, book.totalClaims],
      [true, true, true, getAddress(stack.paymentToken), 8, true, false, "0"]);
    assert.equal((await read("tlds/reef/policy")).authorityStatus, "unopened");
    await syncOperatorPolicyIndex(options, wave);
    assert.equal((await read("tlds/" + wave + "/overrides")).overrides[0].isCommunityEntrance, true);
  });

  await t.test("bounded restart, independent restrictions, cursor validation and outages", async () => {
    unknown(await read(overrides));
    await sync(1);
    const partial = await read(overrides);
    unknown(partial);
    assert.equal(partial.indexedBlockNumber, stack.source.deployment.blockNumber);
    gap = true;
    await assert.rejects(sync());
    unknown(await read(overrides));
    gap = false;
    orphanLog = true;
    await assert.rejects(sync(), /reorg_detected/);
    unknown(await read(overrides));
    orphanLog = false;
    await sync();
    const before = scans;
    await sync();
    const snapshot = readFileSync(policyDbPath);
    const first = await read(overrides + "?limit=1");
    assert.deepEqual([first.totalOverrides, first.blockedCount, first.pricedCount, first.claimantReservedCount,
      first.reservedCount, first.sellers], [3, 1, 1, 2, 2, [memberB.address]]);
    assert.deepEqual(first.overrides, [{ label: "club", displayLabel: "club", visibleLength: 4,
      hasPremiumPrice: true, primaryPrice: "not_for_sale", annualRenewalPrice: "100000",
      isBlocked: true, reservedFor: payer, isCommunityEntrance: true }]);
    const next = overrides + "?cursor=" + first.nextCursor;
    const second = await read(next);
    assert.deepEqual(second.overrides.map((o: { displayLabel: string }) => o.displayLabel), ["port", "🌊\ufe0f"]);
    assert.equal(second.overrides[1].primaryPrice, "0");
    assert.equal(second.overrides[1].visibleLength, 1);
    assert.equal(scans, before);
    assert.deepEqual(readFileSync(policyDbPath), snapshot);
    for (const bad of ["limit=0", "limit=101", "limit=-1", "cursor=bad", "cursor="]) await read(overrides + "?" + bad, 400);
    outage = true;
    unknown(await read(overrides));
    assert.equal((await read(policy)).authorityStatus, "unknown");
    assert.equal((await read("tlds/" + wave + "/overrides")).totalOverrides, 1);
    outage = false;
    await stack.writeReg(0, "clearPremiumPrices", [ns, ["club"]]);
    await stack.writeReg(0, "setReservations", [ns, ["port"], [zeroAddress]]);
    await stack.writeReg(0, "setPremiumPrices", [ns, [1n, 2n].map(primaryPrice =>
      ({ label: "port", primaryPrice, annualRenewalPrice: 99n }))]);
    await stack.settle();
    unknown(await read(overrides));
    assert.equal((await read(next, 409)).error, "snapshot_changed");
    await sync();
    const { overrides: [club, port] } = await read(overrides);
    assert.deepEqual([club.primaryPrice, club.reservedFor, port.primaryPrice, port.reservedFor], [null, payer, "2", null]);
    assert.equal((await read(policy)).entranceProtectionDrift, false);
    await stack.writeReg(0, "setReservations", [ns, ["club"], [zeroAddress]]);
    await stack.settle();
    assert.equal((await read(policy)).entranceProtectionDrift, true);
  });

  await t.test("lower and equal-height forks discard orphaned keys and invalidate cursors", async () => {
    const snap = await stack.testClient.snapshot();
    await stack.writeReg(0, "setReservations", [ns, ["orphan"], [payer]]);
    await stack.settle();
    await sync();
    const old = await read(overrides + "?limit=1");
    frozen = "0x" + (BigInt(old.safeBlockNumber) - 1n).toString(16);
    unknown(await read(overrides));
    await sync(1);
    unknown(await read(overrides));
    frozen = undefined;
    await sync();
    await stack.testClient.revert({ id: snap });
    await stack.writeReg(0, "setReservations", [ns, ["replacement"], [payer]]);
    await stack.settle();
    unknown(await read(overrides));
    await sync(1);
    unknown(await read(overrides));
    await sync();
    const fresh = await read(overrides);
    assert.equal(fresh.safeBlockNumber, old.safeBlockNumber);
    assert.notEqual(fresh.safeBlockHash, old.safeBlockHash);
    assert.deepEqual(fresh.overrides.map((o: { label: string }) => o.label), ["port", "replacement", wave]);
    await read(overrides + "?cursor=" + old.nextCursor, 409);
    db.exec("UPDATE pirate_v4_tlds SET enrollment_epoch=enrollment_epoch+1 WHERE tld='fleet'");
    unknown(await read(overrides));
    await sync();
    assert.equal((await read(overrides)).totalOverrides, 3);
  });

  await t.test("a successful but truncated batch cannot advance even a partial checkpoint", async () => {
    const original = await read(overrides);
    const labels = ["dock", "deck"];
    const tx = await stack.writeReg(0, "setPremiumPrices", [ns, labels.map(label =>
      ({ label, primaryPrice: 15n, annualRenewalPrice: 7n }))]);
    await stack.testClient.mine({ blocks: 4 });
    const throughBatch = Number(tx.blockNumber - BigInt(original.indexedBlockNumber));
    const prior = readFileSync(policyDbPath);
    truncate = true;
    await assert.rejects(sync(throughBatch), /incomplete_history/);
    await assert.rejects(sync(), /incomplete_history/);
    truncate = false;
    receipts = "mismatch";
    await assert.rejects(sync(), /incomplete_history/);
    assert.deepEqual(readFileSync(policyDbPath), prior);
    const behind = await read(overrides);
    unknown(behind);
    assert.equal(behind.indexedBlockNumber, original.indexedBlockNumber);
    receipts = "fallback";
    const previous = singles;
    await sync();
    assert.ok(singles > previous);
    receipts = "normal";
    const before = [receiptScans, singles, scans];
    const page = await read(overrides);
    assert.equal(page.totalOverrides, original.totalOverrides + 2);
    assert.deepEqual(page.overrides.slice(0, 2).map((o: { label: string }) => o.label), ["deck", "dock"]);
    assert.deepEqual([receiptScans, singles, scans], before);
    await stack.writeReg(0, "clearPremiumPrices", [ns, labels]);
    await stack.settle();
    await sync();
    assert.deepEqual((await read(overrides)).overrides, original.overrides);
  });

  await t.test("only settled active names resolve and only unique linked winners caption wallets", async () => {
    for (const body of ["{", "[]", '{"query":"port.fleet","rpcUrl":"bad"}', JSON.stringify({ query: "x".repeat(1500) })]) {
      await read(gift, 400, {}, "POST", "operator", body);
    }
    for (const query of [zeroAddress, "partial", "a.b.c", "bad/.fleet"]) assert.equal((await lookup(query)).status, "invalid");
    for (const query of ["", "absent.fleet", "label.absent"]) assert.equal((await lookup(query)).status, "not_found");
    const literal = { status: "found", wallet, displayName: null };
    assert.deepEqual(await lookup(wallet.toLowerCase()), literal);
    for (const label of ["flagship", "secondship", wave]) await stack.writeReg(0, "gift", [ns, label, wallet]);
    await stack.settle();
    assert.deepEqual(await lookup("flagship.fleet"), { ...literal, displayName: "flagship.fleet" });
    for (const query of ["🌊.fleet", wave + ".fleet"]) {
      assert.deepEqual(await lookup(query), { ...literal, displayName: "🌊\ufe0f.fleet" });
    }
    assert.deepEqual(await lookup(wallet), literal);
    async function select(label: string, subject: string, chosen = wallet) {
      const call = (functionName: string, args: unknown[]) => stack.publicClient.readContract({
        address: stack.registry, abi: sharedRegistryV4Abi, functionName, args,
      });
      const [id, generation] = await call("currentToken", [ns, label]) as [bigint, bigint, number];
      const version = await call("recordVersion", [id]) as bigint;
      db.prepare(`INSERT INTO pirate_v5_selected_handles
        VALUES (?, ?, NULL, 'selected', 'fleet', ?, ?, ?, ?, ?, ?, 1, 0, 0, NULL)`)
        .run(communityId, subject, ns, label, String(id), String(generation), String(version), chosen.toLowerCase());
      return id;
    }
    const id = await select("flagship", "member");
    linked = false;
    assert.deepEqual(await lookup(wallet), literal);
    linked = true;
    assert.deepEqual(await lookup(wallet), { ...literal, displayName: "flagship.fleet" });
    const duringLink = (change: () => Promise<void>) => read(gift, 200, {
      isWalletLinked: async () => { await change(); return true; },
    }, "POST", "operator", JSON.stringify({ query: wallet }));
    await select("secondship", "operator");
    assert.deepEqual(await lookup(wallet), literal);
    db.exec("UPDATE pirate_v5_selected_handles SET status='cleared' WHERE subject_id='operator'");
    outage = true;
    assert.deepEqual(await lookup("flagship.fleet"), { status: "unavailable" });
    assert.deepEqual(await lookup(wallet), literal);
    outage = false;
    frozen = "0x" + (await stack.publicClient.getBlock({ blockTag: "safe" })).number.toString(16);
    await stack.writeReg(5, "transferFrom", [wallet, memberB.address, id]);
    await stack.writeReg(6, "transferFrom", [memberB.address, wallet, id]);
    assert.deepEqual(await lookup("flagship.fleet"), { status: "unsettled" });
    frozen = undefined;
    await stack.settle();
    assert.deepEqual(await lookup(wallet), literal);
    assert.equal((await lookup("flagship.fleet")).status, "found");
    for (const returnDuringLink of [false, true]) {
      db.exec("UPDATE pirate_v5_selected_handles SET status='cleared'");
      await select("flagship", returnDuringLink ? "returning" : "transfer");
      assert.equal((await lookup(wallet)).displayName, "flagship.fleet");
      assert.deepEqual(await duringLink(async () => {
        await stack.writeReg(5, "transferFrom", [wallet, memberB.address, id]);
        if (returnDuringLink) await stack.writeReg(6, "transferFrom", [memberB.address, wallet, id]);
        await stack.settle();
      }), literal);
      if (!returnDuringLink) {
        assert.equal((await lookup("flagship.fleet")).wallet, memberB.address);
        await select("flagship", "new_holder", memberB.address);
        assert.deepEqual(await lookup(memberB.address), { status: "found", wallet: memberB.address, displayName: "flagship.fleet" });
        assert.deepEqual(await lookup(wallet), literal);
        await stack.writeReg(6, "transferFrom", [memberB.address, wallet, id]);
        await stack.settle();
      }
    }
    db.exec("UPDATE pirate_v4_tlds SET retired=1 WHERE tld='fleet'");
    assert.equal((await lookup("flagship.fleet")).status, "not_found");
    db.exec("UPDATE pirate_v4_tlds SET retired=0 WHERE tld='fleet'");
  });

  await t.test("handover and retention preserve keys, retirement and rebind clear both sets", async () => {
    await stack.writeReg(0, "proposeNamespaceOperator", [ns, memberB.address]);
    await stack.writeReg(6, "acceptNamespaceOperator", [ns]);
    await stack.settle();
    await sync();
    const preserved = await read(overrides);
    assert.equal(preserved.totalOverrides, 3);
    await stack.setNamespaceOperator({ namespaceId: ns, newOperator: operatorB.address, newPayee: payer,
      newAnnualRenewalPrice: 0n, retireOperatorPolicy: false });
    await sync();
    assert.deepEqual((await read(overrides)).overrides, preserved.overrides);
    assert.equal((await read(overrides)).overrideEpoch, preserved.overrideEpoch);
    assert.deepEqual((await read(overrides)).sellers, [memberB.address]);
    await stack.setNamespaceOperator({ namespaceId: ns, newOperator: admin.address, newPayee: payer,
      newAnnualRenewalPrice: 200000n, retireOperatorPolicy: true });
    await sync();
    const reset = await read(overrides);
    assert.deepEqual([reset.totalOverrides, reset.sellers], [0, []]);
    assert.notEqual(reset.overrideEpoch, preserved.overrideEpoch);
    assert.equal((await read(policy)).lengthPrices.at(-1).annualRenewalPrice, "200000");
    await stack.writeReg(0, "setSeller", [ns, memberB.address, true]);
    await stack.writeReg(0, "setReservations", [ns, ["gate"], [payer]]);
    await stack.settle();
    await sync();
    assert.equal((await read(overrides)).totalOverrides, 1);
    const rebind = { ...attestation, action: AttestationActionV5.Rebind, controller: controllerB.address,
      observedAt: await stack.currentNow(), authorizationHash: ns, expectedRevision: 1n };
    await stack.writeReg(13, "rebindNamespace", [rebind, await stack.signAttestation(rebind), operatorB.address, payer, 0n]);
    await stack.settle();
    await sync();
    const rebound = await read(overrides);
    assert.deepEqual([rebound.totalOverrides, rebound.sellers], [0, []]);
    assert.notEqual(rebound.overrideEpoch, reset.overrideEpoch);
  });

  await t.test("grace and release are ineligible, and policy scope is immutable", async () => {
    for (const days of [366, 31]) {
      await stack.testClient.increaseTime({ seconds: days * 86400 });
      await stack.settle();
      options.sourceOptions = await stack.sourceOptions();
      assert.deepEqual(await lookup("flagship.fleet"), { status: "not_found" });
    }
    const index = new DatabaseSync(policyDbPath);
    try {
      assert.throws(() => index.exec("UPDATE policy_scope SET chain_id=6343"));
      assert.throws(() => index.exec("DELETE FROM policy_scope"));
    } finally { index.close(); }
    const otherPath = join(dir, "other.sqlite");
    const other = new DatabaseSync(otherPath);
    other.exec(readFileSync(new URL("../schema/pirate-operator-policy.sql", import.meta.url), "utf8"));
    other.prepare("INSERT INTO policy_scope VALUES (1, ?, 31337, ?, ?)").run(ns, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
    other.close();
    const bytes = readFileSync(otherPath);
    assert.equal((await read(overrides, 503, { policyDbPath: otherPath })).error, "indexer_scope_mismatch");
    await assert.rejects(syncOperatorPolicyIndex({ ...options, policyDbPath: otherPath }, "fleet"), /scope_mismatch/);
    assert.deepEqual(readFileSync(otherPath), bytes);
  });
});
