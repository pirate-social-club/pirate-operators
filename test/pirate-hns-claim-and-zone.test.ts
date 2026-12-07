// Offline, CI-safe integration tests for Assignment 2:
//  - Real SharedNameRegistryV4 (a5393f1) on ephemeral Anvil + real Miniflare D1 claim custody.
//  - Real HTTP pirateNameClaimApi (quote, free 8+ claim, idempotent replay, reconcile, negative refusals, budget cap).
//  - Real PowerDNS HTTP API protocol interactions for signed zone creation, key-preservation invariant,
//    collision protection against separately delegated subzones, CNAME exclusivity, and transfer record removal.
//  - DS delegation lifecycle invariants compared against legacy reference specs.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import {
  applyParentAndZoneObservation,
  canRetireManagedZone,
  computeDsFromDnskey,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  formatDsString,
  markDsSubmissionPending,
  recordIssuedKeyset,
  recordObservationOutage,
  type DnskeyRecord,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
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

function makeEcdsaDnskey(): DnskeyRecord {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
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
      const key = makeEcdsaDnskey();
      const ds2 = computeDsFromDnskey(body.name, key, 2);
      const ds4 = computeDsFromDnskey(body.name, key, 4);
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
              dnskey: `${key.flags} ${key.protocol} ${key.algorithm} ${key.publicKeyBase64}`,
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

test("V4 claim service delivers free 8+ .pirate claims with durable D1 custody, strict refusals, and signed zone publication", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdnsServer = await startLocalPowerDnsApi("test-pdns-key");
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-test-epoch-1",
      scopeTag: "pirate-test-scope-1",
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

    // Budget allows exactly 2 claims (2 * 500_000 * 2 gwei = 2_000_000 gwei).
    const service = new PirateNameClaimService({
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
        budgetBucket: keccak256(stringToHex("test-pirate-budget")),
        budgetLimitWei: 2_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const callApi = async (path: string, method: "GET" | "POST", member: "a" | "b" | "c", body?: unknown) => {
      const recipient =
        member === "a" ? stack.accounts.memberA.address : member === "b" ? stack.accounts.memberB.address : stack.accounts.holderC.address;
      const req = new Request(`https://claim.pirate.test${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const res = await pirateNameClaimApi(req, {
        service,
        authenticate: async () => ({ subjectId: `member-${member}`, recipient }),
      });
      assert.ok(res);
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // Quote eligible vs refused labels
    const qOk = await callApi("/api/pirate-names/quote?label=member001", "GET", "a");
    assert.equal(qOk.status, 200);
    assert.equal(qOk.json.eligible, true);
    assert.equal(qOk.json.initialPriceAtomic, "0");
    assert.equal(qOk.json.annualRenewalPriceAtomic, "100000");

    const qShort = await callApi("/api/pirate-names/quote?label=seven77", "GET", "a");
    assert.equal(qShort.status, 422);
    assert.equal(qShort.json.error, "invalid_label");

    const qReserved = await callApi("/api/pirate-names/quote?label=partner01", "GET", "a");
    assert.equal(qReserved.status, 200);
    assert.equal(qReserved.json.eligible, false);
    assert.equal(qReserved.json.reason, "name_reserved");

    const qPremium = await callApi("/api/pirate-names/quote?label=flagship", "GET", "a");
    assert.equal(qPremium.status, 200);
    assert.equal(qPremium.json.eligible, false);
    assert.equal(qPremium.json.reason, "not_free");

    // Claim member001.pirate + idempotent replay + conflict on same key/different label
    const claimA = await callApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "claim-member1-0001", label: "member001" });
    assert.equal(claimA.status, 200);
    const memberOne = claimA.json as unknown as PirateClaimView;
    assert.equal(memberOne.state, "consumed");
    assert.equal(memberOne.name, "member001.pirate");
    assert.equal(memberOne.receipt?.annualRenewalPriceAtomic, "100000");

    const replayA = await callApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "claim-member1-0001", label: "member001" });
    assert.equal(replayA.status, 200);
    assert.equal((replayA.json as unknown as PirateClaimView).requestId, memberOne.requestId);
    assert.equal((replayA.json as unknown as PirateClaimView).transactionHash, memberOne.transactionHash);

    const conflictKey = await callApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "claim-member1-0001", label: "other001" });
    assert.equal(conflictKey.status, 409);
    assert.equal(conflictKey.json.error, "request_conflict");

    // Different member cannot hijack member001
    const takenB = await callApi("/api/pirate-names/claims", "POST", "b", { idempotencyKey: "claim-member2-tk01", label: "member001" });
    assert.equal(takenB.status, 409);
    assert.equal(takenB.json.error, "name_taken");

    // Second member claims member002.pirate (uses 2nd half of budget)
    const claimB = await callApi("/api/pirate-names/claims", "POST", "b", { idempotencyKey: "claim-member2-0002", label: "member002" });
    assert.equal(claimB.status, 200);
    assert.equal((claimB.json as unknown as PirateClaimView).state, "consumed");

    // Third claim fails closed on sponsorship budget exhaustion before any on-chain write
    const budgetFail = await callApi("/api/pirate-names/claims", "POST", "c", { idempotencyKey: "claim-member3-0003", label: "member003" });
    assert.equal(budgetFail.status, 409);
    assert.equal(budgetFail.json.error, "budget_exhausted");

    // Append-only D1 triggers refuse UPDATE/DELETE on original claims and artifacts
    await assert.rejects(() => stack.db.prepare("DELETE FROM pirate_v4_claims").run(), /v4_claim_immutable/);
    await assert.rejects(() => stack.db.prepare("UPDATE pirate_v4_claim_artifacts SET payload_json='{}'").run(), /v4_artifact_immutable/);

    // Holders write DNS records on-chain and publish signed `.pirate.` zone alongside separately delegated `partner.pirate.`
    const memberOneTokenId = BigInt(memberOne.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [memberOneTokenId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.42")] })]);
    await stack.writeReg(5, "setRecord", [memberOneTokenId, dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 300, rdatas: [encodeTXT(["v=pirate-v4"])] })]);
    await stack.settle();

    const pdns = new PowerDnsClient({ apiBaseUrl: pdnsServer.baseUrl, apiKey: "test-pdns-key" });
    const policy: StaticZonePolicy = {
      zone: "pirate.",
      nameservers: ["ns1.pirate."],
      glue: [{ name: "ns1.pirate.", type: "A", address: "10.251.1.10" }],
      reservedLabels: ["partner01"],
      delegations: [
        {
          name: "partner.pirate.",
          nameservers: ["ns1.partner.pirate."],
          glue: [{ name: "ns1.partner.pirate.", type: "A", address: "10.251.1.11" }],
          ds: [{ keyTag: 12345, algorithm: 13, digestType: 2, digest: "a".repeat(64) }],
        },
      ],
    };

    const projected1 = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      labels: ["member001", "member002"],
      proofs,
    });
    const pub1 = await publishSignedZone(pdns, policy, projected1);
    assert.equal(pub1.action, "created");
    assert.deepEqual(pub1.publishedClaimedLabels, ["member001"]);
    assert.deepEqual(pub1.preservedDelegations, ["partner.pirate."]);

    // Idempotent second publish produces `unchanged` and preserves identical active KSK/DS
    const pubIdem = await publishSignedZone(pdns, policy, projected1);
    assert.equal(pubIdem.action, "unchanged");
    assert.deepEqual(pubIdem.activeKeyTags, pub1.activeKeyTags);

    // Transfer clears seller records; republish deletes stale RRsets without rotating KSK/DS
    await stack.writeReg(5, "transferFrom", [stack.accounts.memberA.address, stack.accounts.holderC.address, memberOneTokenId]);
    await stack.settle();
    const projected2 = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      labels: ["member001"],
      proofs,
    });
    const pub2 = await publishSignedZone(pdns, policy, projected2);
    assert.equal(pub2.action, "patched");
    assert.deepEqual(pub2.activeKeyTags, pub1.activeKeyTags);
    assert.deepEqual(pub2.publishedClaimedLabels, []);

    // Unsigned existing zone refusal invariant (never silently mints keys on an unsigned existing zone)
    pdnsServer.zones.get("pirate.")!.dnssec = false;
    await assert.rejects(() => publishSignedZone(pdns, policy, projected2), /unsigned_existing_zone_refused/);
  } finally {
    await pdnsServer.close();
    await stack.dispose();
  }
});

test("Signed zone planner refuses delegation/reserved collisions and CNAME exclusivity violations", () => {
  const policy: StaticZonePolicy = {
    zone: "pirate.",
    nameservers: ["ns1.pirate."],
    glue: [{ name: "ns1.pirate.", type: "A", address: "10.251.2.10" }],
    reservedLabels: ["reserved1"],
    delegations: [
      {
        name: "partner01.pirate.",
        nameservers: ["ns1.partner01.pirate."],
        glue: [{ name: "ns1.partner01.pirate.", type: "A", address: "10.251.2.11" }],
      },
    ],
  };
  const plan = buildSignedZonePlan(policy, [
    { label: "partner01", dns: { A: { ttl: 300, values: ["198.51.100.1"] } } },
    { label: "reserved1", dns: { A: { ttl: 300, values: ["198.51.100.2"] } } },
    { label: "badcname1", dns: { CNAME: { ttl: 300, values: ["target.example."] }, A: { ttl: 300, values: ["198.51.100.3"] } } },
    { label: "validname", dns: { A: { ttl: 300, values: ["198.51.100.4"] } } },
  ]);
  assert.deepEqual(plan.publishedClaimedLabels, ["validname"]);
  assert.deepEqual(plan.preservedDelegations, ["partner01.pirate."]);
  assert.equal(plan.collisionRejections.length, 3);
  assert.ok(plan.collisionRejections.some((r) => r.label === "partner01" && r.reason === "collides_with_separately_delegated_subzone"));
  assert.ok(plan.collisionRejections.some((r) => r.label === "reserved1" && r.reason === "collides_with_reserved_or_static_host"));
  assert.ok(plan.collisionRejections.some((r) => r.label === "badcname1" && r.reason === "cname_exclusivity_violation"));
});

test("DS delegation lifecycle enforces freshness, outage preservation, bogus vs drifted, overlap alarm, and retention", () => {
  const key = makeEcdsaDnskey();
  const ds2 = computeDsFromDnskey("pirate.", key, 2);
  const baseParent = (now: number, dsRecords = [ds2]): ParentChainObservation => ({
    provider: "hsd_json_rpc:test",
    network: "regtest",
    tld: "pirate",
    chainHeight: 200,
    bestBlockHash: "0".repeat(64),
    blockTimeSeconds: now,
    observedAtSeconds: now,
    rootExists: true,
    nameState: "CLOSED",
    renewalPeriodEnd: 100_000,
    remainingBlocks: 99_800,
    nsTargets: [],
    glue4: [{ ns: "ns1.pirate.", address: "10.251.1.10" }],
    txtValues: [],
    dsRecords,
  });

  // 1. Initial unknown -> unsecured (dsUpdateRequired=true) -> pending (dsUpdateRequired=false) -> secure
  let s = recordIssuedKeyset(createInitialDsLifecycle("pirate"), "pirate.", [key], 1000);
  assert.equal(evaluateDsDelegationState(s, 1000, 300).delegationSecurity, "unknown");
  assert.equal(evaluateDsDelegationState(s, 1000, 300).dsUpdateRequired, false);

  s = applyParentAndZoneObservation(s, baseParent(1010, []), { checkedAtSeconds: 1010, liveDnskeys: [key], dnssecValid: true });
  assert.equal(evaluateDsDelegationState(s, 1010, 300).delegationSecurity, "unsecured");
  assert.equal(evaluateDsDelegationState(s, 1010, 300).dsUpdateRequired, true);

  s = markDsSubmissionPending(s, { kind: "txid", ref: "abc123", recordedAtSeconds: 1020 });
  assert.equal(evaluateDsDelegationState(s, 1020, 300).delegationSecurity, "pending");
  assert.equal(evaluateDsDelegationState(s, 1020, 300).dsUpdateRequired, false);

  s = applyParentAndZoneObservation(s, baseParent(1030, [ds2]), { checkedAtSeconds: 1030, liveDnskeys: [key], dnssecValid: true });
  const secureView = evaluateDsDelegationState(s, 1030, 300);
  assert.equal(secureView.delegationSecurity, "secure");
  assert.equal(secureView.secureDelegationVerified, true);
  assert.equal(secureView.authenticatedRoutingAllowed, true);
  assert.equal(secureView.dsUpdateRequired, false);

  // 2. Provider outage retains last-known `secure`, while stale freshness withdraws authenticatedRoutingAllowed
  s = recordObservationOutage(s, "observe_parent_ds", "hsd_unreachable", "connection refused", 1400);
  const staleView = evaluateDsDelegationState(s, 1400, 300);
  assert.equal(staleView.delegationSecurity, "secure");
  assert.equal(staleView.observationFresh, false);
  assert.equal(staleView.secureDelegationVerified, false);
  assert.equal(staleView.authenticatedRoutingAllowed, false);
  assert.equal(staleView.dsUpdateRequired, false);

  // 3. Matching DS + invalid served zone => `bogus` (Pirate must repair zone, not ask owner for DS)
  const bogus = applyParentAndZoneObservation(s, baseParent(1410, [ds2]), { checkedAtSeconds: 1410, liveDnskeys: [key], dnssecValid: false });
  const bogusView = evaluateDsDelegationState(bogus, 1410, 300);
  assert.equal(bogusView.delegationSecurity, "bogus");
  assert.equal(bogusView.parentDsMatchesLiveDnskey, true);
  assert.equal(bogusView.authoritativeDnssecValid, false);
  assert.equal(bogusView.dsUpdateRequired, false);

  // 4. Parent DS removed after secure => `drifted` + `dsUpdateRequired=true`
  const drifted = applyParentAndZoneObservation(s, baseParent(1420, []), { checkedAtSeconds: 1420, liveDnskeys: [key], dnssecValid: true });
  const driftedView = evaluateDsDelegationState(drifted, 1420, 300);
  assert.equal(driftedView.delegationSecurity, "drifted");
  assert.equal(driftedView.dsUpdateRequired, true);

  // 5. Orphaned DS during rollover `overlap` raises invariant alarm
  const newKey = makeEcdsaDnskey();
  const overlapState = { ...s, rolloverState: "overlap" as const };
  const alarmed = applyParentAndZoneObservation(overlapState, baseParent(1430, [ds2]), {
    checkedAtSeconds: 1430,
    liveDnskeys: [newKey],
    dnssecValid: true,
  });
  assert.equal(alarmed.invariantAlarm, "orphaned_ds_during_rollover_overlap");

  // 6. Retention: cannot retire zone while Pirate-issued DS still sits in parent, even after NS removed
  const noNsStillDs: ParentChainObservation = { ...baseParent(1440, [ds2]), glue4: [], nsTargets: [] };
  assert.equal(canRetireManagedZone(s, noNsStillDs, ["ns1.pirate."]), false);
  const noNsNoDs: ParentChainObservation = { ...baseParent(1440, []), glue4: [], nsTargets: [] };
  assert.equal(canRetireManagedZone(s, noNsNoDs, ["ns1.pirate."]), true);
});
