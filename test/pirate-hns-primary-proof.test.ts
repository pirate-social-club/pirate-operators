import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { keccak256, stringToHex, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { readClaimPrimaryChoiceDecision } from "../packages/community-names/holdings-indexer.ts";
import { PowerDnsClient } from "../packages/community-names/pirate-zone-publisher.ts";
import { dnsKey, encodeA, encodeRRset, RRTYPE } from "../packages/community-names/v4-codec.ts";
import {
  startPirateNameClaimServer, type RunningClaimServer, type StartClaimServerOptions,
} from "../services/pirate-name-claim-server.ts";
import type { PirateClaimSubject, PirateClaimView } from "../services/pirate-name-claim-service.ts";
import {
  createClaimDbProfileLookup, createV4ProfileChainPort, resolveProfileHostView,
} from "../services/pirate-profile-host.ts";
import { parseZoneSyncConfig, SignedZoneSyncRunner } from "../services/pirate-zone-sync-runner.ts";

const digest = (value: string) => keccak256(stringToHex(value));

async function fixture(t: TestContext) {
  const stack = await startLocalV4Stack();
  const dir = mkdtempSync(join(tmpdir(), "primary-proof-"));
  const sqlitePath = join(dir, "claims.sqlite");
  const communityId = digest("primary-proof");
  const host = new URL(stack.rpcUrl).hostname;
  let server: RunningClaimServer | undefined;
  // Delay only the safe head. Transactions, receipts and registry reads use the local chain.
  let safe: string | undefined;
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body);
    if (safe && call.method === "eth_getBlockByNumber" && call.params[0] === "safe") {
      call.params[0] = safe;
      body = JSON.stringify(call);
    }
    const response = await fetch(stack.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  });
  t.after(async () => {
    await server?.close();
    await new Promise<void>(resolve => rpc.close(() => resolve()));
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => rpc.listen(0, host, resolve));
  const address = rpc.address();
  assert.ok(address && typeof address !== "string");
  const rpcUrl = `http://${host}:${address.port}`;
  async function admit(tld: string) {
    const { scopeAuth: authorization } = await stack.admitTld({ tld, communityId, authTag: tld, scopeTag: tld });
    return { tld, authorization };
  }
  const reef = await admit("reef");
  const dock = await admit("dock");
  let authHook: (() => Promise<void>) | undefined;
  const duringAuth = (hook: () => Promise<void>) => { authHook = hook; };
  let quoteHook: (() => Promise<void>) | undefined;
  const duringQuote = (hook: () => Promise<void>) => { quoteHook = hook; };
  const proofsByTld = Object.fromEntries([reef, dock].map(({ tld, authorization }) => [tld, {
    async verifyNamespace() {
      return { namespaceAuthorizationHash: authorization.namespaceAuthorizationHash,
        validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
    async verifyScope() {
      const hook = quoteHook;
      quoteHook = undefined;
      await hook?.();
      return { evidenceHash: authorization.evidenceHash, validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
  }]));
  const first = stack.accounts.memberA.address;
  const second = stack.accounts.memberB.address;
  const member = (recipient: Address, subjectId = "member", wallets = [recipient]): PirateClaimSubject =>
    ({ subjectId, authorId: digest(subjectId), recipient, wallets });
  const sessions = new Map<string, PirateClaimSubject>();
  async function start(isWalletLinked?: StartClaimServerOptions["isWalletLinked"]) {
    await server?.close();
    server = undefined;
    server = await startPirateNameClaimServer({
      config: {
        ...reef, tlds: [reef, dock], host, port: 0, sqlitePath, rpcUrl, source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256, maxSourceAgeSeconds: 900, suggestMaxAttempts: 4,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: { gasLimit: 800_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: digest("primary-budget"), budgetLimitWei: 20_000_000_000_000_000n },
      },
      proofsByTld, indexerIntervalSeconds: 0, startRecoveryOnLaunch: false, isWalletLinked,
      authenticate: async req => {
        const subject = sessions.get(req.headers.get("authorization") ?? "") ?? null;
        const hook = authHook;
        authHook = undefined;
        await hook?.();
        return subject;
      },
      sourceOptions: async () => ({ ...await stack.sourceOptions(), rpcUrl }),
      signGrant: data => stack.accounts.grantSigner.signTypedData(data as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async tx => await stack.accounts.submitter.signTransaction(tx) as `0x02${string}`,
      afterBroadcast: async () => { await stack.settle(); },
    });
    return server;
  }
  type Primary = { primary: { name: string } | null; selectionRevision: number };
  async function request<T = Primary>(subject: PirateClaimSubject, path: string, method = "GET", body?: object, expected = 200) {
    const authorization = String(sessions.size);
    sessions.set(authorization, subject);
    const response = await fetch(server!.url + "/api/pirate-names/" + path, {
      method, headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await response.json() as T;
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }
  const mine = (subject: PirateClaimSubject) => request<{ claim: PirateClaimView }>(subject, "mine?tld=reef");
  async function claim(subject: PirateClaimSubject, label: string, tld = "reef", selectAsPrimary = true) {
    return request<PirateClaimView>(subject, "claims", "POST", {
      label, tld, selectAsPrimary, idempotencyKey: "proof-claim-" + label,
    });
  }
  async function delayed(subject: PirateClaimSubject, label: string, tld = "reef") {
    safe = "0x" + (await stack.publicClient.getBlockNumber({ cacheTime: 0 })).toString(16);
    try {
      const result = await claim(subject, label, tld);
      assert.equal(result.state, "pending");
      return result;
    } finally {
      safe = undefined;
    }
  }
  const decision = (id: Hex) => readClaimPrimaryChoiceDecision(server!.service.config.db, id);
  const consumed = async (id: Hex) => Boolean(await server!.service.config.db.prepare(
    "SELECT 1 FROM pirate_v4_claim_observations WHERE request_id=? AND state='consumed'",
  ).bind(id).first());
  return { start, member, first, second, claim, delayed, mine, request, decision, consumed, duringQuote, duringAuth,
    stack, sqlitePath, dir, communityId, proofsByTld };
}

test("a delayed claim needs current recipient proof from the same subject", async t => {
  const { start, member, first, second, delayed, decision, consumed, mine, request } = await fixture(t);
  const server = await start();
  const { requestId } = await delayed(member(first), "anchor01");
  assert.equal(await server.reconcilePendingPrimaryChoices(), 1);
  assert.equal(await consumed(requestId), true);
  assert.equal(await decision(requestId), null);
  await server.service.reconcileClaim(requestId, "member");
  await server.service.reconcileClaim(requestId, { subjectId: "member", recipient: first });
  await mine(member(first, "other"));
  await mine(member(second));
  assert.equal(await decision(requestId), null);
  const linked = member(second, "member", [second, first]);
  assert.equal((await mine(linked)).claim.state, "consumed");
  assert.equal(await decision(requestId), "applied");
  await server.syncHoldingsIndex();
  await mine(member(second));
  assert.equal((await request(linked, "primary")).primary?.name, "anchor01.reef");
});

test("checker denial is final, failure retries, and unlink wins during a positive read", async t => {
  const { start, member, first, second, claim, delayed, decision, mine, request } = await fixture(t);
  let mode = "deny";
  let raced = false;
  const server: RunningClaimServer = await start(async (subject, wallet): Promise<boolean> => {
    if (mode === "fail") throw new Error("link reader offline");
    if (mode === "race") {
      await server.reconcileWalletUnlink(subject, []);
      raced = true;
    }
    return mode !== "deny" && wallet === second && subject === "other";
  });
  const denied = await claim(member(first), "anchor02");
  assert.equal(denied.state, "consumed");
  assert.equal(await decision(denied.requestId), "skipped");
  mode = "fail";
  const other = member(second, "other");
  const deferred = await claim(other, "anchor03");
  assert.equal(deferred.state, "consumed");
  assert.equal(await decision(deferred.requestId), null);
  mode = "race";
  await server.reconcilePendingPrimaryChoices();
  assert.ok(raced);
  mode = "linked";
  await server.reconcileWalletUnlink("other", [second]);
  await mine(other);
  assert.equal(await decision(deferred.requestId), "skipped");
  const restarted = await start(async (subject, wallet) =>
    (subject === "member" && wallet === first) || (subject === "other" && wallet === second));
  await mine(member(first));
  await restarted.syncHoldingsIndex();
  assert.equal((await request(member(first), "primary")).primary, null);
  assert.equal((await request(other, "primary")).primary, null);
  const eligible = await delayed(other, "anchor04", "dock");
  await restarted.reconcilePendingPrimaryChoices();
  assert.equal(await decision(eligible.requestId), "applied");
});

test("unlink preserves a linked choice and rolls back a partial withdrawal", async t => {
  const { start, member, first, second, claim, delayed, request, decision, sqlitePath } = await fixture(t);
  const server = await start();
  const selected = await claim(member(first), "anchor05");
  assert.equal(await decision(selected.requestId), "applied");
  const pending = await delayed(member(second), "anchor06", "dock");
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(`CREATE TRIGGER fail_unlink BEFORE INSERT ON pirate_v4_claim_observations
      WHEN json_extract(NEW.observation_json, '$.decision')='skipped'
      BEGIN SELECT RAISE(ABORT,'unlink rollback'); END`);
    await assert.rejects(server.reconcileWalletUnlink("member", []), /unlink rollback/);
    db.exec("DROP TRIGGER fail_unlink");
  } finally {
    db.close();
  }
  assert.equal(await decision(pending.requestId), null);
  await server.syncHoldingsIndex();
  const current = await request(member(first), "primary");
  assert.equal(current.primary?.name, "anchor05.reef");
  assert.equal(await server.reconcileWalletUnlink("member", [first, second]), false);
  assert.equal(await decision(pending.requestId), null);
  await server.reconcileWalletUnlink("member", [first]);
  assert.equal(await decision(pending.requestId), "skipped");
  assert.equal(await decision(selected.requestId), "applied");
  const revision = current.selectionRevision + 2;
  assert.deepEqual(await request(member(first), "primary"), {
    ...current, selectionRevision: revision, primary: { ...current.primary, selectionRevision: revision },
  });
});

// Simulate only the PowerDNS transport. The runner reads the claims database and registry.
class TestZone extends PowerDnsClient {
  records = new Map<string, { name: string; type: string; ttl: number; records: { content: string; disabled: boolean }[] }>();
  override async getZone(name: string) {
    return { status: 200, data: { name, serial: 1, dnssec: true, rrsets: [...this.records.values()] } };
  }
  override async patchZone(_zone: string, changes: Parameters<PowerDnsClient["patchZone"]>[1]) {
    for (const { name, type, records, ttl, changetype } of changes) {
      const key = name + type;
      if (changetype === "DELETE") this.records.delete(key);
      else this.records.set(key, { name, type, records, ttl: ttl! });
    }
  }
  override async rectifyZone() {}
  override async getCryptokeys() {
    return [{ id: 1, active: true, keytype: "csk", flags: 257, bits: 256, algorithm: "ECDSAP256SHA256",
      dnskey: "257 3 13 " + Buffer.alloc(64, 1).toString("base64") }];
  }
}

test("unlink before settlement survives restart, relink and index catch-up without losing custom DNS", async t => {
  const { start, member, first, second, claim, delayed, mine, request, decision, consumed,
    stack, sqlitePath, dir, communityId, proofsByTld } = await fixture(t);
  const writer = await start();
  const subject = member(first);
  const pending = await delayed(subject, "anchor07");
  await writer.reconcileWalletUnlink("other", []);
  assert.equal(await decision(pending.requestId), null);
  await writer.reconcileWalletUnlink("member", [second]);
  assert.equal(await decision(pending.requestId), "skipped");
  assert.equal(await consumed(pending.requestId), false);
  const server = await start();
  await server.reconcileWalletUnlink("member", [first, second]);
  assert.equal(await server.reconcilePendingPrimaryChoices(), 1);
  assert.equal(await consumed(pending.requestId), true);
  assert.equal(await server.reconcilePendingPrimaryChoices(), 0);
  const settled = (await mine(subject)).claim;
  assert.equal(settled.state, "consumed");
  assert.equal(settled.transactionHash, pending.transactionHash);
  const custom = await claim(member(second, "other"), "custom01", "reef", false);
  assert.ok(custom.receipt);
  await stack.writeReg(6, "setRecord", [BigInt(custom.receipt.tokenId), dnsKey("", RRTYPE.A),
    encodeRRset({ ttl: 300, rdatas: [encodeA("203.0.113.22")] })]);
  await stack.settle();
  await server.syncHoldingsIndex();
  const holdings = await request<{ holdings: { name: string }[]; indexUpToDate: boolean }>(subject, "holdings");
  assert.equal(holdings.indexUpToDate, true);
  assert.ok(holdings.holdings.some(item => item.name === "anchor07.reef"));
  const primary = await request(subject, "primary");
  assert.equal(primary.primary, null);

  let unlinkDuringRead = false;
  const lookup = createClaimDbProfileLookup({
    db: server.service.config.db,
    readPublicProfile: async () => {
      if (unlinkDuringRead) {
        unlinkDuringRead = false;
        await server.reconcileWalletUnlink("member", [second]);
      }
      return { displayName: "Crew", bio: "", posts: [] };
    },
  });
  const chain = createV4ProfileChainPort(stack.sourceOptions);
  const profile = async () => (await resolveProfileHostView({
    tld: "reef", label: "anchor07", communityName: "Harbor", communityOrigin: "https://club.example", lookup, chain,
  })).kind;
  const pdns = { apiBaseUrl: stack.rpcUrl, apiKey: "fixture" };
  const zone = new TestZone(pdns);
  const runner = new SignedZoneSyncRunner({
    config: parseZoneSyncConfig({
      tld: "reef", communityId, claimsDbPath: sqlitePath, publishedDnsDbPath: join(dir, "published.sqlite"),
      rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256, pdns,
      zonePolicy: {
        nameservers: ["ns1.reef."], glue: [{ name: "ns1.reef.", type: "A", address: "198.51.100.10" }],
        defaultProfileHost: { ipv4Addresses: ["198.51.100.10"], tlsaSpkiSha256: ["ab".repeat(32)], ttl: 300 },
      },
    }),
    pdnsClient: zone, sourceOptions: stack.sourceOptions, proofs: proofsByTld.reef,
  });
  async function checkPublication(published: boolean) {
    assert.equal(await profile(), published ? "profile" : "plain");
    assert.equal((await runner.runOnce()).status, "synced");
    assert.equal(zone.records.has("anchor07.reef.A"), published);
    assert.equal(zone.records.has("_443._tcp.anchor07.reef.TLSA"), published);
    assert.equal(zone.records.get("custom01.reef.A")?.records[0]?.content, "203.0.113.22");
  }
  await checkPublication(false);
  const selected = await request(subject, "primary", "PUT", {
    tld: "reef", label: "anchor07", expectedSelectionRevision: primary.selectionRevision,
  });
  await checkPublication(true);
  unlinkDuringRead = true;
  assert.equal(await profile(), "plain");
  await server.reconcileWalletUnlink("member", [first, second]);
  await mine(subject);
  const cleared = await request(subject, "primary");
  assert.equal(cleared.selectionRevision, selected.selectionRevision + 2);
  assert.equal(cleared.primary, null);
  await checkPublication(false);
});

test("unlink during the quote fences only the removed wallet before reservation", async t => {
  const { start, member, first, second, claim, mine, request, decision, duringQuote } = await fixture(t);
  const server = await start();
  const subject = member(first);
  duringQuote(async () => {
    assert.equal(await server.service.config.db.prepare("SELECT 1 FROM pirate_v4_claims").first(), null);
    assert.equal((await request(subject, "primary")).selectionRevision, 0);
    await server.reconcileWalletUnlink("member", [second]);
  });
  const removed = await claim(subject, "anchor08");
  assert.equal(removed.state, "consumed");
  assert.equal(await decision(removed.requestId), "skipped");
  await server.reconcileWalletUnlink("member", [first, second]);
  assert.equal((await mine(subject)).claim.state, "consumed");
  await server.syncHoldingsIndex();
  assert.equal((await request(subject, "primary")).primary, null);

  duringQuote(async () => {
    await server.reconcileWalletUnlink("other", []);
    await server.reconcileWalletUnlink("member", [second]);
  });
  const surviving = await claim(member(second), "anchor09", "dock");
  assert.equal(await decision(surviving.requestId), "applied");
  await server.syncHoldingsIndex();
  const selected = await request(member(second), "primary");
  assert.equal(selected.primary?.name, "anchor09.dock");
  duringQuote(async () => {
    await server.reconcileWalletUnlink("member", [second]);
  });
  await server.reconcileWalletUnlink("other", [first]);
  const unrelated = await claim(member(first, "other"), "anchor10", "dock");
  assert.equal(await decision(unrelated.requestId), "applied");
  await server.syncHoldingsIndex();
  const retained = await request(member(second), "primary");
  assert.equal(retained.selectionRevision, selected.selectionRevision);
  assert.deepEqual(retained.primary, selected.primary);
});

test("one wallet denial retires the delayed wish even if the next check would allow it", async t => {
  const { start, member, first, second, claim, delayed, decision, request } = await fixture(t);
  let evidence = "linked";
  const server = await start(async (subject, wallet) => {
    if (subject === "other") return wallet === second;
    if (subject !== "member" || wallet !== first) return false;
    if (evidence === "offline") throw new Error("link reader offline");
    if (evidence === "denied") {
      evidence = "linked";
      return false;
    }
    return true;
  });
  const subject = member(first);
  const original = await claim(subject, "anchor11");
  assert.equal(await decision(original.requestId), "applied");
  const later = await delayed(subject, "anchor12", "dock");
  evidence = "offline";
  await server.reconcilePendingPrimaryChoices();
  assert.equal(await decision(later.requestId), null);
  evidence = "denied";
  await server.reconcilePendingPrimaryChoices();
  assert.equal(await decision(later.requestId), "skipped");
  await request(subject, "mine?tld=dock");
  const other = await claim(member(second, "other"), "anchor13");
  assert.equal(await decision(other.requestId), "applied");
  await server.syncHoldingsIndex();
  const retained = await request(subject, "primary");
  assert.equal(retained.primary?.name, "anchor11.reef");
  assert.equal(retained.selectionRevision, 1);
});

test("a same-key retry cannot publish a withdrawn wish while the first quote is paused", async t => {
  const { start, member, first, second, claim, decision, duringQuote, request } = await fixture(t);
  const server = await start();
  const stale = member(first);
  let retry: PirateClaimView | undefined;
  let retryDecision: string | null = null;
  let retryPrimary: unknown;
  duringQuote(async () => {
    assert.equal(await server.reconcileWalletUnlink("member", [second]), true);
    retry = await claim(stale, "anchor14");
    retryDecision = await decision(retry.requestId);
    await server.syncHoldingsIndex();
    retryPrimary = (await request(stale, "primary")).primary;
  });
  const original = await claim(stale, "anchor14");
  assert.equal(original.state, "consumed");
  assert.equal(retry?.state, "consumed");
  assert.equal(retry?.requestId, original.requestId);
  assert.equal(retryDecision, "skipped");
  assert.equal(retryPrimary, null);
  assert.equal(await decision(original.requestId), "skipped");
});

test("a real relink during a quote permits a new choice but never revives that key", async t => {
  const { start, member, first, second, claim, decision, duringQuote, request } = await fixture(t);
  const server = await start();
  const subject = member(first);
  duringQuote(async () => {
    await server.reconcileWalletUnlink("member", [second]);
    await server.reconcileWalletUnlink("member", [first, second]);
    await claim(subject, "anchor15");
  });
  const result = await claim(subject, "anchor15");
  assert.equal(result.state, "consumed");
  assert.equal(await decision(result.requestId), "skipped");
  const fresh = await claim(subject, "anchor16", "dock");
  assert.equal(await decision(fresh.requestId), "applied");
  await server.syncHoldingsIndex();
  assert.equal((await request(subject, "primary")).primary?.name, "anchor16.dock");
});

test("withdrawal survives late authentication and restart until authoritative relink and a new choice", async t => {
  const { start, member, first, second, claim, decision, request, duringAuth, mine } = await fixture(t);
  const server = await start();
  const stale = member(first, "member", [first, second]);
  duringAuth(async () => { await server.reconcileWalletUnlink("member", [second]); });
  const late = await claim(stale, "anchor17");
  assert.equal(late.state, "consumed");
  assert.equal(await decision(late.requestId), "skipped");

  const restarted = await start();
  const next = await claim(stale, "anchor18", "dock");
  assert.equal(next.state, "consumed");
  assert.equal(await decision(next.requestId), "skipped");
  const choice = { tld: "reef", label: "anchor17" };
  await request(stale, "primary", "PUT", choice, 403);
  await restarted.reconcileWalletUnlink("member", [first, second]);
  assert.equal((await mine(stale)).claim.requestId, late.requestId);
  assert.equal((await claim(stale, "anchor18", "dock")).requestId, next.requestId);
  await restarted.syncHoldingsIndex();
  const cleared = await request(stale, "primary");
  assert.equal(cleared.primary, null);
  const fresh = await request(stale, "primary", "PUT", { ...choice, expectedSelectionRevision: cleared.selectionRevision });
  assert.equal(fresh.primary?.name, "anchor17.reef");
});

test("a PUT paused in authentication cannot restore a withdrawn choice after relink", async t => {
  const { start, member, first, second, claim, request, duringAuth } = await fixture(t);
  const server = await start();
  const subject = member(first, "member", [first, second]);
  const choice = { tld: "reef", label: "anchor19" };
  await claim(subject, choice.label);
  await server.syncHoldingsIndex();
  const selected = await request(subject, "primary");
  assert.equal(selected.primary?.name, "anchor19.reef");
  duringAuth(async () => {
    await server.reconcileWalletUnlink("member", [second]);
    await server.reconcileWalletUnlink("member", [first, second]);
    assert.equal((await request(subject, "primary")).primary, null);
  });
  await request(subject, "primary", "PUT", choice, 409);
  await server.syncHoldingsIndex();
  const cleared = await request(subject, "primary");
  assert.equal(cleared.primary, null);
  assert.equal(cleared.selectionRevision, selected.selectionRevision + 2);
  await request(subject, "primary", "PUT", { ...choice, expectedSelectionRevision: selected.selectionRevision }, 409);
  const fresh = await request(subject, "primary", "PUT", { ...choice, expectedSelectionRevision: cleared.selectionRevision });
  assert.equal(fresh.primary?.name, "anchor19.reef");
  assert.equal(fresh.selectionRevision, cleared.selectionRevision + 1);
  const holdings = await request(subject, "holdings");
  assert.equal(holdings.selectionRevision, fresh.selectionRevision);
  const repeated = await request(subject, "primary", "PUT", { ...choice, expectedSelectionRevision: holdings.selectionRevision });
  assert.deepEqual(repeated, fresh);
  const removed = await request(subject, "primary", "DELETE", { expectedSelectionRevision: fresh.selectionRevision });
  assert.equal(removed.selectionRevision, fresh.selectionRevision + 1);
  assert.equal((await request(subject, "primary")).primary, null);
});

test("a first PUT at revision zero cannot cross unlink and relink during the wallet check", async t => {
  const { start, member, first, second, claim, request } = await fixture(t);
  let armed = false;
  const server = await start(async (id, wallet) => {
    if (armed) {
      armed = false;
      await server.reconcileWalletUnlink("member", [second]);
      await server.reconcileWalletUnlink("member", [first, second]);
    }
    return id === "member" && wallet === first;
  });
  const subject = member(first, "member", [first, second]);
  const choice = { tld: "reef", label: "anchor20" };
  await claim(subject, choice.label, "reef", false);
  await server.syncHoldingsIndex();
  assert.equal((await request(subject, "primary")).selectionRevision, 0);
  armed = true;
  await request(subject, "primary", "PUT", { ...choice, expectedSelectionRevision: 0 }, 409);
  assert.equal(armed, false);
  const restarted = await start();
  await restarted.syncHoldingsIndex();
  const cleared = await request(subject, "primary");
  assert.equal(cleared.primary, null);
  assert.equal(cleared.selectionRevision, 2);
  await request(subject, "primary", "PUT", choice, 409);
  await restarted.reconcileWalletUnlink("member", [second, first, second]);
  await restarted.reconcileWalletUnlink("other", []);
  assert.deepEqual(await request(subject, "primary"), cleared);
  const fresh = await request(subject, "primary", "PUT", { ...choice, expectedSelectionRevision: cleared.selectionRevision });
  assert.equal(fresh.primary?.name, "anchor20.reef");
  assert.equal((await request(subject, "primary")).primary?.name, "anchor20.reef");
});
