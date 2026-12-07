// Offline, CI-safe integration and regression tests for Assignment 2:
//  - Real SharedNameRegistryV4 (a5393f1) on ephemeral Anvil + real Miniflare D1 claim custody.
//  - Claim resume after temporary signer outage or pre-broadcast failure across service restart.
//  - Explicit later eligibility after confirmed expired-unconsumed or Released generation.
//  - Atomic D1 gas-budget CAS under contention, concurrent same-key convergence, and pre-send tx validation.
//  - Single safe-block complete zone projection while safe head advances mid-projection.
//  - Ownership- and coverage-aware deletion preserving unlisted delegations and uncovered labels.
//  - Real RFC 4034/4035 cryptographic RRSIG verification and DS chain-participation checks.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import type { D1Database } from "@cloudflare/workers-types";
import { keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import {
  applyParentAndZoneObservation,
  buildRrsigSignedData,
  canRetireManagedZone,
  computeDnskeyTag,
  computeDsFromDnskey,
  createInitialDsLifecycle,
  dnskeyRdataBytes,
  evaluateDsDelegationState,
  formatDsString,
  markDsSubmissionPending,
  recordIssuedKeyset,
  recordObservationOutage,
  verifyRrsetRrsig,
  type DnskeyRecord,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES } from "../packages/community-names/hns-regtest-dns.ts";
import {
  buildSignedZonePlan,
  PowerDnsClient,
  projectV4ClaimsForZone,
  publishSignedZone,
  type PowerDnsCryptokey,
  type StaticZonePolicy,
} from "../packages/community-names/pirate-zone-publisher.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { dnsKey, encodeA, encodeRRset, encodeTXT, RRTYPE } from "../packages/community-names/v4-codec.ts";
import { pirateNameClaimApi, PirateNameClaimService, type PirateClaimView } from "../services/pirate-name-claim-service.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";

function makeEcdsaKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), privateKey };
}

async function startLocalPowerDnsApi(apiKey: string) {
  const zones = new Map<
    string,
    {
      name: string;
      serial: number;
      dnssec: boolean;
      rrsets: Array<{ name: string; type: string; ttl: number; records: Array<{ content: string; disabled: boolean }> }>;
      cryptokeys: PowerDnsCryptokey[];
    }
  >();
  let rectifyCalls = 0;

  const server: Server = createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== apiKey) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = req.url ?? "/";

    if (req.method === "POST" && url === "/api/v1/servers/localhost/zones") {
      const body = JSON.parse(bodyText) as {
        name: string;
        dnssec: boolean;
        nameservers: string[];
        rrsets: Array<{ name: string; type: string; ttl: number; records: Array<{ content: string; disabled: boolean }> }>;
      };
      const { dnskey } = makeEcdsaKeyPair();
      const ds2 = computeDsFromDnskey(body.name, dnskey, 2);
      const ds4 = computeDsFromDnskey(body.name, dnskey, 4);
      const cryptokeys: PowerDnsCryptokey[] = body.dnssec
        ? [
            {
              id: 1,
              keytype: "csk",
              active: true,
              published: true,
              flags: 257,
              algorithm: "ECDSAP256SHA256",
              bits: 256,
              dnskey: `${dnskey.flags} ${dnskey.protocol} ${dnskey.algorithm} ${dnskey.publicKeyBase64}`,
              ds: [formatDsString(ds2), formatDsString(ds4)],
            },
          ]
        : [];
      const baseRrsets = [
        { name: body.name, type: "SOA", ttl: 3600, records: [{ content: `ns1.${body.name} hostmaster.${body.name} 1 10800 3600 604800 3600`, disabled: false }] },
        { name: body.name, type: "NS", ttl: 3600, records: body.nameservers.map((ns) => ({ content: ns, disabled: false })) },
        ...body.rrsets,
      ];
      zones.set(body.name, { name: body.name, serial: 1, dnssec: body.dnssec, rrsets: baseRrsets, cryptokeys });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(zones.get(body.name)));
      return;
    }

    const zoneMatch = /^\/api\/v1\/servers\/localhost\/zones\/([^/]+)(\/(cryptokeys|rectify))?$/.exec(url);
    if (!zoneMatch) {
      res.writeHead(404).end("not found");
      return;
    }
    const zoneName = decodeURIComponent(zoneMatch[1]!);
    const sub = zoneMatch[3];
    const zone = zones.get(zoneName);
    if (!zone) {
      res.writeHead(404).end("zone not found");
      return;
    }
    if (sub === "cryptokeys" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone.cryptokeys));
      return;
    }
    if (sub === "rectify" && req.method === "PUT") {
      rectifyCalls++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "Rectified" }));
      return;
    }
    if (!sub && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone));
      return;
    }
    if (!sub && req.method === "PATCH") {
      const patch = JSON.parse(bodyText) as {
        rrsets: Array<{ name: string; type: string; ttl?: number; changetype: "REPLACE" | "DELETE"; records: Array<{ content: string; disabled: boolean }> }>;
      };
      for (const change of patch.rrsets) {
        zone.rrsets = zone.rrsets.filter((r) => !(r.name === change.name && r.type === change.type));
        if (change.changetype === "REPLACE") {
          zone.rrsets.push({ name: change.name, type: change.type, ttl: change.ttl ?? 300, records: change.records });
        }
      }
      zone.serial += 1;
      res.writeHead(204).end();
      return;
    }
    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    zones,
    rectifyCalls: () => rectifyCalls,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("Claim service resumes after temporary signer outage across restart and allows explicit re-claim after expiry or release", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-resume-epoch-1",
      scopeTag: "pirate-resume-scope-1",
      reservedLabels: ["partner01"],
      premiumLabels: [{ label: "flagship", price: 50_000_000n }],
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: pirate.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: pirate.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };

    const budgetBucket = keccak256(stringToHex("resume-test-budget"));
    let failGrantOnce = true;
    let grantCalls = 0;
    let submitterSignCalls = 0;
    const makeService = (overrides: { failGrant?: boolean; badTxSigner?: boolean } = {}) =>
      new PirateNameClaimService({
        db: stack.db,
        tld: "pirate",
        authorization: pirate.scopeAuth,
        sourceOptions: stack.sourceOptions,
        proofs,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket,
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        signGrant: async (typedData) => {
          grantCalls++;
          if (overrides.failGrant) throw new Error("transient grant signer outage");
          if (failGrantOnce) {
            failGrantOnce = false;
            throw new Error("transient grant signer outage");
          }
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => {
          submitterSignCalls++;
          if (overrides.badTxSigner) {
            // Wrong signer account (memberA instead of submitter) must fail pre-send validation!
            return (await stack.accounts.memberA.signTransaction(tx)) as TransactionSerializedEIP1559;
          }
          return (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559;
        },
        afterBroadcast: async () => { await stack.settle(); },
      });

    const callApi = async (svc: PirateNameClaimService, path: string, method: "GET" | "POST", member: "a" | "b", body?: unknown) => {
      const recipient = member === "a" ? stack.accounts.memberA.address : stack.accounts.memberB.address;
      const req = new Request(`https://claim.pirate.test${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const res = await pirateNameClaimApi(req, {
        service: svc,
        authenticate: async () => ({ subjectId: `member-${member}`, recipient }),
      });
      assert.ok(res);
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // 1. First POST hits temporary grant signer outage -> 503, original persisted in D1.
    const svc1 = makeService();
    const first = await callApi(svc1, "/api/pirate-names/claims", "POST", "a", { idempotencyKey: "resume-member1-001", label: "member001" });
    assert.equal(first.status, 503);
    assert.equal(grantCalls, 1);
    const savedRow = await stack.db.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='member001'").first<{ request_id: Hex }>();
    assert.ok(savedRow);

    // 2. Reopen service over SAME DB. GET remains strictly read-only (`pending`, does not call signer).
    const svc2 = makeService();
    const getView = await callApi(svc2, `/api/pirate-names/claims/${savedRow.request_id}`, "GET", "a");
    assert.equal(getView.status, 200);
    assert.equal(getView.json.state, "pending");
    assert.equal(grantCalls, 1);

    // 3. Explicit same-key POST resumes the exact saved requestId, signs, broadcasts, and consumes!
    const resumed = await callApi(svc2, "/api/pirate-names/claims", "POST", "a", { idempotencyKey: "resume-member1-001", label: "member001" });
    assert.equal(resumed.status, 200);
    const resumedView = resumed.json as unknown as PirateClaimView;
    assert.equal(resumedView.state, "consumed");
    assert.equal(resumedView.requestId, savedRow.request_id);
    assert.equal(grantCalls, 2);
    assert.equal(submitterSignCalls, 1);

    // 3b. Pre-broadcast RPC failure strands a persisted signed transaction BEFORE first broadcast;
    //     explicit same-key POST retry MUST resume the exact stored grant, signed tx hash & nonce
    //     with ZERO extra signGrant or signSubmitterTx calls!
    let dropFirstBroadcast = true;
    const baseOpts = await stack.sourceOptions();
    const rpcProxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (dropFirstBroadcast && bodyStr.includes("eth_sendRawTransaction")) {
        dropFirstBroadcast = false;
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: -32000, message: "transient rpc outage before broadcast" } }));
        return;
      }
      const upstream = await fetch(baseOpts.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bodyStr,
      });
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(Buffer.from(await upstream.arrayBuffer()));
    });
    await new Promise<void>((resolve) => rpcProxy.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddr = rpcProxy.address();
    assert.ok(proxyAddr && typeof proxyAddr !== "string");
    const proxyRpcUrl = `http://127.0.0.1:${proxyAddr.port}`;
    try {
      const preBroadcastSvc = new PirateNameClaimService({
        db: stack.db,
        tld: "pirate",
        authorization: pirate.scopeAuth,
        sourceOptions: async () => ({ ...(await stack.sourceOptions()), rpcUrl: proxyRpcUrl }),
        proofs,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket,
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        signGrant: async (typedData) => {
          grantCalls++;
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => {
          submitterSignCalls++;
          return (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559;
        },
        afterBroadcast: async () => { await stack.settle(); },
      });
      const grantBefore = grantCalls;
      const signBefore = submitterSignCalls;
      const failedBroadcast = await callApi(preBroadcastSvc, "/api/pirate-names/claims", "POST", "b", {
        idempotencyKey: "prebcast-member3-01",
        label: "member003",
      });
      assert.equal(failedBroadcast.status, 503);
      assert.equal(grantCalls, grantBefore + 1);
      assert.equal(submitterSignCalls, signBefore + 1);
      const savedTxRow = await stack.db
        .prepare("SELECT request_id, nonce, transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=(SELECT request_id FROM pirate_v4_claims WHERE label='member003')")
        .first<{ request_id: Hex; nonce: string; transaction_hash: Hex }>();
      assert.ok(savedTxRow, "signed transaction artifact must be persisted before broadcast");

      // Reopen over same DB and retry same key: MUST reuse exact tx hash/nonce with ZERO new signing calls!
      const resumedBroadcast = await callApi(preBroadcastSvc, "/api/pirate-names/claims", "POST", "b", {
        idempotencyKey: "prebcast-member3-01",
        label: "member003",
      });
      assert.equal(resumedBroadcast.status, 200);
      const resumedBcastView = resumedBroadcast.json as unknown as PirateClaimView;
      assert.equal(resumedBcastView.state, "consumed");
      assert.equal(resumedBcastView.requestId, savedTxRow.request_id);
      assert.equal(resumedBcastView.transactionHash, savedTxRow.transaction_hash);
      assert.equal(grantCalls, grantBefore + 1, "resume must reuse persisted grant without re-signing");
      assert.equal(submitterSignCalls, signBefore + 1, "resume must reuse persisted signed tx and nonce without re-signing");
    } finally {
      await new Promise<void>((resolve, reject) => rpcProxy.close((err) => (err ? reject(err) : resolve())));
    }

    // 4. Pre-send signed tx validation refuses wrong signer BEFORE persisting transaction artifact!
    const badSvc = makeService({ badTxSigner: true });
    const badTxRes = await callApi(badSvc, "/api/pirate-names/claims", "POST", "b", { idempotencyKey: "badtx-member2-0001", label: "member002" });
    assert.equal(badTxRes.status, 503);
    assert.equal(badTxRes.json.error, "tx_validation_failed");
    const badRow = await stack.db.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='member002'").first<{ request_id: Hex }>();
    assert.ok(badRow);
    const badTxArtifact = await stack.db
      .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='transaction'")
      .bind(badRow.request_id)
      .first();
    assert.equal(badTxArtifact, null, "invalid signed transaction must not be persisted");

    // 5. While member002 is still pending within deadline, a different idempotency key is refused (409/name_taken).
    const blockedFresh = await callApi(svc2, "/api/pirate-names/claims", "POST", "a", { idempotencyKey: "other-member2-0001", label: "member002" });
    assert.equal(blockedFresh.status, 409);
    assert.equal(blockedFresh.json.error, "name_taken");

    // 6. Advance chain past member002's 900s grant deadline -> confirmed expired-unconsumed -> explicit new claim succeeds
    //    while preserving the old claim row immutably and recording pirate_v4_slot_releases!
    await stack.testClient.increaseTime({ seconds: 1000 });
    await stack.settle();
    const afterExpiry = await callApi(svc2, "/api/pirate-names/claims", "POST", "a", { idempotencyKey: "fresh-member2-0002", label: "member002" });
    assert.equal(afterExpiry.status, 200);
    const freshTwo = afterExpiry.json as unknown as PirateClaimView;
    assert.equal(freshTwo.state, "consumed");
    assert.notEqual(freshTwo.requestId, badRow.request_id);
    const releaseRow = await stack.db
      .prepare("SELECT reason, superseded_by_request_id FROM pirate_v4_slot_releases WHERE request_id=?")
      .bind(badRow.request_id)
      .first<{ reason: string; superseded_by_request_id: Hex }>();
    assert.deepEqual(releaseRow, { reason: "expired_unconsumed", superseded_by_request_id: freshTwo.requestId });

    // 7. Advance chain past 365d + 30d grace (Released, generation 2) and refresh attestation -> explicit re-claim succeeds!
    await stack.testClient.increaseTime({ seconds: 400 * 86400 });
    await stack.settle();
    const nowAfterRelease = await stack.currentNow();
    await stack.writeReg(1, "refreshNamespace", [
      pirate.namespaceId,
      pirate.authHash,
      keccak256(stringToHex("pirate-refresh-after-release")),
      nowAfterRelease,
      nowAfterRelease + 7n * 86400n,
      1n,
      1n,
    ]);
    await stack.settle();
    const gen2Res = await callApi(svc2, "/api/pirate-names/claims", "POST", "b", { idempotencyKey: "gen2-member1-00001", label: "member001" });
    assert.equal(gen2Res.status, 200);
    const gen2 = gen2Res.json as unknown as PirateClaimView;
    assert.equal(gen2.state, "consumed");
    assert.equal(gen2.receipt?.generation, "2");
    const gen1Release = await stack.db
      .prepare("SELECT reason, superseded_by_request_id FROM pirate_v4_slot_releases WHERE request_id=?")
      .bind(savedRow.request_id)
      .first<{ reason: string; superseded_by_request_id: Hex }>();
    assert.deepEqual(gen1Release, { reason: "released_generation", superseded_by_request_id: gen2.requestId });
    // Old claim rows remain preserved and append-only triggers still enforce immutability.
    const countMember1 = await stack.db
      .prepare("SELECT count(*) AS n FROM pirate_v4_claims WHERE label='member001'")
      .first<{ n: number }>();
    assert.equal(countMember1?.n, 2);
    await assert.rejects(() => stack.db.prepare("DELETE FROM pirate_v4_claims").run(), /v4_claim_immutable/);
    await assert.rejects(() => stack.db.prepare("DELETE FROM pirate_v4_slot_releases").run(), /v4_slot_release_immutable/);
  } finally {
    await stack.dispose();
  }
});

test("Atomic gas-budget CAS rolls back contending claim when budget UPDATE matches zero rows, and concurrent same-key converges", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-cas-epoch-1",
      scopeTag: "pirate-cas-scope-1",
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: pirate.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: pirate.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };
    const bucket = keccak256(stringToHex("cas-budget-bucket"));
    // Pre-seed budget at revision 1 (half used) with room for EXACTLY ONE more claim (1_000_000 gwei remaining).
    // Two concurrent claims will read the identical revision=1 snapshot; only ONE may commit!
    await stack.db
      .prepare("INSERT INTO pirate_v4_claim_budgets(bucket, limit_wei, reserved_wei, revision, last_request_id) VALUES(?,?,?,0,NULL)")
      .bind(bucket, "1000000000000000", "0")
      .run();

    let readers = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    const wrapStmt = (stmt: ReturnType<D1Database["prepare"]>): ReturnType<D1Database["prepare"]> =>
      new Proxy(stmt, {
        get(target, key) {
          if (key === "bind") return (...args: unknown[]) => wrapStmt(target.bind(...args));
          if (key === "first") {
            return async (...args: unknown[]) => {
              const value = await (target.first as (...a: unknown[]) => Promise<unknown>)(...args);
              if (++readers === 2) release();
              await bothRead;
              return value;
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const racingDb = new Proxy(stack.db, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) =>
            sql.startsWith("SELECT limit_wei, reserved_wei, revision FROM pirate_v4_claim_budgets")
              ? wrapStmt(target.prepare(sql))
              : target.prepare(sql);
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const service = new PirateNameClaimService({
      db: racingDb,
      tld: "pirate",
      authorization: pirate.scopeAuth,
      sourceOptions: stack.sourceOptions,
      proofs,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: bucket,
        budgetLimitWei: 1_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const results = await Promise.allSettled([
      service.claimFreeName({ subjectId: "member-a", recipient: stack.accounts.memberA.address }, { idempotencyKey: "race-member-a-0001", label: "raceone1" }),
      service.claimFreeName({ subjectId: "member-b", recipient: stack.accounts.memberB.address }, { idempotencyKey: "race-member-b-0002", label: "racetwo2" }),
    ]);
    assert.equal(readers, 2);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one contending claim may win the single remaining budget slot");
    assert.equal(rejected.length, 1);
    const totalClaims = await stack.db.prepare("SELECT count(*) AS n FROM pirate_v4_claims").first<{ n: number }>();
    assert.equal(totalClaims?.n, 1, "losing claim must roll back completely with zero unreserved claim rows");
    const budget = await stack.db
      .prepare("SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
      .bind(bucket)
      .first<{ reserved_wei: string; revision: number }>();
    assert.deepEqual(budget, { reserved_wei: "1000000000000000", revision: 1 });

    // Concurrent identical idempotencyKey POSTs MUST converge on the exact single winning requestId and txHash!
    const sameKeyBucket = keccak256(stringToHex("same-key-concurrent-bucket"));
    const sameKeySvc = new PirateNameClaimService({
      db: stack.db,
      tld: "pirate",
      authorization: pirate.scopeAuth,
      sourceOptions: stack.sourceOptions,
      proofs,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: sameKeyBucket,
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });
    const [sameA, sameB] = await Promise.all([
      sameKeySvc.claimFreeName({ subjectId: "member-a", recipient: stack.accounts.memberA.address }, { idempotencyKey: "same-key-concurrent-1", label: "concur01" }),
      sameKeySvc.claimFreeName({ subjectId: "member-a", recipient: stack.accounts.memberA.address }, { idempotencyKey: "same-key-concurrent-1", label: "concur01" }),
    ]);
    assert.equal(sameA.requestId, sameB.requestId, "concurrent same-key callers must converge on one winning requestId");
    assert.equal(sameA.transactionHash, sameB.transactionHash, "concurrent same-key callers must converge on one transactionHash");
    assert.equal(sameA.state, "consumed");
    assert.equal(sameB.state, "consumed");
    const concurRows = await stack.db
      .prepare("SELECT count(*) AS n FROM pirate_v4_claims WHERE label='concur01'")
      .first<{ n: number }>();
    assert.equal(concurRows?.n, 1);
    const sameBudget = await stack.db
      .prepare("SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
      .bind(sameKeyBucket)
      .first<{ reserved_wei: string; revision: number }>();
    assert.deepEqual(sameBudget, { reserved_wei: "1000000000000000", revision: 1 });
  } finally {
    await stack.dispose();
  }
});

test("Single safe-block complete projection stays consistent while safe head advances, and deletion preserves unlisted delegations and uncovered labels", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdnsServer = await startLocalPowerDnsApi("zone-test-key");
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-zone-epoch-1",
      scopeTag: "pirate-zone-scope-1",
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: pirate.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: pirate.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };
    const svc = new PirateNameClaimService({
      db: stack.db,
      tld: "pirate",
      authorization: pirate.scopeAuth,
      sourceOptions: stack.sourceOptions,
      proofs,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("zone-proj-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const c1 = await svc.claimFreeName({ subjectId: "m1", recipient: stack.accounts.memberA.address }, { idempotencyKey: "proj-claim-0000001", label: "member001" });
    const c2 = await svc.claimFreeName({ subjectId: "m2", recipient: stack.accounts.memberB.address }, { idempotencyKey: "proj-claim-0000002", label: "member002" });
    const t1 = BigInt(c1.receipt!.tokenId);
    const t2 = BigInt(c2.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [t1, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.11")] })]);
    await stack.writeReg(6, "setRecord", [t2, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.22")] })]);
    await stack.settle();

    // Advance the safe head mid-projection (mutating member002's A record to .99 after block is pinned!):
    // projectV4ClaimsForZone MUST still read BOTH labels from the single original pinned blockHash!
    let pinnedBlockNumber = 0n;
    const snap = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      enumerateFromChain: true,
      proofs,
      onAfterOpen: async (block) => {
        pinnedBlockNumber = block.number;
        await stack.writeReg(6, "setRecord", [t2, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.99")] })]);
        await stack.settle();
      },
    });
    const latestSafe = await stack.publicClient.getBlock({ blockTag: "safe" });
    assert.ok(latestSafe.number > pinnedBlockNumber, "safe head must have advanced during projection");
    assert.equal(snap.coverage, "complete");
    assert.equal(snap.blockNumber, pinnedBlockNumber.toString());
    assert.deepEqual(snap.coveredLabels, ["member001", "member002"]);
    assert.deepEqual(snap.records.find((r) => r.label === "member001")?.dns.A?.values, ["198.51.100.11"]);
    assert.deepEqual(snap.records.find((r) => r.label === "member002")?.dns.A?.values, ["198.51.100.22"]);

    // Publish initial zone with BOTH delegations (`partner.pirate.` AND `legacy.pirate.`).
    const pdns = new PowerDnsClient({ apiBaseUrl: pdnsServer.baseUrl, apiKey: "zone-test-key" });
    const fullPolicy: StaticZonePolicy = {
      zone: "pirate.",
      nameservers: ["ns1.pirate."],
      glue: [{ name: "ns1.pirate.", type: "A", address: "10.251.1.10" }],
      delegations: [
        { name: "partner.pirate.", nameservers: ["ns1.partner.pirate."], glue: [{ name: "ns1.partner.pirate.", type: "A", address: "10.251.1.11" }] },
        { name: "legacy.pirate.", nameservers: ["ns1.legacy.pirate."], glue: [{ name: "ns1.legacy.pirate.", type: "A", address: "10.251.1.12" }] },
      ],
    };
    const pub1 = await publishSignedZone(pdns, fullPolicy, snap);
    assert.equal(pub1.action, "created");

    // Partial projection (only member001) + policy omitting `legacy.pirate.`:
    // 1. authoritative-full-zone MUST refuse partial projection!
    const partialSnap = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      labels: ["member001"],
      proofs,
    });
    assert.equal(partialSnap.coverage, "partial");
    const policyWithoutLegacy: StaticZonePolicy = { ...fullPolicy, delegations: [fullPolicy.delegations[0]!] };
    await assert.rejects(
      () => publishSignedZone(pdns, policyWithoutLegacy, partialSnap, { deletionPolicy: "authoritative-full-zone" }),
      /incomplete_projection_refused/,
    );

    // 2. managed-only preserves BOTH uncovered `member002.pirate.` AND unlisted delegation `legacy.pirate.`!
    const pubPartial = await publishSignedZone(pdns, policyWithoutLegacy, partialSnap, { deletionPolicy: "managed-only" });
    assert.deepEqual(pubPartial.preservedUnlistedDelegations, ["legacy.pirate."]);
    assert.ok(pubPartial.preservedUncoveredOwners.includes("member002.pirate."));
    const zoneAfter = pdnsServer.zones.get("pirate.")!;
    assert.ok(zoneAfter.rrsets.some((r) => r.name === "legacy.pirate." && r.type === "NS"));
    assert.ok(zoneAfter.rrsets.some((r) => r.name === "ns1.legacy.pirate." && r.type === "A"));
    assert.ok(zoneAfter.rrsets.some((r) => r.name === "member002.pirate." && r.type === "A"));

    // Planner collision & CNAME exclusivity guard
    const collisionPlan = buildSignedZonePlan(fullPolicy, [
      { label: "badcname1", dns: { CNAME: { ttl: 300, values: ["target.example."] }, A: { ttl: 300, values: ["198.51.100.3"] } } },
    ]);
    assert.equal(collisionPlan.collisionRejections[0]?.reason, "cname_exclusivity_violation");
  } finally {
    await pdnsServer.close();
    await stack.dispose();
  }
});

test("Cryptographic RFC 4034 RRSIG verification rejects forged signatures and non-participating DS keys", () => {
  const k1 = makeEcdsaKeyPair();
  const k2 = makeEcdsaKeyPair();
  const ds1 = computeDsFromDnskey("pirate.", k1.dnskey, 2);
  const ds2 = computeDsFromDnskey("pirate.", k2.dnskey, 2);
  const now = 1_765_000_000;

  // Build real cryptographic ECDSAP256SHA256 RRSIG over the DNSKEY RRset using k1.
  const dnskeyRdatas = [dnskeyRdataBytes(k1.dnskey), dnskeyRdataBytes(k2.dnskey)];
  const rrsigMeta = {
    typeCovered: DNS_TYPE_CODES.DNSKEY,
    algorithm: 13,
    labels: 1,
    originalTtl: 3600,
    expiration: now + 86400,
    inception: now - 3600,
    keyTag: k1.keyTag,
    signerName: "pirate.",
  };
  const signedData = buildRrsigSignedData({
    ownerName: "pirate.",
    rrtype: DNS_TYPE_CODES.DNSKEY,
    rrsetCanonicalRdatas: dnskeyRdatas,
    rrsig: rrsigMeta,
  });
  const realSig = new Uint8Array(cryptoSign("sha256", signedData, { key: k1.privateKey, dsaEncoding: "ieee-p1363" }));

  // 1. Valid cryptographic signature passes!
  const ok = verifyRrsetRrsig({
    ownerName: "pirate.",
    rrtype: DNS_TYPE_CODES.DNSKEY,
    rrsetCanonicalRdatas: dnskeyRdatas,
    rrsig: { ...rrsigMeta, signature: realSig },
    dnskeys: [k1.dnskey, k2.dnskey],
    expectedSignerZone: "pirate.",
    nowSeconds: now,
    minMarginSeconds: 3600,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.verifiedKeyTag, k1.keyTag);

  // 2. Flip 1 bit of signature (time window still valid!) -> MUST fail cryptographically!
  const tamperedSig = new Uint8Array(realSig);
  tamperedSig[0] ^= 0x01;
  const bad = verifyRrsetRrsig({
    ownerName: "pirate.",
    rrtype: DNS_TYPE_CODES.DNSKEY,
    rrsetCanonicalRdatas: dnskeyRdatas,
    rrsig: { ...rrsigMeta, signature: tamperedSig },
    dnskeys: [k1.dnskey, k2.dnskey],
    expectedSignerZone: "pirate.",
    nowSeconds: now,
    minMarginSeconds: 3600,
  });
  assert.equal(bad.valid, false);
  assert.equal(bad.reason, "cryptographic_signature_invalid");

  // 3. Chain participation check: parent anchors k2 (ds2), k2 is in liveDnskeys, but ONLY k1 signed DNSKEY RRset -> MUST be `bogus`!
  const parentWithDs = (ts: number, dsRecords = [ds1], extra: Partial<ParentChainObservation> = {}): ParentChainObservation => ({
    provider: "hsd_json_rpc:test",
    network: "regtest",
    tld: "pirate",
    chainHeight: 200,
    bestBlockHash: "0".repeat(64),
    blockTimeSeconds: ts,
    observedAtSeconds: ts,
    verificationProgress: 1,
    synced: true,
    rootExists: true,
    nameState: "CLOSED",
    renewalPeriodEnd: 100_000,
    remainingBlocks: 99_800,
    nsTargets: [],
    glue4: [{ ns: "ns1.pirate.", address: "10.251.1.10" }],
    txtValues: [],
    dsRecords,
    unparsedRecordTypes: [],
    ...extra,
  });

  let state = recordIssuedKeyset(createInitialDsLifecycle("pirate"), "pirate.", [k1.dnskey, k2.dnskey], now);
  state = markDsSubmissionPending(state, { kind: "txid", ref: "tx1", recordedAtSeconds: now });

  // Anchor points to k2, which did NOT sign the DNSKEY RRset -> `bogus`!
  const nonParticipating = applyParentAndZoneObservation(state, parentWithDs(now + 10, [ds2]), {
    checkedAtSeconds: now + 10,
    liveDnskeys: [k1.dnskey, k2.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  const npView = evaluateDsDelegationState(nonParticipating, now + 10, 300);
  assert.equal(npView.delegationSecurity, "bogus");
  assert.equal(npView.authenticatedRoutingAllowed, false);

  // Anchor points to k1, which DID cryptographically sign DNSKEY + SOA -> `secure`!
  const participating = applyParentAndZoneObservation(state, parentWithDs(now + 20, [ds1]), {
    checkedAtSeconds: now + 20,
    liveDnskeys: [k1.dnskey, k2.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  const pView = evaluateDsDelegationState(participating, now + 20, 300);
  assert.equal(pView.delegationSecurity, "secure");
  assert.equal(pView.secureDelegationVerified, true);
  assert.equal(pView.authenticatedRoutingAllowed, true);

  // 4. Freshness tracks BOTH parent observation AND authority health; non-finite window fails closed.
  const staleHealthOnly = applyParentAndZoneObservation(participating, parentWithDs(now + 500, [ds1], { chainHeight: 205 }), {
    checkedAtSeconds: now + 20, // 480s old > 300s window!
    liveDnskeys: [k1.dnskey, k2.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  const staleHealthView = evaluateDsDelegationState(staleHealthOnly, now + 500, 300);
  assert.equal(staleHealthView.observationFresh, false, "stale zone health must invalidate observationFresh");
  assert.equal(staleHealthView.authenticatedRoutingAllowed, false);
  assert.equal(evaluateDsDelegationState(participating, now + 20, Number.POSITIVE_INFINITY).observationFresh, false);

  // 5. Wrong-name, unsynced, height-regressed, or stale-tip observations record observe_parent_ds outage without corrupting state!
  const wrongTld = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [], { tld: "other" }), {
    checkedAtSeconds: now + 30,
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  assert.equal(wrongTld.delegationSecurity, "secure");
  assert.equal(wrongTld.lastFailure?.code, "tld_mismatch");

  const unsynced = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [], { synced: false, verificationProgress: 0.42 }), {
    checkedAtSeconds: now + 30,
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  assert.equal(unsynced.delegationSecurity, "secure");
  assert.equal(unsynced.lastFailure?.code, "node_not_synced");

  const regressed = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [], { chainHeight: 199 }), {
    checkedAtSeconds: now + 30,
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  assert.equal(regressed.delegationSecurity, "secure");
  assert.equal(regressed.lastFailure?.code, "chain_height_regression");

  // 6. Operator-side authority key loss (empty liveDnskeys OR rebuilt key under intact issued parent DS)
  //    MUST be classified as `bogus` with `check_authority_health` failure and `dsUpdateRequired=false` (NOT parent drift!).
  const lostKeys = applyParentAndZoneObservation(participating, parentWithDs(now + 35, [ds1], { chainHeight: 201 }), {
    checkedAtSeconds: now + 35,
    liveDnskeys: [],
    verifiedDnskeySigningKeyTags: [],
    verifiedSoaKeyTags: [],
    dnssecValid: false,
  });
  const lostKeysView = evaluateDsDelegationState(lostKeys, now + 35, 300);
  assert.equal(lostKeysView.delegationSecurity, "bogus");
  assert.equal(lostKeysView.dsUpdateRequired, false, "authority key loss must NOT instruct owner to update DS");
  assert.equal(lostKeysView.lastFailure?.stage, "check_authority_health");
  assert.equal(lostKeysView.invariantAlarm, "authority_key_loss_under_active_parent_ds");

  const k3 = makeEcdsaKeyPair();
  const rebuiltKey = applyParentAndZoneObservation(participating, parentWithDs(now + 40, [ds1], { chainHeight: 202 }), {
    checkedAtSeconds: now + 40,
    liveDnskeys: [k3.dnskey],
    verifiedDnskeySigningKeyTags: [k3.keyTag],
    verifiedSoaKeyTags: [k3.keyTag],
    dnssecValid: true,
  });
  const rebuiltView = evaluateDsDelegationState(rebuiltKey, now + 40, 300);
  assert.equal(rebuiltView.delegationSecurity, "bogus");
  assert.equal(rebuiltView.dsUpdateRequired, false, "rebuilt authority key under active issued DS must NOT report owner drift");
  assert.equal(rebuiltView.lastFailure?.stage, "check_authority_health");
  assert.equal(rebuiltView.invariantAlarm, "authority_key_mismatch_against_issued_ds");

  // 7. Outage preserves last-known `secure` while freshness expires; retention fails closed on uncertain/unsynced/
  //    wrong-name/unparsed/matching-glue-IP/pre-cache-window observations.
  const outaged = recordObservationOutage(participating, "observe_parent_ds", "down", "offline", now + 400);
  const stale = evaluateDsDelegationState(outaged, now + 400, 300);
  assert.equal(stale.delegationSecurity, "secure");
  assert.equal(stale.observationFresh, false);
  assert.equal(stale.authenticatedRoutingAllowed, false);

  const cleanRemovedParent = parentWithDs(now + 22_000, [], { glue4: [] });
  const retireOpts = {
    pirateGlueAddresses: ["10.251.1.10"],
    nowSeconds: now + 22_000,
    maxObservationAgeSeconds: 300,
    removedSinceSeconds: now,
    cacheWindowSeconds: 21_600,
  };
  assert.equal(canRetireManagedZone(participating, cleanRemovedParent, ["ns1.pirate."]), false, "missing options must fail closed");
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, tld: "wrong" }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, synced: false }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, rootExists: false, nameState: "NONE" }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, unparsedRecordTypes: ["GLUE_FUTURE"] }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, synth4: ["10.251.1.10"] }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, { ...cleanRemovedParent, dsRecords: [ds1] }, ["ns1.pirate."], retireOpts), false);
  assert.equal(canRetireManagedZone(participating, cleanRemovedParent, ["ns1.pirate."], { ...retireOpts, removedSinceSeconds: now + 21_000 }), false, "pre-cache-window must refuse");
  assert.equal(canRetireManagedZone(participating, cleanRemovedParent, ["ns1.pirate."], retireOpts), true);
});
