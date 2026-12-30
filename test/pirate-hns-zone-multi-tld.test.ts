// Integration tests for Slice 1 (multi-TLD zone publisher & runner):
//  - Default A, AAAA, and _443._tcp.<label>.<tld> TLSA 3 1 1 synthesis for active names without custom DNS.
//  - Names shorter than 8 chars (paid register()) publish cleanly through the zone compiler/publisher.
//  - Holder custom DNS override (including on-chain RRTYPE.TLSA = 52 at _443._tcp) removes default TLSA/A.
//  - Lapse and transfer cleanup deletes both <label>.<tld> and _443._tcp.<label>.<tld> without touching club.<tld>.
//  - Freshness: default maxSourceAgeSeconds=900, MegaETH >= 900 enforced, stale safe block waits without failing.
//  - MultiTldZoneSyncRunner runs one independent runner per TLD and adds a 3rd TLD purely via settings.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import {
  computeDnskeyTag,
  computeDsFromDnskey,
  formatDsString,
  type DnskeyRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import {
  PowerDnsClient,
  type PowerDnsCryptokey,
} from "../packages/community-names/pirate-zone-publisher.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  decodeTLSA,
  dnsKey,
  dnsRecordRelativeName,
  encodeA,
  encodeRRset,
  encodeTLSA,
  encodeTXT,
  RRTYPE,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
} from "../packages/community-names/v4-codec.ts";
import { clearPrimaryHandleV5, selectPrimaryHandleV5, syncHoldingsIndexV5 } from "../packages/community-names/holdings-indexer.ts";
import {
  listSelectedHandlesForTld,
  readIndexedLabelsForTld,
  seedStoredTld,
  setStoredTldBackfilledBlock,
} from "../packages/community-names/tld-store.ts";
import { sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { PirateNameClaimService } from "../services/pirate-name-claim-service.ts";
import {
  DEFAULT_MAX_SOURCE_AGE_SECONDS,
  MultiTldZoneSyncRunner,
  parseMultiZoneSyncConfig,
  parseZoneSyncConfig,
  SignedZoneSyncRunner,
} from "../services/pirate-zone-sync-runner.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";

function makeEcdsaKeyPair() {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
  return { dnskey, keyTag: computeDnskeyTag(dnskey) };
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
    if (req.method === "GET" && !sub) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone));
      return;
    }
    if (req.method === "GET" && sub === "cryptokeys") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone.cryptokeys));
      return;
    }
    if (req.method === "PUT" && sub === "rectify") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "Rectified" }));
      return;
    }
    if (req.method === "PATCH" && !sub) {
      const body = JSON.parse(bodyText) as {
        rrsets: Array<{ name: string; type: string; ttl?: number; changetype: "REPLACE" | "DELETE"; records: Array<{ content: string; disabled: boolean }> }>;
      };
      for (const rr of body.rrsets) {
        zone.rrsets = zone.rrsets.filter((existing) => !(existing.name === rr.name && existing.type === rr.type));
        if (rr.changetype === "REPLACE" && rr.records.length > 0) {
          zone.rrsets.push({ name: rr.name, type: rr.type, ttl: rr.ttl ?? 300, records: rr.records });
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
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("Slice 1: multi-TLD zone publisher synthesizes default A/AAAA/TLSA, cleans _443._tcp on override/transfer/lapse, allows <8L, waits on stale source, and adds 3rd TLD by config alone", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdnsServer = await startLocalPowerDnsApi("multi-zone-key");
  try {
    // 0. TLSA codec round-trip (RRTYPE.TLSA = 52)
    assert.equal(RRTYPE.TLSA, 52);
    assert.equal(dnsRecordRelativeName("TLSA"), "_443._tcp");
    const sampleSpki = createHash("sha256").update("profile-host-spki").digest("hex");
    const holderSpki = createHash("sha256").update("holder-server-spki").digest("hex");
    const clubSpki = createHash("sha256").update("club-entrance-spki").digest("hex");
    const encodedTlsa = encodeTLSA(`3 1 1 ${holderSpki}`);
    assert.equal(encodedTlsa.length, 35);
    assert.equal(decodeTLSA(encodedTlsa), `3 1 1 ${holderSpki}`);

    // Admit two initial TLDs: `testtld` (which also carries `club.testtld`) and `secondtld`.
    const tld1 = await stack.admitTld({
      tld: "testtld",
      authTag: "testtld-epoch-1",
      scopeTag: "testtld-scope-1",
      reservedLabels: ["club"],
    });
    const tld2 = await stack.admitTld({
      tld: "secondtld",
      authTag: "secondtld-epoch-1",
      scopeTag: "secondtld-scope-1",
    });

    // Enable paid sales on testtld to also test a short (<8 char) active SLD `cat.testtld`.
    const NOT_FOR_SALE = (1n << 256n) - 1n;
    await stack.writeReg(0, "setLengthPrices", [
      tld1.namespaceId,
      [
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: 100_000n, annualRenewalPrice: 100_000n },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n },
      ],
    ]);
    await stack.writeReg(0, "setSalesEnabled", [tld1.namespaceId, true]);
    // Mint mock payment token and approve registry for memberA (account index 5) to buy 3-char `cat.testtld`.
    const mockUsdcAbi = [
      { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
      { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
    ] as const;
    const { createWalletClient, http } = await import("viem");
    const chain = { id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [stack.rpcUrl] } } };
    const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
    const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });
    await stack.publicClient.waitForTransactionReceipt({
      hash: await wAdmin.writeContract({ address: stack.paymentToken, abi: mockUsdcAbi, functionName: "mint", args: [stack.accounts.memberA.address, 10_000_000n] }),
    });
    await stack.publicClient.waitForTransactionReceipt({
      hash: await wMemberA.writeContract({ address: stack.paymentToken, abi: mockUsdcAbi, functionName: "approve", args: [stack.registry, 10_000_000n] }),
    });
    const nowBeforeReg = await stack.currentNow();
    await stack.writeReg(5, "register", [
      tld1.namespaceId,
      "cat",
      1,
      stack.accounts.memberA.address,
      1_000_000n,
      1_000_000n,
      0,
      nowBeforeReg + 3600n,
    ]);
    // Also register a 1-emoji paid name (`xn--qg8h`, which the site would not offer for free) on testtld
    // with its own on-chain DNS A record: the DNS updater MUST publish every active name the contract knows!
    await stack.writeReg(5, "register", [
      tld1.namespaceId,
      "xn--qg8h",
      1,
      stack.accounts.memberA.address,
      1_000_000n,
      1_000_000n,
      0,
      nowBeforeReg + 3600n,
    ]);
    const emojiTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "xn--qg8h"), 1n);
    await stack.writeReg(5, "setRecord", [
      emojiTokenId,
      dnsKey("", RRTYPE.A),
      encodeRRset({ ttl: 300, rdatas: [encodeA("203.0.113.77")] }),
    ]);
    await stack.settle();

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const proofsByTld = new Map<string, V4ScopeProofPort>([
      ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
      ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
    ]);

    const makeClaimSvc = (tld: string, auth: typeof tld1.scopeAuth) =>
      new PirateNameClaimService({
        db: stack.db,
        tld,
        authorization: auth,
        sourceOptions: stack.sourceOptions,
        proofs: proofsByTld.get(tld)!,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex(`slice1-budget-${tld}`)),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => { await stack.settle(); },
      });

    const svc1 = makeClaimSvc("testtld", tld1.scopeAuth);
    const svc2 = makeClaimSvc("secondtld", tld2.scopeAuth);

    const claim1 = await svc1.claimFreeName(
      { subjectId: "member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "slice1-tld1-member-a", label: "sailor01" },
    );
    const claim2 = await svc1.claimFreeName(
      { subjectId: "member-2", recipient: stack.accounts.memberB.address },
      { idempotencyKey: "slice1-tld1-member-b", label: "mariner2" },
    );
    const claim3 = await svc2.claimFreeName(
      { subjectId: "member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "slice1-tld2-member-a", label: "sailor01" },
    );
    assert.equal(claim1.state, "consumed");
    assert.equal(claim2.state, "consumed");
    assert.equal(claim3.state, "consumed");

    // Verify Change 6 config defaults & MegaETH >= 900 enforcement.
    const defaultParsed = parseZoneSyncConfig({
      tld: "testtld",
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" },
      zonePolicy: { zone: "testtld.", nameservers: ["ns1.testtld."], glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }] },
    });
    assert.equal(defaultParsed.maxSourceAgeSeconds, DEFAULT_MAX_SOURCE_AGE_SECONDS);
    assert.ok(defaultParsed.maxSourceAgeSeconds >= 900);
    assert.throws(
      () =>
        parseZoneSyncConfig({
          tld: "testtld",
          rpcUrl: stack.rpcUrl,
          source: { ...stack.source, chainId: 6343 },
          expectedSourceSha256: sharedSourceSha256V4({ ...stack.source, chainId: 6343 }),
          maxSourceAgeSeconds: 300,
          pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" },
          zonePolicy: { zone: "testtld.", nameservers: ["ns1.testtld."], glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }] },
        }),
      /maxSourceAgeSeconds must be >= 900/,
    );

    // Track app-claimed owners per TLD (for default profile hosting).
    const hostedByTld = new Map<string, Map<string, string>>([
      [
        "testtld",
        new Map([
          ["sailor01", stack.accounts.memberA.address.toLowerCase()],
          ["mariner2", stack.accounts.memberB.address.toLowerCase()],
          ["cat", stack.accounts.memberA.address.toLowerCase()],
        ]),
      ],
      ["secondtld", new Map([["sailor01", stack.accounts.memberA.address.toLowerCase()]])],
    ]);

    let simulateStale = false;
    const sourceOptionsForTest = async () => {
      const base = await stack.sourceOptions();
      if (simulateStale) {
        return { ...base, maxAgeSeconds: 10, now: () => (base.now!() + 500n) };
      }
      return { ...base, maxAgeSeconds: 900 };
    };

    const multiConfig = parseMultiZoneSyncConfig({
      mode: "once",
      intervalSeconds: 30,
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" },
      publishOptions: { deletionPolicy: "authoritative-full-zone" },
      zones: [
        {
          tld: "testtld",
          zonePolicy: {
            zone: "testtld.",
            nameservers: ["ns1.testtld."],
            glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
            reservedLabels: ["club"],
            extraStaticRrsets: [
              { name: "club.testtld.", type: "A", ttl: 300, records: ["198.51.100.10"] },
              { name: "_443._tcp.club.testtld.", type: "TLSA", ttl: 300, records: [`3 1 1 ${clubSpki}`] },
            ],
            defaultProfileHost: {
              ipv4Addresses: ["198.51.100.10"],
              ipv6Addresses: ["2001:db8::10"],
              tlsaSpkiSha256: [sampleSpki],
              ttl: 300,
            },
          },
        },
        {
          tld: "secondtld",
          zonePolicy: {
            zone: "secondtld.",
            nameservers: ["ns1.secondtld."],
            glue: [{ name: "ns1.secondtld.", type: "A", address: "198.51.100.10" }],
            defaultProfileHost: {
              ipv4Addresses: ["198.51.100.10"],
              ipv6Addresses: ["2001:db8::10"],
              tlsaSpkiSha256: [sampleSpki],
              ttl: 300,
            },
          },
        },
      ],
    });

    const pdnsClient = new PowerDnsClient({ apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" });
    const multiRunner = new MultiTldZoneSyncRunner({
      config: multiConfig,
      claimsDb: stack.db,
      proofsForTld: (tld) => proofsByTld.get(tld),
      sourceOptionsForTld: () => sourceOptionsForTest,
      pdnsClientForTld: () => pdnsClient,
      hostedOwnersForTld: async (tld) => hostedByTld.get(tld),
    });

    const hasRr = (zoneName: string, owner: string, type: string, content?: string) => {
      const z = pdnsServer.zones.get(zoneName);
      if (!z) return false;
      return z.rrsets.some(
        (r) => r.name === owner && r.type === type && (content === undefined || r.records.some((rec) => rec.content === content)),
      );
    };

    // 1. Stale safe block waits cleanly without throwing or mutating PowerDNS!
    simulateStale = true;
    const staleRes = await multiRunner.runOnce("testtld");
    assert.equal(staleRes.status, "waiting_fresh_source");
    assert.equal(staleRes.waitingReason, "stale_state");
    assert.equal(staleRes.retryAfterSeconds, 30);
    assert.equal(pdnsServer.zones.has("testtld."), false, "stale source must not mutate PowerDNS");
    simulateStale = false;

    // 2. Sync both TLDs -> default A, AAAA, TLSA emitted for active names (including 3-char `cat.testtld`), while club.testtld stays intact!
    const results = await multiRunner.runOnceAll();
    assert.equal(results.testtld!.status, "synced");
    assert.equal(results.secondtld!.status, "synced");
    assert.deepEqual(results.testtld!.publish.publishedClaimedLabels, ["cat", "mariner2", "sailor01", "xn--qg8h"]);
    assert.deepEqual(results.secondtld!.publish.publishedClaimedLabels, ["sailor01"]);
    assert.ok(hasRr("testtld.", "xn--qg8h.testtld.", "A", "203.0.113.77"));
    assert.equal(hasRr("testtld.", "_443._tcp.xn--qg8h.testtld.", "TLSA"), false, "non-hosted paid emoji name must not get default profile TLSA");

    assert.ok(hasRr("testtld.", "club.testtld.", "A", "198.51.100.10"));
    assert.ok(hasRr("testtld.", "_443._tcp.club.testtld.", "TLSA", `3 1 1 ${clubSpki}`));
    for (const label of ["cat", "sailor01", "mariner2"]) {
      assert.ok(hasRr("testtld.", `${label}.testtld.`, "A", "198.51.100.10"));
      assert.ok(hasRr("testtld.", `${label}.testtld.`, "AAAA", "2001:db8::10"));
      assert.ok(hasRr("testtld.", `_443._tcp.${label}.testtld.`, "TLSA", `3 1 1 ${sampleSpki}`));
    }
    assert.ok(hasRr("secondtld.", "sailor01.secondtld.", "A", "198.51.100.10"));
    assert.ok(hasRr("secondtld.", "_443._tcp.sailor01.secondtld.", "TLSA", `3 1 1 ${sampleSpki}`));

    // 3. Holder points sailor01.testtld to their own server (A only, no TLSA) -> stale community TLSA & AAAA MUST be deleted!
    const t1 = BigInt(claim1.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [t1, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 120, rdatas: [encodeA("203.0.113.55")] })]);
    await stack.settle();
    await multiRunner.runOnce("testtld");
    assert.ok(hasRr("testtld.", "sailor01.testtld.", "A", "203.0.113.55"));
    assert.equal(hasRr("testtld.", "sailor01.testtld.", "AAAA"), false, "default AAAA must be removed on custom A");
    assert.equal(hasRr("testtld.", "_443._tcp.sailor01.testtld.", "TLSA"), false, "stale default TLSA must be removed on custom A");

    // 4. Holder publishes their OWN on-chain TLSA (RRTYPE.TLSA = 52 at _443._tcp) -> published cleanly!
    await stack.writeReg(5, "setRecord", [
      t1,
      dnsKey("_443._tcp", RRTYPE.TLSA),
      encodeRRset({ ttl: 120, rdatas: [encodeTLSA(`3 1 1 ${holderSpki}`)] }),
    ]);
    await stack.settle();
    await multiRunner.runOnce("testtld");
    assert.ok(hasRr("testtld.", "_443._tcp.sailor01.testtld.", "TLSA", `3 1 1 ${holderSpki}`));

    // 5. Transfer mariner2.testtld (default hosted) AND sailor01.testtld (custom hosted) -> BOTH leave ZERO records behind!
    const t2 = BigInt(claim2.receipt!.tokenId);
    await stack.writeReg(5, "transferFrom", [stack.accounts.memberA.address, stack.accounts.holderC.address, t1]);
    await stack.writeReg(6, "transferFrom", [stack.accounts.memberB.address, stack.accounts.holderC.address, t2]);
    await stack.settle();
    await multiRunner.runOnce("testtld");
    assert.equal(hasRr("testtld.", "sailor01.testtld.", "A"), false, "transferred custom A must be deleted");
    assert.equal(hasRr("testtld.", "_443._tcp.sailor01.testtld.", "TLSA"), false, "transferred custom TLSA must be deleted");
    assert.equal(hasRr("testtld.", "mariner2.testtld.", "A"), false, "transferred default A must be deleted");
    assert.equal(hasRr("testtld.", "mariner2.testtld.", "AAAA"), false, "transferred default AAAA must be deleted");
    assert.equal(hasRr("testtld.", "_443._tcp.mariner2.testtld.", "TLSA"), false, "transferred default TLSA must be deleted");
    // club.testtld and unaffected secondtld remain intact!
    assert.ok(hasRr("testtld.", "club.testtld.", "A", "198.51.100.10"));
    assert.ok(hasRr("testtld.", "_443._tcp.club.testtld.", "TLSA", `3 1 1 ${clubSpki}`));
    assert.ok(hasRr("secondtld.", "sailor01.secondtld.", "A", "198.51.100.10"));

    // 6. Lapse: advance chain past 365d + 30d grace on secondtld -> sailor01.secondtld A, AAAA, TLSA all deleted!
    await stack.testClient.increaseTime({ seconds: 400 * 86400 });
    await stack.settle();
    const nowAfterLapse = await stack.currentNow();
    const refreshAtt2 = {
      action: 2,
      namespaceId: tld2.namespaceId,
      controller: stack.accounts.admin.address,
      authorizationHash: tld2.authHash,
      evidenceHash: keccak256(stringToHex("secondtld-refresh-lapse")),
      observedAt: nowAfterLapse,
      validUntil: nowAfterLapse + 7n * 86400n,
      submitBy: nowAfterLapse + 4n * 3600n,
      checkerEpoch: 1n,
      expectedRevision: 1n,
    };
    const refreshSigs2 = await stack.signAttestation(refreshAtt2);
    await stack.writeReg(1, "refreshNamespace", [refreshAtt2, refreshSigs2]);
    await stack.settle();
    await multiRunner.runOnce("secondtld");
    assert.equal(hasRr("secondtld.", "sailor01.secondtld.", "A"), false, "lapsed A must be deleted");
    assert.equal(hasRr("secondtld.", "sailor01.secondtld.", "AAAA"), false, "lapsed AAAA must be deleted");
    assert.equal(hasRr("secondtld.", "_443._tcp.sailor01.secondtld.", "TLSA"), false, "lapsed TLSA must be deleted");

    // 7. Extensibility: add a 3rd TLD (`thirdtld`) purely via configuration with zero code changes!
    const tld3 = await stack.admitTld({
      tld: "thirdtld",
      authTag: "thirdtld-epoch-1",
      scopeTag: "thirdtld-scope-1",
    });
    proofsByTld.set("thirdtld", makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash));
    const svc3 = makeClaimSvc("thirdtld", tld3.scopeAuth);
    const claimThird = await svc3.claimFreeName(
      { subjectId: "member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "slice1-tld3-member-a", label: "captain3" },
    );
    assert.equal(claimThird.state, "consumed");
    hostedByTld.set("thirdtld", new Map([["captain3", stack.accounts.memberA.address.toLowerCase()]]));

    multiRunner.addZone(
      parseZoneSyncConfig({
        tld: "thirdtld",
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" },
        publishOptions: { deletionPolicy: "authoritative-full-zone" },
        zonePolicy: {
          zone: "thirdtld.",
          nameservers: ["ns1.thirdtld."],
          glue: [{ name: "ns1.thirdtld.", type: "A", address: "198.51.100.10" }],
          defaultProfileHost: {
            ipv4Addresses: ["198.51.100.10"],
            tlsaSpkiSha256: [sampleSpki],
          },
        },
      }),
    );
    const res3 = await multiRunner.runOnce("thirdtld");
    assert.equal(res3.status, "synced");
    assert.ok(hasRr("thirdtld.", "captain3.thirdtld.", "A", "198.51.100.10"));
    assert.ok(hasRr("thirdtld.", "_443._tcp.captain3.thirdtld.", "TLSA", `3 1 1 ${sampleSpki}`));

    // 8. Review-2 Point 4: Running `startInterval()` permanently automatically discovers a brand-new TLD
    //    written to `pirate_v4_tlds` with `zone_policy_json = NULL` (deriving its zone from base settings),
    //    AND one malformed `zone_policy_json` row in `pirate_v4_tlds` never stops other TLDs!
    const tld4 = await stack.admitTld({
      tld: "fourthtld",
      authTag: "fourthtld-epoch-1",
      scopeTag: "fourthtld-scope-1",
    });
    proofsByTld.set("fourthtld", makeProofs(tld4.authHash, tld4.scopeAuth.evidenceHash));
    const svc4 = makeClaimSvc("fourthtld", tld4.scopeAuth);
    const authorM1 = `0x${"11".repeat(32)}` as Hex;
    const claimFourth = await svc4.claimFreeName(
      { subjectId: "member-1", authorId: authorM1, recipient: stack.accounts.memberA.address },
      { idempotencyKey: "slice1-tld4-member-a", label: "anchor04" },
    );
    assert.equal(claimFourth.state, "consumed");

    const singleConfig = parseMultiZoneSyncConfig({
      mode: "interval",
      intervalSeconds: 1,
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "multi-zone-key" },
      publishOptions: { deletionPolicy: "authoritative-full-zone" },
      tld: "testtld",
      zonePolicy: {
        zone: "testtld.",
        nameservers: ["ns1.testtld."],
        glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
        defaultProfileHost: {
          ipv4Addresses: ["198.51.100.10"],
          tlsaSpkiSha256: [sampleSpki],
          ttl: 300,
        },
      },
    });
    const dynamicRunner = new MultiTldZoneSyncRunner({
      config: singleConfig,
      claimsDb: stack.db,
      proofsForTld: (tld) => proofsByTld.get(tld),
      sourceOptionsForTld: () => sourceOptionsForTest,
      pdnsClientForTld: () => pdnsClient,
    });
    const syncedDynamic = new Set<string>();
    const rowErrors: string[] = [];
    const dynLoop = dynamicRunner.startInterval({
      intervalMs: 40,
      onCycle: (tld) => { syncedDynamic.add(tld); },
      onError: (tld) => { rowErrors.push(tld); },
    });
    try {
      // Insert ONE malformed row AND ONE valid row (`fourthtld`, with NULL zone_policy_json!) while loop is running!
      await stack.db
        .prepare(
          `INSERT INTO pirate_v4_tlds(tld, namespace_id, sort_order, claims_enabled, zone_policy_json, updated_at_ms)
           VALUES(?,?,?,?,?,?)`,
        )
        .bind("badrowtld", sharedNamespaceIdFor("badrowtld"), 0, 1, "[1,2,3]", Date.now())
        .run();
      await stack.db
        .prepare(
          `INSERT INTO pirate_v4_tlds(tld, namespace_id, sort_order, claims_enabled, zone_policy_json, updated_at_ms)
           VALUES(?,?,?,?,?,?)`,
        )
        .bind("fourthtld", tld4.namespaceId, 1, 1, null, Date.now())
        .run();
      await stack.db
        .prepare(
          `INSERT INTO pirate_v5_selected_handles(
             community_id, subject_id, author_id, status, tld, namespace_id, label,
             token_id, generation, expected_record_version, chosen_wallet,
             selection_revision, chosen_at_ms, updated_at_ms, source_request_id
           ) VALUES(?,?,?,'selected','fourthtld',?,'anchor04',?,'1','0',?,1,?,?,NULL)`,
        )
        .bind(
          tld4.scopeAuth.communityId.toLowerCase(),
          "member-1",
          authorM1,
          tld4.namespaceId.toLowerCase(),
          claimFourth.receipt!.tokenId,
          stack.accounts.memberA.address.toLowerCase(),
          Date.now(),
          Date.now(),
        )
        .run();
      const deadline = Date.now() + 8_000;
      while (!syncedDynamic.has("fourthtld") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(syncedDynamic.has("fourthtld"), "permanent interval updater must discover and sync fourthtld from pirate_v4_tlds");
      assert.ok(rowErrors.includes("badrowtld"), "malformed row error must be reported without stopping valid TLDs");
      assert.ok(hasRr("fourthtld.", "anchor04.fourthtld.", "A", "198.51.100.10"));
      assert.ok(hasRr("fourthtld.", "_443._tcp.anchor04.fourthtld.", "TLSA", `3 1 1 ${sampleSpki}`));
      // After 400 days elapsed in step 6, the lapsed 1-emoji name `xn--qg8h.testtld.` was cleanly removed!
      assert.equal(hasRr("testtld.", "xn--qg8h.testtld.", "A"), false, "lapsed 1-emoji name must be deleted");
    } finally {
      await dynLoop.stop();
    }
  } finally {
    await pdnsServer.close();
    await stack.dispose();
  }
});

for (const mode of ["explicit", "indexed", "full-zone", "orphaned cursor"] as const) {
  test(`narrower ${mode} coverage after restart keeps custom DNS and withdraws only profile defaults`, async (t) => {
    const stack = await startLocalV4Stack();
    t.after(() => stack.dispose());
    const pdns = await startLocalPowerDnsApi("coverage-fixture");
    t.after(() => pdns.close());
    const tld = "testtld";
    const { namespaceId, authHash, scopeAuth: { communityId } } =
      await stack.admitTld({ tld, authTag: "coverage", scopeTag: "coverage" });
    const { db, sourceOptions } = stack;
    await seedStoredTld(db, { tld, sortOrder: 0, claimsEnabled: true });
    const sync = async () => syncHoldingsIndexV5({ db, communityId, sourceOptions: await sourceOptions() });
    if (mode === "orphaned cursor") {
      // Leave an empty index one block ahead of the replacement branch.
      const snapshot = await stack.testClient.request({ method: "evm_snapshot" as never }) as Hex;
      await stack.testClient.mine({ blocks: 6 });
      await sync();
      assert.equal(await stack.testClient.request({ method: "evm_revert" as never, params: [snapshot] as never }), true);
    }
    const labels = ["harbortxt", "newroute"];
    const fullZone = mode === "full-zone";
    const recipient = stack.accounts.memberA.address;
    const token = (label: string) => sharedTokenIdFor(sharedNameKeyFor(namespaceId, label), 1n);
    for (const label of labels) await stack.writeReg(0, "gift", [namespaceId, label, recipient]);
    if (mode === "indexed" || fullZone) {
      await stack.writeReg(0, "gift", [namespaceId, "customonly", recipient]);
      await stack.writeReg(5, "setRecord", [
        token("customonly"), dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 120, rdatas: [encodeTXT(["independent"])] }),
      ]);
    }
    await stack.writeReg(5, "setRecord", [
      token("harbortxt"), dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 120, rdatas: [encodeTXT(["keep"])] }),
    ]);
    await stack.settle();
    if (mode !== "orphaned cursor") await sync();
    for (const label of labels) {
      await selectPrimaryHandleV5({
        db, communityId, subjectId: label, authorId: keccak256(stringToHex(label)), recipient, tld, label, sourceOptions,
      });
    }

    const restart = (explicit?: string[], finish = async () => {}, authoritative = fullZone) => new SignedZoneSyncRunner({
      config: parseZoneSyncConfig({
        tld, communityId, labels: explicit, rpcUrl: stack.rpcUrl, source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "coverage-fixture" },
        publishOptions: { deletionPolicy: authoritative ? "authoritative-full-zone" : "managed-only" },
        zonePolicy: {
          nameservers: ["ns1.testtld."],
          glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
          defaultProfileHost: {
            ipv4Addresses: ["198.51.100.10"], ipv6Addresses: ["2001:db8::10"], tlsaSpkiSha256: ["ab".repeat(32)],
          },
        },
      }),
      claimsDb: db, sourceOptions,
      proofs: {
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish };
        },
      },
    });
    const records = (label: string) => pdns.zones.get("testtld.")!.rrsets
      .filter((rr) => rr.name === `${label}.testtld.` || rr.name === `_443._tcp.${label}.testtld.`)
      .map((rr) => [rr.type, ...rr.records.map((record) => record.content)]).sort();
    const intents = async () =>
      (await db.prepare("SELECT label FROM pirate_v5_published_dns ORDER BY label").all()).results;
    await restart(mode === "explicit" ? labels : undefined).runOnce();
    assert.deepEqual(records("harbortxt"), [
      ["A", "198.51.100.10"], ["AAAA", "2001:db8::10"], ["TLSA", `3 1 1 ${"ab".repeat(32)}`], ["TXT", '"keep"'],
    ]);
    assert.deepEqual(await intents(), [{ label: "harbortxt" }, { label: "newroute" }]);

    if (mode === "orphaned cursor") {
      const index = await readIndexedLabelsForTld(db, tld);
      assert.equal(index.ready, true);
      assert.deepEqual(index.labels, []);
      assert.ok(index.cursorBlock !== null && index.cursorBlockHash);
      const initialRecords = records("harbortxt");
      const initialIntents = await intents();
      const results = [];
      for (const offset of [-1n, 0n, 1n]) {
        if (offset !== -1n) await stack.testClient.mine({ blocks: 1 });
        const safe = await stack.publicClient.getBlock({ blockTag: "safe" });
        assert.equal(safe.number, index.cursorBlock + offset);
        if (offset === 0n) assert.notEqual(safe.hash, index.cursorBlockHash);
        const cycle = await restart(undefined, undefined, true).runOnce();
        results.push({ action: cycle.publish.action, records: records("harbortxt"), intents: await intents() });
      }
      assert.deepEqual(results, Array(3).fill({ action: "unchanged", records: initialRecords, intents: initialIntents }));
      return;
    }

    // Restore with less discovery data but the original primary choices and publication history.
    await stack.writeReg(5, "setRecord", [
      token("newroute"), dnsKey("", RRTYPE.A), encodeRRset({ ttl: 120, rdatas: [encodeA("203.0.113.55")] }),
    ]);
    await stack.settle();
    const narrowed = mode === "explicit" ? ["unrelated"] : undefined;
    if (fullZone) {
      assert.deepEqual(records("customonly"), [["TXT", '"independent"']]);
      pdns.zones.get("testtld.")!.rrsets.push({
        name: "orphan.testtld.", type: "TXT", ttl: 120, records: [{ content: '"obsolete"', disabled: false }],
      });
    }
    if (mode !== "explicit") {
      await sync();
      await db.prepare("DELETE FROM pirate_v5_tokens WHERE namespace_id = ?").bind(namespaceId).run();
      const index = await readIndexedLabelsForTld(db, tld);
      assert.equal(index.ready, true);
      assert.deepEqual(index.labels, []);
    }
    const before = structuredClone(pdns.zones.get("testtld."));
    await assert.rejects(restart(narrowed, async () => { throw new Error("proof unavailable"); }).runOnce(), /proof unavailable/);
    assert.deepEqual(pdns.zones.get("testtld."), before);
    assert.deepEqual(await intents(), [{ label: "harbortxt" }, { label: "newroute" }]);

    const result = await restart(narrowed).runOnce();
    assert.equal(result.projection.coverage, mode === "explicit" ? "partial" : "complete");
    assert.deepEqual(records("harbortxt"), [["TXT", '"keep"']]);
    assert.deepEqual(records("newroute"), [["A", "203.0.113.55"]]);
    assert.deepEqual(await intents(), []);
    const firstCustom = records("customonly");
    const repeated = await restart(narrowed).runOnce();
    if (fullZone) {
      assert.deepEqual(records("orphan"), []);
      assert.deepEqual({
        firstCustom, secondCustom: records("customonly"),
        secondTxt: records("harbortxt"), secondAddress: records("newroute"),
      }, {
        firstCustom: [["TXT", '"independent"']], secondCustom: [["TXT", '"independent"']],
        secondTxt: [["TXT", '"keep"']], secondAddress: [["A", "203.0.113.55"]],
      });
      assert.deepEqual(await intents(), []);
    }
    assert.equal(repeated.publish.action, "unchanged");

    if (mode === "indexed") {
      // A previously published label can disappear from discovery. Never combine two different
      // safe blocks to justify removing its records, even when both reads succeed.
      await restart(["harbortxt"]).runOnce();
      const restored = structuredClone(pdns.zones.get("testtld."));
      assert.deepEqual(await intents(), [{ label: "harbortxt" }]);
      await assert.rejects(restart(undefined, async () => { await stack.settle(); }).runOnce(), /source_unconfirmed/);
      assert.deepEqual(pdns.zones.get("testtld."), restored);
      assert.deepEqual(await intents(), [{ label: "harbortxt" }]);
      await restart(narrowed).runOnce();
      assert.deepEqual(records("harbortxt"), [["TXT", '"keep"']]);
      assert.deepEqual(await intents(), []);
    }

    if (mode === "indexed" || mode === "explicit") {
      // No default intent remains. An explicit list or incomplete index cannot
      // authorize taking over arbitrary records found in the zone.
      const manual = { name: "manual.testtld.", type: "A", ttl: 120, records: [{ content: "192.0.2.7", disabled: false }] };
      pdns.zones.get("testtld.")!.rrsets.push(manual);
      await stack.writeReg(5, "setRecord", [
        token("newroute"), dnsKey("", RRTYPE.A), encodeRRset({ ttl: 120, rdatas: [encodeA("203.0.113.56")] }),
      ]);
      if (mode === "indexed") {
        assert.deepEqual(firstCustom, [["TXT", '"independent"']]);
        await stack.writeReg(5, "setRecord", [
          token("customonly"), dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 120, rdatas: [encodeTXT(["changed"])] }),
        ]);
      }
      await stack.settle();
      await restart(narrowed).runOnce();
      assert.deepEqual(records("manual"), [["A", "192.0.2.7"]]);
      assert.deepEqual(records("harbortxt"), [["TXT", '"keep"']]);
      assert.deepEqual(await intents(), []);
      if (mode === "explicit") {
        assert.deepEqual(records("newroute"), [["A", "203.0.113.55"]]);
      } else {
        // Negative control from the failing restore case. With no token rows,
        // a matching cursor alone leaves the previous A and TXT in place.
        assert.deepEqual([records("newroute"), records("customonly")], [
          [["A", "203.0.113.55"]], [["TXT", '"independent"']],
        ]);
        // Even a same-type manual override with a competing on-chain value
        // cannot be adopted on the strength of its presence in PowerDNS.
        const txt = pdns.zones.get("testtld.")!.rrsets.find(
          (rr) => rr.name === "customonly.testtld." && rr.type === "TXT",
        )!;
        txt.records = [{ content: '"manual override"', disabled: false }];
        assert.equal((await restart(narrowed).runOnce()).publish.action, "unchanged");
        assert.deepEqual(records("customonly"), [["TXT", '"manual override"']]);

        // Model the offline repair ordering in the fixture. No DNS cycle runs
        // between invalidating stale choices and verifying the canonical replay.
        for (const subjectId of labels) {
          const cleared = await clearPrimaryHandleV5({ db, communityId, subjectId, expectedSelectionRevision: 1 });
          assert.equal(cleared.selectionRevision, 2);
        }
        await setStoredTldBackfilledBlock(db, tld, null);
        assert.equal((await readIndexedLabelsForTld(db, tld)).ready, false);
        const replay = await sync();
        assert.deepEqual(replay.backfilledTlds, [tld]);
        const safe = await stack.publicClient.getBlock({ blockTag: "safe" });
        const rebuilt = await readIndexedLabelsForTld(db, tld);
        assert.equal(rebuilt.ready, true);
        assert.equal(rebuilt.cursorBlock, safe.number);
        assert.equal(rebuilt.cursorBlockHash, safe.hash);
        assert.deepEqual(rebuilt.labels, ["customonly", "harbortxt", "newroute"]);
        assert.deepEqual(await listSelectedHandlesForTld(db, tld, communityId), []);

        const resumed = await restart(narrowed).runOnce();
        assert.equal(resumed.projection.blockHash, safe.hash);
        assert.equal(resumed.publish.action, "patched");
        assert.deepEqual(records("manual"), [["A", "192.0.2.7"]]);
        assert.deepEqual(records("harbortxt"), [["TXT", '"keep"']]);
        assert.deepEqual(await intents(), []);
        assert.deepEqual([records("newroute"), records("customonly")], [
          [["A", "203.0.113.56"]], [["TXT", '"changed"']],
        ]);
        assert.equal((await restart(narrowed).runOnce()).publish.action, "unchanged");
      }
    }
  });
}
