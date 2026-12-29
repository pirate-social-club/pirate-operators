// The operator view must fail closed on wrong scope or access, never expose provider
// errors, and keep chain, delegation, local switches and index freshness independent.
// Exercise real SQLite and a disposable registry. Only the two DNS providers are fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { encodeHnsBech32Address } from "../packages/community-names/hns-binding.ts";
import type { HnsNameBindingObservation } from "../packages/community-names/hns-regtest-dns.ts";
import { planTldOpenV5 } from "../packages/community-names/tld-admission.ts";
import { sharedNamespaceIdFor, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import { operatorNamesReadApi } from "../services/pirate-operator-names-read-api.ts";

const communityId: Hex = `0x${"ab".repeat(32)}`;
const ds = {
  keyTag: 59409, algorithm: 13, digestType: 2,
  digest: "0b91a181883543e022bcc8c0971755a3a2ffb4766cf4acc606e515829f9a00f5",
};
const ns = "ns.fleet.";
const base = "/api/pirate-names/operator/tlds";

test("operator list, detail and Handshake inspections", async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const dir = mkdtempSync(join(tmpdir(), "operator-names-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  const fleetOpen = await stack.admitTld({ tld: "fleet", authTag: "fixture", scopeTag: "local", communityId, salesEnabled: true });
  const staged = "stagedoff";
  const controller = stack.accounts.admin.address;
  const attestation = { ...fleetOpen.attestation, namespaceId: sharedNamespaceIdFor(staged), authorizationHash: communityId };
  const plan = await planTldOpenV5(await stack.sourceOptions(), {
    tld: staged, controller, operator: controller, payee: stack.accounts.treasury.address,
    maxPirateFeeBps: 10000, annualRenewalPrice: 100_000n, namespaceClaimLimit: 80n,
    issuanceEnabled: false, salesEnabled: false, attestation, checkerSignatures: await stack.signAttestation(attestation),
  });
  assert.equal(plan.status, "ready");
  await stack.writeReg(0, "openNamespace", plan.actions[0]!.args);
  await stack.settle();
  const sourceOptions = await stack.sourceOptions();
  const now = Number(sourceOptions.now!());
  const block = await stack.publicClient.getBlock({ blockTag: "safe" });
  const tip = Number(block.number);
  const registry = stack.registry.toLowerCase();
  const scope = [communityId, 31337, registry, stack.source.deployment.blockNumber];
  const add = db.prepare(`INSERT INTO pirate_v4_tlds
    (tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, 0)`);
  add.run("fleet", sharedNamespaceIdFor("fleet"), 0, 0, 0, String(tip));
  add.run("anchor", sharedNamespaceIdFor("anchor"), 1, 1, 0, String(tip - 1));
  add.run("reef", sharedNamespaceIdFor("reef"), 2, 0, 1, null);

  add.run(staged, attestation.namespaceId, 3, 0, 0, String(tip));
  const wave = "xn--qg8h";
  add.run(wave, sharedNamespaceIdFor(wave), 4, 0, 0, String(tip));

  let id = 0;
  function mint(kind: string, expiry: number, exported = 0, superseded = 0) {
    const label = "token" + ++id;
    db.prepare(`INSERT INTO pirate_v5_tokens
      (namespace_id, token_id, tld, name_key, label, generation, owner, expires_at, record_version,
       exported, superseded, minted_kind, minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block)
      VALUES (?, ?, 'fleet', ?, ?, '1', ?, ?, '1', ?, ?, ?, ?, ?, ?, 0, ?)`)
      .run(sharedNamespaceIdFor("fleet"), String(id), communityId, label, registry, expiry,
        exported, superseded, kind, registry, registry, tip, tip);
  }
  for (const kind of ["free", "paid", "gift"]) mint(kind, now + 1);
  mint("gift", now);
  mint("paid", now - 30 * 86400 + 1);
  mint("free", now - 30 * 86400);
  mint("paid", now + 1, 1);
  mint("gift", now, 0, 1);

  const holder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(7));
  const nonce = "12".repeat(16);
  const binding = `names-v5=chain:31337;registry:${registry};controller:${controller.toLowerCase()};holder:${holder};nonce:${nonce}`;
  const good: HnsNameBindingObservation = {
    tld: "fleet", network: "regtest", chainHeight: 77, bestBlockHash: communityId,
    blockTimeSeconds: now, synced: true, nameState: "CLOSED", expired: false,
    transferHeight: 0, revokedHeight: null, renewalPeriodEnd: 1077, remainingBlocks: 1000,
    outpoint: "01".repeat(32) + ":0", holderAddress: holder, confirmations: 12, covenant: "UPDATE",
    txtRecords: [["unrelated"], [binding]], nsTargets: ["NS.FLEET"],
    glue4: [{ ns, address: "192.0.2.1" }], glue6: [{ ns, address: "2001:db8::1" }], dsRecords: [ds],
  };
  let observation = good;
  let signed = true;
  let reads = 0;
  const options = {
    claimsDbPath, communityId, sourceOptions,
    authenticate: async (req: Request) => req.headers.get("authorization") === "operator"
      ? "operator" as const : req.headers.has("authorization") ? "forbidden" as const : "unauthenticated" as const,
    expected: (_tld: string) => ({
      network: "regtest" as const, holder, controller, nonce, nameservers: [ns],
      glue: [{ name: ns, type: "A" as const, address: "192.0.2.1" },
        { name: ns, type: "AAAA" as const, address: "2001:db8::1" }],
    }),
    hsd: {
      async observeNameBinding(tld: string) {
        reads++;
        if (tld !== "fleet") throw new Error("private provider detail");
        return observation;
      },
    },
    pdns: {
      async getZone(name: string) {
        return { status: 200, data: { name, serial: 1, dnssec: signed } };
      },
      async getCryptokeys() {
        return [{ id: 1, active: true, flags: 257, keytype: "csk", algorithm: "13", bits: 256,
          dnskey: "257 3 13 AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==" }];
      },
    },
  };
  function request(path: string, auth = "operator", method = "GET") {
    return new Request("https://operator.example" + path, { method, headers: auth ? { authorization: auth } : {} });
  }
  async function get(path: string, status = 200, overrides: Partial<typeof options> = {}, auth = "operator", method = "GET") {
    const res = await operatorNamesReadApi(request(base + path, auth, method), { ...options, ...overrides });
    assert.ok(res);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const text = await res.text();
    assert.ok(!text.includes("private provider detail") && !text.includes(stack.rpcUrl) && !text.includes(dir));
    return JSON.parse(text);
  }

  await t.test("auth, methods, scope and sanitized failures precede provider access", async () => {
    const unbound = readFileSync(claimsDbPath);
    assert.equal(await operatorNamesReadApi(request("/api/pirate-names/tlds"), options), null);
    await get("", 401, {}, "");
    await get("/fleet/records", 403, {}, "member");
    await get("/fleet", 405, {}, "operator", "POST");
    // The scope is immutable once bound. Exercise the unbound state before the initial insert.
    assert.equal((await get("", 503)).error, "indexer_scope_mismatch");
    assert.deepEqual(readFileSync(claimsDbPath), unbound);
    db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)").run(...scope);
    db.prepare("INSERT INTO pirate_v5_indexed_blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)")
      .run(...scope, tip, block.hash, block.parentHash, Number(block.timestamp));
    const bound = readFileSync(claimsDbPath);
    await get("/absent", 404);
    await get("", 503, { claimsDbPath: join(dir, "missing") });
    assert.equal((await get("", 503, { communityId: `0x${"cc".repeat(32)}` })).error,
      "indexer_scope_mismatch");
    assert.equal(reads, 0);
    assert.deepEqual(readFileSync(claimsDbPath), bound);
  });

  await t.test("ordered TLDs retain off, retired, unopened, stale and unavailable states", async () => {
    const { tlds: [fleet, anchor, reef] } = await get("");
    assert.equal(fleet.tld, "fleet");
    assert.equal(fleet.claimsEnabled, false);
    assert.equal(fleet.issuanceEnabled, true);
    assert.equal(fleet.salesEnabled, true);
    assert.equal(fleet.authorityStatus, "open");
    assert.ok(BigInt(fleet.authorityValidUntil) > now);
    assert.equal(fleet.policy.minFreeLabelLength, 8);
    assert.equal(fleet.scope.enabled, true);
    assert.equal(fleet.successor.activateAfter, "0");
    assert.equal(fleet.indexUpToDate, true);
    assert.equal(fleet.indexedBlockNumber, String(tip));
    assert.equal(fleet.backfilledBlock, String(tip));
    assert.deepEqual([fleet.countsKnown, fleet.activeCount, fleet.graceCount], [true, 3, 2]);
    assert.equal(anchor.authorityStatus, "unopened");
    assert.equal(reef.retired, true);
    for (const row of [anchor, reef]) {
      assert.deepEqual([row.indexUpToDate, row.countsKnown, row.activeCount, row.graceCount], [false, false, null, null]);
      assert.deepEqual([row.recordsStatus, row.needsSwitch, row.confirmations], ["unknown", null, null]);
    }
    const outage = await get("/fleet", 200, { sourceOptions: { ...sourceOptions, rpcUrl: "unavailable:" } });
    assert.deepEqual([outage.authorityStatus, outage.salesEnabled, outage.issuanceEnabled], ["unknown", null, null]);
    assert.equal(outage.recordsStatus, "ok");
    assert.deepEqual([outage.countsKnown, outage.activeCount, outage.graceCount], [false, null, null]);
  });

  await t.test("configured namespaces retain settings before issuance is first enabled", async () => {
    const row = await get("/" + staged);
    assert.equal(row.authority.opened, false);
    assert.deepEqual([row.authorityStatus, row.issuanceEnabled, row.salesEnabled], ["open", false, false]);
    assert.equal(row.authorityValidUntil, String(attestation.validUntil));
    assert.equal(row.policy.configured, true);
    assert.equal(row.policy.totalClaimLimit, "80");
    assert.deepEqual([row.countsKnown, row.activeCount, row.graceCount], [true, 0, 0]);
  });

  await t.test("decode one path segment and display the emoji alongside its wire label", async () => {
    const path = "/" + encodeURIComponent("🌊");
    const { tlds } = await get("");
    for (const row of [tlds.at(-1), await get(path), await get(path + "/records"), await get("/" + wave)]) {
      assert.deepEqual([row.tld, row.displayTld], [wave, "🌊\ufe0f"]);
    }
    for (const bad of ["/%ZZ", "/fleet%2Frecords", "/%2566leet"]) {
      assert.equal((await get(bad, 400)).error, "invalid_tld");
    }
  });

  await t.test("bad setup affects only its own inspection while scope failures still abort", async () => {
    function expected(tld: string) {
      const saved = options.expected(tld);
      if (tld === "anchor") throw new Error("private provider detail");
      if (tld === "reef") return { ...saved, holder: "invalid" };
      if (tld === staged) return { ...saved, nonce: "" };
      if (tld === wave) saved.glue[0]!.address = "invalid";
      return saved;
    }
    const { tlds: [fleet, ...broken] } = await get("", 200, { expected });
    assert.equal(fleet.recordsStatus, "ok");
    for (const row of broken) {
      assert.deepEqual([row.recordsStatus, row.needsSwitch, row.confirmations], ["unknown", null, null]);
      assert.deepEqual((await get("/" + row.tld + "/records", 200, { expected })).records, []);
    }
    const failure = await get("/fleet", 503, { expected() {
      throw new V4RegistryError("indexer_scope_mismatch", "private provider detail");
    } });
    assert.equal(failure.error, "indexer_scope_mismatch");
  });

  await t.test("a broken glue address or unexpected family leaves healthy siblings intact", async () => {
    const saved = options.expected("fleet");
    const ipv4 = { ...saved, glue: saved.glue.filter(g => g.type === "A") };
    const extra = await get("/fleet/records", 200, { expected: () => ipv4 });
    assert.deepEqual([extra.recordsStatus, extra.needsSwitch], ["wrong", false]);
    assert.deepEqual(extra.records[3], {
      type: "GLUE6", status: "wrong", expected: null, found: [ns + " 2001:db8::1"],
    });
    const second = "ns2.fleet.";
    const two = { ...ipv4, nameservers: [ns, second],
      glue: [...ipv4.glue, { name: second, type: "A" as const, address: "192.0.2.2" }] };
    observation = { ...good, glue4: [{ ns: second, address: "192.0.2.3" }, ...good.glue4], glue6: [] };
    const mixed = await get("/fleet/records", 200, { expected: () => two });
    assert.deepEqual(mixed.records.slice(3, 5), [
      { type: "GLUE4", status: "ok", expected: ns + " 192.0.2.1", found: [ns + " 192.0.2.1"] },
      { type: "GLUE4", status: "wrong", expected: second + " 192.0.2.2", found: [second + " 192.0.2.3"] },
    ]);
    observation = good;
  });

  await t.test("record values remain copyable across confirming, conflicting, missing and unsigned states", async () => {
    const inspect = () => get("/fleet/records");
    const ok = await inspect();
    assert.deepEqual([ok.recordsStatus, ok.needsSwitch, ok.confirmations], ["ok", false, 12]);
    assert.deepEqual(ok.records.map((r: { type: string }) => r.type), ["TXT", "NS", "GLUE4", "GLUE6", "DS"]);
    observation = { ...good, nsTargets: [], confirmations: 1 };
    const confirming = await inspect();
    assert.deepEqual([confirming.recordsStatus, confirming.needsSwitch, confirming.confirmations], ["ok", false, 1]);
    observation = { ...good, txtRecords: [[binding], [binding]], nsTargets: [ns, "other.example."],
      dsRecords: [ds, { ...ds, keyTag: 1 }] };
    const wrong = await inspect();
    assert.deepEqual([wrong.recordsStatus, wrong.needsSwitch], ["wrong", true]);
    assert.deepEqual(wrong.records[0], { type: "TXT", status: "wrong", expected: binding, found: [binding, binding] });
    assert.deepEqual(wrong.records[1], { type: "NS", status: "ok", expected: ns, found: [ns] });
    assert.deepEqual(wrong.records[2], { type: "NS", status: "wrong", expected: null, found: ["other.example."] });
    const expectedDs = "59409 13 2 " + ds.digest;
    assert.deepEqual(wrong.records.at(-2), { type: "DS", status: "ok", expected: expectedDs, found: [expectedDs] });
    assert.deepEqual(wrong.records.at(-1), { type: "DS", status: "wrong", expected: null, found: ["1 13 2 " + ds.digest] });
    observation = { ...good, txtRecords: [...good.txtRecords, ["NAMES-V5=other"]] };
    assert.deepEqual((await inspect()).records[0], {
      type: "TXT", status: "wrong", expected: binding, found: [binding, "NAMES-V5=other"],
    });
    const detail = await get("/fleet");
    assert.deepEqual([detail.claimsEnabled, detail.recordsStatus], [false, "wrong"]);
    observation = { ...good, txtRecords: [["names-v5=broken"]], glue4: [{ ns, address: "192.0.2.2" }] };
    const mismatch = await inspect();
    assert.equal(mismatch.records[0].status, "wrong");
    assert.equal(mismatch.records[2].status, "wrong");
    assert.equal(mismatch.needsSwitch, false);
    observation = { ...good, txtRecords: [["other"]], nsTargets: [], glue4: [], glue6: [], dsRecords: [] };
    const missing = await inspect();
    assert.deepEqual([missing.recordsStatus, missing.needsSwitch], ["missing", false]);
    assert.ok(missing.records.every((r: { status: string }) => r.status === "missing"));
    signed = false;
    observation = good;
    const unsigned = await inspect();
    assert.deepEqual(unsigned.records.at(-1), { type: "DS", expected: null, found: [expectedDs], status: "unknown" });
    assert.equal(unsigned.recordsStatus, "unknown");
    const unavailable = await get("/reef/records");
    assert.ok(unavailable.records.every((r: { status: string }) => r.status === "unknown"));
    assert.equal(unavailable.records[0].expected, binding);
    const scopeFailure = await get("/fleet", 503, { hsd: { async observeNameBinding() {
      throw new V4RegistryError("indexer_scope_mismatch", "private provider detail");
    } } });
    assert.equal(scopeFailure.error, "indexer_scope_mismatch");
  });

  await t.test("counts require a current source and a matching safe block number and hash", async () => {
    function unknown(row: Awaited<ReturnType<typeof get>>) {
      assert.deepEqual([row.indexUpToDate, row.countsKnown, row.activeCount, row.graceCount], [false, false, null, null]);
    }
    const replaceHash = db.prepare("UPDATE pirate_v5_indexed_blocks SET block_hash = ?");
    replaceHash.run(communityId);
    const fork = await get("/fleet");
    assert.equal(fork.indexedBlockNumber, String(tip));
    assert.equal(fork.authorityStatus, "open");
    unknown(fork);
    replaceHash.run(block.hash);
    const stale = await get("/fleet", 200, { sourceOptions: {
      ...sourceOptions, now: () => block.timestamp + BigInt(sourceOptions.maxAgeSeconds + 1),
    } });
    assert.equal(stale.authorityStatus, "unknown");
    unknown(stale);
    await stack.settle();
    const advanced = await get("/fleet", 200, { sourceOptions: await stack.sourceOptions() });
    assert.equal(advanced.authorityStatus, "open");
    assert.equal(advanced.indexedBlockNumber, String(tip));
    unknown(advanced);
  });

  await t.test("missing index cursor suppresses counts", async () => {
    db.exec("DELETE FROM pirate_v5_indexed_blocks");
    const row = await get("/fleet", 200, { sourceOptions: await stack.sourceOptions() });
    assert.deepEqual([row.indexedBlockNumber, row.countsKnown, row.activeCount, row.graceCount], [null, false, null, null]);
  });
});
