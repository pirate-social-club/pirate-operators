// Integration and behavioral tests for the SharedNameRegistryV5 pin and runtime:
//  1. SharedNameRegistryV5 pin sync to pirate-registry a31c369,
//     including 5-arg setNamespaceOperator(..., retireOperatorPolicy) and two-step operator handover.
//  2. GET /api/pirate-names/suggest (format, reserved/premium/taken/active-slot skipping, bounded 503)
//     and runnable HTTP claim-service server entrypoint with SQLite D1 schema bootstrap, HMAC auth,
//     config validation, /healthz, and graceful shutdown.
//  3. Runnable signed-zone sync runner (one-shot and interval modes) preserving pre-existing signed
//     pirate. DNSSEC keys/DS digests, apex NS/glue, app.pirate., unmanaged hosts, and delegated subzones.
//  4. Committed-tree depth / confirmation-horizon lag checks in hns-ds-lifecycle.ts.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256, stringToHex, type Address, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  applyParentAndZoneObservation,
  computeDnskeyTag,
  computeDsFromDnskey,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  formatDsString,
  recordIssuedKeyset,
  type AuthoritativeZoneHealth,
  type DnskeyRecord,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  publishSignedZone,
  type PowerDnsCryptokey,
  type StaticZonePolicy,
} from "../packages/community-names/pirate-zone-publisher.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  dnsKey,
  encodeA,
  encodeRRset,
  encodeTXT,
  isCanonicalSharedLabel,
  RRTYPE,
} from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi, sharedRegistryV4Build, v4RegistryArtifact } from "../packages/community-names/v4-source.ts";
import {
  parseClaimServerConfig,
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
  type ClaimAuthConfig,
  type PirateClaimServerConfig,
} from "../services/pirate-name-claim-server.ts";
import {
  PirateNameClaimService,
  type PirateClaimSuggestionView,
  type PirateClaimView,
} from "../services/pirate-name-claim-service.ts";
import {
  parseZoneSyncConfig,
  SignedZoneSyncRunner,
  type ZoneSyncConfig,
  type ZoneSyncCycleResult,
} from "../services/pirate-zone-sync-runner.ts";
import { PINNED_V4_FINGERPRINTS, startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function makeEcdsaKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), privateKey };
}

async function startPreseededPowerDnsApi(apiKey: string) {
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
  let createCalls = 0;
  let patchCalls = 0;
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
      createCalls++;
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
      patchCalls++;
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
    stats: () => ({ createCalls, patchCalls, rectifyCalls }),
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("Synced V5 a31c369 pin supports 5-arg setNamespaceOperator(..., retireOperatorPolicy) and two-step handover", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  try {
    assert.equal(v4RegistryArtifact.provenance.commit, PINNED_V4_FINGERPRINTS.commit);
    assert.equal(v4RegistryArtifact.provenance.mergeCommit, PINNED_V4_FINGERPRINTS.mergeCommit);
    assert.equal(v4RegistryArtifact.provenance.tree, PINNED_V4_FINGERPRINTS.tree);
    assert.equal(sharedRegistryV4Build.abiSha256, PINNED_V4_FINGERPRINTS.abiSha256);

    const club = await stack.admitTld({
      tld: "pirateclub",
      authTag: "club-handover-epoch-1",
      scopeTag: "club-handover-scope-1",
      operatorIndex: 7,
      payeeAddress: stack.accounts.payeeB.address,
      maxPirateFeeBps: 1000,
      premiumLabels: [{ label: "flagship", price: 42_000_000n }],
    });

    // Two-step operator handover initiated by current operator (operatorB -> memberB).
    await stack.writeReg(7, "proposeNamespaceOperator", [club.namespaceId, stack.accounts.memberB.address]);
    const pendingBefore = await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "pendingNamespaceOperator",
      args: [club.namespaceId],
    });
    assert.equal(pendingBefore, stack.accounts.memberB.address);

    await stack.writeReg(6, "acceptNamespaceOperator", [club.namespaceId]);
    const pendingAfter = await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "pendingNamespaceOperator",
      args: [club.namespaceId],
    });
    assert.equal(pendingAfter, "0x0000000000000000000000000000000000000000");

    // 5-arg admin setNamespaceOperator with retireOperatorPolicy=false refuses nonzero reset renewal price!
    await assert.rejects(
      () =>
        stack.setNamespaceOperator({
          namespaceId: club.namespaceId,
          newOperator: stack.accounts.operatorB.address,
          newPayee: stack.accounts.treasury.address,
          newAnnualRenewalPrice: 200_000n,
          retireOperatorPolicy: false,
        }),
    );

    // 5-arg admin setNamespaceOperator with retireOperatorPolicy=false and 0 reset preserves existing premium price book!
    await stack.setNamespaceOperator({
      namespaceId: club.namespaceId,
      newOperator: stack.accounts.operatorB.address,
      newPayee: stack.accounts.treasury.address,
      newAnnualRenewalPrice: 0n,
      retireOperatorPolicy: false,
    });
    const premiumPreserved = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [club.namespaceId, "flagship"],
    })) as readonly [boolean, bigint, bigint];
    assert.equal(premiumPreserved[0], true, "retireOperatorPolicy=false must preserve premium price override");
    assert.equal(premiumPreserved[1], 42_000_000n);
    assert.equal(premiumPreserved[2], 100_000n);

    // 5-arg admin setNamespaceOperator with retireOperatorPolicy=true retires the old operator price book!
    await stack.setNamespaceOperator({
      namespaceId: club.namespaceId,
      newOperator: stack.accounts.memberA.address,
      newPayee: stack.accounts.payeeB.address,
      newAnnualRenewalPrice: 250_000n,
      retireOperatorPolicy: true,
    });
    const premiumRetired = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [club.namespaceId, "flagship"],
    })) as readonly [boolean, bigint, bigint];
    assert.equal(premiumRetired[0], false, "retireOperatorPolicy=true must retire old operator premium overrides");
    assert.equal(premiumRetired[1], 0n);
    assert.equal(premiumRetired[2], 0n);
  } finally {
    await stack.dispose();
  }
});

test("Claim HTTP server enforces Ed25519 per-community auth, authenticated /suggest, atomic one-claim-per-subject/recipient, SQLite durability, and graceful shutdown", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-claim-server-test-");
  const sqlitePath = join(tmpDir, "claims-v4.sqlite");
  const issuerA = generateKeyPairSync("ed25519");
  const issuerAPubPem = issuerA.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerAPrivPem = issuerA.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const issuerB = generateKeyPairSync("ed25519");
  const issuerBPubPem = issuerB.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerBPrivPem = issuerB.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const rogueIssuer = generateKeyPairSync("ed25519");
  const roguePrivPem = rogueIssuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const nonEdKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const nonEdPubPem = nonEdKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const audience = "pirate-name-claim-service:pirate";
  const otherCommunityId = keccak256(stringToHex("other-community-scope"));
  const testMnemonic = "test test test test test test test test test test test junk";
  const addrC = mnemonicToAccount(testMnemonic, { addressIndex: 11 }).address;
  const addrD = mnemonicToAccount(testMnemonic, { addressIndex: 12 }).address;
  const addrE = mnemonicToAccount(testMnemonic, { addressIndex: 13 }).address;
  const addrF = mnemonicToAccount(testMnemonic, { addressIndex: 14 }).address;
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-server-epoch-1",
      scopeTag: "pirate-server-scope-1",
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

    const authConfig: ClaimAuthConfig = {
      audience,
      maxTokenLifetimeSeconds: 300,
      clockSkewSeconds: 30,
      issuers: [
        {
          issuer: "community-alpha",
          communityId: pirate.scopeAuth.communityId,
          publicKeyPem: issuerAPubPem,
          keyId: "k1",
        },
        {
          issuer: "community-beta",
          communityId: otherCommunityId,
          publicKeyPem: issuerBPubPem,
          keyId: "k1",
        },
      ],
    };

    const baseConfig: PirateClaimServerConfig = {
      host: "127.0.0.1",
      port: 0,
      tld: "pirate",
      sqlitePath,
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      maxSourceAgeSeconds: 300,
      authorization: pirate.scopeAuth,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("server-test-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      auth: authConfig,
      suggestMaxAttempts: 6,
    };

    // Config validation rejects mismatched source hash, bad auth config, non-Ed25519 key, invalid port, and invalid gas bounds.
    assert.throws(
      () => parseClaimServerConfig({ ...baseConfig, expectedSourceSha256: "f".repeat(64) }),
      /expectedSourceSha256/,
    );
    assert.throws(
      () => parseClaimServerConfig({ ...baseConfig, auth: { ...authConfig, maxTokenLifetimeSeconds: 3600 } }),
      /maxTokenLifetimeSeconds/,
    );
    assert.throws(
      () => parseClaimServerConfig({ ...baseConfig, auth: { ...authConfig, issuers: [] } }),
      /issuers/,
    );
    assert.throws(
      () =>
        parseClaimServerConfig({
          ...baseConfig,
          auth: { ...authConfig, issuers: [{ ...authConfig.issuers[0]!, publicKeyPem: "not-a-pem" }] },
        }),
      /publicKeyPem/,
    );
    assert.throws(
      () =>
        parseClaimServerConfig({
          ...baseConfig,
          auth: { ...authConfig, issuers: [{ ...authConfig.issuers[0]!, publicKeyPem: nonEdPubPem }] },
        }),
      /Ed25519 public key/,
    );
    assert.throws(
      () => parseClaimServerConfig({ ...baseConfig, port: 70_000 }),
      /port/,
    );
    assert.throws(
      () => parseClaimServerConfig({ ...baseConfig, gas: { ...baseConfig.gas, maxPriorityFeePerGas: 3_000_000_000n } }),
      /maxPriorityFeePerGas/,
    );

    const mintToken = (opts: {
      subjectId: string;
      recipient: Address;
      issuer?: string;
      aud?: string;
      communityId?: Hex;
      lifetimeSec?: number;
      iatOffsetSec?: number;
      keyPem?: string;
      keyId?: string;
    }) => {
      const now = Math.floor(Date.now() / 1000);
      const iat = now + (opts.iatOffsetSec ?? 0);
      const exp = iat + (opts.lifetimeSec ?? 120);
      return signEd25519ClaimAuthToken(
        opts.keyPem ?? issuerAPrivPem,
        {
          iss: opts.issuer ?? "community-alpha",
          aud: opts.aud ?? audience,
          communityId: opts.communityId ?? pirate.scopeAuth.communityId,
          subjectId: opts.subjectId,
          recipient: opts.recipient,
          iat,
          exp,
        },
        opts.keyId ?? "k1",
      );
    };

    const server1 = await startPirateNameClaimServer({
      config: baseConfig,
      proofs,
      sourceOptions: stack.sourceOptions,
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    try {
      // 1. /healthz reports V4 provenance and rejects non-GET methods.
      const healthRes = await fetch(`${server1.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.sourceCommit, PINNED_V4_FINGERPRINTS.commit);
      assert.equal(health.abiSha256, PINNED_V4_FINGERPRINTS.abiSha256);
      assert.equal((await fetch(`${server1.url}/healthz`, { method: "POST" })).status, 405);

      const tokenA = await mintToken({ subjectId: "member-a", recipient: stack.accounts.memberA.address });

      // 2. GET /api/pirate-names/suggest requires valid Ed25519 bearer auth (prevents anonymous RPC amplification).
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`)).status, 401);
      // Reject wrong audience, cross-community issuer, over-lifetime (>300s), expired, and rogue-key tokens!
      const wrongAud = await mintToken({ subjectId: "member-a", recipient: stack.accounts.memberA.address, aud: "wrong-aud" });
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${wrongAud}` } })).status, 401);
      const crossCommunity = await mintToken({
        subjectId: "member-a",
        recipient: stack.accounts.memberA.address,
        issuer: "community-beta",
        communityId: pirate.scopeAuth.communityId,
        keyPem: issuerBPrivPem,
      });
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${crossCommunity}` } })).status, 401);
      const overLifetime = await mintToken({ subjectId: "member-a", recipient: stack.accounts.memberA.address, lifetimeSec: 600 });
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${overLifetime}` } })).status, 401);
      const expiredTok = await mintToken({ subjectId: "member-a", recipient: stack.accounts.memberA.address, iatOffsetSec: -200, lifetimeSec: 60 });
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${expiredTok}` } })).status, 401);
      const rogueTok = await mintToken({ subjectId: "member-a", recipient: stack.accounts.memberA.address, keyPem: roguePrivPem });
      assert.equal((await fetch(`${server1.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${rogueTok}` } })).status, 401);

      // Valid Ed25519 token gets a canonical 8-63 char available suggestion.
      const suggestRes = await fetch(`${server1.url}/api/pirate-names/suggest`, {
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(suggestRes.status, 200);
      const suggestion = (await suggestRes.json()) as PirateClaimSuggestionView;
      assert.equal(suggestion.schema, "pirate.v4-name-suggestion/1");
      assert.equal(suggestion.tld, "pirate");
      assert.ok(isCanonicalSharedLabel(suggestion.label, 8), `expected canonical 8+ label, got ${suggestion.label}`);
      assert.equal(suggestion.name, `${suggestion.label}.pirate`);
      assert.equal(suggestion.quote.eligible, true);
      assert.equal(suggestion.quote.initialPriceAtomic, "0");

      // Non-GET on /suggest is refused.
      assert.equal(
        (await fetch(`${server1.url}/api/pirate-names/suggest`, { method: "POST", headers: { authorization: `Bearer ${tokenA}` } })).status,
        405,
      );

      // 3. Unauthenticated POST /claims -> 401; valid token claims handle in SQLite and consumes on-chain.
      const unauthClaim = await fetch(`${server1.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "unauth-req-00000001", label: suggestion.label }),
      });
      assert.equal(unauthClaim.status, 401);

      const claimRes = await fetch(`${server1.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "server-claim-000001", label: suggestion.label }),
      });
      assert.equal(claimRes.status, 200);
      const claimed = (await claimRes.json()) as PirateClaimView;
      assert.equal(claimed.state, "consumed");
      assert.equal(claimed.label, suggestion.label);
      assert.ok(claimed.receipt);

      // 4. One handle per person (Blocker 2):
      //    (a) Same subjectId with a new idempotencyKey and DIFFERENT recipient MUST fail 409 already_claimed!
      const tokenASecondAddr = await mintToken({ subjectId: "member-a", recipient: addrC });
      const secondForSameSubject = await fetch(`${server1.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenASecondAddr}` },
        body: JSON.stringify({ idempotencyKey: "server-claim-second-1", label: "secondhandle1" }),
      });
      assert.equal(secondForSameSubject.status, 409);
      assert.equal(((await secondForSameSubject.json()) as Record<string, unknown>).error, "already_claimed");

      //    (b) Different subjectId with the SAME recipient MUST ALSO fail 409 already_claimed!
      const tokenOtherSubjSameRecip = await mintToken({ subjectId: "member-impostor", recipient: stack.accounts.memberA.address });
      const secondForSameRecip = await fetch(`${server1.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenOtherSubjSameRecip}` },
        body: JSON.stringify({ idempotencyKey: "server-claim-second-2", label: "secondhandle2" }),
      });
      assert.equal(secondForSameRecip.status, 409);
      assert.equal(((await secondForSameRecip.json()) as Record<string, unknown>).error, "already_claimed");

      //    (c) Concurrent race: two simultaneous POSTs with DIFFERENT idempotencyKeys and labels for the SAME subject
      //        must atomically admit strictly ONE claim and reject the loser with 409 already_claimed (zero leaked slot/budget)!
      const tokenRaceSubj = await mintToken({ subjectId: "member-race-subj", recipient: addrC });
      const [raceS1, raceS2] = await Promise.all([
        fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRaceSubj}` },
          body: JSON.stringify({ idempotencyKey: "race-subj-key-0001", label: "racesubj01" }),
        }),
        fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRaceSubj}` },
          body: JSON.stringify({ idempotencyKey: "race-subj-key-0002", label: "racesubj02" }),
        }),
      ]);
      const raceSubjStatuses = [raceS1.status, raceS2.status].sort((a, b) => a - b);
      assert.deepEqual(raceSubjStatuses, [200, 409], "exactly one concurrent claim per subject may succeed");

      //    (d) Concurrent race: two simultaneous POSTs with DIFFERENT subjects for the SAME recipient
      //        must atomically admit strictly ONE claim and reject the loser with 409 already_claimed!
      const tokenRaceRecip1 = await mintToken({ subjectId: "member-race-r1", recipient: addrD });
      const tokenRaceRecip2 = await mintToken({ subjectId: "member-race-r2", recipient: addrD });
      const [raceR1, raceR2] = await Promise.all([
        fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRaceRecip1}` },
          body: JSON.stringify({ idempotencyKey: "race-recip-key-0001", label: "racerecip01" }),
        }),
        fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRaceRecip2}` },
          body: JSON.stringify({ idempotencyKey: "race-recip-key-0002", label: "racerecip02" }),
        }),
      ]);
      const raceRecipStatuses = [raceR1.status, raceR2.status].sort((a, b) => a - b);
      assert.deepEqual(raceRecipStatuses, [200, 409], "exactly one concurrent claim per recipient may succeed");

      // 5. Graceful shutdown closes HTTP server and SQLite cleanly.
      await server1.close();
      await assert.rejects(() => fetch(`${server1.url}/healthz`), "closed server must refuse new connections");

      // 6. Reopen server on SAME SQLite file (idempotent schema bootstrap) with controlled candidate sequence:
      //    Must skip invalid, reserved (`partner01`), premium (`flagship`), and already-claimed `suggestion.label`,
      //    then pick `quiet-harbor-4821`!
      const candidates = ["short77", "partner01", "flagship", suggestion.label, "quiet-harbor-4821"];
      let failNextGrant = false;
      const server2 = await startPirateNameClaimServer({
        config: baseConfig,
        proofs,
        sourceOptions: stack.sourceOptions,
        signGrant: async (typedData) => {
          if (failNextGrant) {
            failNextGrant = false;
            throw new Error("simulated transient grant outage");
          }
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => { await stack.settle(); },
        suggestGenerateCandidate: (attempt) => candidates[attempt] ?? "quiet-harbor-9999",
      });
      try {
        // Idempotent replay across restart hits persisted SQLite custody row without new tx.
        const replayRes = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ idempotencyKey: "server-claim-000001", label: suggestion.label }),
        });
        assert.equal(replayRes.status, 200);
        const replayed = (await replayRes.json()) as PirateClaimView;
        assert.equal(replayed.requestId, claimed.requestId);
        assert.equal(replayed.transactionHash, claimed.transactionHash);

        const filteredSuggestRes = await fetch(`${server2.url}/api/pirate-names/suggest`, {
          headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(filteredSuggestRes.status, 200);
        const filtered = (await filteredSuggestRes.json()) as PirateClaimSuggestionView;
        assert.equal(filtered.label, "quiet-harbor-4821");
        assert.equal(filtered.quote.eligible, true);

        // Expired-unconsumed recovery: if an account's first attempt fails and expires past deadline,
        // the SAME subject + recipient can reclaim once, and then is permanently capped at one settled handle!
        failNextGrant = true;
        const tokenRecover = await mintToken({ subjectId: "member-recover", recipient: addrE });
        const failedFirst = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRecover}` },
          body: JSON.stringify({ idempotencyKey: "recover-first-00001", label: "recoverone1" }),
        });
        assert.equal(failedFirst.status, 503);
        // While pending within deadline, a different idempotencyKey for the same subject is blocked (409 already_claimed).
        const blockedWhilePending = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRecover}` },
          body: JSON.stringify({ idempotencyKey: "recover-second-0001", label: "recovertwo2" }),
        });
        assert.equal(blockedWhilePending.status, 409);
        assert.equal(((await blockedWhilePending.json()) as Record<string, unknown>).error, "already_claimed");

        // Advance chain past 900s deadline -> confirmed expired-unconsumed -> same subject & recipient can now claim!
        await stack.testClient.increaseTime({ seconds: 1000 });
        await stack.settle();
        const recovered = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRecover}` },
          body: JSON.stringify({ idempotencyKey: "recover-second-0001", label: "recovertwo2" }),
        });
        assert.equal(recovered.status, 200);
        assert.equal(((await recovered.json()) as PirateClaimView).state, "consumed");

        // Once settled, a third attempt by that subject fails 409 already_claimed.
        const tokenRecoverOtherAddr = await mintToken({ subjectId: "member-recover", recipient: addrF });
        const blockedAfterSettle = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenRecoverOtherAddr}` },
          body: JSON.stringify({ idempotencyKey: "recover-third-00001", label: "recoverthree" }),
        });
        assert.equal(blockedAfterSettle.status, 409);
        assert.equal(((await blockedAfterSettle.json()) as Record<string, unknown>).error, "already_claimed");

        // Verify atomic SQLite custody counts across all claims, concurrent races, and expired-unconsumed recovery:
        //  - 4 settled handles (member-a, race-subj winner, race-recip winner, member-recover recovered) + 1 expired attempt (recoverone1) = 5 total claim rows
        //  - 4 subject claim slots, 4 recipient claim slots, 2 append-only account release provenance rows (subject + recipient for recoverone1)
        const claimCount = await server2.service.config.db.prepare("SELECT count(*) AS n FROM pirate_v4_claims").first<{ n: number }>();
        const subjectCount = await server2.service.config.db.prepare("SELECT count(*) AS n FROM pirate_v4_subject_claims").first<{ n: number }>();
        const recipientCount = await server2.service.config.db.prepare("SELECT count(*) AS n FROM pirate_v4_recipient_claims").first<{ n: number }>();
        const acctReleaseCount = await server2.service.config.db
          .prepare("SELECT count(*) AS n FROM pirate_v4_account_claim_releases WHERE reason='expired_unconsumed'")
          .first<{ n: number }>();
        const budgetRow = await server2.service.config.db
          .prepare("SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
          .bind(baseConfig.gas.budgetBucket)
          .first<{ reserved_wei: string; revision: number }>();
        assert.equal(claimCount?.n, 5, "losing concurrent claims must roll back completely from pirate_v4_claims");
        assert.equal(subjectCount?.n, 4, "exactly one subject allowance row per distinct subject");
        assert.equal(recipientCount?.n, 4, "exactly one recipient allowance row per distinct recipient");
        assert.equal(acctReleaseCount?.n, 2, "expired-unconsumed recovery records both subject and recipient release provenance");
        assert.deepEqual(budgetRow, { reserved_wei: "5000000000000000", revision: 5 }, "rolled-back concurrent losers must leak zero gas budget");
        await assert.rejects(
          () => server2.service.config.db.prepare("DELETE FROM pirate_v4_account_claim_releases").run(),
          /v4_account_claim_release_immutable/,
        );
      } finally {
        await server2.close();
      }

      // 7. Bounded retry exhaustion when all candidates are taken/reserved/premium -> explicit 503!
      const server3 = await startPirateNameClaimServer({
        config: { ...baseConfig, suggestMaxAttempts: 3 },
        proofs,
        sourceOptions: stack.sourceOptions,
        signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        suggestGenerateCandidate: (attempt) => ["partner01", "flagship", suggestion.label][attempt] ?? "partner01",
      });
      try {
        const exhaustedRes = await fetch(`${server3.url}/api/pirate-names/suggest`, {
          headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(exhaustedRes.status, 503);
        const exhaustedBody = (await exhaustedRes.json()) as Record<string, unknown>;
        assert.equal(exhaustedBody.error, "suggestion_unavailable");
      } finally {
        await server3.close();
      }
    } finally {
      await server1.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

test("SignedZoneSyncRunner preserves pre-existing live signed pirate. zone DNSSEC keys, apex NS/glue, app.pirate., unmanaged hosts, and delegated subzones across one-shot and interval syncs", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdnsServer = await startPreseededPowerDnsApi("live-zone-key");
  const tmpDir = makeTempDir("pirate-zone-runner-test-");
  const stateFilePath = join(tmpDir, "ds-lifecycle-state.json");
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-live-reuse-epoch-1",
      scopeTag: "pirate-live-reuse-scope-1",
      reservedLabels: ["partner01", "downloads"],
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
        budgetBucket: keccak256(stringToHex("zone-runner-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const c1 = await svc.claimFreeName({ subjectId: "m1", recipient: stack.accounts.memberA.address }, { idempotencyKey: "runner-claim-000001", label: "member001" });
    const c2 = await svc.claimFreeName({ subjectId: "m2", recipient: stack.accounts.memberB.address }, { idempotencyKey: "runner-claim-000002", label: "member002" });
    const t1 = BigInt(c1.receipt!.tokenId);
    const t2 = BigInt(c2.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [t1, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.11")] })]);
    await stack.writeReg(5, "setRecord", [t1, dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 300, rdatas: [encodeTXT(["v=pirate-v4;m=1"])] })]);
    await stack.writeReg(6, "setRecord", [t2, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.22")] })]);
    await stack.settle();

    // Verify requireExistingZone=true refuses to auto-create a missing zone on 404.
    const pdnsClient = new PowerDnsClient({ apiBaseUrl: pdnsServer.baseUrl, apiKey: "live-zone-key" });
    const minimalPolicy: StaticZonePolicy = {
      zone: "pirate.",
      nameservers: ["ns1.pirate.", "ns2.pirate."],
      glue: [
        { name: "ns1.pirate.", type: "A", address: "198.51.100.161", ttl: 3600 },
        { name: "ns2.pirate.", type: "A", address: "198.51.100.159", ttl: 3600 },
      ],
      extraStaticRrsets: [
        { name: "app.pirate.", type: "A", ttl: 300, records: ["198.51.100.161"] },
        { name: "app.pirate.", type: "TXT", ttl: 300, records: ['"live-app=true"'] },
      ],
      delegations: [
        {
          name: "partner.pirate.",
          nameservers: ["ns1.partner.pirate."],
          glue: [{ name: "ns1.partner.pirate.", type: "A", address: "198.51.100.170" }],
          ds: [{ keyTag: 42424, algorithm: 13, digestType: 2, digest: "aa".repeat(32) }],
          ttl: 300,
        },
      ],
      reservedLabels: ["partner01", "downloads"],
    };
    await assert.rejects(
      () => publishSignedZone(pdnsClient, minimalPolicy, [], { deletionPolicy: "managed-only", requireExistingZone: true }),
      /existing_zone_required/,
    );
    assert.equal(pdnsServer.stats().createCalls, 0);

    // Pre-seed a realistic live DNSSEC-signed `pirate.` zone (ns1=.161, ns2=.159, app.pirate.,
    // unmanaged downloads.pirate., listed partner.pirate., AND unlisted community.pirate.).
    const existingKey = makeEcdsaKeyPair();
    const existingDs2 = computeDsFromDnskey("pirate.", existingKey.dnskey, 2);
    const existingDs4 = computeDsFromDnskey("pirate.", existingKey.dnskey, 4);
    const communityDs = { keyTag: 51515, algorithm: 13, digestType: 2, digest: "bb".repeat(32) };
    pdnsServer.zones.set("pirate.", {
      name: "pirate.",
      serial: 2026120801,
      dnssec: true,
      cryptokeys: [
        {
          id: 7,
          keytype: "csk",
          active: true,
          published: true,
          flags: 257,
          algorithm: "ECDSAP256SHA256",
          bits: 256,
          dnskey: `${existingKey.dnskey.flags} ${existingKey.dnskey.protocol} ${existingKey.dnskey.algorithm} ${existingKey.dnskey.publicKeyBase64}`,
          ds: [formatDsString(existingDs2), formatDsString(existingDs4)],
        },
      ],
      rrsets: [
        { name: "pirate.", type: "SOA", ttl: 3600, records: [{ content: "ns1.pirate. hostmaster.pirate. 2026120801 10800 3600 604800 3600", disabled: false }] },
        { name: "pirate.", type: "NS", ttl: 3600, records: [{ content: "ns1.pirate.", disabled: false }, { content: "ns2.pirate.", disabled: false }] },
        { name: "pirate.", type: "TXT", ttl: 300, records: [{ content: '"v=existing-apex-txt"', disabled: false }] },
        { name: "ns1.pirate.", type: "A", ttl: 3600, records: [{ content: "198.51.100.161", disabled: false }] },
        { name: "ns2.pirate.", type: "A", ttl: 3600, records: [{ content: "198.51.100.159", disabled: false }] },
        { name: "app.pirate.", type: "A", ttl: 300, records: [{ content: "198.51.100.161", disabled: false }] },
        { name: "app.pirate.", type: "TXT", ttl: 300, records: [{ content: '"live-app=true"', disabled: false }] },
        { name: "downloads.pirate.", type: "A", ttl: 600, records: [{ content: "198.51.100.161", disabled: false }] },
        { name: "partner.pirate.", type: "NS", ttl: 300, records: [{ content: "ns1.partner.pirate.", disabled: false }] },
        { name: "partner.pirate.", type: "DS", ttl: 300, records: [{ content: `42424 13 2 ${"aa".repeat(32)}`, disabled: false }] },
        { name: "ns1.partner.pirate.", type: "A", ttl: 300, records: [{ content: "198.51.100.170", disabled: false }] },
        { name: "community.pirate.", type: "NS", ttl: 300, records: [{ content: "ns1.community.pirate.", disabled: false }] },
        { name: "community.pirate.", type: "DS", ttl: 300, records: [{ content: formatDsString(communityDs), disabled: false }] },
        { name: "ns1.community.pirate.", type: "A", ttl: 300, records: [{ content: "198.51.100.171", disabled: false }] },
      ],
    });

    const syncConfig: ZoneSyncConfig = parseZoneSyncConfig({
      mode: "once",
      intervalSeconds: 30,
      tld: "pirate",
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      maxSourceAgeSeconds: 300,
      enumerateFromChain: true,
      pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "live-zone-key" },
      zonePolicy: minimalPolicy,
      publishOptions: { deletionPolicy: "managed-only", requireExistingZone: true },
      dsLifecycle: {
        network: "regtest",
        maxObservationAgeSeconds: 300,
        minCommittedTreeDepth: 0,
        stateFilePath,
      },
    });

    let chainHeight = 200;
    const baseNow = 1_765_100_000;
    let clockSec = baseNow;
    let failNextObservation = false;

    const runner = new SignedZoneSyncRunner({
      config: syncConfig,
      proofs,
      sourceOptions: stack.sourceOptions,
      nowSeconds: () => clockSec,
      observeParent: async (tld, nowSec): Promise<ParentChainObservation> => {
        if (failNextObservation) throw new Error("transient hsd rpc timeout");
        return {
          provider: "hsd_json_rpc:fixture",
          network: "regtest",
          tld,
          chainHeight,
          bestBlockHash: "0".repeat(64),
          blockTimeSeconds: nowSec,
          observedAtSeconds: nowSec,
          verificationProgress: 1,
          synced: true,
          rootExists: true,
          nameState: "CLOSED",
          renewalPeriodEnd: 100_000,
          remainingBlocks: 100_000 - chainHeight,
          nsTargets: [],
          glue4: [
            { ns: "ns1.pirate.", address: "198.51.100.161" },
            { ns: "ns2.pirate.", address: "198.51.100.159" },
          ],
          txtValues: [],
          dsRecords: [existingDs2],
          unparsedRecordTypes: [],
          committedTreeHeight: Math.floor(chainHeight / 5) * 5,
          treeCommitIntervalBlocks: 5,
        };
      },
      probeZoneHealth: async (requiredPayloads, nowSec): Promise<AuthoritativeZoneHealth> => ({
        checkedAtSeconds: nowSec,
        probedZone: "pirate.",
        probedAddresses: ["198.51.100.161", "198.51.100.159"],
        liveDnskeys: [existingKey.dnskey],
        verifiedDnskeySigners: [existingKey.dnskey],
        verifiedDnskeySigningKeyTags: [existingKey.keyTag],
        verifiedSoaKeyTags: [existingKey.keyTag],
        verifiedPayloadChecks: requiredPayloads.map((p) => ({ name: p.name, type: p.type, valid: true, keyTag: existingKey.keyTag })),
        dnssecValid: true,
      }),
    });

    // 1. One-shot sync against pre-existing live signed zone!
    const cycle1 = await runner.runOnce();
    assert.equal(cycle1.publish.action, "patched");
    assert.equal(pdnsServer.stats().createCalls, 0, "must never recreate pre-existing signed zone");
    assert.deepEqual(cycle1.publish.activeKeyTags, [existingKey.keyTag]);
    assert.deepEqual(
      cycle1.publish.dsRecords.map(formatDsString).sort(),
      [formatDsString(existingDs2), formatDsString(existingDs4)].sort(),
    );
    assert.deepEqual(cycle1.publish.publishedClaimedLabels, ["member001", "member002"]);
    assert.deepEqual(cycle1.publish.preservedDelegations, ["partner.pirate."]);
    assert.deepEqual(cycle1.publish.preservedUnlistedDelegations, ["community.pirate."]);
    assert.ok(cycle1.publish.preservedUncoveredOwners.includes("downloads.pirate."));
    assert.ok(cycle1.publish.preservedUncoveredOwners.includes("pirate."));
    assert.equal(cycle1.evaluation?.delegationSecurity, "secure");
    assert.equal(cycle1.evaluation?.authenticatedRoutingAllowed, true);
    assert.ok(existsSync(stateFilePath), "lifecycle state file must be persisted atomically");
    assert.equal(JSON.parse(readFileSync(stateFilePath, "utf8")).delegationSecurity, "secure");

    const liveZone = pdnsServer.zones.get("pirate.")!;
    const hasRr = (name: string, type: string, content: string, ttl?: number) =>
      liveZone.rrsets.some(
        (r) =>
          r.name === name &&
          r.type === type &&
          (ttl === undefined || r.ttl === ttl) &&
          r.records.some((rec) => rec.content === content),
      );
    // All pre-existing records and delegations remain intact!
    assert.ok(hasRr("pirate.", "NS", "ns1.pirate.", 3600));
    assert.ok(hasRr("pirate.", "NS", "ns2.pirate.", 3600));
    assert.ok(hasRr("pirate.", "TXT", '"v=existing-apex-txt"', 300));
    assert.ok(hasRr("ns1.pirate.", "A", "198.51.100.161", 3600));
    assert.ok(hasRr("ns2.pirate.", "A", "198.51.100.159", 3600));
    assert.ok(hasRr("app.pirate.", "A", "198.51.100.161", 300));
    assert.ok(hasRr("app.pirate.", "TXT", '"live-app=true"', 300));
    assert.ok(hasRr("downloads.pirate.", "A", "198.51.100.161", 600));
    assert.ok(hasRr("partner.pirate.", "NS", "ns1.partner.pirate.", 300));
    assert.ok(hasRr("ns1.partner.pirate.", "A", "198.51.100.170", 300));
    assert.ok(hasRr("community.pirate.", "NS", "ns1.community.pirate.", 300));
    assert.ok(hasRr("community.pirate.", "DS", formatDsString(communityDs), 300));
    assert.ok(hasRr("ns1.community.pirate.", "A", "198.51.100.171", 300));
    // Claimed V4 records published alongside them!
    assert.ok(hasRr("member001.pirate.", "A", "198.51.100.11", 300));
    assert.ok(hasRr("member001.pirate.", "TXT", '"v=pirate-v4;m=1"', 300));
    assert.ok(hasRr("member002.pirate.", "A", "198.51.100.22", 300));

    // 2. Interval mode: transfer member001 after first interval tick, inject transient outage on second tick.
    const intervalResults: ZoneSyncCycleResult[] = [];
    const loop = runner.startInterval({
      intervalMs: 25,
      maxCycles: 2,
      onCycle: async (res) => {
        intervalResults.push(res);
        if (intervalResults.length === 1) {
          await stack.writeReg(5, "transferFrom", [stack.accounts.memberA.address, stack.accounts.holderC.address, t1]);
          await stack.settle();
          clockSec += 10;
          chainHeight += 1;
          failNextObservation = true;
        }
      },
    });
    await loop.done;
    assert.equal(loop.cycleCount(), 2);
    assert.equal(intervalResults.length, 2);
    assert.equal(intervalResults[0]!.publish.action, "unchanged");
    assert.equal(intervalResults[1]!.publish.action, "patched");
    assert.deepEqual(intervalResults[1]!.publish.publishedClaimedLabels, ["member002"]);
    assert.deepEqual(intervalResults[1]!.publish.activeKeyTags, [existingKey.keyTag]);
    assert.ok(intervalResults[1]!.observationError?.includes("transient hsd rpc timeout"));
    assert.equal(intervalResults[1]!.lifecycle.delegationSecurity, "secure", "transient outage must preserve prior delegationSecurity");
    assert.equal(liveZone.rrsets.some((r) => r.name === "member001.pirate."), false, "transferred seller records must be removed");
    assert.ok(hasRr("app.pirate.", "A", "198.51.100.161", 300), "app.pirate. must remain untouched after interval republish");
    assert.ok(hasRr("ns1.community.pirate.", "A", "198.51.100.171", 300), "unlisted subzone glue must remain untouched");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await pdnsServer.close();
    await stack.dispose();
  }
});

test("Committed-tree depth lag check withholds authenticated routing on mainnet until Handshake tree-commit horizon is satisfied", () => {
  const k1 = makeEcdsaKeyPair();
  const ds1 = computeDsFromDnskey("pirate.", k1.dnskey, 2);
  const now = 1_765_200_000;
  const goodPayloads = [{ name: "app.pirate.", type: "A", valid: true, keyTag: k1.keyTag }];

  const makeParent = (
    chainHeight: number,
    ts: number,
    dsRecords = [ds1],
    extra: Partial<ParentChainObservation> = {},
  ): ParentChainObservation => ({
    provider: "hsd_json_rpc:mainnet",
    network: "main",
    tld: "pirate",
    chainHeight,
    bestBlockHash: "a".repeat(64),
    blockTimeSeconds: ts - 60,
    observedAtSeconds: ts,
    verificationProgress: 0.99999,
    synced: true,
    rootExists: true,
    nameState: "CLOSED",
    renewalPeriodEnd: 500_000,
    remainingBlocks: 500_000 - chainHeight,
    nsTargets: [],
    glue4: [{ ns: "ns1.pirate.", address: "198.51.100.161" }],
    txtValues: [],
    dsRecords,
    unparsedRecordTypes: [],
    ...extra,
  });

  const makeHealth = (ts: number, dnssecValid = true): AuthoritativeZoneHealth => ({
    checkedAtSeconds: ts,
    probedZone: "pirate.",
    probedAddresses: ["198.51.100.161"],
    liveDnskeys: [k1.dnskey],
    verifiedDnskeySigners: dnssecValid ? [k1.dnskey] : [],
    verifiedDnskeySigningKeyTags: dnssecValid ? [k1.keyTag] : [],
    verifiedSoaKeyTags: dnssecValid ? [k1.keyTag] : [],
    verifiedPayloadChecks: goodPayloads,
    dnssecValid,
  });

  // 1. Mainnet default requires 36-block confirmation depth + committed tree boundary >= anchor height.
  let state = recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now);

  // First observation at height 1000 (tip RPC sees matching DS, committed tree is at floor(1000/36)*36 = 972 < 1000).
  state = applyParentAndZoneObservation(state, makeParent(1000, now), makeHealth(now));
  const v0 = evaluateDsDelegationState(state, now, 300);
  assert.equal(v0.delegationSecurity, "pending");
  assert.equal(v0.parentDsMatchesLiveDnskey, true);
  assert.equal(v0.committedTreeDepthSatisfied, false);
  assert.equal(v0.committedTreeBlocksRemaining, 36);
  assert.equal(v0.secureDelegationVerified, false);
  assert.equal(v0.authenticatedRoutingAllowed, false);
  assert.equal(v0.dsUpdateRequired, false);

  // At height 1035: tree committed at 1008 >= 1000, but confirmation depth is 35 < 36 -> STILL pending!
  state = applyParentAndZoneObservation(state, makeParent(1035, now + 60), makeHealth(now + 60));
  const v35 = evaluateDsDelegationState(state, now + 60, 300);
  assert.equal(v35.delegationSecurity, "pending");
  assert.equal(v35.committedTreeDepthSatisfied, false);
  assert.equal(v35.committedTreeBlocksRemaining, 1);
  assert.equal(v35.authenticatedRoutingAllowed, false);

  // At height 1036: depth 36 >= 36 AND committed tree 1008 >= 1000 -> SECURE & authenticated routing allowed!
  state = applyParentAndZoneObservation(state, makeParent(1036, now + 120), makeHealth(now + 120));
  const v36 = evaluateDsDelegationState(state, now + 120, 300);
  assert.equal(v36.delegationSecurity, "secure");
  assert.equal(v36.committedTreeDepthSatisfied, true);
  assert.equal(v36.committedTreeBlocksRemaining, 0);
  assert.equal(v36.secureDelegationVerified, true);
  assert.equal(v36.authenticatedRoutingAllowed, true);

  // 2. Tree-commit boundary is enforced even when minCommittedTreeDepth=1 (height 100 -> 101 has committed tree 72 < 100!).
  let boundaryState = recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now);
  boundaryState = applyParentAndZoneObservation(
    boundaryState,
    makeParent(100, now),
    makeHealth(now),
    { minCommittedTreeDepth: 1, treeCommitIntervalBlocks: 36 },
  );
  boundaryState = applyParentAndZoneObservation(
    boundaryState,
    makeParent(101, now + 10),
    makeHealth(now + 10),
    { minCommittedTreeDepth: 1, treeCommitIntervalBlocks: 36 },
  );
  const beforeBoundary = evaluateDsDelegationState(boundaryState, now + 10, 300);
  assert.equal(beforeBoundary.delegationSecurity, "pending", "must wait for Urkel tree commit boundary at block 108");
  assert.equal(beforeBoundary.committedTreeDepthSatisfied, false);
  assert.equal(beforeBoundary.committedTreeBlocksRemaining, 7);
  assert.equal(beforeBoundary.authenticatedRoutingAllowed, false);

  boundaryState = applyParentAndZoneObservation(
    boundaryState,
    makeParent(108, now + 20),
    makeHealth(now + 20),
    { minCommittedTreeDepth: 1, treeCommitIntervalBlocks: 36 },
  );
  const atBoundary = evaluateDsDelegationState(boundaryState, now + 20, 300);
  assert.equal(atBoundary.delegationSecurity, "secure");
  assert.equal(atBoundary.committedTreeDepthSatisfied, true);
  assert.equal(atBoundary.authenticatedRoutingAllowed, true);

  // 3. Explicit resourceUpdatedAtHeight qualifies established historical mainnet DS immediately once >= 36 blocks & committed.
  const established = applyParentAndZoneObservation(
    recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now),
    makeParent(1008, now, [ds1], { resourceUpdatedAtHeight: 900, committedTreeHeight: 1008 }),
    makeHealth(now),
  );
  assert.equal(evaluateDsDelegationState(established, now, 300).authenticatedRoutingAllowed, true);

  // Recent explicit resourceUpdatedAtHeight (1000 at tip 1008, depth 8 < 36) stays pending.
  const recentUpdate = applyParentAndZoneObservation(
    recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now),
    makeParent(1008, now, [ds1], { resourceUpdatedAtHeight: 1000, committedTreeHeight: 1008 }),
    makeHealth(now),
  );
  const recentView = evaluateDsDelegationState(recentUpdate, now, 300);
  assert.equal(recentView.delegationSecurity, "pending");
  assert.equal(recentView.committedTreeBlocksRemaining, 28);
  assert.equal(recentView.authenticatedRoutingAllowed, false);

  // 4. Broken DNSSEC chain within tree-lag window MUST still be `bogus` (never masked as `pending`).
  const bogusEarly = applyParentAndZoneObservation(
    recordIssuedKeyset(createInitialDsLifecycle("pirate", "main"), "pirate.", [k1.dnskey], now),
    makeParent(1000, now),
    makeHealth(now, false),
  );
  assert.equal(bogusEarly.delegationSecurity, "bogus");
  assert.equal(evaluateDsDelegationState(bogusEarly, now, 300).authenticatedRoutingAllowed, false);

  // 5. DS drift resets confirmation anchor; re-publishing DS later must wait through the horizon again.
  const drifted = applyParentAndZoneObservation(state, makeParent(1040, now + 180, []), makeHealth(now + 180));
  assert.equal(drifted.delegationSecurity, "drifted");
  assert.equal(drifted.matchingDsFirstObservedHeight, null);
  const reAdded = applyParentAndZoneObservation(drifted, makeParent(1041, now + 190, [ds1]), makeHealth(now + 190));
  assert.equal(reAdded.delegationSecurity, "pending");
  assert.equal(reAdded.matchingDsFirstObservedHeight, 1041);
  assert.equal(evaluateDsDelegationState(reAdded, now + 190, 300).authenticatedRoutingAllowed, false);

  // 6. Invalid policy or impossible committedTreeHeight > chainHeight fails closed as outage.
  const badPolicy = applyParentAndZoneObservation(state, makeParent(1040, now + 180), makeHealth(now + 180), {
    minCommittedTreeDepth: -1,
  });
  assert.equal(badPolicy.lastFailure?.code, "invalid_tree_depth_policy");
  const impossibleTree = applyParentAndZoneObservation(
    state,
    makeParent(1040, now + 180, [ds1], { committedTreeHeight: 1041 }),
    makeHealth(now + 180),
  );
  assert.equal(impossibleTree.lastFailure?.code, "invalid_observation_fields");
});

test("HsdRpcClient.observeParent sends strict 2-argument canonical JSON accepted by the read-only mainnet reader", async () => {
  const expectedKey = "reader-test-client-key-01";
  const expectedAuth = `Basic ${Buffer.from(`x:${expectedKey}`).toString("base64")}`;
  const bestHash = "0000000000000033de473cfe0f4474e4f2bf92578ca4a9f6f072ea3adf6837c5";
  const namePattern = /^[a-z0-9][a-z0-9-]{0,62}$/u;
  const hashPattern = /^[0-9a-f]{64}$/u;
  const recordedBodies: string[] = [];

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const parsed = JSON.parse(body) as { method?: unknown; params?: unknown };
    // Enforce the exact allowlist contract of the host read-only mainnet hsd reader (127.0.0.1:12039).
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).join(",") !== "method,params" ||
      !Array.isArray(parsed.params) ||
      JSON.stringify(parsed) !== body
    ) {
      res.writeHead(403).end();
      return;
    }
    const params = parsed.params;
    let allowed = false;
    switch (parsed.method) {
      case "getblockchaininfo":
        allowed = params.length === 0;
        break;
      case "getblockheader":
        allowed = params.length === 2 && typeof params[0] === "string" && hashPattern.test(params[0]) && params[1] === true;
        break;
      case "getnameinfo":
      case "getnameresource":
        allowed =
          params.length === 2 &&
          typeof params[0] === "string" &&
          namePattern.test(params[0]) &&
          typeof params[1] === "boolean";
        break;
      default:
        allowed = false;
    }
    if (!allowed) {
      res.writeHead(403).end();
      return;
    }
    recordedBodies.push(body);
    let result: unknown;
    if (parsed.method === "getblockchaininfo") {
      result = {
        chain: "main",
        blocks: 359206,
        bestblockhash: bestHash,
        verificationprogress: 1,
        initialblockdownload: false,
      };
    } else if (parsed.method === "getblockheader") {
      result = { hash: bestHash, height: 359206, time: 1796737182 };
    } else if (parsed.method === "getnameinfo") {
      result = { info: { state: "CLOSED", stats: { renewalPeriodEnd: 443416 } } };
    } else {
      result = {
        records: [
          { type: "GLUE4", ns: "ns1.pirate.", address: "81.15.150.162" },
          { type: "NS", ns: "ns1.pirate." },
        ],
      };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result, error: null, id: null }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const client = new HsdRpcClient({
      nodeUrl: `http://127.0.0.1:${addr.port}/`,
      apiKey: expectedKey,
      expectedNetwork: "main",
    });
    const observed = await client.observeParent("pirate.", 1796737200);
    assert.equal(observed.network, "main");
    assert.equal(observed.tld, "pirate");
    assert.equal(observed.chainHeight, 359206);
    assert.equal(observed.synced, true);
    assert.equal(observed.rootExists, true);
    assert.deepEqual(observed.glue4, [{ ns: "ns1.pirate.", address: "81.15.150.162" }]);
    assert.deepEqual(recordedBodies, [
      '{"method":"getblockchaininfo","params":[]}',
      `{"method":"getblockheader","params":["${bestHash}",true]}`,
      '{"method":"getnameinfo","params":["pirate",false]}',
      '{"method":"getnameresource","params":["pirate",false]}',
      '{"method":"getblockchaininfo","params":[]}',
    ]);
    // Confirm the strict stub rejects 1-argument calls with HTTP 403 (regression guard).
    await assert.rejects(() => client.node("getblockheader", [bestHash]), /HTTP 403/);
    await assert.rejects(() => client.node("getnameinfo", ["pirate"]), /HTTP 403/);
    await assert.rejects(() => client.node("getnameresource", ["pirate"]), /HTTP 403/);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("GET /api/pirate-names/quote requires an Ed25519 bearer token (401 unauthenticated, 200 authenticated)", async () => {
  const stack = await startLocalV4Stack();
  const dir = makeTempDir("hns-quote-auth-");
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "hns-quote-auth-epoch-1",
      scopeTag: "hns-quote-auth-scope-1",
    });
    const issuerKey = generateKeyPairSync("ed25519");
    const issuerPublicPem = issuerKey.publicKey.export({ format: "pem", type: "spki" }).toString();
    const issuerPrivatePem = issuerKey.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const authConfig: ClaimAuthConfig = {
      audience: "pirate-name-claim-service:pirate",
      maxTokenLifetimeSeconds: 300,
      issuers: [
        {
          issuer: "try.jazleeuw.club",
          communityId: pirate.scopeAuth.communityId,
          keyId: "quote-auth-k1",
          publicKeyPem: issuerPublicPem,
        },
      ],
    };
    const proofs: V4ScopeProofPort = {
      verifyNamespace: async () => ({
        namespaceAuthorizationHash: pirate.authHash,
        validUntil: (await stack.currentNow()) + 3600n,
        finish: async () => {},
      }),
      verifyScope: async () => ({
        evidenceHash: pirate.scopeAuth.evidenceHash,
        validUntil: (await stack.currentNow()) + 3600n,
        finish: async () => {},
      }),
    };
    const running = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "pirate",
        sqlitePath: join(dir, "claims.sqlite"),
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 300,
        authorization: pirate.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("quote-auth-budget")),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 4,
      },
      proofs,
      sourceOptions: stack.sourceOptions,
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
    });
    try {
      const unauthRes = await fetch(`${running.url}/api/pirate-names/quote?label=harbor-probe-4821`);
      assert.equal(unauthRes.status, 401);
      const unauthJson = (await unauthRes.json()) as { error?: string };
      assert.equal(unauthJson.error, "unauthorized");

      const badAuthRes = await fetch(`${running.url}/api/pirate-names/quote?label=harbor-probe-4821`, {
        headers: { authorization: "Bearer invalid.token.value" },
      });
      assert.equal(badAuthRes.status, 401);

      const nowSec = Math.floor(Date.now() / 1000);
      const token = await signEd25519ClaimAuthToken(
        issuerPrivatePem,
        {
          iss: "try.jazleeuw.club",
          aud: authConfig.audience,
          communityId: pirate.scopeAuth.communityId,
          subjectId: "quote-member-1",
          recipient: stack.accounts.memberA.address,
          iat: nowSec,
          exp: nowSec + 60,
        },
        "quote-auth-k1",
      );
      const okRes = await fetch(`${running.url}/api/pirate-names/quote?label=harbor-probe-4821`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(okRes.status, 200);
      const quoteJson = (await okRes.json()) as { eligible?: boolean; name?: string; schema?: string };
      assert.equal(quoteJson.schema, "pirate.v4-name-quote/1");
      assert.equal(quoteJson.name, "harbor-probe-4821.pirate");
      assert.equal(quoteJson.eligible, true);
    } finally {
      await running.close();
    }
  } finally {
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
