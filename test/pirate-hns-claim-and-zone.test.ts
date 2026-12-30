// Offline, CI-safe integration and regression tests for Assignment 2:
//  - Real SharedNameRegistryV5 (pirate-registry a31c369) on ephemeral Anvil + real Miniflare D1 claim custody.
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
import { keccak256, stringToHex, type Address, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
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
  probeAuthoritativeZoneHealth,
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
    const makeService = (overrides: { failGrant?: boolean; badTxSigner?: boolean; priority?: bigint; changeTip?: boolean } = {}) =>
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
          maxPriorityFeePerGas: overrides.priority ?? 1_000_000_000n,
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
          if (overrides.changeTip) {
            return await stack.accounts.submitter.signTransaction({ ...tx, maxPriorityFeePerGas: 1n }) as TransactionSerializedEIP1559;
          }
          if (overrides.badTxSigner) {
            // Wrong signer account (memberA instead of submitter) must fail pre-send validation!
            return (await stack.accounts.memberA.signTransaction(tx)) as TransactionSerializedEIP1559;
          }
          return (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559;
        },
        afterBroadcast: async () => { await stack.settle(); },
      });

    const testMnemonic = "test test test test test test test test test test test junk";
    const memberRecipients: Record<string, Address> = {
      a: stack.accounts.memberA.address,
      b: stack.accounts.memberB.address,
      c: mnemonicToAccount(testMnemonic, { addressIndex: 11 }).address,
      d: mnemonicToAccount(testMnemonic, { addressIndex: 12 }).address,
      e: mnemonicToAccount(testMnemonic, { addressIndex: 13 }).address,
      f: mnemonicToAccount(testMnemonic, { addressIndex: 14 }).address,
      g: mnemonicToAccount(testMnemonic, { addressIndex: 15 }).address,
      h: mnemonicToAccount(testMnemonic, { addressIndex: 16 }).address,
      i: mnemonicToAccount(testMnemonic, { addressIndex: 17 }).address,
      j: mnemonicToAccount(testMnemonic, { addressIndex: 18 }).address,
    };
    const callApi = async (svc: PirateNameClaimService, path: string, method: "GET" | "POST", member: string, body?: unknown) => {
      const recipient = memberRecipients[member]!;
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
    let failPriorTxLookup = false;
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
      if (failPriorTxLookup && (bodyStr.includes("eth_getTransactionReceipt") || bodyStr.includes("eth_getTransactionByHash"))) {
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: -32000, message: "rpc timeout checking prior tx" } }));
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
          // Exercise the canonical zero priority fee through durable recovery.
          maxPriorityFeePerGas: 0n,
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

      // 3c. Expired signed-but-never-broadcast claim MUST NOT permanently deadlock submitter's pending nonce
      //     for ordinary subsequent claims (including different labels):
      //     - While pending, a different label MUST refuse to collide on the same nonce.
      //     - Once canonically expired-unconsumed, the next claim safely recovers the unused nonce while
      //       preserving the old signed transaction artifact immutably and recording pirate_v4_nonce_releases!
      dropFirstBroadcast = true;
      const strandedRes = await callApi(preBroadcastSvc, "/api/pirate-names/claims", "POST", "c", {
        idempotencyKey: "stranded-nonce-0001",
        label: "member004",
      });
      assert.equal(strandedRes.status, 503);
      const strandedTx = await stack.db
        .prepare("SELECT request_id, nonce, transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=(SELECT request_id FROM pirate_v4_claims WHERE label='member004')")
        .first<{ request_id: Hex; nonce: string; transaction_hash: Hex }>();
      assert.ok(strandedTx, "stranded signed transaction must be persisted");

      // While member004 is still pending before deadline, a different label MUST NOT steal its nonce!
      const blockedOnPendingNonce = await callApi(svc2, "/api/pirate-names/claims", "POST", "d", {
        idempotencyKey: "blocked-nonce-00001",
        label: "member005",
      });
      assert.equal(blockedOnPendingNonce.status, 503);
      const member5TxWhilePending = await stack.db
        .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=(SELECT request_id FROM pirate_v4_claims WHERE label='member005')")
        .first();
      assert.equal(member5TxWhilePending, null, "contending claim must not persist conflicting nonce artifact");

      // Advance chain past member004's deadline -> canonically expired-unconsumed.
      // First: an RPC 503 during eth_getTransactionReceipt / eth_getTransactionByHash is UNKNOWN
      // and MUST preserve the active nonce reservation rather than treating the error as not-found!
      await stack.testClient.increaseTime({ seconds: 1000 });
      await stack.settle();
      failPriorTxLookup = true;
      const unknownLookup = await callApi(preBroadcastSvc, "/api/pirate-names/claims", "POST", "e", {
        idempotencyKey: "recover-nonce-00001",
        label: "member006",
      });
      assert.equal(unknownLookup.status, 503);
      const releaseDuringOutage = await stack.db
        .prepare("SELECT request_id FROM pirate_v4_nonce_releases WHERE request_id=?")
        .bind(strandedTx.request_id)
        .first();
      assert.equal(releaseDuringOutage, null, "RPC 503 during tx absence check must not release nonce");
      const member6TxDuringOutage = await stack.db
        .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=(SELECT request_id FROM pirate_v4_claims WHERE label='member006')")
        .first();
      assert.equal(member6TxDuringOutage, null, "RPC 503 must not persist a conflicting tx artifact");

      // Once the RPC returns explicit JSON-RPC null for both lookups, retrying recovers the unused nonce!
      failPriorTxLookup = false;
      const recoveredClaim = await callApi(preBroadcastSvc, "/api/pirate-names/claims", "POST", "e", {
        idempotencyKey: "recover-nonce-00001",
        label: "member006",
      });
      assert.equal(recoveredClaim.status, 200);
      const recoveredView = recoveredClaim.json as unknown as PirateClaimView;
      assert.equal(recoveredView.state, "consumed");
      const recoveredTx = await stack.db
        .prepare("SELECT nonce, transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=?")
        .bind(recoveredView.requestId)
        .first<{ nonce: string; transaction_hash: Hex }>();
      assert.equal(recoveredTx?.nonce, strandedTx.nonce, "recovered claim must safely continue from the unused nonce");
      assert.notEqual(recoveredTx?.transaction_hash, strandedTx.transaction_hash);
      // Old signed transaction artifact remains preserved immutably, and release provenance is recorded!
      const oldArtifactStillIntact = await stack.db
        .prepare("SELECT transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=?")
        .bind(strandedTx.request_id)
        .first<{ transaction_hash: Hex }>();
      assert.equal(oldArtifactStillIntact?.transaction_hash, strandedTx.transaction_hash);
      const nonceRelease = await stack.db
        .prepare("SELECT reason, superseded_by_request_id, prior_transaction_hash FROM pirate_v4_nonce_releases WHERE request_id=?")
        .bind(strandedTx.request_id)
        .first<{ reason: string; superseded_by_request_id: Hex; prior_transaction_hash: Hex }>();
      assert.deepEqual(nonceRelease, {
        reason: "expired_unconsumed",
        superseded_by_request_id: recoveredView.requestId,
        prior_transaction_hash: strandedTx.transaction_hash,
      });
      await assert.rejects(() => stack.db.prepare("DELETE FROM pirate_v4_nonce_releases").run(), /v4_nonce_release_immutable/);
      // Following claim advances naturally to nonce + 1!
      const nextAfterRecover = await callApi(svc2, "/api/pirate-names/claims", "POST", "f", {
        idempotencyKey: "post-recover-000001",
        label: "member007",
      });
      assert.equal(nextAfterRecover.status, 200);
      assert.equal((nextAfterRecover.json as unknown as PirateClaimView).state, "consumed");
    } finally {
      await new Promise<void>((resolve, reject) => rpcProxy.close((err) => (err ? reject(err) : resolve())));
    }

    // 4. Pre-send signed tx validation refuses wrong signer BEFORE persisting transaction artifact!
    assert.throws(() => makeService({ priority: -1n }), /gas bounds/);
    const changedFee = makeService({ priority: 0n, changeTip: true });
    const refused = await callApi(changedFee, "/api/pirate-names/claims", "POST", "g", {
      idempotencyKey: "badtx-member2-0001", label: "member002",
    });
    assert.equal(refused.status, 503);
    assert.equal(refused.json.error, "tx_validation_failed");
    const badSvc = makeService({ badTxSigner: true });
    const badTxRes = await callApi(badSvc, "/api/pirate-names/claims", "POST", "g", { idempotencyKey: "badtx-member2-0001", label: "member002" });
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
    const blockedFresh = await callApi(svc2, "/api/pirate-names/claims", "POST", "h", { idempotencyKey: "other-member2-0001", label: "member002" });
    assert.equal(blockedFresh.status, 409);
    assert.equal(blockedFresh.json.error, "name_taken");

    // 6. Advance chain past member002's 900s grant deadline -> confirmed expired-unconsumed -> explicit new claim succeeds
    //    while preserving the old claim row immutably and recording pirate_v4_slot_releases!
    await stack.testClient.increaseTime({ seconds: 1000 });
    await stack.settle();
    const afterExpiry = await callApi(svc2, "/api/pirate-names/claims", "POST", "h", { idempotencyKey: "fresh-member2-0002", label: "member002" });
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
    const refreshAtt = {
      action: 2,
      namespaceId: pirate.namespaceId,
      controller: stack.accounts.admin.address,
      authorizationHash: pirate.authHash,
      evidenceHash: keccak256(stringToHex("pirate-refresh-after-release")),
      observedAt: nowAfterRelease,
      validUntil: nowAfterRelease + 7n * 86400n,
      submitBy: nowAfterRelease + 4n * 3600n,
      checkerEpoch: 1n,
      expectedRevision: 1n,
    };
    const refreshSigs = await stack.signAttestation(refreshAtt);
    await stack.writeReg(1, "refreshNamespace", [refreshAtt, refreshSigs]);
    await stack.settle();
    const gen2Res = await callApi(svc2, "/api/pirate-names/claims", "POST", "i", { idempotencyKey: "gen2-member1-00001", label: "member001" });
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
    const testMnemonic2 = "test test test test test test test test test test test junk";
    const concurAddr = mnemonicToAccount(testMnemonic2, { addressIndex: 11 }).address;
    const stagAddr = mnemonicToAccount(testMnemonic2, { addressIndex: 12 }).address;
    const slowAddr = mnemonicToAccount(testMnemonic2, { addressIndex: 13 }).address;
    const [sameA, sameB] = await Promise.all([
      sameKeySvc.claimFreeName({ subjectId: "member-c", recipient: concurAddr }, { idempotencyKey: "same-key-concurrent-1", label: "concur01" }),
      sameKeySvc.claimFreeName({ subjectId: "member-c", recipient: concurAddr }, { idempotencyKey: "same-key-concurrent-1", label: "concur01" }),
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

    // Staggered same-key retry: caller B misses initial idempotency lookup, then observes caller A's
    // active slot -> MUST recheck idempotencyKey and converge on caller A's winning original (NOT 409 name_taken)!
    let slotCalls = 0;
    let releaseStaggered!: () => void;
    const waitStaggered = new Promise<void>((resolve) => { releaseStaggered = resolve; });
    const staggeredDb = new Proxy(stack.db, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("FROM pirate_v4_active_slots")) return stmt;
            const wrapSlot = (s: ReturnType<D1Database["prepare"]>): ReturnType<D1Database["prepare"]> =>
              new Proxy(s, {
                get(t, k) {
                  if (k === "bind") return (...args: unknown[]) => wrapSlot(t.bind(...args));
                  if (k === "first") {
                    return async (...args: unknown[]) => {
                      const callNum = ++slotCalls;
                      if (callNum === 2) await waitStaggered;
                      return (t.first as (...a: unknown[]) => Promise<unknown>)(...args);
                    };
                  }
                  const val = Reflect.get(t, k, t);
                  return typeof val === "function" ? val.bind(t) : val;
                },
              });
            return wrapSlot(stmt);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const staggeredSvc = new PirateNameClaimService({
      db: staggeredDb,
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
      afterBroadcast: async () => {
        await stack.settle();
        releaseStaggered();
      },
    });
    const [stagA, stagB] = await Promise.all([
      staggeredSvc.claimFreeName({ subjectId: "member-d", recipient: stagAddr }, { idempotencyKey: "staggered-key-00001", label: "staggr01" }),
      staggeredSvc.claimFreeName({ subjectId: "member-d", recipient: stagAddr }, { idempotencyKey: "staggered-key-00001", label: "staggr01" }),
    ]);
    assert.equal(stagA.requestId, stagB.requestId);
    assert.equal(stagA.state, "consumed");
    assert.equal(stagB.state, "consumed");

    // Slow signer crossing submitBy window MUST NOT persist or broadcast late transaction bytes!
    let lateBroadcastAttempted = false;
    const baseSlowOpts = await stack.sourceOptions();
    const watchProxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (bodyStr.includes("eth_sendRawTransaction")) lateBroadcastAttempted = true;
      const upstream = await fetch(baseSlowOpts.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bodyStr,
      });
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(Buffer.from(await upstream.arrayBuffer()));
    });
    await new Promise<void>((resolve) => watchProxy.listen(0, "127.0.0.1", () => resolve()));
    const watchAddr = watchProxy.address();
    assert.ok(watchAddr && typeof watchAddr !== "string");
    try {
      const slowSignerSvc = new PirateNameClaimService({
        db: stack.db,
        tld: "pirate",
        authorization: pirate.scopeAuth,
        sourceOptions: async () => ({ ...(await stack.sourceOptions()), rpcUrl: `http://127.0.0.1:${watchAddr.port}` }),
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
        signSubmitterTx: async (tx) => {
          const signed = (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559;
          // Simulate slow signer finishing AFTER submitBy (deadline is +900s, submitBy is +870s).
          await stack.testClient.increaseTime({ seconds: 880 });
          await stack.settle();
          return signed;
        },
      });
      const lateView = await slowSignerSvc.claimFreeName(
        { subjectId: "member-e", recipient: slowAddr },
        { idempotencyKey: "slow-signer-bound-1", label: "slowtx01" },
      );
      assert.equal(lateBroadcastAttempted, false, "driver must not broadcast after submitBy closes during slow signing");
      assert.equal(lateView.state, "pending");
      const lateTxArtifact = await stack.db
        .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE kind='transaction' AND request_id=?")
        .bind(lateView.requestId)
        .first();
      assert.equal(lateTxArtifact, null, "late signed transaction past submitBy must not be persisted");
    } finally {
      await new Promise<void>((resolve, reject) => watchProxy.close((err) => (err ? reject(err) : resolve())));
    }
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

    // 3. Wrong-TLD or wrong-namespaceId complete snapshot MUST be rejected BEFORE any PowerDNS mutation!
    const otherTld = await stack.admitTld({
      tld: "pirateclub",
      authTag: "club-zone-epoch-1",
      scopeTag: "club-zone-scope-1",
    });
    const otherProofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: otherTld.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: otherTld.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };
    const otherSnap = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirateclub",
      enumerateFromChain: true,
      proofs: otherProofs,
    });
    assert.equal(otherSnap.coverage, "complete");
    const serialBeforeMismatch = pdnsServer.zones.get("pirate.")!.serial;
    await assert.rejects(
      () => publishSignedZone(pdns, fullPolicy, otherSnap, { deletionPolicy: "authoritative-full-zone" }),
      /projection_zone_mismatch/,
    );
    await assert.rejects(
      () =>
        publishSignedZone(
          pdns,
          fullPolicy,
          { ...snap, namespaceId: otherSnap.namespaceId },
          { deletionPolicy: "authoritative-full-zone" },
        ),
      /projection_namespace_mismatch/,
    );
    assert.equal(pdnsServer.zones.get("pirate.")!.serial, serialBeforeMismatch, "rejected mismatch must not mutate PowerDNS");
    assert.ok(pdnsServer.zones.get("pirate.")!.rrsets.some((r) => r.name === "member001.pirate." && r.type === "A"));

    // Planner collision, CNAME exclusivity, and small resolver-bounded TTL preservation (never raise 7s -> 30s!)
    const collisionPlan = buildSignedZonePlan(fullPolicy, [
      { label: "badcname1", dns: { CNAME: { ttl: 300, values: ["target.example."] }, A: { ttl: 300, values: ["198.51.100.3"] } } },
      { label: "shortttl1", dns: { A: { ttl: 7, values: ["198.51.100.7"] } } },
      { label: "zerottl01", dns: { A: { ttl: 0, values: ["198.51.100.8"] } } },
    ]);
    assert.equal(collisionPlan.collisionRejections[0]?.reason, "cname_exclusivity_violation");
    assert.ok(collisionPlan.collisionRejections.some((r) => r.label === "zerottl01" && r.reason === "ttl_expired"));
    const shortTtlRr = collisionPlan.rrsets.find((r) => r.name === "shortttl1.pirate." && r.type === "A");
    assert.equal(shortTtlRr?.ttl, 7, "compiler must preserve resolver-bounded TTL without raising it to 30s");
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

  // 1. Valid cryptographic signature passes and returns full verifying DNSKEY identity!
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
  assert.equal(ok.verifiedDnskey?.publicKeyBase64, k1.dnskey.publicKeyBase64);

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

  // 3. Full DNSKEY identity binding, delegated authority endpoint binding, required payload verification,
  //    network binding, strict sync/finite checks, unsupported DS vs key loss, rollover refusal, and disabled retirement.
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
  const goodPayloads = [{ name: "member001.pirate.", type: "A", valid: true, keyTag: k1.keyTag }];

  let state = recordIssuedKeyset(createInitialDsLifecycle("pirate", "regtest"), "pirate.", [k1.dnskey], now);
  state = markDsSubmissionPending(state, { kind: "txid", ref: "tx1", recordedAtSeconds: now });

  // Negative pending age (evidence recorded while earlier observation was in flight) stays `pending`!
  const earlierObs = applyParentAndZoneObservation(state, parentWithDs(now - 5, []), {
    checkedAtSeconds: now - 5,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(earlierObs.delegationSecurity, "pending");
  assert.ok(earlierObs.pendingEvidence, "negative pending age must not discard in-flight pending evidence");

  // Full DNSKEY identity check: even if verifiedDnskeySigningKeyTags carries ds2.keyTag,
  // a verifiedDnskeySigners list containing only k1 CANNOT qualify ds2 -> `bogus`!
  const twoKeyIssued = recordIssuedKeyset(createInitialDsLifecycle("pirate", "regtest"), "pirate.", [k2.dnskey], now);
  const tagOnlySpoof = applyParentAndZoneObservation(twoKeyIssued, parentWithDs(now + 10, [ds2]), {
    checkedAtSeconds: now + 10,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k2.dnskey],
    verifiedDnskeySigners: [k1.dnskey], // wrong full key!
    verifiedDnskeySigningKeyTags: [k2.keyTag],
    verifiedSoaKeyTags: [k2.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(evaluateDsDelegationState(tagOnlySpoof, now + 10, 300).delegationSecurity, "bogus");
  assert.equal(evaluateDsDelegationState(tagOnlySpoof, now + 10, 300).authenticatedRoutingAllowed, false);

  // Delegated authority mismatch: parent points glue4 to 10.251.1.99 while probe checked 10.251.1.10 -> `bogus`!
  const wrongAuthority = applyParentAndZoneObservation(
    state,
    parentWithDs(now + 15, [ds1], { glue4: [{ ns: "ns1.pirate.", address: "10.251.1.99" }] }),
    {
      checkedAtSeconds: now + 15,
      probedZone: "pirate.",
      probedAddresses: ["10.251.1.10"],
      liveDnskeys: [k1.dnskey],
      verifiedDnskeySigners: [k1.dnskey],
      verifiedDnskeySigningKeyTags: [k1.keyTag],
      verifiedSoaKeyTags: [k1.keyTag],
      verifiedPayloadChecks: goodPayloads,
      dnssecValid: true,
    },
  );
  assert.equal(evaluateDsDelegationState(wrongAuthority, now + 15, 300).delegationSecurity, "bogus");
  assert.equal(evaluateDsDelegationState(wrongAuthority, now + 15, 300).authenticatedRoutingAllowed, false);

  // Mixed inline-glue + separate unglued NS target:
  // 1) Unresolved unglued NS target (`ns2.example.net.`) MUST withhold routing even though `ns1.pirate.` has inline glue!
  const mixedParent = parentWithDs(now + 15, [ds1], {
    glue4: [{ ns: "ns1.pirate.", address: "10.251.1.10" }],
    nsTargets: ["ns2.example.net."],
  });
  const mixedUnresolved = applyParentAndZoneObservation(state, mixedParent, {
    checkedAtSeconds: now + 15,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(evaluateDsDelegationState(mixedUnresolved, now + 15, 300).authenticatedRoutingAllowed, false);

  // 2) Resolved `ns2.example.net.` -> `10.251.1.20` STILL withholds routing if only `10.251.1.10` was probed!
  const mixedPartiallyProbed = applyParentAndZoneObservation(
    state,
    mixedParent,
    {
      checkedAtSeconds: now + 15,
      probedZone: "pirate.",
      probedAddresses: ["10.251.1.10"],
      liveDnskeys: [k1.dnskey],
      verifiedDnskeySigners: [k1.dnskey],
      verifiedDnskeySigningKeyTags: [k1.keyTag],
      verifiedSoaKeyTags: [k1.keyTag],
      verifiedPayloadChecks: goodPayloads,
      dnssecValid: true,
    },
    { resolvedDelegatedNsAddresses: { "ns2.example.net.": ["10.251.1.20"] } },
  );
  assert.equal(evaluateDsDelegationState(mixedPartiallyProbed, now + 15, 300).authenticatedRoutingAllowed, false);

  // 3) Once BOTH `10.251.1.10` and `10.251.1.20` are probed and verified -> `secure`!
  const mixedAllProbed = applyParentAndZoneObservation(
    state,
    mixedParent,
    {
      checkedAtSeconds: now + 15,
      probedZone: "pirate.",
      probedAddresses: ["10.251.1.10", "10.251.1.20"],
      liveDnskeys: [k1.dnskey],
      verifiedDnskeySigners: [k1.dnskey],
      verifiedDnskeySigningKeyTags: [k1.keyTag],
      verifiedSoaKeyTags: [k1.keyTag],
      verifiedPayloadChecks: goodPayloads,
      dnssecValid: true,
    },
    { resolvedDelegatedNsAddresses: { "ns2.example.net.": ["10.251.1.20"] } },
  );
  assert.equal(evaluateDsDelegationState(mixedAllProbed, now + 15, 300).delegationSecurity, "secure");
  assert.equal(evaluateDsDelegationState(mixedAllProbed, now + 15, 300).authenticatedRoutingAllowed, true);

  // Missing required payload checks -> cannot qualify `secure`!
  const noPayloads = applyParentAndZoneObservation(state, parentWithDs(now + 16, [ds1]), {
    checkedAtSeconds: now + 16,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    dnssecValid: true,
  });
  assert.equal(evaluateDsDelegationState(noPayloads, now + 16, 300).authenticatedRoutingAllowed, false);

  // Valid single tracked key + delegated endpoint match + verified payloads + full DNSKEY signer -> `secure`!
  const participating = applyParentAndZoneObservation(state, parentWithDs(now + 20, [ds1]), {
    checkedAtSeconds: now + 20,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  const pView = evaluateDsDelegationState(participating, now + 20, 300);
  assert.equal(pView.delegationSecurity, "secure");
  assert.equal(pView.secureDelegationVerified, true);
  assert.equal(pView.authenticatedRoutingAllowed, true);
  assert.equal(participating.lastParentBlockHash, "0".repeat(64));

  // 4. Freshness tracks BOTH parent observation AND authority health; non-finite window fails closed.
  const staleHealthOnly = applyParentAndZoneObservation(participating, parentWithDs(now + 500, [ds1], { chainHeight: 205 }), {
    checkedAtSeconds: now + 20, // 480s old > 300s window!
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  const staleHealthView = evaluateDsDelegationState(staleHealthOnly, now + 500, 300);
  assert.equal(staleHealthView.observationFresh, false, "stale zone health must invalidate observationFresh");
  assert.equal(staleHealthView.authenticatedRoutingAllowed, false);
  assert.equal(evaluateDsDelegationState(participating, now + 20, Number.POSITIVE_INFINITY).observationFresh, false);

  // 5. Network mismatch, wrong-name, missing/false synced, NaN height, and height regression all fail closed as outages!
  const mainnetRecord = recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now);
  const netMismatch = applyParentAndZoneObservation(mainnetRecord, parentWithDs(now + 30, [ds1]), {
    checkedAtSeconds: now + 30,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(netMismatch.lastFailure?.code, "network_mismatch");

  const missingSynced = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [ds1], { synced: undefined }), {
    checkedAtSeconds: now + 30,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(missingSynced.lastFailure?.code, "node_not_synced");

  const nanHeight = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [ds1], { chainHeight: Number.NaN }), {
    checkedAtSeconds: now + 30,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(nanHeight.lastFailure?.code, "invalid_observation_fields");
  assert.equal(nanHeight.lastParentChainHeight, 200, "NaN height must not corrupt stored lastParentChainHeight");

  const regressed = applyParentAndZoneObservation(participating, parentWithDs(now + 30, [], { chainHeight: 199 }), {
    checkedAtSeconds: now + 30,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(regressed.lastFailure?.code, "chain_height_regression");

  // 6. Distinguish unsupported owner DS digest (SHA-1) for a still-live key from actual operator key loss!
  const sha1OwnerDs = { keyTag: k1.keyTag, algorithm: 13, digestType: 1, digest: "aa".repeat(20) };
  const unsupportedDigest = applyParentAndZoneObservation(participating, parentWithDs(now + 32, [sha1OwnerDs], { chainHeight: 201 }), {
    checkedAtSeconds: now + 32,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  const unsupportedView = evaluateDsDelegationState(unsupportedDigest, now + 32, 300);
  assert.equal(unsupportedView.delegationSecurity, "drifted", "unsupported SHA-1 DS for a still-live key is owner drift, not key loss");
  assert.equal(unsupportedView.dsUpdateRequired, true);
  assert.equal(unsupportedView.lastFailure, undefined);

  // Operator-side authority key loss (empty liveDnskeys OR rebuilt key under intact exact issued parent DS)
  // MUST be classified as `bogus` with `check_authority_health` failure and `dsUpdateRequired=false`!
  const lostKeys = applyParentAndZoneObservation(participating, parentWithDs(now + 35, [ds1], { chainHeight: 201 }), {
    checkedAtSeconds: now + 35,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [],
    verifiedDnskeySigners: [],
    verifiedDnskeySigningKeyTags: [],
    verifiedSoaKeyTags: [],
    verifiedPayloadChecks: [],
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
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k3.dnskey],
    verifiedDnskeySigners: [k3.dnskey],
    verifiedDnskeySigningKeyTags: [k3.keyTag],
    verifiedSoaKeyTags: [k3.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  const rebuiltView = evaluateDsDelegationState(rebuiltKey, now + 40, 300);
  assert.equal(rebuiltView.delegationSecurity, "bogus");
  assert.equal(rebuiltView.dsUpdateRequired, false, "rebuilt authority key under active issued DS must NOT report owner drift");
  assert.equal(rebuiltView.lastFailure?.stage, "check_authority_health");
  assert.equal(rebuiltView.invariantAlarm, "authority_key_mismatch_against_issued_ds");

  // 7. Unsupported rollover / untracked extra live key fails closed; destructive retirement is explicitly disabled!
  const extraUntrackedKey = applyParentAndZoneObservation(participating, parentWithDs(now + 42, [ds1], { chainHeight: 203 }), {
    checkedAtSeconds: now + 42,
    probedZone: "pirate.",
    probedAddresses: ["10.251.1.10"],
    liveDnskeys: [k1.dnskey, k3.dnskey],
    verifiedDnskeySigners: [k1.dnskey],
    verifiedDnskeySigningKeyTags: [k1.keyTag],
    verifiedSoaKeyTags: [k1.keyTag],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid: true,
  });
  assert.equal(extraUntrackedKey.invariantAlarm, "authority_untracked_live_key");
  assert.equal(evaluateDsDelegationState(extraUntrackedKey, now + 42, 300).authenticatedRoutingAllowed, false);

  const unsupportedRollover = applyParentAndZoneObservation(
    { ...participating, rolloverState: "overlap" },
    parentWithDs(now + 43, [ds1], { chainHeight: 204 }),
    {
      checkedAtSeconds: now + 43,
      probedZone: "pirate.",
      probedAddresses: ["10.251.1.10"],
      liveDnskeys: [k1.dnskey],
      verifiedDnskeySigners: [k1.dnskey],
      verifiedDnskeySigningKeyTags: [k1.keyTag],
      verifiedSoaKeyTags: [k1.keyTag],
      verifiedPayloadChecks: goodPayloads,
      dnssecValid: true,
    },
  );
  assert.equal(unsupportedRollover.invariantAlarm, "rollover_unsupported");
  assert.equal(evaluateDsDelegationState(unsupportedRollover, now + 43, 300).authenticatedRoutingAllowed, false);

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
  assert.equal(canRetireManagedZone(participating, cleanRemovedParent, ["ns1.pirate."], retireOpts), false, "destructive retirement is explicitly disabled in Assignment 2");
});

test("probeAuthoritativeZoneHealth refuses delegatedAddress overrides outside explicit local loopback fixtures", async () => {
  await assert.rejects(
    () =>
      probeAuthoritativeZoneHealth({
        host: "127.0.0.1",
        port: 5353,
        delegatedAddress: "10.251.1.10",
        zone: "pirate.",
      }),
    /delegated_address_override_refused/,
  );
  await assert.rejects(
    () =>
      probeAuthoritativeZoneHealth({
        host: "198.51.100.1",
        port: 53,
        delegatedAddress: "203.0.113.55",
        allowLocalForwardingOverride: true,
        zone: "pirate.",
      }),
    /delegated_address_override_refused/,
  );
});
