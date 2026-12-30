// Delivery 2 Part 2 integration tests against real SharedNameRegistryV5 on local Anvil:
//  1. Chunked safe-block outage catch-up, empty-block tracking, DB scope binding, newly enrolled TLD
//     backfill from deployment block, and same-height/lower-head reorg recovery (replaying affected
//     older tokens from `minted_block`, restoring valid original choice without undoing explicit clears).
//  2. Multi-wallet server-side resolution via `credential_bindings`, client wallet param rejection,
//     foreign TLD exclusion, Grace private renewal listing, earliest-chooser tie-break when two accounts
//     share a linked wallet, wallet unlink ending publication immediately, received-name notifications
//     (transfer + operator gift), and free-claim allowance invariance.
//  3. Explicit claim-attached choice (`selectAsPrimary: true` once, respects later clear/choice; omitted
//     or retry never auto-selects), sell-and-buy-back ending choice (`recordVersion`), and safe-vs-latest
//     disagreement ending profile & DNS publication without waiting for the safe block.
//  4. Profile host post-lookup recheck (clear during async profile fetch -> plain page), 60s outage cap
//     (plain page after 61s), retired TLD surviving restart; DNS sync index reuse, clear during patch
//     triggering immediate retry, restart recovery after DNS outage via `pirate_v5_published_dns`
//     preserving custom records & delegations, and retired TLD default cleanup across restart.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createWalletClient,
  defineChain,
  http,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import {
  applyClaimAttachedPrimaryChoiceV5,
  createCommunityDbWalletLinkChecker,
  observeLiveNameSafeAndLatestV5,
  PrimaryHandleError,
  readClaimPrimaryChoiceDecision,
  selectPrimaryHandleV5,
  syncHoldingsIndexV5,
  type MemberHoldingsViewV5,
  type MemberReceivedViewV5,
} from "../packages/community-names/holdings-indexer.ts";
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
import { generateProfileHostKeyPair } from "../packages/community-names/profile-host-certs.ts";
import { executePlannedRegistryActions, planOperatorGiftV5 } from "../packages/community-names/tld-admission.ts";
import {
  assertClaimsDbScopeMatches,
  listSelectedHandlesForName,
  openReadOnlyClaimsDb,
  readIndexedLabelsForTld,
  retireStoredTld,
  upsertStoredTld,
} from "../packages/community-names/tld-store.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  dnsKey,
  encodeA,
  encodeRRset,
  RRTYPE,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
} from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { signEd25519ClaimAuthToken } from "../services/pirate-name-claim-auth.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import {
  openClaimsSqliteD1,
  startPirateNameClaimServer,
} from "../services/pirate-name-claim-server.ts";
import type { PirateClaimView } from "../services/pirate-name-claim-service.ts";
import {
  createCachedProfileChainPort,
  createClaimDbProfileLookup,
  createCommunityApiProfileHostLookup,
  createV4ProfileChainPort,
  resolveProfileHostView,
  startPirateProfileHost,
  type MemberProfileSummary,
  type OnChainNameOwnership,
} from "../services/pirate-profile-host.ts";
import {
  MultiTldZoneSyncRunner,
  parseMultiZoneSyncConfig,
  parseZoneSyncConfig,
  SignedZoneSyncRunner,
} from "../services/pirate-zone-sync-runner.ts";
import { communityRuntime } from "./community-runtime.ts";
import { fetchDaneVerifiedHttps } from "./helpers/profile-host-test-helpers.ts";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function makeEd25519PemPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function makeZoneDnskey() {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
  return { dnskey, keyTag: computeDnskeyTag(dnskey) };
}

/** Local PowerDNS API fixture with toggleable outage mode for restart/recovery tests. */
async function startToggleablePowerDnsApi(apiKey: string) {
  let down = false;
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
    if (down) {
      res.writeHead(503).end("pdns_temporarily_unavailable");
      return;
    }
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
      const { dnskey } = makeZoneDnskey();
      const ds2 = computeDsFromDnskey(body.name, dnskey, 2);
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
              ds: [formatDsString(ds2)],
            },
          ]
        : [];
      const baseRrsets = [
        { name: body.name, type: "SOA", ttl: 3600, records: [{ content: `ns1.${body.name} hostmaster.${body.name} 1 10800 3600 604800 300`, disabled: false }] },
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
    setDown: (v: boolean) => { down = v; },
    hasRr: (zoneName: string, owner: string, type: string, content?: string): boolean => {
      const z = zones.get(zoneName);
      if (!z) return false;
      return z.rrsets.some(
        (rr) =>
          rr.name === owner &&
          rr.type === type &&
          (content === undefined || rr.records.some((r) => !r.disabled && r.content === content)),
      );
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/** Local JSON-RPC proxy over Anvil allowing `"safe"` to be frozen at a specific block number while
 * `"latest"` continues advancing (to prove safe-vs-latest disagreement ends publication immediately). */
async function startSafeFreezeRpcProxy(targetRpcUrl: string) {
  let frozenSafeHex: Hex | null = null;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    let payloadText = Buffer.concat(chunks).toString("utf8");
    if (frozenSafeHex) {
      const parsed = JSON.parse(payloadText) as { method?: string; params?: unknown[] };
      if (parsed.method === "eth_getBlockByNumber" && Array.isArray(parsed.params) && parsed.params[0] === "safe") {
        parsed.params[0] = frozenSafeHex;
        payloadText = JSON.stringify(parsed);
      }
    }
    const upstream = await fetch(targetRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payloadText,
    });
    const outText = await upstream.text();
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(outText);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    rpcUrl: `http://127.0.0.1:${addr.port}`,
    freezeSafeAt: (blockNumber: bigint | null) => {
      frozenSafeHex = blockNumber !== null ? (`0x${blockNumber.toString(16)}` as Hex) : null;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeChain(rpcUrl: string) {
  return defineChain({
    id: 31337,
    name: "pirate-v5-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

test("Part 2.1: chunked outage catch-up, empty blocks, scope binding, newly enrolled TLD backfill, and reorg replay restoring original choice without undoing explicit clear", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-v5-p2-idx-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "p2-t1", scopeTag: "p2-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "p2-t2", scopeTag: "p2-s2" });
    const foreign = await stack.admitTld({ tld: "foreigntld", authTag: "p2-tf", scopeTag: "p2-sf" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const authorA = `0x${"11".repeat(32)}` as Hex;
    const authorB = `0x${"22".repeat(32)}` as Hex;

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });

    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        sqlitePath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2-idx-budget")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience: "pirate-claim-p2",
          issuers: [{ issuer: "club.local", communityId, publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
      },
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: stack.sourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
    });

    const mintToken = async (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(keys.privateKeyPem, {
        iss: "club.local",
        aud: "pirate-claim-p2",
        communityId,
        subjectId,
        authorId,
        recipient,
        wallets: [recipient],
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 240,
      });

    try {
      const tokA = await mintToken("acct-a", authorA, stack.accounts.memberA.address);
      const tokB = await mintToken("acct-b", authorB, stack.accounts.memberB.address);
      const chain = makeChain(stack.rpcUrl);
      const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
      const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });

      // Mint while indexer is OFF:
      //  - free claim on testtld (`sailor01`) with selectAsPrimary: true
      //  - operator gift on testtld (`gifted01`)
      //  - operator gift on secondtld (`earlygift`) BEFORE secondtld is enrolled!
      //  - operator gift on foreigntld (`outsider`)
      const claimRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "p2-idx-claim-a-001",
          label: "sailor01",
          tld: "testtld",
          selectAsPrimary: true,
        }),
      });
      assert.equal(claimRes.status, 200);
      assert.equal(((await claimRes.json()) as PirateClaimView).state, "consumed");

      // Operator gifts on testtld, secondtld (not yet enrolled), and foreigntld.
      for (const [tld, label, recipient] of [
        ["testtld", "gifted01", stack.accounts.memberA.address],
        ["secondtld", "earlygift", stack.accounts.memberA.address],
        ["foreigntld", "outsider", stack.accounts.memberA.address],
      ] as const) {
        const giftPlan = await planOperatorGiftV5(await stack.sourceOptions(), {
          tld,
          label,
          recipient,
        });
        assert.equal(giftPlan.status, "gift_ready", `gift ${label}.${tld} failed: ${giftPlan.reasons.join(",")}`);
        await executePlannedRegistryActions(giftPlan.actions, async (action) => {
          const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
          const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
          assert.equal(receipt.status, "success");
          return hash;
        });
      }
      // Mine 6 empty blocks so catch-up spans multiple chunks with empty blocks!
      await stack.testClient.mine({ blocks: 6 });

      // Catch up in bounded chunks of 3 blocks!
      const sync1 = await server.syncHoldingsIndex({ chunkBlocks: 3n });
      assert.ok(sync1.chunksProcessed >= 3, `expected >= 3 bounded chunks, got ${sync1.chunksProcessed}`);
      assert.equal(sync1.reorged, false);

      // Verify empty blocks were persisted in pirate_v5_indexed_blocks and foreigntld is NOT indexed.
      const holdings1 = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(holdings1.indexUpToDate, true);
      assert.ok(holdings1.indexedBlockNumber !== null);
      assert.deepEqual(
        holdings1.holdings.map((h) => h.name).sort(),
        ["gifted01.testtld", "sailor01.testtld"],
        "only active enrolled testtld names appear; unenrolled secondtld & foreigntld excluded",
      );
      assert.equal(holdings1.primary?.name, "sailor01.testtld");

      // Verify DB scope binding rejects mismatched communityId!
      const directDb = openClaimsSqliteD1(sqlitePath);
      try {
        await assert.rejects(
          async () =>
            syncHoldingsIndexV5({
              db: directDb.db,
              communityId: keccak256(stringToHex("different-community")),
              sourceOptions: await stack.sourceOptions(),
            }),
          /indexer_scope_mismatch/,
        );
      } finally {
        directDb.close();
      }

      // Now enroll `secondtld` AFTER `earlygift.secondtld` was already minted earlier!
      await server.addTld(
        { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash) },
      );
      const syncBackfill = await server.syncHoldingsIndex({ chunkBlocks: 3n });
      assert.deepEqual(syncBackfill.backfilledTlds, ["secondtld"]);
      const holdingsAfterBackfill = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.ok(
        holdingsAfterBackfill.holdings.some((h) => h.name === "earlygift.secondtld" && h.mintedKind === "gift"),
        "newly enrolled TLD must backfill prior gifts from deployment block",
      );

      // --- Real chain reorganization test (Anvil evm_snapshot + evm_revert) ---
      const snapId = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      const sailorTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor01"), 1n);

      // Transfer `sailor01.testtld` from Member A to Member B in a new block, then sync indexer!
      const txTransfer = await wMemberA.writeContract({
        address: stack.registry,
        abi: sharedRegistryV4Abi,
        functionName: "transferFrom",
        args: [stack.accounts.memberA.address, stack.accounts.memberB.address, sailorTokenId],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txTransfer });
      await stack.settle();
      await server.syncHoldingsIndex({ chunkBlocks: 3n });

      // Member B now sees "You received a name", Member A's /holdings no longer lists sailor01, and choice is inactive!
      const recB1 = (await (await fetch(`${server.url}/api/pirate-names/received`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberReceivedViewV5;
      assert.equal(recB1.items.length, 1);
      assert.equal(recB1.items[0]!.name, "sailor01.testtld");
      assert.equal(recB1.items[0]!.message, "You received a name");
      assert.equal(recB1.items[0]!.receivedKind, "transfer");

      const holdingsABeforeReorg = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(
        holdingsABeforeReorg.holdings.some((h) => h.name === "sailor01.testtld"),
        false,
        "after transfer, Member A's /holdings must not list sailor01.testtld",
      );

      const priA1 = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: unknown };
      assert.equal(priA1.primary, null, "transfer ends Member A's active choice");

      // Reorg the chain back to `snapId` and mine an empty replacement block at the SAME height!
      const reverted = await stack.testClient.request({ method: "evm_revert" as never, params: [snapId] as never });
      assert.equal(reverted, true);
      await stack.testClient.mine({ blocks: 1 });

      const syncReorg = await server.syncHoldingsIndex({ chunkBlocks: 3n });
      assert.equal(syncReorg.reorged, true, "same-height block hash replacement must trigger reorg recovery");
      assert.ok(syncReorg.rewoundToBlock !== null);

      // Member B's received item disappeared; Member A's /holdings AND original valid choice BOTH came back!
      const recB2 = (await (await fetch(`${server.url}/api/pirate-names/received`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberReceivedViewV5;
      assert.equal(recB2.items.length, 0, "reorg removing transfer must clear Member B's received item");

      const holdingsAAfterReorg = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(
        holdingsAAfterReorg.holdings.some((h) => h.name === "sailor01.testtld"),
        true,
        "reorg removing transfer must replay logs so first holder's /holdings lists sailor01.testtld again",
      );
      const holdingsBAfterReorg = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(
        holdingsBAfterReorg.holdings.some((h) => h.name === "sailor01.testtld"),
        false,
        "reorg removing transfer must remove sailor01.testtld from Member B's /holdings",
      );

      const priA2 = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: { name: string } | null };
      assert.equal(priA2.primary?.name, "sailor01.testtld", "reorg removing transfer must restore Member A's original valid choice");

      // Now verify a reorg NEVER undoes an explicit clear!
      const snap2 = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      const txTransfer2 = await wMemberA.writeContract({
        address: stack.registry,
        abi: sharedRegistryV4Abi,
        functionName: "transferFrom",
        args: [stack.accounts.memberA.address, stack.accounts.memberB.address, sailorTokenId],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txTransfer2 });
      await stack.settle();
      await server.syncHoldingsIndex({ chunkBlocks: 3n });

      // Member A explicitly clears their primary handle.
      const clearRes = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(clearRes.status, 200);

      // Reorg removes transfer2 -> Member A owns sailor01 again, yet explicit clear MUST stay honored!
      await stack.testClient.request({ method: "evm_revert" as never, params: [snap2] as never });
      await stack.testClient.mine({ blocks: 1 });
      await server.syncHoldingsIndex({ chunkBlocks: 3n });
      const priA3 = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: unknown };
      assert.equal(priA3.primary, null, "reorg must NEVER undo an explicit member clear");
    } finally {
      await server.close();
    }
  } finally {
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.2: multi-wallet bindings via proxy, unlink ends publication immediately, earliest chooser tie-break, Grace private renewal, no member send routes, and free allowance invariance", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const runtime = await communityRuntime({ profiles: true });
  const tmpDir = makeTempDir("pirate-v5-p2-mw-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "mw-t1", scopeTag: "mw-s1" });
    const foreign = await stack.admitTld({ tld: "foreigntld", authTag: "mw-tf", scopeTag: "mw-sf" });
    const communityId = tld1.scopeAuth.communityId;
    const communityOrigin = "https://club.testtld";
    const authCtx = { communityId, origin: communityOrigin };
    const keys = makeEd25519PemPair();

    // Sign in Account 1 (wallet A1 = memberA) and Account 2 (wallet B1 = memberB) and Account 3 (wallet C1 = holderC).
    const signIn = async (acct: typeof stack.accounts.memberA) => {
      const ch = await loginChallenge(runtime.db, authCtx, acct.address);
      const sig = await acct.signMessage({ message: ch.message });
      const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
      const cookie = ver.cookie.split(";")[0]!;
      const sess = await accountSession(new Request(communityOrigin, { headers: { cookie } }), runtime.db, authCtx);
      return { cookie, csrf: ver.csrf, sess };
    };
    const user1 = await signIn(stack.accounts.memberA);
    const user2 = await signIn(stack.accounts.memberB);
    const user3 = await signIn(stack.accounts.holderC);

    // Link a SECOND wallet (W2) to Account 1 in `credential_bindings`!
    const walletA2 = privateKeyToAccount(`0x${"77".repeat(32)}`);
    await runtime.db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
      )
      .bind("binding-a2-u1", user1.sess.account_id, walletA2.address.toLowerCase(), Date.now())
      .run();

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const isWalletLinked = createCommunityDbWalletLinkChecker(runtime.db, "club.testtld");
    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        sqlitePath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("mw-budget")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience: "pirate-claim-mw",
          issuers: [{ issuer: "club.testtld", communityId, publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
      },
      proofs: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
      isWalletLinked,
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: stack.sourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
    });

    const proxyPorts = {
      db: runtime.db,
      context: authCtx,
      proxyConfig: {
        claimServiceBaseUrl: server.url,
        issuer: "club.testtld",
        audience: "pirate-claim-mw",
        communityId,
        signingKeyPem: keys.privateKeyPem,
      },
    };
    const proxyReq = (
      user: typeof user1,
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      body?: unknown,
      includeCsrf = true,
    ) =>
      pirateNamesCommunityProxyApi(
        new Request(`${communityOrigin}${path}`, {
          method,
          headers: {
            origin: communityOrigin,
            cookie: user.cookie,
            ...(includeCsrf ? { "x-csrf-token": user.csrf } : {}),
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        proxyPorts,
      );

    try {
      const chain = makeChain(stack.rpcUrl);
      const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
      const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });

      // Account 1 claims `sailor01.testtld` WITHOUT `selectAsPrimary` -> NOT public yet!
      const c1 = await proxyReq(user1, "POST", "/api/pirate-names/claims", {
        idempotencyKey: "mw-claim-u1-0001",
        label: "sailor01",
        tld: "testtld",
      });
      assert.equal(c1?.status, 200);
      assert.equal(((await c1!.json()) as PirateClaimView).state, "consumed");

      // Operator gifts `gifted01.testtld` to Account 1's SECOND wallet W2, `gifted02.testtld` to Account 2,
      // and `foreign01.foreigntld` to Account 1's W2!
      for (const [tld, label, recipient] of [
        ["testtld", "gifted01", walletA2.address],
        ["testtld", "gifted02", stack.accounts.memberB.address],
        ["foreigntld", "foreign01", walletA2.address],
      ] as const) {
        const plan = await planOperatorGiftV5(await stack.sourceOptions(), {
          tld,
          label,
          recipient,
        });
        assert.equal(plan.status, "gift_ready", `gift ${label}.${tld} failed: ${plan.reasons.join(",")}`);
        await executePlannedRegistryActions(plan.actions, async (action) => {
          const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
          const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
          assert.equal(receipt.status, "success");
          return hash;
        });
      }
      await stack.settle();
      await server.syncHoldingsIndex();

      // Verify holdings across BOTH wallets A1 & A2, NEVER foreign01.foreigntld, and client wallet param rejected!
      const badWalletQ = await proxyReq(user1, "GET", `/api/pirate-names/holdings?wallet=${stack.accounts.memberB.address}`);
      assert.equal(badWalletQ?.status, 400);
      assert.equal(((await badWalletQ!.json()) as { error: string }).error, "wallet_parameter_forbidden");

      const holdingsU1 = (await (await proxyReq(user1, "GET", "/api/pirate-names/holdings"))!.json()) as MemberHoldingsViewV5;
      assert.equal(holdingsU1.primary, null, "nothing is public before member picks it");
      assert.deepEqual(
        holdingsU1.holdings.map((h) => h.name).sort(),
        ["gifted01.testtld", "sailor01.testtld"],
      );
      assert.equal(holdingsU1.wallets.length, 2);

      // Received names for Account 1: only gifted01 (not self-claimed sailor01).
      const receivedU1 = (await (await proxyReq(user1, "GET", "/api/pirate-names/received"))!.json()) as MemberReceivedViewV5;
      assert.equal(receivedU1.items.length, 1);
      assert.equal(receivedU1.items[0]!.name, "gifted01.testtld");
      assert.equal(receivedU1.items[0]!.receivedKind, "gift");
      assert.equal(receivedU1.items[0]!.message, "You received a name");

      // No member gift/sell/send route exists!
      assert.equal((await proxyReq(user1, "POST", "/api/pirate-names/gift", { tld: "testtld", label: "sailor01" }))?.status, 404);
      assert.equal((await proxyReq(user1, "POST", "/api/pirate-names/transfer", { tld: "testtld", label: "sailor01" }))?.status, 404);

      // Delivery 2 Item 7: Account 2 received `gifted02.testtld` -> STILL eligible for their own free claim!
      const c2 = await proxyReq(user2, "POST", "/api/pirate-names/claims", {
        idempotencyKey: "mw-claim-u2-0001",
        label: "mariner2",
        tld: "testtld",
      });
      assert.equal(c2?.status, 200);
      assert.equal(((await c2!.json()) as PirateClaimView).state, "consumed");

      // Delivery 2 Item 7: Account 1 transfers `sailor01.testtld` away -> does NOT restore free claim allowance!
      const sailorTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor01"), 1n);
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, sailorTokenId],
        }),
      });
      await stack.settle();
      const reclaimAttempt = await proxyReq(user1, "POST", "/api/pirate-names/claims", {
        idempotencyKey: "mw-claim-u1-second",
        label: "newname88",
        tld: "testtld",
      });
      assert.equal(reclaimAttempt?.status, 409);
      assert.equal(((await reclaimAttempt!.json()) as { error: string }).error, "already_claimed");

      // PUT /primary requires CSRF (403 without), refuses foreign TLD (404), refuses unheld name (403),
      // and succeeds for `gifted01.testtld` held in Account 1's SECOND linked wallet A2!
      const noCsrf = await proxyReq(user1, "PUT", "/api/pirate-names/primary", { tld: "testtld", label: "gifted01" }, false);
      assert.equal(noCsrf?.status, 403);
      assert.equal((await proxyReq(user1, "PUT", "/api/pirate-names/primary", { tld: "foreigntld", label: "foreign01" }))?.status, 404);
      assert.equal((await proxyReq(user1, "PUT", "/api/pirate-names/primary", { tld: "testtld", label: "mariner2" }))?.status, 403);

      const selU1 = await proxyReq(user1, "PUT", "/api/pirate-names/primary", { tld: "testtld", label: "gifted01" });
      assert.equal(selU1?.status, 200);

      // Profile host resolves `gifted01.testtld` to Account 1!
      const profilesByAuthor = new Map<string, MemberProfileSummary>([
        [user1.sess.author_id.toLowerCase(), { displayName: "Account One", bio: "Holder 1", posts: [] }],
        [user3.sess.author_id.toLowerCase(), { displayName: "Account Three", bio: "Holder 3", posts: [] }],
      ]);
      const claimsDb = openClaimsSqliteD1(sqlitePath);
      const profileLookup = createClaimDbProfileLookup({
        db: claimsDb.db,
        isWalletLinked,
        readPublicProfile: async (a) => profilesByAuthor.get(a.toLowerCase()) ?? null,
      });
      const profileChain = createV4ProfileChainPort(stack.sourceOptions, { freshTtlMs: 0, staleGraceMs: 0 });
      try {
        const view1 = await resolveProfileHostView({
          tld: "testtld",
          label: "gifted01",
          communityName: "Harbor",
          communityOrigin,
          lookup: profileLookup,
          chain: profileChain,
        });
        assert.equal(view1.kind, "profile");
        assert.equal(view1.profile?.displayName, "Account One");

        // Correction #3: Share wallet A2 with Account 3 as well (non-unique test binding via distinct network? No,
        // wait: `credential_bindings` has UNIQUE(namespace,network,subject), so test shared-wallet tie-break directly
        // on `pirate_v5_selected_handles` by selecting with Account 3 via signed bearer token carrying W2!).
        const tokU3WithA2 = await signEd25519ClaimAuthToken(keys.privateKeyPem, {
          iss: "club.testtld",
          aud: "pirate-claim-mw",
          communityId,
          subjectId: user3.sess.account_id,
          authorId: user3.sess.author_id,
          recipient: stack.accounts.holderC.address,
          wallets: [stack.accounts.holderC.address, walletA2.address],
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 240,
        });
        // Pause 5ms so Account 3's `chosen_at_ms` is strictly later than Account 1's.
        await new Promise((r) => setTimeout(r, 10));
        // Temporarily allow both Account 1 and Account 3 in a shared-wallet checker to test tie-break!
        const sharedLinkSet = new Set<string>([
          `${user1.sess.account_id}|${walletA2.address.toLowerCase()}`,
          `${user3.sess.account_id}|${walletA2.address.toLowerCase()}`,
        ]);
        const sharedChecker = async (sub: string, w: Address) => {
          const acct = sub.includes(":") ? sub.slice(sub.indexOf(":") + 1) : sub;
          return sharedLinkSet.has(`${acct}|${w.toLowerCase()}`);
        };
        const selU3 = await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tokU3WithA2}`, "content-type": "application/json" },
          body: JSON.stringify({ tld: "testtld", label: "gifted01" }),
        });
        // Note: server uses live `isWalletLinked` on runtime.db where A2 is bound to user1 -> 403 wallet_not_linked!
        assert.equal(selU3.status, 403);
        // Review-13 point 12: If Account 3 also has wallet A2 linked (shared wallet), PUT /primary MUST say
        // another account chose `gifted01.testtld` first (`name_already_chosen`, 409) instead of returning it!
        await assert.rejects(
          () =>
            selectPrimaryHandleV5({
              db: claimsDb.db,
              communityId,
              subjectId: `club.testtld:${user3.sess.account_id}`,
              authorId: user3.sess.author_id as Hex,
              recipient: stack.accounts.holderC.address,
              wallets: [stack.accounts.holderC.address, walletA2.address],
              tld: "testtld",
              label: "gifted01",
              sourceOptions: stack.sourceOptions,
              isWalletLinked: sharedChecker,
            }),
          (err: unknown) =>
            err instanceof PrimaryHandleError && err.code === "name_already_chosen" && err.status === 409,
          "PUT /primary must refuse 409 name_already_chosen when another account using the same wallet chose it first",
        );

        // Insert Account 3's later choice row (simulating two accounts sharing a wallet in a multi-binding deployment)
        // and verify earliest chooser (Account 1) wins while Account 1 has W2 linked, and Account 3 wins if Account 1 unlinks!
        await claimsDb.db
          .prepare(
            `INSERT INTO pirate_v5_selected_handles(
               community_id, subject_id, author_id, status, tld, namespace_id, label,
               token_id, generation, expected_record_version, chosen_wallet,
               selection_revision, chosen_at_ms, updated_at_ms, source_request_id
             ) VALUES(?,?,?,'selected','testtld',?,'gifted01',?,'1','0',?,1,?,?,NULL)`,
          )
          .bind(
            communityId.toLowerCase(),
            `club.testtld:${user3.sess.account_id}`,
            user3.sess.author_id.toLowerCase(),
            tld1.namespaceId.toLowerCase(),
            sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "gifted01"), 1n).toString(),
            walletA2.address.toLowerCase(),
            Date.now() + 5000,
            Date.now() + 5000,
          )
          .run();
        const sharedLookup = createClaimDbProfileLookup({
          db: claimsDb.db,
          isWalletLinked: sharedChecker,
          readPublicProfile: async (a) => profilesByAuthor.get(a.toLowerCase()) ?? null,
        });
        const tieView = await resolveProfileHostView({
          tld: "testtld",
          label: "gifted01",
          communityName: "Harbor",
          communityOrigin,
          lookup: sharedLookup,
          chain: profileChain,
        });
        assert.equal(tieView.kind, "profile");
        assert.equal(tieView.profile?.displayName, "Account One", "earliest chooser must win when two accounts share a linked wallet");

        // Unlink wallet A2 from Account 1 in `credential_bindings`!
        await runtime.db.prepare("DELETE FROM credential_bindings WHERE binding_id='binding-a2-u1'").run();
        // Profile host with live `isWalletLinked` immediately stops serving Account 1 (turns plain)!
        const afterUnlinkView = await resolveProfileHostView({
          tld: "testtld",
          label: "gifted01",
          communityName: "Harbor",
          communityOrigin,
          lookup: profileLookup,
          chain: profileChain,
        });
        assert.equal(afterUnlinkView.kind, "plain", "unlinking wallet A2 must end publication immediately");

        // Review-13 point 8: A GET changes NOTHING in DB! Calling GET /holdings without A2 returns primary: null,
        // while leaving `pirate_v5_selected_handles` untouched (status still 'selected', revision unchanged).
        const rowBeforeGet = await claimsDb.db
          .prepare("SELECT status, selection_revision FROM pirate_v5_selected_handles WHERE subject_id=?")
          .bind(`club.testtld:${user1.sess.account_id}`)
          .first<{ status: string; selection_revision: number }>();
        const holdingsAfterUnlink = (await (await proxyReq(user1, "GET", "/api/pirate-names/holdings"))!.json()) as MemberHoldingsViewV5;
        assert.equal(holdingsAfterUnlink.primary, null);
        assert.equal(holdingsAfterUnlink.holdings.some((h) => h.name === "gifted01.testtld"), false);
        const rowAfterGet = await claimsDb.db
          .prepare("SELECT status, selection_revision FROM pirate_v5_selected_handles WHERE subject_id=?")
          .bind(`club.testtld:${user1.sess.account_id}`)
          .first<{ status: string; selection_revision: number }>();
        assert.equal(rowAfterGet?.status, "selected", "GET /holdings MUST NOT clear pirate_v5_selected_handles");
        assert.equal(rowAfterGet?.selection_revision, rowBeforeGet?.selection_revision);

        // Review-13 point 8: `reconcileWalletUnlink` ITSELF clears the choice in DB!
        const clearedByUnlink = await server.reconcileWalletUnlink(
          `club.testtld:${user1.sess.account_id}`,
          [stack.accounts.memberA.address],
        );
        assert.equal(clearedByUnlink, true, "reconcileWalletUnlink must clear unlinked wallet's choice directly");
        const rowAfterReconcile = await claimsDb.db
          .prepare("SELECT status, selection_revision FROM pirate_v5_selected_handles WHERE subject_id=?")
          .bind(`club.testtld:${user1.sess.account_id}`)
          .first<{ status: string; selection_revision: number }>();
        assert.equal(rowAfterReconcile?.status, "cleared");
        assert.equal(rowAfterReconcile?.selection_revision, (rowBeforeGet?.selection_revision ?? 0) + 1);

        // Even if wallet A2 is re-bound later, the cleared choice stays cleared!
        await runtime.db
          .prepare(
            "INSERT INTO credential_bindings(binding_id, account_id, namespace, network, subject, created_at) VALUES(?,?,?,?,?,?)",
          )
          .bind("binding-a2-u1-rebound", user1.sess.account_id, "moss", 6343, walletA2.address.toLowerCase(), Math.floor(Date.now() / 1000))
          .run();
        const priAfterRelink = (await (await proxyReq(user1, "GET", "/api/pirate-names/primary"))!.json()) as {
          primary: unknown;
        };
        assert.equal(priAfterRelink.primary, null, "cleared choice after reconcileWalletUnlink must stay cleared even if wallet re-links");

        // Advance chain 366 days -> `mariner2.testtld` enters 30-day Grace period:
        // listed privately as renewable=true, selectable=false; PUT /primary refused 409!
        await stack.testClient.increaseTime({ seconds: 366 * 86400 });
        await stack.settle();
        await server.syncHoldingsIndex();
        const holdingsGrace = (await (await proxyReq(user2, "GET", "/api/pirate-names/holdings"))!.json()) as MemberHoldingsViewV5;
        const graceItem = holdingsGrace.holdings.find((h) => h.name === "mariner2.testtld");
        assert.ok(graceItem, "Grace-period name must still appear in private holdings for renewal");
        assert.equal(graceItem.status, "grace");
        assert.equal(graceItem.renewable, true);
        assert.equal(graceItem.selectable, false);
        const selGrace = await proxyReq(user2, "PUT", "/api/pirate-names/primary", { tld: "testtld", label: "mariner2" });
        assert.equal(selGrace?.status, 409);
      } finally {
        claimsDb.close();
      }
    } finally {
      await server.close();
    }
  } finally {
    await runtime.dispose();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.3: claim-attached choice rules (Correction #4), sell-and-buy-back ends choice, and safe-vs-latest disagreement ends publication immediately", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const rpcProxy = await startSafeFreezeRpcProxy(stack.rpcUrl);
  const pdns = await startToggleablePowerDnsApi("p2-disagree-key");
  const tmpDir = makeTempDir("pirate-v5-p2-choice-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "ch-t1", scopeTag: "ch-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "ch-t2", scopeTag: "ch-s2" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const authorA = `0x${"a1".repeat(32)}` as Hex;
    const authorB = `0x${"b2".repeat(32)}` as Hex;
    const authorC = `0x${"c3".repeat(32)}` as Hex;

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const proxySourceOptions = async () => ({
      ...(await stack.sourceOptions()),
      rpcUrl: rpcProxy.rpcUrl,
    });

    let failGrantOnce = false;
    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
          { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.rpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2-choice-budget")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience: "pirate-claim-ch",
          issuers: [{ issuer: "club.local", communityId, publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
      },
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: async (td) => {
        if (failGrantOnce) {
          failGrantOnce = false;
          throw new Error("simulated_transient_grant_outage");
        }
        return stack.accounts.grantSigner.signTypedData(td as never);
      },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: proxySourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const mint = (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(keys.privateKeyPem, {
        iss: "club.local",
        aud: "pirate-claim-ch",
        communityId,
        subjectId,
        authorId,
        recipient,
        wallets: [recipient],
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 240,
      });

    try {
      const tokA = await mint("sub-a", authorA, stack.accounts.memberA.address);
      const tokB = await mint("sub-b", authorB, stack.accounts.memberB.address);
      const tokC = await mint("sub-c", authorC, stack.accounts.holderC.address);

      // 1. Member A claims `firstpick.testtld` with `selectAsPrimary: true` -> becomes primary ONCE.
      const cA1 = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-a-first-00001", label: "firstpick", tld: "testtld", selectAsPrimary: true }),
      });
      assert.equal(cA1.status, 200);
      const viewA1 = (await cA1.json()) as PirateClaimView;
      assert.equal(viewA1.state, "consumed");
      await server.syncHoldingsIndex();
      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json()) as { primary: { name: string } | null }).primary?.name,
        "firstpick.testtld",
      );

      // Member A already has a valid primary -> claiming a second name with `selectAsPrimary: true` MUST NOT overwrite it!
      const cA2 = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-a-second-0001", label: "secondpk", tld: "secondtld", selectAsPrimary: true }),
      });
      assert.equal(cA2.status, 200);
      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json()) as { primary: { name: string } | null }).primary?.name,
        "firstpick.testtld",
        "claim-attached selectAsPrimary must not overwrite an existing valid primary",
      );

      // Member A clears primary, then retries `ch-a-first-0001` and polls GET /claims/:id -> MUST NOT re-select!
      assert.equal((await fetch(`${server.url}/api/pirate-names/primary`, { method: "DELETE", headers: { authorization: `Bearer ${tokA}` } })).status, 200);
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ idempotencyKey: "ch-a-first-00001", label: "firstpick", tld: "testtld", selectAsPrimary: true }),
        })).status,
        200,
      );
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/claims/${viewA1.requestId}`, { headers: { authorization: `Bearer ${tokA}` } })).status,
        200,
      );
      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json()) as { primary: unknown }).primary,
        null,
        "retry or reconcile after clear must never re-select a name",
      );

      // 2. Member B claims WITHOUT `selectAsPrimary` -> NOT selected; retry adding `selectAsPrimary: true` -> 409!
      const cB = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-b-no-sel-0001", label: "unpicked", tld: "testtld" }),
      });
      assert.equal(cB.status, 200);
      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokB}` } })).json()) as { primary: unknown }).primary,
        null,
      );
      const retryUpgrade = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-b-no-sel-0001", label: "unpicked", tld: "testtld", selectAsPrimary: true }),
      });
      assert.equal(retryUpgrade.status, 409);

      // 3. Member C clicks claim with `selectAsPrimary: true`, grant fails transiently, member clears primary
      //    while pending, then retries -> claim succeeds, MUST NOT auto-select because member cleared since!
      failGrantOnce = true;
      const cC1 = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-c-clear-00001", label: "cleared8", tld: "testtld", selectAsPrimary: true }),
      });
      assert.equal(cC1.status, 503);
      assert.equal((await fetch(`${server.url}/api/pirate-names/primary`, { method: "DELETE", headers: { authorization: `Bearer ${tokC}` } })).status, 200);
      const cC2 = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "ch-c-clear-00001", label: "cleared8", tld: "testtld", selectAsPrimary: true }),
      });
      assert.equal(cC2.status, 200);
      assert.equal(((await cC2.json()) as PirateClaimView).state, "consumed");
      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokC}` } })).json()) as { primary: unknown }).primary,
        null,
        "clear while claim was pending must prevent auto-selection when claim finishes",
      );

      // 4. Sell and buy back ends choice (`recordVersion` bump 0 -> 1 -> 2)!
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ tld: "testtld", label: "firstpick" }),
        })).status,
        200,
      );
      const chain = makeChain(stack.rpcUrl);
      const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });
      const wMemberB = createWalletClient({ chain, account: stack.accounts.memberB, transport: http(stack.rpcUrl) });
      const firstTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "firstpick"), 1n);

      // Sell A -> B (`recordVersion = 1`), then buy back B -> A (`recordVersion = 2`)!
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, firstTokenId],
        }),
      });
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberB.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberB.address, stack.accounts.memberA.address, firstTokenId],
        }),
      });
      await stack.settle();
      await server.syncHoldingsIndex();

      assert.equal(
        ((await (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json()) as { primary: unknown }).primary,
        null,
        "selling and buying back the same name must end the prior choice because recordVersion changed",
      );

      // Member A re-picks `firstpick.testtld` explicitly at recordVersion = 2!
      const rePick = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "firstpick" }),
      });
      assert.equal(rePick.status, 200);
      assert.equal(((await rePick.json()) as { primary: { expectedRecordVersion: string } }).primary.expectedRecordVersion, "2");

      // 5. Safe vs Latest disagreement immediately ends BOTH profile host AND DNS publication without waiting for safe!
      await server.syncHoldingsIndex();
      const keyMaterial = generateProfileHostKeyPair();
      const zoneRunner = new MultiTldZoneSyncRunner({
        config: parseMultiZoneSyncConfig({
          mode: "once",
          intervalSeconds: 60,
          claimsDbPath: sqlitePath,
          publishedDnsDbPath: join(tmpDir, "published-dns.sqlite"),
          rpcUrl: rpcProxy.rpcUrl,
          source: stack.source,
          expectedSourceSha256: sharedSourceSha256V4(stack.source),
          maxSourceAgeSeconds: 900,
          pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-disagree-key" },
          publishOptions: { deletionPolicy: "managed-only" },
          dsLifecycle: { network: "regtest", maxObservationAgeSeconds: 300 },
          zones: [
            {
              tld: "testtld",
              enumerateFromChain: true,
              zonePolicy: {
                zone: "testtld.",
                nameservers: ["ns1.testtld."],
                glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
                delegations: [],
                defaultProfileHost: {
                  ipv4Addresses: ["198.51.100.10"],
                  tlsaSpkiSha256: [keyMaterial.spkiSha256],
                  ttl: 300,
                },
              },
            },
          ],
        }),
        proofsForTld: (t) =>
          t === "testtld"
            ? makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)
            : makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
        sourceOptionsForTld: () => proxySourceOptions,
      });

      await zoneRunner.runOnce("testtld");
      assert.equal(pdns.hasRr("testtld.", "firstpick.testtld.", "A", "198.51.100.10"), true);
      assert.equal(pdns.hasRr("testtld.", "_443._tcp.firstpick.testtld.", "TLSA", `3 1 1 ${keyMaterial.spkiSha256}`), true);

      // Freeze `"safe"` at current block `N`, then transfer `firstpick.testtld` to Member B at `latest = N+1`!
      const blockBeforeTransfer = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      assert.ok(blockBeforeTransfer > 4n, `expected fresh post-claim block > 4, got ${blockBeforeTransfer}`);
      rpcProxy.freezeSafeAt(blockBeforeTransfer);
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, firstTokenId],
        }),
      });
      await stack.testClient.mine({ blocks: 1 });

      // Live dual-block check immediately sees safe/latest disagreement!
      const liveCheck = await observeLiveNameSafeAndLatestV5(await proxySourceOptions(), "testtld", "firstpick");
      assert.equal(liveCheck.active, false);
      assert.equal(liveCheck.disagreement, true);

      // Profile host immediately serves plain page even while `"safe"` is still frozen at block N!
      const claimsDb = openClaimsSqliteD1(sqlitePath);
      try {
        const view = await resolveProfileHostView({
          tld: "testtld",
          label: "firstpick",
          communityName: "Harbor",
          communityOrigin: "https://club.testtld",
          lookup: createClaimDbProfileLookup({
            db: claimsDb.db,
            readPublicProfile: async () => ({ displayName: "Harbor Host", bio: "Live", posts: [] }),
          }),
          chain: createV4ProfileChainPort(proxySourceOptions, { freshTtlMs: 0, staleGraceMs: 0 }),
        });
        assert.equal(view.kind, "plain", "profile host must stop showing name immediately when safe and latest disagree");
      } finally {
        claimsDb.close();
      }

      // DNS sync immediately removes firstpick.testtld A & TLSA even while `"safe"` is still frozen at block N!
      await zoneRunner.runOnce("testtld");
      assert.equal(pdns.hasRr("testtld.", "firstpick.testtld.", "A"), false, "DNS must drop default A immediately on safe/latest disagreement");
      assert.equal(pdns.hasRr("testtld.", "_443._tcp.firstpick.testtld.", "TLSA"), false, "DNS must drop default TLSA immediately on safe/latest disagreement");
    } finally {
      await server.close();
    }
  } finally {
    await rpcProxy.close();
    await pdns.close();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.4: profile post-lookup clear recheck, 60s outage cap to plain page, DNS clear-during-patch retry, restart cleanup after DNS outage, custom/delegation preservation, and retired TLD across restart", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdns = await startToggleablePowerDnsApi("p2-gap-key");
  const tmpDir = makeTempDir("pirate-v5-p2-gap-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  const publishedDnsDbPath = join(tmpDir, "published-dns.sqlite");
  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "gap-t1", scopeTag: "gap-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "gap-t2", scopeTag: "gap-s2" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const authorA = `0x${"d1".repeat(32)}` as Hex;
    const authorB = `0x${"d2".repeat(32)}` as Hex;

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });

    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
          { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
        ],
        sqlitePath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2-gap-budget")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience: "pirate-claim-gap",
          issuers: [{ issuer: "club.local", communityId, publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
      },
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: stack.sourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
    });

    const mint = (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(keys.privateKeyPem, {
        iss: "club.local",
        aud: "pirate-claim-gap",
        communityId,
        subjectId,
        authorId,
        recipient,
        wallets: [recipient],
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 240,
      });

    try {
      const tokA = await mint("gap-a", authorA, stack.accounts.memberA.address);
      const tokB = await mint("gap-b", authorB, stack.accounts.memberB.address);
      const chain = makeChain(stack.rpcUrl);
      const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
      const wMemberB = createWalletClient({ chain, account: stack.accounts.memberB, transport: http(stack.rpcUrl) });

      // Member A claims & chooses `sailor01.testtld`; Member B claims & chooses `mariner2.secondtld`.
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ idempotencyKey: "gap-claim-a-0001", label: "sailor01", tld: "testtld", selectAsPrimary: true }),
        })).status,
        200,
      );
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
          body: JSON.stringify({ idempotencyKey: "gap-claim-b-0001", label: "mariner2", tld: "secondtld", selectAsPrimary: true }),
        })).status,
        200,
      );
      // Also gift `custom01.testtld` & `custom02.secondtld` to Member B and set custom on-chain A records!
      for (const [tld, nsId, label, ip] of [
        ["testtld", tld1.namespaceId, "custom01", "203.0.113.11"],
        ["secondtld", tld2.namespaceId, "custom02", "203.0.113.22"],
      ] as const) {
        const plan = await planOperatorGiftV5(await stack.sourceOptions(), {
          tld,
          label,
          recipient: stack.accounts.memberB.address,
        });
        assert.equal(plan.status, "gift_ready", `gift ${label}.${tld} failed: ${plan.reasons.join(",")}`);
        await executePlannedRegistryActions(plan.actions, async (action) => {
          const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
          const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
          assert.equal(receipt.status, "success");
          return hash;
        });
        const tokId = sharedTokenIdFor(sharedNameKeyFor(nsId, label), 1n);
        await stack.publicClient.waitForTransactionReceipt({
          hash: await wMemberB.writeContract({
            address: stack.registry,
            abi: sharedRegistryV4Abi,
            functionName: "setRecord",
            args: [tokId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA(ip)] })],
          }),
        });
      }
      await stack.settle();
      await server.syncHoldingsIndex();

      // 1. Profile host: clear choice DURING async `readPublicProfile` -> post-lookup recheck serves plain page!
      let clearDuringRead = false;
      const keyMaterial = generateProfileHostKeyPair();
      const claimsDb = openClaimsSqliteD1(sqlitePath);
      try {
        const lookup = createClaimDbProfileLookup({
          db: claimsDb.db,
          readPublicProfile: async () => {
            if (clearDuringRead) {
              clearDuringRead = false;
              await fetch(`${server.url}/api/pirate-names/primary`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${tokA}` },
              });
            }
            return { displayName: "Harbor Crew", bio: "Live", posts: [] };
          },
        });
        let fakeNowMs = 10_000_000;
        let chainDown = false;
        const chainPort = createV4ProfileChainPort(
          async () => {
            if (chainDown) throw new Error("rpc_unreachable");
            return stack.sourceOptions();
          },
          { freshTtlMs: 15_000, staleGraceMs: 60_000, outageCooldownMs: 10_000, nowMs: () => fakeNowMs },
        );

        // First: normal resolution succeeds and primes cache at fakeNowMs.
        const okView = await resolveProfileHostView({
          tld: "testtld",
          label: "sailor01",
          communityName: "Harbor",
          communityOrigin: "https://club.testtld",
          lookup,
          chain: chainPort,
        });
        assert.equal(okView.kind, "profile");

        // 2. 60-second outage cap: at +30s (within 60s), cached profile stays live; at +61s, serves PLAIN page!
        chainDown = true;
        fakeNowMs += 30_000;
        const at30s = await resolveProfileHostView({
          tld: "testtld",
          label: "sailor01",
          communityName: "Harbor",
          communityOrigin: "https://club.testtld",
          lookup,
          chain: chainPort,
        });
        assert.equal(at30s.kind, "profile", "confirmed profile stays live within 60s outage cap");

        fakeNowMs += 32_000; // total 62s > 60s cap!
        const at62s = await resolveProfileHostView({
          tld: "testtld",
          label: "sailor01",
          communityName: "Harbor",
          communityOrigin: "https://club.testtld",
          lookup,
          chain: chainPort,
        });
        assert.equal(at62s.kind, "plain", "past 60s chain outage, profile host must show the plain page");
        chainDown = false;
        chainPort.clearCache();

        // Now trigger clear DURING async `readPublicProfile` -> MUST discard snapshot and show plain page!
        clearDuringRead = true;
        const racedView = await resolveProfileHostView({
          tld: "testtld",
          label: "sailor01",
          communityName: "Harbor",
          communityOrigin: "https://club.testtld",
          lookup,
          chain: chainPort,
        });
        assert.equal(racedView.kind, "plain", "clearing choice during async profile lookup must discard snapshot and return plain page");
      } finally {
        claimsDb.close();
      }

      // Re-select `sailor01.testtld` for DNS tests!
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ tld: "testtld", label: "sailor01" }),
        })).status,
        200,
      );

      // 3. DNS sync: clear DURING patch triggers immediate reconciliation retry in the same runOnce()!
      let clearedDuringPatch = false;
      let patchPasses = 0;
      const makeMultiRunner = (beforePatchTesttld?: (pass: number) => Promise<void>) =>
        new MultiTldZoneSyncRunner({
          config: parseMultiZoneSyncConfig({
            mode: "once",
            intervalSeconds: 60,
            claimsDbPath: sqlitePath,
            publishedDnsDbPath,
            rpcUrl: stack.rpcUrl,
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            maxSourceAgeSeconds: 900,
            pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-gap-key" },
            publishOptions: { deletionPolicy: "managed-only" },
            dsLifecycle: { network: "regtest", maxObservationAgeSeconds: 300 },
            zones: [
              {
                tld: "testtld",
                enumerateFromChain: true,
                zonePolicy: {
                  zone: "testtld.",
                  nameservers: ["ns1.testtld."],
                  glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
                  delegations: [{ name: "partner.testtld.", nameservers: ["ns1.partner.example."] }],
                  defaultProfileHost: {
                    ipv4Addresses: ["198.51.100.10"],
                    tlsaSpkiSha256: [keyMaterial.spkiSha256],
                    ttl: 300,
                  },
                },
              },
              {
                tld: "secondtld",
                enumerateFromChain: true,
                zonePolicy: {
                  zone: "secondtld.",
                  nameservers: ["ns1.secondtld."],
                  glue: [{ name: "ns1.secondtld.", type: "A", address: "198.51.100.10" }],
                  delegations: [{ name: "sub.secondtld.", nameservers: ["ns1.sub.example."] }],
                  defaultProfileHost: {
                    ipv4Addresses: ["198.51.100.10"],
                    tlsaSpkiSha256: [keyMaterial.spkiSha256],
                    ttl: 300,
                  },
                },
              },
            ],
          }),
          proofsForTld: (t) =>
            t === "testtld"
              ? makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)
              : makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
          sourceOptionsForTld: () => stack.sourceOptions,
          beforePatchForTld: (t) => (t === "testtld" ? beforePatchTesttld : undefined),
        });

      const runner1 = makeMultiRunner(async (pass) => {
        patchPasses = pass;
        if (pass === 1 && !clearedDuringPatch) {
          clearedDuringPatch = true;
          await fetch(`${server.url}/api/pirate-names/primary`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${tokA}` },
          });
        }
      });
      await runner1.runOnceAll();
      assert.equal(patchPasses, 2, "clearing choice during patch must trigger an immediate 2nd reconciliation pass");
      assert.equal(pdns.hasRr("testtld.", "sailor01.testtld.", "A"), false, "cleared label must be gone after immediate retry");
      assert.equal(pdns.hasRr("testtld.", "custom01.testtld.", "A", "203.0.113.11"), true, "custom on-chain A record preserved");
      assert.equal(pdns.hasRr("testtld.", "partner.testtld.", "NS", "ns1.partner.example."), true, "delegation preserved");
      assert.equal(pdns.hasRr("secondtld.", "mariner2.secondtld.", "A", "198.51.100.10"), true);
      assert.equal(pdns.hasRr("secondtld.", "_443._tcp.mariner2.secondtld.", "TLSA"), true);

      // 4. Crash/restart with DNS temporarily down + TLD retirement across restart!
      // Re-select sailor01.testtld and publish so both testtld & secondtld have published defaults in Table 4.
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ tld: "testtld", label: "sailor01" }),
        })).status,
        200,
      );
      const runner2 = makeMultiRunner();
      await runner2.runOnceAll();
      assert.equal(pdns.hasRr("testtld.", "sailor01.testtld.", "A", "198.51.100.10"), true);

      // Now clear sailor01.testtld AND retire `secondtld` while PowerDNS is DOWN (503)!
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${tokA}` },
        })).status,
        200,
      );
      await server.retireTld("secondtld");
      assert.deepEqual(server.listTlds().map((t) => t.tld), ["testtld"]);

      pdns.setDown(true);
      const outageResults = await runner2.runOnceAll();
      assert.equal(outageResults.testtld?.status, "error");
      assert.equal(outageResults.secondtld?.status, "error");

      // Simulate full process restart: brand new MultiTldZoneSyncRunner reading same claimsDbPath & publishedDnsDbPath!
      pdns.setDown(false);
      const restartedRunner = makeMultiRunner();
      await restartedRunner.runOnceAll();

      // Both stale defaults (sailor01.testtld AND retired secondtld's mariner2.secondtld) MUST be cleaned up!
      assert.equal(pdns.hasRr("testtld.", "sailor01.testtld.", "A"), false, "restart after DNS outage must clean cleared default A");
      assert.equal(pdns.hasRr("testtld.", "_443._tcp.sailor01.testtld.", "TLSA"), false, "restart after DNS outage must clean cleared default TLSA");
      assert.equal(pdns.hasRr("testtld.", "custom01.testtld.", "A", "203.0.113.11"), true, "custom record preserved on testtld");
      assert.equal(pdns.hasRr("testtld.", "partner.testtld.", "NS", "ns1.partner.example."), true, "delegation preserved on testtld");

      assert.equal(pdns.hasRr("secondtld.", "mariner2.secondtld.", "A"), false, "retired TLD managed default A removed after restart");
      assert.equal(pdns.hasRr("secondtld.", "_443._tcp.mariner2.secondtld.", "TLSA"), false, "retired TLD managed default TLSA removed after restart");
      assert.equal(pdns.hasRr("secondtld.", "custom02.secondtld.", "A", "203.0.113.22"), true, "custom on-chain record preserved on retired TLD");
      assert.equal(pdns.hasRr("secondtld.", "sub.secondtld.", "NS", "ns1.sub.example."), true, "delegation preserved on retired TLD");
      assert.deepEqual(restartedRunner.tlds(), ["testtld"], "retired TLD runner detached once cleanup succeeded");

      // Restart profile host with static config still naming BOTH testtld & secondtld -> retired secondtld stays excluded!
      const restartedHost = await startPirateProfileHost({
        mode: "caddy-loopback",
        host: "127.0.0.1",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        allowedTlds: ["testtld", "secondtld"],
        claimsDbPath: sqlitePath,
        keyMaterial,
        lookup: createCommunityApiProfileHostLookup({
          claimsDbPath: sqlitePath,
          communityOrigin: "https://club.testtld",
          fetch: async () => new Response(JSON.stringify({ profile: { displayName: "Should Not Show" }, items: [] }), { status: 200 }),
        }),
        chain: createV4ProfileChainPort(stack.sourceOptions, { freshTtlMs: 0, staleGraceMs: 0 }),
      });
      try {
        assert.deepEqual(restartedHost.allowedTlds(), ["testtld"], "retired TLD must stay retired across profile-host restart");
        const retiredCertRes = await fetch(`${restartedHost.certUrl}?server_name=mariner2.secondtld`);
        assert.equal(retiredCertRes.status, 204, "retired TLD must return 204 from Caddy cert endpoint");
      } finally {
        await restartedHost.close();
      }
    } finally {
      await server.close();
    }
  } finally {
    await pdns.close();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.5 (REVIEW-13 points 1, 2, 3, 4): claim choice decided once, uncertainty retry, pre-quote clear, server background finisher, 1000-block RPC budget, mid-catchup TLD enrollment, and non-blocking /holdings", { timeout: 120_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-v5-p2-r13a-");
  const sqlitePath = join(tmpDir, "claims.sqlite");

  // Programmable JSON-RPC proxy to count calls, freeze safe block, inject mid-catchup hooks, and gate getLogs!
  const counts = { eth_getBlockByNumber: 0, eth_getLogs: 0 };
  let frozenSafeHex: Hex | null = null;
  let onGetLogsHook: (() => Promise<void>) | null = null;
  let failAllEthCalls = false;
  let getLogsGate: Promise<void> | null = null;
  const rpcServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsed = JSON.parse(rawBody) as
      | { id: unknown; method: string; params?: unknown[] }
      | Array<{ id: unknown; method: string; params?: unknown[] }>;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (item.method === "eth_getBlockByNumber") counts.eth_getBlockByNumber += 1;
      if (item.method === "eth_getLogs") {
        counts.eth_getLogs += 1;
        if (onGetLogsHook) {
          const hook = onGetLogsHook;
          onGetLogsHook = null;
          await hook();
        }
        if (getLogsGate) await getLogsGate;
      }
    }
    if (failAllEthCalls && list.some((i) => i.method === "eth_call")) {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "injected_rpc_failure" }));
      return;
    }
    const rewritten = list.map((item) => {
      if (frozenSafeHex && item.method === "eth_getBlockByNumber" && Array.isArray(item.params) && item.params[0] === "safe") {
        return { ...item, params: [frozenSafeHex, item.params[1] ?? false] };
      }
      return item;
    });
    const upstream = await fetch(stack.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(Array.isArray(parsed) ? rewritten : rewritten[0]),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", r));
  const rpcAddr = rpcServer.address();
  assert.ok(rpcAddr && typeof rpcAddr !== "string");
  const proxyRpcUrl = `http://127.0.0.1:${rpcAddr.port}`;
  const proxySourceOptions = async () => ({ ...(await stack.sourceOptions()), rpcUrl: proxyRpcUrl });

  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r13a-t1", scopeTag: "r13a-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r13a-t2", scopeTag: "r13a-s2" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const authorA = `0x${"a1".repeat(32)}` as Hex;
    const authorB = `0x${"b2".repeat(32)}` as Hex;
    const authorC = `0x${"c3".repeat(32)}` as Hex;

    let onQuoteHook: (() => Promise<void>) | null = null;
    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
      async verifyScope() {
        if (onQuoteHook) {
          const fn = onQuoteHook;
          onQuoteHook = null;
          await fn();
        }
        return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
    });

    // Mint an early gift `midgift.secondtld` BEFORE `secondtld` is enrolled (for Point 3!).
    const chain = makeChain(stack.rpcUrl);
    const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
    const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });
    const giftPlan = await planOperatorGiftV5(await stack.sourceOptions(), {
      tld: "secondtld",
      label: "midgift1",
      recipient: stack.accounts.memberA.address,
    });
    assert.equal(giftPlan.status, "gift_ready");
    await executePlannedRegistryActions(giftPlan.actions, async (action) => {
      const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      await stack.publicClient.waitForTransactionReceipt({ hash });
      return hash;
    });
    await stack.settle();

    // Start claim server with ONLY `testtld` enrolled and default startup+timer indexer (Point 4: 1s timer).
    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [{ tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true }],
        sqlitePath,
        rpcUrl: proxyRpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2-r13a-budget")),
          budgetLimitWei: 10n * 10n ** 18n,
        },
        auth: {
          audience: "pirate-claim-r13a",
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [{ issuer: "club.local", communityId, keyId: "k1", publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
        indexerIntervalSeconds: 1,
      },
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: proxySourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const mintToken = async (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(
        keys.privateKeyPem,
        {
          iss: "club.local",
          aud: "pirate-claim-r13a",
          communityId,
          subjectId,
          authorId,
          recipient,
          wallets: [recipient],
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 240,
        },
        "k1",
      );

    try {
      const tokA = await mintToken("acct-a", authorA, stack.accounts.memberA.address);
      const tokB = await mintToken("acct-b", authorB, stack.accounts.memberB.address);
      const tokC = await mintToken("acct-c", authorC, stack.accounts.holderC.address);

      // Point 4 (startup catch-up): wait briefly for launch catch-up to settle on initial blocks.
      for (let i = 0; i < 30; i++) {
        const h = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
          headers: { authorization: `Bearer ${tokA}` },
        })).json()) as MemberHoldingsViewV5;
        if (h.indexUpToDate) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // --- Point 3: TLD added DURING chunked catch-up MUST NOT lose its history! ---
      await stack.testClient.mine({ blocks: 8 });
      let addedMidChunk = false;
      onGetLogsHook = async () => {
        if (addedMidChunk) return;
        addedMidChunk = true;
        await server.addTld(
          { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
          { proofs: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash) },
        );
      };
      await server.syncHoldingsIndex({ chunkBlocks: 2n });
      assert.equal(addedMidChunk, true, "secondtld must have been enrolled mid-catchup");
      const checkMidDb = openReadOnlyClaimsDb(sqlitePath);
      try {
        const midState = checkMidDb.readIndexedLabelsForTld("secondtld");
        assert.equal(
          midState.ready,
          false,
          "TLD added mid-catchup must NOT have backfilled_block falsely advanced before backfill",
        );
      } finally {
        checkMidDb.close();
      }
      // Next sync MUST backfill secondtld from deploymentBlock and discover `midgift1.secondtld`!
      const backfillRes = await server.syncHoldingsIndex();
      assert.ok(backfillRes.backfilledTlds.includes("secondtld"));
      const checkAfterDb = openReadOnlyClaimsDb(sqlitePath);
      try {
        const afterState = checkAfterDb.readIndexedLabelsForTld("secondtld");
        assert.equal(afterState.ready, true);
        assert.ok(afterState.labels.includes("midgift1"), "earlier gift on mid-catchup TLD must be recovered");
      } finally {
        checkAfterDb.close();
      }

      // --- Point 2: 1,000 empty blocks MUST NOT ask for every block! ---
      await stack.testClient.mine({ blocks: 1000 });
      counts.eth_getBlockByNumber = 0;
      counts.eth_getLogs = 0;
      const sync1000 = await server.syncHoldingsIndex();
      assert.equal(sync1000.chunksProcessed, 1, "1000 empty blocks must fit inside one 2000-block chunk");
      assert.equal(counts.eth_getLogs, 1, "1000 empty blocks must need only 1 eth_getLogs call");
      assert.ok(
        counts.eth_getBlockByNumber <= 5,
        `1000 empty blocks must NOT fetch every block (got ${counts.eth_getBlockByNumber} eth_getBlockByNumber calls)`,
      );

      // --- Point 4 (non-blocking /holdings and /received while catch-up is blocked/slow!) ---
      // Start a blocked background sync while an unbackfilled state exists (or while index catch-up
      // is gated on `eth_getLogs`): `/holdings` and `/received` answer immediately from DB with 0 waits!
      await stack.testClient.mine({ blocks: 5 });
      let releaseLogs!: () => void;
      getLogsGate = new Promise<void>((r) => { releaseLogs = r; });
      const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "r13a-t3", scopeTag: "r13a-s3" });
      await server.addTld(
        { tld: "thirdtld", authorization: tld3.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
      );
      const blockedSyncPromise = server.syncHoldingsIndex();
      const tStart = Date.now();
      const [nonBlockHoldingsRes, nonBlockReceivedRes] = await Promise.all([
        fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } }),
        fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokA}` } }),
      ]);
      const elapsedMs = Date.now() - tStart;
      assert.equal(nonBlockHoldingsRes.status, 200);
      assert.equal(nonBlockReceivedRes.status, 200);
      const nbHoldings = (await nonBlockHoldingsRes.json()) as MemberHoldingsViewV5;
      const nbReceived = (await nonBlockReceivedRes.json()) as MemberReceivedViewV5;
      assert.equal(nbHoldings.indexUpToDate, false, "/holdings while behind must immediately report indexUpToDate=false");
      assert.equal(nbReceived.indexUpToDate, false, "/received while behind must immediately report indexUpToDate=false");
      assert.ok(elapsedMs < 3000, `/holdings must not wait for blocked catch-up (took ${elapsedMs}ms)`);
      releaseLogs();
      getLogsGate = null;
      await blockedSyncPromise;
      await server.retireTld("thirdtld");

      // --- Point 1a (proven bug): claim choice is decided ONCE! ---
      // Choose `firstpick.testtld`, claim `secondpk.secondtld` with selectAsPrimary: true (skipped),
      // transfer `firstpick.testtld` away, then read `secondpk` status & /mine -> `secondpk` stays private!
      const cFirst = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r13-p1-first-00001", label: "firstpick", tld: "testtld", selectAsPrimary: true }),
      })).json()) as PirateClaimView;
      assert.equal(cFirst.state, "consumed");
      const cSecond = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r13-p1-second-0001", label: "secondpk", tld: "secondtld", selectAsPrimary: true }),
      })).json()) as PirateClaimView;
      assert.equal(cSecond.state, "consumed");
      const checkDecDb = openClaimsSqliteD1(sqlitePath);
      try {
        assert.equal(await readClaimPrimaryChoiceDecision(checkDecDb.db, cFirst.requestId), "applied");
        assert.equal(await readClaimPrimaryChoiceDecision(checkDecDb.db, cSecond.requestId), "skipped");
      } finally {
        checkDecDb.close();
      }
      // Send `firstpick.testtld` away!
      const firstTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "firstpick"), 1n);
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, firstTokenId],
        }),
      });
      await stack.settle();
      await server.syncHoldingsIndex();
      // Read the old `secondpk` claim status AND `/mine`!
      const readOldClaim = await fetch(`${server.url}/api/pirate-names/claims/${cSecond.requestId}`, {
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(readOldClaim.status, 200);
      const readMine = await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(readMine.status, 200);
      const priAfterOldRead = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: unknown };
      assert.equal(priAfterOldRead.primary, null, "reading a previously skipped claim must NEVER publish secondpk");

      // --- Point 1b: unreadable existing choice during first confirmation decides NOTHING and retries later! ---
      const cB1 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r13-p1b-first-0001", label: "betaone1", tld: "testtld", selectAsPrimary: true }),
      })).json()) as PirateClaimView;
      assert.equal(cB1.state, "consumed");
      await server.syncHoldingsIndex();
      const cB2 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r13-p1b-second-001", label: "betatwo2", tld: "secondtld", selectAsPrimary: false }),
      })).json()) as PirateClaimView;
      assert.equal(cB2.state, "consumed");
      // Simulate unreadable chain during decision of a synthetic wish for `betatwo2`:
      const decDb = openClaimsSqliteD1(sqlitePath);
      try {
        failAllEthCalls = true;
        const uncertain = await applyClaimAttachedPrimaryChoiceV5({
          db: decDb.db,
          communityId,
          subjectId: "club.local:acct-b",
          authorId: authorB,
          requestId: cB2.requestId,
          tld: "secondtld",
          label: "betatwo2",
          recipient: stack.accounts.memberB.address,
          tokenId: BigInt(cB2.receipt!.tokenId),
          generation: BigInt(cB2.receipt!.generation),
          claimTimeSelectionRevision: 1,
          sourceOptions: proxySourceOptions,
        });
        assert.equal(uncertain.outcome, "uncertain", "unreadable chain must return uncertain and decide nothing");
        assert.equal(
          await readClaimPrimaryChoiceDecision(decDb.db, cB2.requestId),
          null,
          "uncertain check must not record applied or skipped",
        );
        // Existing choice `betaone1` must still be intact!
        failAllEthCalls = false;
        const priB = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
          headers: { authorization: `Bearer ${tokB}` },
        })).json()) as { primary: { name: string } | null };
        assert.equal(priB.primary?.name, "betaone1.testtld", "unreadable existing choice must not be overwritten");
        // Retry once chain is reachable -> now conclusively skipped!
        const decidedLater = await applyClaimAttachedPrimaryChoiceV5({
          db: decDb.db,
          communityId,
          subjectId: "club.local:acct-b",
          authorId: authorB,
          requestId: cB2.requestId,
          tld: "secondtld",
          label: "betatwo2",
          recipient: stack.accounts.memberB.address,
          tokenId: BigInt(cB2.receipt!.tokenId),
          generation: BigInt(cB2.receipt!.generation),
          claimTimeSelectionRevision: 1,
          sourceOptions: proxySourceOptions,
        });
        assert.equal(decidedLater.outcome, "skipped");
        assert.equal(await readClaimPrimaryChoiceDecision(decDb.db, cB2.requestId), "skipped");
      } finally {
        failAllEthCalls = false;
        decDb.close();
      }

      // --- Point 1c: clear DURING initial quote BEFORE claim persists is honored (revision read before quote)! ---
      onQuoteHook = async () => {
        const del = await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${tokC}` },
        });
        assert.equal(del.status, 200);
      };
      const cClearDuringQuote = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r13-p1c-quote-0001",
          label: "clearquote",
          tld: "testtld",
          selectAsPrimary: true,
        }),
      })).json()) as PirateClaimView;
      assert.equal(cClearDuringQuote.state, "consumed");
      const priCAfterQuoteClear = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokC}` },
      })).json()) as { primary: unknown };
      assert.equal(
        priCAfterQuoteClear.primary,
        null,
        "clearing during initial quote must advance revision past pre-quote baseline so claim choice is skipped",
      );

      // --- Point 1d: server finishes pending claim with wish ITSELF via background timer (member never polls)! ---
      const currentBlock = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      frozenSafeHex = `0x${currentBlock.toString(16)}` as Hex;
      const pendingClaimRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r13-p1d-bg-000001",
          label: "bgfinish1",
          tld: "secondtld",
          selectAsPrimary: true,
        }),
      });
      assert.equal(pendingClaimRes.status, 200);
      const pendingClaim = (await pendingClaimRes.json()) as PirateClaimView;
      assert.equal(pendingClaim.state, "pending", "claim must return pending while safe block is behind");

      server.services.get("secondtld")!.config.isWalletLinked = async (subject, wallet) =>
        subject === "club.local:acct-c" && wallet === stack.accounts.holderC.address;
      // Unfreeze safe block (member NEVER calls GET /claims/:id or GET /mine!).
      frozenSafeHex = null;
      let autoApplied = false;
      for (let i = 0; i < 40; i++) {
        const priAuto = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
          headers: { authorization: `Bearer ${tokC}` },
        })).json()) as { primary: { name: string } | null };
        if (priAuto.primary?.name === "bgfinish1.secondtld") {
          autoApplied = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(
        autoApplied,
        true,
        "server background loop must finish pending selectAsPrimary claim without member keeping page open",
      );
    } finally {
      frozenSafeHex = null;
      failAllEthCalls = false;
      getLogsGate = null;
      await server.close();
    }
  } finally {
    await new Promise<void>((r) => rpcServer.close(() => r()));
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.6 (REVIEW-13 points 5, 6, 7, 9, 10, 11 + mutation gaps): DNS index hash fallback & orphan cleanup, startup scope refusal, chain-down /holdings without RPC URL leak, atomic TLD retirement & empty /mine, profile sequential check + expiry + 15s cache + recordVersion + 60s cap, and mandatory DNS storage", { timeout: 120_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdns = await startToggleablePowerDnsApi("p2-r13b-key");
  const tmpDir = makeTempDir("pirate-v5-p2-r13b-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  const publishedDnsDbPath = join(tmpDir, "published-dns.sqlite");

  // RPC proxy with a SECRET path segment (Point 7: MUST NEVER leak in any HTTP error response!).
  let rpcDown = false;
  const secretRpcPath = "/v2/SECRET-RPC-KEY-999";
  const secretRpcServer = createServer(async (req, res) => {
    if (rpcDown) {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const upstream = await fetch(stack.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.concat(chunks),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((r) => secretRpcServer.listen(0, "127.0.0.1", r));
  const secretRpcAddr = secretRpcServer.address();
  assert.ok(secretRpcAddr && typeof secretRpcAddr !== "string");
  const secretRpcUrl = `http://127.0.0.1:${secretRpcAddr.port}${secretRpcPath}`;
  const secretSourceOptions = async () => ({ ...(await stack.sourceOptions()), rpcUrl: secretRpcUrl });

  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r13b-t1", scopeTag: "r13b-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r13b-t2", scopeTag: "r13b-s2" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const keyMaterial = generateProfileHostKeyPair();
    const authorA = `0x${"a1".repeat(32)}` as Hex;
    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
    });

    const baseServerConfig = {
      host: "127.0.0.1",
      port: 0,
      tld: "testtld",
      tlds: [
        { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
        { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
      ],
      sqlitePath,
      rpcUrl: secretRpcUrl,
      source: stack.source,
      expectedSourceSha256: sharedSourceSha256V4(stack.source),
      maxSourceAgeSeconds: 900,
      authorization: tld1.scopeAuth,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("p2-r13b-budget")),
        budgetLimitWei: 10n * 10n ** 18n,
      },
      auth: {
        audience: "pirate-claim-r13b",
        maxTokenLifetimeSeconds: 300,
        clockSkewSeconds: 30,
        issuers: [{ issuer: "club.local", communityId, keyId: "k1", publicKeyPem: keys.publicKeyPem }],
      },
      suggestMaxAttempts: 5,
    };

    const server = await startPirateNameClaimServer({
      config: baseServerConfig,
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: secretSourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
    });

    const tokA = await signEd25519ClaimAuthToken(
      keys.privateKeyPem,
      {
        iss: "club.local",
        aud: "pirate-claim-r13b",
        communityId,
        subjectId: "acct-a",
        authorId: authorA,
        recipient: stack.accounts.memberA.address,
        wallets: [stack.accounts.memberA.address],
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 240,
      },
      "k1",
    );

    try {
      // --- Point 6: startup scope check refuses mismatched community/registry/deployBlock across ALL processes! ---
      const wrongCommunity = keccak256(stringToHex("wrong-community-scope"));
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            config: {
              ...baseServerConfig,
              authorization: { ...tld1.scopeAuth, communityId: wrongCommunity },
              tlds: [{ tld: "testtld", authorization: { ...tld1.scopeAuth, communityId: wrongCommunity }, claimsEnabled: true }],
              auth: {
                audience: "pirate-claim-r13b",
                maxTokenLifetimeSeconds: 300,
                clockSkewSeconds: 30,
                issuers: [{ issuer: "club.local", communityId: wrongCommunity, keyId: "k1", publicKeyPem: keys.publicKeyPem }],
              },
            },
            proofsByTld: new Map([["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)]]),
            signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
            submitterAddress: stack.accounts.submitter.address,
            signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
            sourceOptions: secretSourceOptions,
            startIndexerOnLaunch: false,
            indexerIntervalSeconds: 0,
          }),
        /indexer_scope_mismatch/,
        "claim server must refuse to start when claims DB is bound to a different communityId",
      );

      await assert.rejects(
        () =>
          startPirateProfileHost({
            mode: "caddy-loopback",
            host: "127.0.0.1",
            communityName: "Harbor",
            communityOrigin: "https://club.testtld",
            claimsDbPath: sqlitePath,
            expectedScope: {
              communityId: wrongCommunity,
              chainId: stack.source.chainId,
              registry: stack.source.registry,
              deploymentBlock: stack.source.deployment.blockNumber,
            },
            keyMaterial,
            lookup: createCommunityApiProfileHostLookup({
              claimsDbPath: sqlitePath,
              communityOrigin: "https://club.testtld",
              fetch: async () => new Response("{}", { status: 200 }),
            }),
            chain: createV4ProfileChainPort(secretSourceOptions, { freshTtlMs: 0, staleGraceMs: 0 }),
          }),
        /indexer_scope_mismatch/,
        "profile host must refuse to start on DB scope mismatch",
      );

      assert.throws(
        () =>
          new MultiTldZoneSyncRunner({
            config: parseMultiZoneSyncConfig({
              mode: "once",
              intervalSeconds: 60,
              communityId: wrongCommunity,
              claimsDbPath: sqlitePath,
              publishedDnsDbPath,
              rpcUrl: secretRpcUrl,
              source: stack.source,
              expectedSourceSha256: sharedSourceSha256V4(stack.source),
              pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r13b-key" },
              publishOptions: { deletionPolicy: "managed-only" },
              zones: [
                {
                  tld: "testtld",
                  zonePolicy: {
                    zone: "testtld.",
                    nameservers: ["ns1.testtld."],
                    glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
                    defaultProfileHost: { ipv4Addresses: ["198.51.100.10"], tlsaSpkiSha256: [keyMaterial.spkiSha256], ttl: 300 },
                  },
                },
              ],
            }),
            proofsForTld: () => makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          }),
        /indexer_scope_mismatch/,
        "DNS zone runner must refuse to start on DB scope mismatch",
      );

      // --- Point 11: refuse to start DNS hosting without durable storage for published labels! ---
      const zonePolicyHosting = {
        zone: "testtld.",
        nameservers: ["ns1.testtld."],
        glue: [{ name: "ns1.testtld.", type: "A" as const, address: "198.51.100.10" }],
        defaultProfileHost: { ipv4Addresses: ["198.51.100.10"], tlsaSpkiSha256: [keyMaterial.spkiSha256], ttl: 300 },
      };
      assert.throws(
        () =>
          new SignedZoneSyncRunner({
            config: parseZoneSyncConfig({
              mode: "once",
              intervalSeconds: 60,
              tld: "testtld",
              claimsDbPath: sqlitePath,
              rpcUrl: secretRpcUrl,
              source: stack.source,
              expectedSourceSha256: sharedSourceSha256V4(stack.source),
              pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r13b-key" },
              publishOptions: { deletionPolicy: "managed-only" },
              zonePolicy: zonePolicyHosting,
            }),
            proofs: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          }),
        /published_dns_storage_required/,
        "SignedZoneSyncRunner must refuse DNS hosting without durable publishedDnsDbPath/stateFilePath/claimsDb",
      );
      assert.throws(
        () =>
          new MultiTldZoneSyncRunner({
            config: parseMultiZoneSyncConfig({
              mode: "once",
              intervalSeconds: 60,
              claimsDbPath: sqlitePath,
              rpcUrl: secretRpcUrl,
              source: stack.source,
              expectedSourceSha256: sharedSourceSha256V4(stack.source),
              pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r13b-key" },
              publishOptions: { deletionPolicy: "managed-only" },
              zones: [{ tld: "testtld", zonePolicy: zonePolicyHosting }],
            }),
            proofsForTld: () => makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          }),
        /published_dns_storage_required/,
        "MultiTldZoneSyncRunner must refuse DNS hosting without durable publishedDnsDbPath/stateFilePath/claimsDb",
      );

      // Claim and select `sailor01.testtld`, sync index, and publish in DNS.
      const claim1 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r13b-claim-sailor1", label: "sailor01", tld: "testtld", selectAsPrimary: true }),
      })).json()) as PirateClaimView;
      assert.equal(claim1.state, "consumed");
      await server.syncHoldingsIndex();

      const makeDnsRunner = () =>
        new MultiTldZoneSyncRunner({
          config: parseMultiZoneSyncConfig({
            mode: "once",
            intervalSeconds: 60,
            communityId,
            claimsDbPath: sqlitePath,
            publishedDnsDbPath,
            rpcUrl: secretRpcUrl,
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r13b-key" },
            publishOptions: { deletionPolicy: "managed-only" },
            zones: [{ tld: "testtld", zonePolicy: zonePolicyHosting }],
          }),
          proofsForTld: () => makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          sourceOptionsForTld: () => secretSourceOptions,
        });

      const dnsRunner = makeDnsRunner();
      await dnsRunner.runOnce("testtld");
      assert.equal(pdns.hasRr("testtld.", "sailor01.testtld.", "A", "198.51.100.10"), true);

      // --- Point 5: DNS compares saved index block hash with chain; mismatch falls back to full scan! ---
      const snapBranch = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      await stack.testClient.mine({ blocks: 3 });
      await server.syncHoldingsIndex();
      // Revert to snapshot and gift `branchnew.testtld` at the EXACT same safe height (new block hash!),
      // WITHOUT syncing the index -> index still holds the old branch's block_hash and does NOT know `branchnew`!
      assert.equal(await stack.testClient.request({ method: "evm_revert" as never, params: [snapBranch] as never }), true);
      const chain = makeChain(stack.rpcUrl);
      const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
      const branchGift = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "testtld",
        label: "branchnew",
        recipient: stack.accounts.memberB.address,
      });
      assert.equal(branchGift.status, "gift_ready");
      await executePlannedRegistryActions(branchGift.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      // Set an on-chain A record on `branchnew.testtld` so DNS publishes it ONLY if full scan discovers `branchnew`!
      const branchTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "branchnew"), 1n);
      const wMemberB = createWalletClient({ chain, account: stack.accounts.memberB, transport: http(stack.rpcUrl) });
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberB.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setRecord",
          args: [branchTokenId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("203.0.113.77")] })],
        }),
      });
      await stack.settle();
      // Verify index genuinely does NOT list `branchnew` yet!
      const roIdx = openReadOnlyClaimsDb(sqlitePath);
      try {
        assert.equal(roIdx.readIndexedLabelsForTld("testtld").labels.includes("branchnew"), false);
      } finally {
        roIdx.close();
      }
      await dnsRunner.runOnce("testtld");
      assert.equal(
        pdns.hasRr("testtld.", "branchnew.testtld.", "A", "203.0.113.77"),
        true,
        "DNS must detect saved index hash mismatch and fall back to full scan to discover branchnew.testtld",
      );

      // Re-sync index cleanly to canonical branch.
      await server.syncHoldingsIndex();

      // --- Mutation Gap #4: DNS removes a label it published earlier that is NO LONGER in the index! ---
      const mutDb = openClaimsSqliteD1(sqlitePath);
      try {
        await mutDb.db.prepare("DELETE FROM pirate_v5_tokens WHERE label = 'sailor01'").run();
        await mutDb.db
          .prepare("UPDATE pirate_v5_selected_handles SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL, generation=NULL, expected_record_version=NULL, chosen_wallet=NULL, selection_revision=selection_revision+1 WHERE subject_id='club.local:acct-a'")
          .run();
      } finally {
        mutDb.close();
      }
      await dnsRunner.runOnce("testtld");
      assert.equal(
        pdns.hasRr("testtld.", "sailor01.testtld.", "A"),
        false,
        "DNS must remove a previously published label even when it is no longer in pirate_v5_tokens",
      );
      assert.equal(pdns.hasRr("testtld.", "_443._tcp.sailor01.testtld.", "TLSA"), false);

      // Re-sync & re-select `sailor01.testtld` for Points 7 & 9!
      const fixDb = openClaimsSqliteD1(sqlitePath);
      try {
        await fixDb.db.prepare("DELETE FROM pirate_v5_indexed_blocks").run();
      } finally {
        fixDb.close();
      }
      await server.syncHoldingsIndex();
      const reSel = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "sailor01" }),
      });
      assert.equal(reSel.status, 200);

      // --- Point 7: unreachable chain -> worker sync marks index stale, /holdings & /received
      //     answer from DB with 200 and indexUpToDate=false; 503 on chain routes NEVER leaks RPC URL! ---
      rpcDown = true;
      await server.syncHoldingsIndex().catch(() => {});
      const downHoldingsRes = await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(downHoldingsRes.status, 200, "chain unreachable must NOT 503 member's /holdings");
      const downHoldings = (await downHoldingsRes.json()) as MemberHoldingsViewV5;
      assert.equal(downHoldings.indexUpToDate, false);
      assert.equal(downHoldings.holdings.some((h) => h.name === "sailor01.testtld"), true);
      assert.equal(downHoldings.primary?.name, "sailor01.testtld");

      const downReceivedRes = await fetch(`${server.url}/api/pirate-names/received`, {
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(downReceivedRes.status, 200, "chain unreachable must NOT 503 member's /received");
      const downReceived = (await downReceivedRes.json()) as MemberReceivedViewV5;
      assert.equal(downReceived.indexUpToDate, false);

      // Check 503 responses on chain-dependent routes leak ZERO RPC URL / secret / request body!
      const leakChecks = await Promise.all([
        fetch(`${server.url}/api/pirate-names/primary`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ tld: "testtld", label: "sailor01" }),
        }),
        fetch(`${server.url}/api/pirate-names/quote?tld=testtld&label=anothername`, {
          headers: { authorization: `Bearer ${tokA}` },
        }),
        fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
          body: JSON.stringify({ idempotencyKey: "r13b-down-claim-01", label: "anothername", tld: "secondtld" }),
        }),
      ]);
      for (const r of leakChecks) {
        assert.equal(r.status, 503);
        const bodyText = await r.text();
        assert.equal(bodyText.includes("SECRET-RPC-KEY-999"), false, `503 leaked secret RPC key: ${bodyText}`);
        assert.equal(bodyText.includes("127.0.0.1"), false, `503 leaked RPC host: ${bodyText}`);
        assert.equal(/https?:\/\//i.test(bodyText), false, `503 leaked URL: ${bodyText}`);
        assert.equal(/request body/i.test(bodyText), false, `503 leaked request body: ${bodyText}`);
      }
      rpcDown = false;

      // --- Point 9 + Mutation Gap #5: closing claims keeps choices; retiring clears choices atomically so
      //     re-adding does NOT bring them back; choice on retired TLD does not count; /mine works with 0 TLDs! ---
      await server.setClaimsEnabled("testtld", false);
      const priWhileClosed = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: { name: string } | null };
      assert.equal(priWhileClosed.primary?.name, "sailor01.testtld", "closing claims must keep chosen handles intact");

      // Mutation gap #6: server has NO `isWalletLinked` callback; `reconcileWalletUnlink` itself clears
      // the choice directly, and profile/primary both drop immediately even without a separate link check!
      const unlinkNoLinkCheck = await server.reconcileWalletUnlink("club.local:acct-a", [
        stack.accounts.memberB.address,
      ]);
      assert.equal(unlinkNoLinkCheck, true, "reconcileWalletUnlink must clear choice without isWalletLinked");
      const priAfterDirectUnlink = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: unknown };
      assert.equal(priAfterDirectUnlink.primary, null, "cleared choice must not return even when original wallet is still in token");
      // Deliver the complete relink before the explicit re-selection used to test retirement.
      await server.reconcileWalletUnlink("club.local:acct-a", [stack.accounts.memberA.address, stack.accounts.memberB.address]);
      const afterRelink = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { selectionRevision: number };
      const reSelBeforeRetire = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "sailor01", expectedSelectionRevision: afterRelink.selectionRevision }),
      });
      assert.equal(reSelBeforeRetire.status, 200);

      await server.retireTld("testtld");
      // Verify DB row itself was cleared atomically on retirement!
      const retDb = openClaimsSqliteD1(sqlitePath);
      try {
        const selRow = await retDb.db
          .prepare("SELECT status, tld FROM pirate_v5_selected_handles WHERE subject_id='club.local:acct-a'")
          .first<{ status: string; tld: string | null }>();
        assert.equal(selRow?.status, "cleared", "retiring a TLD must clear its chosen handles in the same DB step");

        // Mutation gap #5: even if a row directly points at a retired TLD, it MUST NOT count!
        await retDb.db
          .prepare(
            `UPDATE pirate_v5_selected_handles
             SET status='selected', tld='testtld', namespace_id=?, label='sailor01',
                 token_id=?, generation='1', expected_record_version='0', chosen_wallet=?
             WHERE subject_id='club.local:acct-a'`,
          )
          .bind(
            tld1.namespaceId.toLowerCase(),
            sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor01"), 1n).toString(),
            stack.accounts.memberA.address.toLowerCase(),
          )
          .run();
        const handlesOnRetired = await listSelectedHandlesForName(retDb.db, "testtld", "sailor01", communityId);
        assert.equal(handlesOnRetired.length, 0, "choice on retired TLD must never count");
        const priRetired = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
          headers: { authorization: `Bearer ${tokA}` },
        })).json()) as { primary: unknown };
        assert.equal(priRetired.primary, null, "/primary must not count a choice on a retired TLD");
        // Now re-run retireStoredTld so DB row is cleared again before re-adding!
        await retireStoredTld(retDb.db, "testtld");
      } finally {
        retDb.close();
      }

      // Re-add `testtld`: old choice MUST NOT come back!
      await server.addTld(
        { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash) },
      );
      const priAfterReadd = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: unknown };
      assert.equal(priAfterReadd.primary, null, "re-adding a retired TLD must NOT bring back old choices");

      // Retire ALL remaining TLDs -> `/mine` MUST return 200 with empty list (not crash on empty array)!
      await server.retireTld("testtld");
      await server.retireTld("secondtld");
      assert.equal(server.listTlds().length, 0);
      const mineEmptyRes = await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokA}` },
      });
      assert.equal(mineEmptyRes.status, 200, "/mine must work with no TLD left");
      const mineEmpty = (await mineEmptyRes.json()) as { claim: unknown; tlds: unknown[] };
      assert.equal(mineEmpty.claim, null);
      assert.deepEqual(mineEmpty.tlds, []);

      // --- Point 10 + Mutation Gaps #2 & #3: profile host sequential recheck, expiry cap, 15s second check,
      //     recordVersion mismatch -> plain, and staleGraceMs > 60s cut to 60s! ---
      let fakeClockMs = 1_800_000_000_000;
      const baseExpirySec = BigInt(Math.floor(fakeClockMs / 1000)) + 20n; // expires in 20s
      let mockChainCalls = 0;
      let mockChainDown = false;
      let mockRecordVersion = 0n;
      let onChainCall: ((callNum: number) => void) | null = null;
      let mockCandidatePresent = true;
      let mockSelectionRev = 1;

      const innerChain = {
        async observeOwnership(): Promise<OnChainNameOwnership> {
          mockChainCalls += 1;
          onChainCall?.(mockChainCalls);
          if (mockChainDown) throw new Error("rpc_down");
          return {
            active: true,
            holder: stack.accounts.memberA.address,
            tokenId: 123n,
            generation: 1n,
            expiresAt: baseExpirySec,
            recordVersion: mockRecordVersion,
          };
        },
      };
      // Configure staleGraceMs ABOVE 60s (120s) AND freshTtlMs ABOVE 15s (30s) to test BOTH caps!
      const cappedChain = createCachedProfileChainPort(innerChain, {
        freshTtlMs: 30_000,
        staleGraceMs: 120_000,
        outageCooldownMs: 0,
        nowMs: () => fakeClockMs,
      });
      let profileFetchAdvancesMs = 0;
      const mockLookup = {
        async findSelectedHandles() {
          if (!mockCandidatePresent) return [];
          return [
            {
              tld: "testtld",
              label: "sailor01",
              claimedWallet: stack.accounts.memberA.address,
              authorId: authorA,
              tokenId: "123",
              subjectId: "acct-a",
              expectedRecordVersion: "0",
              selectionRevision: mockSelectionRev,
              chosenAtMs: 1000,
            },
          ];
        },
        async findClaimedName() {
          const list = await this.findSelectedHandles();
          return list[0] ?? null;
        },
        async readPublicProfile(): Promise<MemberProfileSummary | null> {
          fakeClockMs += profileFetchAdvancesMs;
          return { displayName: "Harbor Host", bio: "Live", posts: [] };
        },
      };

      // 10a. Second check reuses <=15s cached answer: 1st visit = 1 chain call, 2nd visit at +5s = 0 chain calls!
      const v1 = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(v1.kind, "profile");
      assert.equal(mockChainCalls, 1, "second check within 15s must reuse cached answer (1 chain call total on visit 1)");
      fakeClockMs += 5_000;
      const v2 = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(v2.kind, "profile");
      assert.equal(mockChainCalls, 1, "repeat visit within 15s must make 0 additional chain calls");

      // 10b. If profile fetch makes the cached answer > 15s old (even though freshTtlMs=30s!), second check refreshes,
      //      AND a clear arriving DURING that second chain check is caught because readCandidates runs AFTER it!
      cappedChain.clearCache();
      mockChainCalls = 0;
      fakeClockMs = 1_800_000_000_000;
      profileFetchAdvancesMs = 16_000; // > 15s maxAgeMs on second check, still < 20s expiry!
      onChainCall = (callNum) => {
        if (callNum === 2) {
          // Member clears choice WHILE the second chain check is in flight!
          mockCandidatePresent = false;
        }
      };
      const vClearDuringSecondChain = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(mockChainCalls, 2, "second check must refresh when cache age exceeds 15s");
      assert.equal(
        vClearDuringSecondChain.kind,
        "plain",
        "choice read AFTER second chain check must catch clear arriving during chain call",
      );
      onChainCall = null;
      mockCandidatePresent = true;
      profileFetchAdvancesMs = 0;

      // 10c. Never reuse a saved answer PAST the name's expiry (even within 15s fresh TTL AND 60s outage grace)!
      cappedChain.clearCache();
      mockChainCalls = 0;
      fakeClockMs = Number(baseExpirySec) * 1000 - 5_000; // 5s before expiry
      const vBeforeExp = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(vBeforeExp.kind, "profile");
      // Advance 6s -> now 1s PAST expiry (still within 15s fresh TTL and 60s outage grace!) and bring chain down!
      fakeClockMs += 6_000;
      mockChainDown = true;
      const vPastExp = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(vPastExp.kind, "plain", "saved answer MUST NEVER be reused past the name's expiry");
      mockChainDown = false;

      // 10d. Mutation Gap #2: same holder and same tokenId, different recordVersion -> plain page!
      cappedChain.clearCache();
      fakeClockMs = 1_800_000_000_000;
      mockRecordVersion = 1n; // expectedRecordVersion is "0"
      const vBadVersion = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: cappedChain,
      });
      assert.equal(vBadVersion.kind, "plain", "same holder + tokenId with different recordVersion must show plain page");
      mockRecordVersion = 0n;

      // 10e. Mutation Gap #3: configured staleGraceMs = 120s (> 60s) MUST still be cut to 60s!
      const farExpiryChain = createCachedProfileChainPort(
        {
          async observeOwnership(): Promise<OnChainNameOwnership> {
            if (mockChainDown) throw new Error("rpc_down");
            return {
              active: true,
              holder: stack.accounts.memberA.address,
              tokenId: 123n,
              generation: 1n,
              expiresAt: BigInt(Math.floor(fakeClockMs / 1000)) + 86400n,
              recordVersion: 0n,
            };
          },
        },
        { freshTtlMs: 15_000, staleGraceMs: 120_000, outageCooldownMs: 0, nowMs: () => fakeClockMs },
      );
      const vWarm = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: farExpiryChain,
      });
      assert.equal(vWarm.kind, "profile");
      mockChainDown = true;
      fakeClockMs += 55_000; // within 60s cap -> still serves profile
      const vAt55 = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: farExpiryChain,
      });
      assert.equal(vAt55.kind, "profile");
      fakeClockMs += 10_000; // 65s total (> 60s cap, even though configured 120s!) -> plain page!
      const vAt65 = await resolveProfileHostView({
        tld: "testtld",
        label: "sailor01",
        communityName: "Harbor",
        communityOrigin: "https://club.testtld",
        lookup: mockLookup,
        chain: farExpiryChain,
      });
      assert.equal(vAt65.kind, "plain", "configured staleGraceMs > 60s must be cut to 60s");
    } finally {
      rpcDown = false;
      await server.close();
    }
  } finally {
    await new Promise<void>((r) => secretRpcServer.close(() => r()));
    await pdns.close();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

const PROFILE_HOST_CLI_SCRIPT = fileURLToPath(new URL("../services/pirate-profile-host.ts", import.meta.url));
const ZONE_SYNC_CLI_SCRIPT = fileURLToPath(new URL("../services/pirate-zone-sync-runner.ts", import.meta.url));
const REFRESH_RUNNER_CLI_SCRIPT = fileURLToPath(new URL("../services/pirate-tld-refresh-runner.ts", import.meta.url));

test("Part 2.7 (REVIEW-14 points 1-6 + 2 missed protections): DB-only zero-RPC /holdings /received /primary, resumable long reorg rebuild with advancing clock, independent background wish finisher via second DB connection (normal & failing log reads), pre-retire wish cancellation across re-add, stored TLD community check & addTld & CLI communityId checks, parallel live observation, DNS extraCoveredLabels reorg cleanup, and unreadable existing choice via real claim flow", { timeout: 150_000 }, async () => {
  const stack = await startLocalV4Stack();
  const pdns = await startToggleablePowerDnsApi("p2-r14-key");
  const tmpDir = makeTempDir("pirate-v5-p2-r14-");
  const sqlitePath = join(tmpDir, "claims.sqlite");
  const publishedDnsDbPath = join(tmpDir, "published-dns.sqlite");

  // Configurable JSON-RPC proxy to count RPCs, inject latency, freeze safe, fail range eth_getLogs,
  // or fail eth_call targeting one specific namespaceId.
  let totalRpcCalls = 0;
  let inFlightRpcs = 0;
  let maxConcurrentRpcs = 0;
  let rpcDelayMs = 0;
  let frozenSafeHex: Hex | null = null;
  let failRangeGetLogs = false;
  let failEthCallContainingHex: string | null = null;
  let onRangeGetLogsHook: ((fromHex: string, toHex: string) => Promise<void> | void) | null = null;

  const rpcServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawText = Buffer.concat(chunks).toString("utf8");
    let body: { id?: unknown; method?: string; params?: unknown[] };
    try {
      body = JSON.parse(rawText) as { id?: unknown; method?: string; params?: unknown[] };
    } catch {
      res.writeHead(400).end("bad_json");
      return;
    }
    totalRpcCalls += 1;
    inFlightRpcs += 1;
    if (inFlightRpcs > maxConcurrentRpcs) maxConcurrentRpcs = inFlightRpcs;
    try {
      if (rpcDelayMs > 0) {
        await new Promise((r) => setTimeout(r, rpcDelayMs));
      }
      if (body.method === "eth_getLogs") {
        const filter = (body.params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; blockHash?: string };
        const isRangeQuery = filter.fromBlock !== undefined || filter.toBlock !== undefined;
        if (isRangeQuery) {
          if (onRangeGetLogsHook) {
            await onRangeGetLogsHook(String(filter.fromBlock ?? ""), String(filter.toBlock ?? ""));
          }
          if (failRangeGetLogs) {
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32000, message: "simulated_range_logs_outage" } }));
            return;
          }
        }
      }
      if (body.method === "eth_call" && failEthCallContainingHex) {
        const callObj = (body.params?.[0] ?? {}) as { data?: string };
        if (typeof callObj.data === "string" && callObj.data.toLowerCase().includes(failEthCallContainingHex.toLowerCase())) {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32000, message: "simulated_existing_choice_rpc_error" } }));
          return;
        }
      }
      if (body.method === "eth_getBlockByNumber" && body.params?.[0] === "safe" && frozenSafeHex) {
        body = { ...body, params: [frozenSafeHex, body.params[1] ?? false] };
      }
      const upstream = await fetch(stack.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const outText = await upstream.text();
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(outText);
    } finally {
      inFlightRpcs -= 1;
    }
  });
  await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", r));
  const rpcAddr = rpcServer.address();
  assert.ok(rpcAddr && typeof rpcAddr !== "string");
  const proxyRpcUrl = `http://127.0.0.1:${rpcAddr.port}`;

  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r14-t1", scopeTag: "r14-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r14-t2", scopeTag: "r14-s2" });
    const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "r14-t3", scopeTag: "r14-s3" });
    const communityId = tld1.scopeAuth.communityId;
    const wrongCommunity = keccak256(stringToHex("r14-other-community"));
    const keys = makeEd25519PemPair();
    const keyMaterial = generateProfileHostKeyPair();
    const authorA = `0x${"a1".repeat(32)}` as Hex;
    const authorB = `0x${"b2".repeat(32)}` as Hex;
    const authorC = `0x${"c3".repeat(32)}` as Hex;

    const proxySourceOptions = async () => ({
      ...(await stack.sourceOptions()),
      rpcUrl: proxyRpcUrl,
    });
    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
    });
    const mintToken = async (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(
        keys.privateKeyPem,
        {
          iss: "club.local",
          aud: "pirate-claim-r14",
          communityId,
          subjectId,
          authorId,
          recipient,
          wallets: [recipient],
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 240,
        },
        "k1",
      );

    const baseServerConfig = {
      host: "127.0.0.1",
      port: 0,
      tld: "testtld",
      tlds: [
        { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
        { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
      ],
      sqlitePath,
      rpcUrl: proxyRpcUrl,
      source: stack.source,
      expectedSourceSha256: sharedSourceSha256V4(stack.source),
      maxSourceAgeSeconds: 900,
      authorization: tld1.scopeAuth,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 800_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("p2-r14-budget")),
        budgetLimitWei: 50n * 10n ** 18n,
      },
      auth: {
        audience: "pirate-claim-r14",
        maxTokenLifetimeSeconds: 300,
        clockSkewSeconds: 30,
        issuers: [{ issuer: "club.local", communityId, keyId: "k1", publicKeyPem: keys.publicKeyPem }],
      },
      suggestMaxAttempts: 5,
    };

    const server = await startPirateNameClaimServer({
      config: baseServerConfig,
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: proxySourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
    });

    const tokA = await mintToken("acct-a", authorA, stack.accounts.memberA.address);
    const tokB = await mintToken("acct-b", authorB, stack.accounts.memberB.address);
    const tokC = await mintToken("acct-c", authorC, stack.accounts.holderC.address);
    const chain = makeChain(stack.rpcUrl);
    const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
    const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });

    try {
      // =========================================================================
      // Point 1: `/holdings`, `/received`, and `GET /primary` make ZERO chain RPCs!
      // =========================================================================
      const cA = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "r14-p1-claim-00001", label: "keepme01", tld: "testtld", selectAsPrimary: true }),
      })).json()) as PirateClaimView;
      assert.equal(cA.state, "consumed");

      const giftPlan = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "testtld",
        label: "giftr14a",
        recipient: stack.accounts.memberA.address,
      });
      assert.equal(giftPlan.status, "gift_ready");
      await executePlannedRegistryActions(giftPlan.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      await stack.settle();
      await server.syncHoldingsIndex();

      // Count ZERO chain requests across all three read routes when caught up!
      totalRpcCalls = 0;
      const [hRes, rRes, pRes] = await Promise.all([
        fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } }),
        fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokA}` } }),
        fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } }),
      ]);
      assert.equal(hRes.status, 200);
      assert.equal(rRes.status, 200);
      assert.equal(pRes.status, 200);
      const hJson = (await hRes.json()) as MemberHoldingsViewV5;
      const rJson = (await rRes.json()) as MemberReceivedViewV5;
      const pJson = (await pRes.json()) as { indexUpToDate: boolean; primary: { name: string } | null };
      assert.equal(totalRpcCalls, 0, `/holdings, /received, /primary MUST make 0 chain requests (made ${totalRpcCalls})`);
      assert.equal(hJson.indexUpToDate, true);
      assert.equal(rJson.indexUpToDate, true);
      assert.equal(pJson.indexUpToDate, true);
      assert.equal(hJson.primary?.name, "keepme01.testtld");
      assert.equal(pJson.primary?.name, "keepme01.testtld");
      assert.equal(rJson.items.some((i) => i.name === "giftr14a.testtld"), true);

      // Add an unbackfilled TLD: atomic DB snapshot immediately flips indexUpToDate=false with ZERO RPC calls!
      await server.addTld(
        { tld: "thirdtld", authorization: tld3.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
      );
      totalRpcCalls = 0;
      const [hBehind, rBehind, pBehind] = await Promise.all([
        fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } }),
        fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokA}` } }),
        fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } }),
      ]);
      assert.equal(((await hBehind.json()) as MemberHoldingsViewV5).indexUpToDate, false);
      assert.equal(((await rBehind.json()) as MemberReceivedViewV5).indexUpToDate, false);
      assert.equal(((await pBehind.json()) as { indexUpToDate: boolean }).indexUpToDate, false);
      assert.equal(totalRpcCalls, 0, "behind /holdings, /received, /primary MUST still make 0 chain requests");
      await server.retireTld("thirdtld");
      await server.syncHoldingsIndex();

      // =========================================================================
      // Point 6: `observeLiveNameSafeAndLatestV5` opens safe & latest in parallel
      // =========================================================================
      // Warm deployment verification cache once with no delay.
      await observeLiveNameSafeAndLatestV5(await proxySourceOptions(), "testtld", "keepme01");
      rpcDelayMs = 60;
      maxConcurrentRpcs = 0;
      const tLiveStart = Date.now();
      const liveParallel = await observeLiveNameSafeAndLatestV5(await proxySourceOptions(), "testtld", "keepme01");
      const liveElapsedMs = Date.now() - tLiveStart;
      rpcDelayMs = 0;
      assert.equal(liveParallel.active, true);
      assert.ok(maxConcurrentRpcs >= 2, `safe and latest must open in parallel (maxConcurrentRpcs=${maxConcurrentRpcs})`);
      // 4 sequential RTTs × 60ms = ~240ms; sequential opening took 7 RTTs × 60ms = ~420ms.
      assert.ok(
        liveElapsedMs < 380,
        `parallel safe+latest check should take ~4 RTTs (<380ms at 60ms/RTT), took ${liveElapsedMs}ms`,
      );

      // =========================================================================
      // Missed Protection #2: Unreadable existing choice is NOT treated as no choice
      // (exercised through REAL claim flow + reconcilePendingPrimaryChoices!)
      // =========================================================================
      const blockBeforeNewClaim = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      frozenSafeHex = `0x${blockBeforeNewClaim.toString(16)}` as Hex;
      const cA2PendingRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r14-mut2-second-01",
          label: "newclm02",
          tld: "secondtld",
          selectAsPrimary: true,
        }),
      });
      assert.equal(cA2PendingRes.status, 200);
      const cA2Pending = (await cA2PendingRes.json()) as PirateClaimView;
      assert.equal(cA2Pending.state, "pending");

      // Unfreeze safe, but fail ONLY eth_call targeting `tld1.namespaceId` (keepme01.testtld's namespace)!
      // Calls for `secondtld` (newclm02) SUCCEED — so if an unreadable existing choice were treated as
      // "no choice", reconciling newclm02 would overwrite keepme01.testtld with newclm02.secondtld!
      frozenSafeHex = null;
      failEthCallContainingHex = tld1.namespaceId.slice(2).toLowerCase();
      await server.reconcilePendingPrimaryChoices();
      await server.syncHoldingsIndex();

      const checkMut2Db = openClaimsSqliteD1(sqlitePath);
      try {
        assert.equal(
          await readClaimPrimaryChoiceDecision(checkMut2Db.db, cA2Pending.requestId),
          null,
          "unreadable existing choice MUST leave decision undecided (not applied or skipped)",
        );
      } finally {
        checkMut2Db.close();
      }
      const priDuringExistingOutage = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: { name: string } | null };
      assert.equal(
        priDuringExistingOutage.primary?.name,
        "keepme01.testtld",
        "unreadable existing choice MUST NOT be overwritten by a readable second claim",
      );

      // Restore readability of `tld1` -> next reconcile records `"skipped"` and keeps `keepme01.testtld`!
      failEthCallContainingHex = null;
      await server.reconcilePendingPrimaryChoices();
      const checkMut2AfterDb = openClaimsSqliteD1(sqlitePath);
      try {
        assert.equal(await readClaimPrimaryChoiceDecision(checkMut2AfterDb.db, cA2Pending.requestId), "skipped");
      } finally {
        checkMut2AfterDb.close();
      }
      const priAfterExistingRestored = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as { primary: { name: string } | null };
      assert.equal(priAfterExistingRestored.primary?.name, "keepme01.testtld");

      // =========================================================================
      // Point 4: Wish made BEFORE a TLD was retired NEVER counts even if re-added!
      // =========================================================================
      const blockBeforeRetWish = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      frozenSafeHex = `0x${blockBeforeRetWish.toString(16)}` as Hex;
      const cRetWishRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r14-p4-retwish-001",
          label: "retwish01",
          tld: "testtld",
          selectAsPrimary: true,
        }),
      });
      assert.equal(cRetWishRes.status, 200);
      const cRetWish = (await cRetWishRes.json()) as PirateClaimView;
      assert.equal(cRetWish.state, "pending");

      // Retire `testtld`, then re-add `testtld` BEFORE the claim confirms!
      await server.retireTld("testtld");
      await server.addTld(
        { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash) },
      );
      // Now let the claim confirm on chain and reconcile + sync!
      frozenSafeHex = null;
      const recRetWish = (await (await fetch(`${server.url}/api/pirate-names/claims/${cRetWish.requestId}`, {
        headers: { authorization: `Bearer ${tokC}` },
      })).json()) as PirateClaimView;
      assert.equal(recRetWish.state, "consumed", "the claim itself confirms on chain");
      await server.reconcilePendingPrimaryChoices();
      await server.syncHoldingsIndex();

      const checkP4Db = openClaimsSqliteD1(sqlitePath);
      try {
        assert.equal(
          await readClaimPrimaryChoiceDecision(checkP4Db.db, cRetWish.requestId),
          "skipped",
          "retiring a TLD must permanently cancel prior pending wishes even if re-added later",
        );
      } finally {
        checkP4Db.close();
      }
      const priCAfterRetReadd = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokC}` },
      })).json()) as { primary: unknown };
      assert.equal(priCAfterRetReadd.primary, null, "wish made before TLD retirement must NEVER go public after re-add");

      // =========================================================================
      // Point 5: Swallowed stored TLD check, `addTld` wrong community, and ALL 3
      // CLI start commands requiring valid `communityId` when given `claimsDbPath`
      // =========================================================================
      // 5a: `addTld` refuses another community's authorization before registering or saving!
      await assert.rejects(
        () =>
          server.addTld(
            {
              tld: "thirdtld",
              authorization: { ...tld3.scopeAuth, communityId: wrongCommunity },
              claimsEnabled: true,
            },
            { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
          ),
        /indexer_scope_mismatch/,
        "addTld must refuse an authorization belonging to another community",
      );
      assert.equal(server.listTlds().some((t) => t.tld === "thirdtld"), false);

      // 5b: Stored TLD of another community in `pirate_v4_tlds` is caught (NOT swallowed!)
      //     by assertClaimsDbScopeMatches, openReadOnlyClaimsDb().assertScopeMatches, and startup!
      const rogueDb = openClaimsSqliteD1(sqlitePath);
      try {
        await upsertStoredTld(rogueDb.db, {
          tld: "roguetld",
          sortOrder: 99,
          claimsEnabled: true,
          authorizationJson: JSON.stringify({
            ...tld3.scopeAuth,
            namespaceId: sharedNamespaceIdFor("roguetld"),
            communityId: wrongCommunity,
            namespaceAuthorizationRevision: "1",
          }),
        });
        await assert.rejects(
          () =>
            assertClaimsDbScopeMatches(rogueDb.db, {
              communityId,
              chainId: stack.source.chainId,
              registry: stack.source.registry,
              deploymentBlock: stack.source.deployment.blockNumber,
            }),
          /indexer_scope_mismatch/,
          "assertClaimsDbScopeMatches must NOT swallow indexer_scope_mismatch on stored pirate_v4_tlds",
        );
        const roCheck = openReadOnlyClaimsDb(sqlitePath);
        try {
          assert.throws(
            () =>
              roCheck.assertScopeMatches({
                communityId,
                chainId: stack.source.chainId,
                registry: stack.source.registry,
                deploymentBlock: stack.source.deployment.blockNumber,
              }),
            /indexer_scope_mismatch/,
            "openReadOnlyClaimsDb().assertScopeMatches must NOT swallow indexer_scope_mismatch on stored pirate_v4_tlds",
          );
        } finally {
          roCheck.close();
        }
        await assert.rejects(
          () =>
            startPirateNameClaimServer({
              config: baseServerConfig,
              proofsByTld: new Map([
                ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
                ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
              ]),
              signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
              submitterAddress: stack.accounts.submitter.address,
              signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
              sourceOptions: proxySourceOptions,
              startIndexerOnLaunch: false,
              indexerIntervalSeconds: 0,
            }),
          /indexer_scope_mismatch/,
          "claim server startup must refuse a DB containing a stored TLD of another community",
        );
      } finally {
        await rogueDb.db.prepare("DELETE FROM pirate_v4_tlds WHERE tld='roguetld'").run();
        rogueDb.close();
      }

      // 5c: Page server, DNS, and refresh start commands ALL require valid `communityId` when given `claimsDbPath`
      //     and refuse missing, malformed, or zero `communityId`!
      const keyFile = join(tmpDir, "profile-key.pem");
      writeFileSync(keyFile, keyMaterial.privateKeyPem, "utf8");
      const dummyCaFile = join(tmpDir, "upstream-ca.pem");
      writeFileSync(dummyCaFile, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n", "utf8");
      const badCommunityVariants: Array<{ tag: string; value?: unknown }> = [
        { tag: "missing" },
        { tag: "malformed", value: "not-a-bytes32-hex" },
        { tag: "zero", value: `0x${"00".repeat(32)}` },
      ];

      for (const variant of badCommunityVariants) {
        // 1) Profile host CLI (uses `keyFilePath` so startup reaches the `communityId` check!)
        const profCfgPath = join(tmpDir, `prof-${variant.tag}.json`);
        writeFileSync(
          profCfgPath,
          JSON.stringify({
            mode: "caddy-loopback",
            host: "127.0.0.1",
            port: 0,
            certPort: 18791,
            certSecret: "secret-at-least-16-chars",
            communityName: "Harbor",
            communityOrigin: "https://club.testtld",
            claimsDbPath: sqlitePath,
            keyFilePath: keyFile,
            rpcUrl: proxyRpcUrl,
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            siteUpstream: {
              upstreamUrl: "https://127.0.0.1:18443",
              upstreamCaFile: dummyCaFile,
              upstreamServerName: "upstream.local",
            },
            ...(variant.value !== undefined ? { communityId: variant.value } : {}),
          }),
          "utf8",
        );
        const profRes = spawnSync(process.execPath, [PROFILE_HOST_CLI_SCRIPT, "--config", profCfgPath], {
          encoding: "utf8",
          env: { ...process.env, PIRATE_COMMUNITY_ID: "" },
        });
        assert.notEqual(profRes.status, 0, `profile host CLI must refuse ${variant.tag} communityId`);
        assert.doesNotMatch(profRes.stderr, /keyFilePath/, "profile host CLI must not stop early on keyFilePath");
        assert.match(profRes.stderr, /invalid_config: communityId/);

        // 2) DNS zone sync CLI
        const dnsCfgPath = join(tmpDir, `dns-${variant.tag}.json`);
        writeFileSync(
          dnsCfgPath,
          JSON.stringify({
            mode: "once",
            intervalSeconds: 60,
            claimsDbPath: sqlitePath,
            publishedDnsDbPath,
            rpcUrl: proxyRpcUrl,
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r14-key" },
            publishOptions: { deletionPolicy: "managed-only" },
            tld: "testtld",
            zonePolicy: {
              zone: "testtld.",
              nameservers: ["ns1.testtld."],
              glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
              defaultProfileHost: { ipv4Addresses: ["198.51.100.10"], tlsaSpkiSha256: [keyMaterial.spkiSha256], ttl: 300 },
            },
            ...(variant.value !== undefined ? { communityId: variant.value } : {}),
          }),
          "utf8",
        );
        const dnsCliRes = spawnSync(process.execPath, [ZONE_SYNC_CLI_SCRIPT, "--config", dnsCfgPath, "--once"], {
          encoding: "utf8",
          env: { ...process.env, PIRATE_COMMUNITY_ID: "" },
        });
        assert.notEqual(dnsCliRes.status, 0, `DNS CLI must refuse ${variant.tag} communityId`);
        assert.match(dnsCliRes.stderr, /invalid_config/);

        // 3) Refresh runner CLI
        const refCfgPath = join(tmpDir, `refresh-${variant.tag}.json`);
        writeFileSync(
          refCfgPath,
          JSON.stringify({
            mode: "once",
            intervalSeconds: 300,
            claimsDbPath: sqlitePath,
            rpcUrl: proxyRpcUrl,
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            checkerUrls: ["http://127.0.0.1:19999"],
            ...(variant.value !== undefined ? { communityId: variant.value } : {}),
          }),
          "utf8",
        );
        const refCliRes = spawnSync(process.execPath, [REFRESH_RUNNER_CLI_SCRIPT, "--config", refCfgPath, "--once"], {
          encoding: "utf8",
          env: { ...process.env, PIRATE_COMMUNITY_ID: "" },
        });
        assert.notEqual(refCliRes.status, 0, `refresh CLI must refuse ${variant.tag} communityId`);
        assert.match(refCliRes.stderr, /invalid_config/);
      }
      // Refresh runner CLI must ALSO reject a wrong communityId against claimsDbPath at startup!
      const refWrongCfgPath = join(tmpDir, "refresh-wrong-community.json");
      writeFileSync(
        refWrongCfgPath,
        JSON.stringify({
          mode: "once",
          intervalSeconds: 300,
          claimsDbPath: sqlitePath,
          communityId: wrongCommunity,
          rpcUrl: proxyRpcUrl,
          source: stack.source,
          expectedSourceSha256: sharedSourceSha256V4(stack.source),
          checkerUrls: ["http://127.0.0.1:19999"],
        }),
        "utf8",
      );
      const refWrongRes = spawnSync(process.execPath, [REFRESH_RUNNER_CLI_SCRIPT, "--config", refWrongCfgPath, "--once"], {
        encoding: "utf8",
      });
      assert.notEqual(refWrongRes.status, 0, "refresh CLI must refuse mismatched communityId");
      assert.match(refWrongRes.stderr, /indexer_scope_mismatch/);

      // =========================================================================
      // Missed Protection #1: `extraCoveredLabels: prevPublishedLabels` in DNS
      // (a previously published label that is NOT in the index and NOT on chain!)
      // =========================================================================
      const snapBeforeReorgPub = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      const reorgGift = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "testtld",
        label: "reorgpub1",
        recipient: stack.accounts.memberA.address,
      });
      assert.equal(reorgGift.status, "gift_ready");
      await executePlannedRegistryActions(reorgGift.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      await stack.settle();
      const selReorgPub = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "reorgpub1" }),
      });
      assert.equal(selReorgPub.status, 200);
      await server.syncHoldingsIndex();

      const dnsRunner = new MultiTldZoneSyncRunner({
        config: parseMultiZoneSyncConfig({
          mode: "once",
          intervalSeconds: 60,
          communityId,
          claimsDbPath: sqlitePath,
          publishedDnsDbPath,
          rpcUrl: proxyRpcUrl,
          source: stack.source,
          expectedSourceSha256: sharedSourceSha256V4(stack.source),
          pdns: { apiBaseUrl: pdns.baseUrl, apiKey: "p2-r14-key" },
          publishOptions: { deletionPolicy: "managed-only" },
          zones: [
            {
              tld: "testtld",
              zonePolicy: {
                zone: "testtld.",
                nameservers: ["ns1.testtld."],
                glue: [{ name: "ns1.testtld.", type: "A", address: "198.51.100.10" }],
                defaultProfileHost: { ipv4Addresses: ["198.51.100.10"], tlsaSpkiSha256: [keyMaterial.spkiSha256], ttl: 300 },
              },
            },
          ],
        }),
        proofsForTld: () => makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
        sourceOptionsForTld: () => proxySourceOptions,
      });
      await dnsRunner.runOnce("testtld");
      assert.equal(pdns.hasRr("testtld.", "reorgpub1.testtld.", "A", "198.51.100.10"), true);
      assert.equal(pdns.hasRr("testtld.", "_443._tcp.reorgpub1.testtld.", "TLSA"), true);

      // Revert chain to BEFORE `reorgpub1` was minted, mine a replacement block, and clear the index
      // so DNS runs full chain scan (`useIndexed === false`) where `reorgpub1` is NOT on chain and
      // NOT in the index — ONLY `extraCoveredLabels: prevPublishedLabels` covers `reorgpub1`!
      assert.equal(await stack.testClient.request({ method: "evm_revert" as never, params: [snapBeforeReorgPub] as never }), true);
      await stack.testClient.mine({ blocks: 1 });
      const clearIdxDb = openClaimsSqliteD1(sqlitePath);
      try {
        await clearIdxDb.db.prepare("DELETE FROM pirate_v5_indexed_blocks").run();
        await clearIdxDb.db.prepare("DELETE FROM pirate_v5_tokens").run();
        await clearIdxDb.db.prepare("UPDATE pirate_v4_tlds SET backfilled_block = NULL").run();
      } finally {
        clearIdxDb.close();
      }
      await dnsRunner.runOnce("testtld");
      assert.equal(
        pdns.hasRr("testtld.", "reorgpub1.testtld.", "A"),
        false,
        "extraCoveredLabels: prevPublishedLabels MUST delete stale A for a reorged published label not in index or chain",
      );
      assert.equal(
        pdns.hasRr("testtld.", "_443._tcp.reorgpub1.testtld.", "TLSA"),
        false,
        "extraCoveredLabels: prevPublishedLabels MUST delete stale TLSA for a reorged published label not in index or chain",
      );
      await server.syncHoldingsIndex();

      // =========================================================================
      // Point 2: Long reorg replay past `maxReorgReplayChunks` switches to resumable
      // full rebuild, saves every chunk, survives advancing clock past maxAgeSeconds
      // + moving safe head + retained ancestor, and ends with the exact right holders!
      // =========================================================================
      const keepmeTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "keepme01"), 1n);
      // Mine 8 blocks so `keepme01`'s minted_block is > 2 chunks (chunkBlocks=2n) behind ancestor!
      await stack.testClient.mine({ blocks: 8 });
      await server.syncHoldingsIndex({ chunkBlocks: 2n, retainBlockWindow: 64n });

      const snapReorgLong = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      // Transfer `keepme01` from Member A -> Member B after the retained ancestor, and also mint `forkonly1` to Member B.
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, keepmeTokenId],
        }),
      });
      const forkGift = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "testtld",
        label: "forkonly1",
        recipient: stack.accounts.memberB.address,
      });
      assert.equal(forkGift.status, "gift_ready");
      await executePlannedRegistryActions(forkGift.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      await stack.settle();
      await server.syncHoldingsIndex({ chunkBlocks: 2n, retainBlockWindow: 64n });

      // Confirm DB currently shows Member B holding `keepme01` and `forkonly1` before the reorg!
      const hBeforeLongReorgB = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(hBeforeLongReorgB.holdings.some((h) => h.name === "keepme01.testtld"), true);
      assert.equal(hBeforeLongReorgB.holdings.some((h) => h.name === "forkonly1.testtld"), true);

      // Reorg back to the retained ancestor and mine 2 replacement blocks!
      assert.equal(await stack.testClient.request({ method: "evm_revert" as never, params: [snapReorgLong] as never }), true);
      await stack.testClient.mine({ blocks: 2 });

      // Advance fake clock past `maxAgeSeconds` (30s) AFTER 2 chunks of the resumable rebuild have
      // committed AND mine another safe block (moving safe head)!
      let clockOffsetSec = 0n;
      let rangeCallsDuringRebuild = 0;
      let injectedStaleOnce = false;
      onRangeGetLogsHook = async () => {
        rangeCallsDuringRebuild += 1;
        if (rangeCallsDuringRebuild === 2 && !injectedStaleOnce) {
          injectedStaleOnce = true;
          clockOffsetSec = 45n; // > maxAgeSeconds (30s) -> v.finish() rejects chunk 2 with stale_state!
          await stack.testClient.mine({ blocks: 1 }); // moving safe head!
        }
      };
      const rebuildDb = openClaimsSqliteD1(sqlitePath);
      try {
        const baseNow = await stack.currentNow();
        await assert.rejects(
          () =>
            syncHoldingsIndexV5({
              db: rebuildDb.db,
              communityId,
              chunkBlocks: 2n,
              retainBlockWindow: 64n,
              maxReorgReplayChunks: 2,
              sourceOptions: {
                source: stack.source,
                expectedSourceSha256: sharedSourceSha256V4(stack.source),
                rpcUrl: proxyRpcUrl,
                maxAgeSeconds: 30,
                cacheVerifiedDeployment: true,
                now: () => baseNow + clockOffsetSec,
              },
            }),
          /stale_state/,
          "advancing clock past maxAgeSeconds mid-rebuild must trigger stale_state after saving earlier chunk(s)",
        );
        assert.equal(injectedStaleOnce, true);

        // Verify chunk 1 WAS saved in DB before stale_state interrupted chunk 2!
        const savedAfterFirstTick = await rebuildDb.db
          .prepare("SELECT MAX(block_number) AS max_b FROM pirate_v5_indexed_blocks")
          .first<{ max_b: number | null }>();
        assert.ok(
          savedAfterFirstTick?.max_b !== null && savedAfterFirstTick!.max_b >= Number(stack.source.deployment.blockNumber),
          "resumable full rebuild must save completed chunks before stale_state interrupts later chunk",
        );

        // Next tick opens a fresh pin on the moved safe head and carries on from the saved chunk!
        onRangeGetLogsHook = null;
        clockOffsetSec = 0n;
        const freshNow = await stack.currentNow();
        const resumeRes = await syncHoldingsIndexV5({
          db: rebuildDb.db,
          communityId,
          chunkBlocks: 2n,
          retainBlockWindow: 64n,
          maxReorgReplayChunks: 2,
          sourceOptions: {
            source: stack.source,
            expectedSourceSha256: sharedSourceSha256V4(stack.source),
            rpcUrl: proxyRpcUrl,
            maxAgeSeconds: 900,
            cacheVerifiedDeployment: true,
            now: () => freshNow,
          },
        });
        assert.equal(resumeRes.reorged, false, "resumed tick must carry on from saved chunk without restarting");
        assert.ok(resumeRes.chunksProcessed >= 1);
      } finally {
        onRangeGetLogsHook = null;
        rebuildDb.close();
      }
      // Refresh server's in-memory worker state and verify exact right holders!
      await server.syncHoldingsIndex();
      const [hFinalA, hFinalB] = await Promise.all([
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<MemberHoldingsViewV5>,
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokB}` } })).json() as Promise<MemberHoldingsViewV5>,
      ]);
      assert.equal(hFinalA.holdings.some((h) => h.name === "keepme01.testtld"), true, "Member A must hold keepme01 after resumable reorg rebuild");
      assert.equal(hFinalB.holdings.some((h) => h.name === "keepme01.testtld"), false, "Member B must NOT hold keepme01 after resumable reorg rebuild");
      assert.equal(hFinalB.holdings.some((h) => h.name === "forkonly1.testtld"), false, "forkonly1 from reverted branch must NOT exist");
    } finally {
      frozenSafeHex = null;
      failRangeGetLogs = false;
      failEthCallContainingHex = null;
      onRangeGetLogsHook = null;
      rpcDelayMs = 0;
      await server.close();
    }

    // =========================================================================
    // Point 3: Independent background wish finisher verified via a SECOND read-only
    // DB connection WITHOUT calling ANY HTTP route — once normally, once with
    // failing `eth_getLogs` range reads, plus SQL skipping already-decided claims!
    // =========================================================================
    const bgSqlitePath = join(tmpDir, "claims-bg-worker.sqlite");
    const bgBaseConfig = {
      ...baseServerConfig,
      sqlitePath: bgSqlitePath,
      indexerIntervalSeconds: 1,
    };

    // Helper: poll ONLY a separate read-only SQLite connection (ZERO HTTP routes called!)
    const waitForSelectedInSecondDb = async (subjectId: string, expectedLabel: string, requestId: Hex) => {
      for (let i = 0; i < 60; i++) {
        const ro = new DatabaseSync(bgSqlitePath, { readOnly: true });
        try {
          const selRow = ro
            .prepare("SELECT status, label FROM pirate_v5_selected_handles WHERE subject_id=?")
            .get(subjectId) as { status?: string; label?: string } | undefined;
          const decRow = ro
            .prepare(
              `SELECT observation_json FROM pirate_v4_claim_observations
               WHERE request_id=? AND json_extract(observation_json, '$.kind')='pirate.v5-primary-choice-decision/1'`,
            )
            .get(requestId.toLowerCase()) as { observation_json?: string } | undefined;
          if (selRow?.status === "selected" && selRow.label === expectedLabel && decRow?.observation_json) {
            const parsed = JSON.parse(decRow.observation_json) as { decision?: string };
            if (parsed.decision === "applied") return true;
          }
        } finally {
          ro.close();
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };

    // 3a: Normal background worker (startup/timer) finishes pending wish WITHOUT any member HTTP route!
    const bgServer = await startPirateNameClaimServer({
      isWalletLinked: async (subject, wallet) =>
        (subject === "club.local:acct-b" && wallet === stack.accounts.memberB.address) ||
        (subject === "club.local:acct-c" && wallet === stack.accounts.holderC.address),
      config: bgBaseConfig,
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: proxySourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: true,
      indexerIntervalSeconds: 1,
      logError: () => {},
    });
    try {
      const b1 = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      frozenSafeHex = `0x${b1.toString(16)}` as Hex;
      const pendNormal = (await (await fetch(`${bgServer.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r14-p3-normal-0001",
          label: "bgwork001",
          tld: "testtld",
          selectAsPrimary: true,
        }),
      })).json()) as PirateClaimView;
      assert.equal(pendNormal.state, "pending");

      // Unfreeze safe and DO NOT call any HTTP route; verify strictly via a second read-only DB connection!
      frozenSafeHex = null;
      const doneNormal = await waitForSelectedInSecondDb("club.local:acct-b", "bgwork001", pendNormal.requestId);
      assert.equal(
        doneNormal,
        true,
        "worker must decide pending wish on its own without calling any HTTP route (checked via second DB connection)",
      );

      // 3b: Failing historical range `eth_getLogs` reads MUST NOT block pending wishes!
      failRangeGetLogs = true;
      const b2 = await stack.publicClient.getBlockNumber({ cacheTime: 0 });
      frozenSafeHex = `0x${b2.toString(16)}` as Hex;
      const pendDuringLogOutage = (await (await fetch(`${bgServer.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r14-p3-logerr-0001",
          label: "bglogok02",
          tld: "secondtld",
          selectAsPrimary: true,
        }),
      })).json()) as PirateClaimView;
      assert.equal(pendDuringLogOutage.state, "pending");

      // Confirm holdings index sync genuinely FAILS while range eth_getLogs is failing!
      await assert.rejects(() => bgServer.syncHoldingsIndex(), /simulated_range_logs_outage/);

      // Unfreeze safe while range eth_getLogs STILL fails; DO NOT call any HTTP route!
      frozenSafeHex = null;
      const doneDuringOutage = await waitForSelectedInSecondDb(
        "club.local:acct-c",
        "bglogok02",
        pendDuringLogOutage.requestId,
      );
      assert.equal(
        doneDuringOutage,
        true,
        "independent worker step must decide pending wish even while holdings index range eth_getLogs fails",
      );

      // 3c: Once decided, SQL excludes decided claims so reconcilePendingPrimaryChoices makes 0 chain RPCs!
      failRangeGetLogs = false;
      totalRpcCalls = 0;
      const reconciledAfterAllDecided = await bgServer.reconcilePendingPrimaryChoices();
      assert.equal(reconciledAfterAllDecided, 0);
      assert.equal(totalRpcCalls, 0, "SQL must skip already-decided claims and make 0 RPC calls on subsequent rounds");
    } finally {
      frozenSafeHex = null;
      failRangeGetLogs = false;
      await bgServer.close();
    }
  } finally {
    await new Promise<void>((r) => rpcServer.close(() => r()));
    await pdns.close();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Part 2.8 (REVIEW-15 points 1-3 + age limit): PUT /primary refuses concurrent clear or retire+re-add during held chain check (409, no choice saved), short reorg replay immediately flips indexUpToDate=false without new TLD and restores true after recovery, timer-off immediate indexing after claim/PUT and queued follow-up, and freshness age-limit expiry", { timeout: 120_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-v5-p2-r15-");
  const sqlitePath = join(tmpDir, "claims-r15.sqlite");

  let totalRpcCalls = 0;
  let ethCallGate: Promise<void> | null = null;
  let onEthCallHitGate: (() => void) | null = null;
  let rangeLogsGate: Promise<void> | null = null;
  let onRangeLogsHitGate: (() => void) | null = null;
  let failRangeLogsCount = 0;
  let failEffectiveOwnerCalls = false;
  const effectiveOwnerSelector = keccak256(stringToHex("effectiveOwner(uint256)")).slice(0, 10).toLowerCase();

  const rpcServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawText = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(rawText) as { id?: unknown; method?: string; params?: unknown[] };
    totalRpcCalls += 1;

    if (body.method === "eth_call") {
      if (failEffectiveOwnerCalls) {
        const callObj = (body.params?.[0] ?? {}) as { data?: string };
        if (typeof callObj.data === "string" && callObj.data.toLowerCase().startsWith(effectiveOwnerSelector)) {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32000, message: "simulated_effective_owner_error" } }));
          return;
        }
      }
      if (ethCallGate) {
        onEthCallHitGate?.();
        await ethCallGate;
      }
    }
    if (body.method === "eth_getLogs") {
      const filter = (body.params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string };
      if (filter.fromBlock !== undefined || filter.toBlock !== undefined) {
        if (rangeLogsGate) {
          onRangeLogsHitGate?.();
          await rangeLogsGate;
        }
        if (failRangeLogsCount > 0) {
          failRangeLogsCount -= 1;
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32000, message: "simulated_held_run_failure" } }));
          return;
        }
      }
    }

    const upstream = await fetch(stack.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawText,
    });
    const outText = await upstream.text();
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(outText);
  });
  await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", r));
  const rpcAddr = rpcServer.address();
  assert.ok(rpcAddr && typeof rpcAddr !== "string");
  const proxyRpcUrl = `http://127.0.0.1:${rpcAddr.port}`;

  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r15-t1", scopeTag: "r15-s1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r15-t2", scopeTag: "r15-s2" });
    const communityId = tld1.scopeAuth.communityId;
    const keys = makeEd25519PemPair();
    const authorA = `0x${"a1".repeat(32)}` as Hex;
    const authorB = `0x${"b2".repeat(32)}` as Hex;
    const authorC = `0x${"c3".repeat(32)}` as Hex;

    const proxySourceOptions = async () => ({
      ...(await stack.sourceOptions()),
      rpcUrl: proxyRpcUrl,
    });
    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
      },
    });
    const mintToken = async (subjectId: string, authorId: Hex, recipient: Address) =>
      signEd25519ClaimAuthToken(
        keys.privateKeyPem,
        {
          iss: "club.local",
          aud: "pirate-claim-r15",
          communityId,
          subjectId,
          authorId,
          recipient,
          wallets: [recipient],
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 240,
        },
        "k1",
      );

    let fakeNowMs = Date.now();
    const loggedErrors: string[] = [];
    const server = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          { tld: "testtld", authorization: tld1.scopeAuth, claimsEnabled: true },
          { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
        ],
        sqlitePath,
        rpcUrl: proxyRpcUrl,
        source: stack.source,
        expectedSourceSha256: sharedSourceSha256V4(stack.source),
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2-r15-budget")),
          budgetLimitWei: 50n * 10n ** 18n,
        },
        auth: {
          audience: "pirate-claim-r15",
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [{ issuer: "club.local", communityId, keyId: "k1", publicKeyPem: keys.publicKeyPem }],
        },
        suggestMaxAttempts: 5,
      },
      proofsByTld: new Map([
        ["testtld", makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash)],
        ["secondtld", makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash)],
      ]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: proxySourceOptions,
      afterBroadcast: async () => { await stack.settle(); },
      startIndexerOnLaunch: false,
      indexerIntervalSeconds: 0,
      indexFreshnessMaxAgeMs: 10_000,
      nowMs: () => fakeNowMs,
      logError: (line) => { loggedErrors.push(line); },
    });

    const tokA = await mintToken("acct-a", authorA, stack.accounts.memberA.address);
    const tokB = await mintToken("acct-b", authorB, stack.accounts.memberB.address);
    const tokC = await mintToken("acct-c", authorC, stack.accounts.holderC.address);
    const chain = makeChain(stack.rpcUrl);
    const wAdmin = createWalletClient({ chain, account: stack.accounts.admin, transport: http(stack.rpcUrl) });
    const wMemberA = createWalletClient({ chain, account: stack.accounts.memberA, transport: http(stack.rpcUrl) });

    const waitForPrimaryAndHolding = async (token: string, expectedName: string) => {
      for (let i = 0; i < 60; i++) {
        const [hRes, pRes] = await Promise.all([
          fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${token}` } }),
          fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${token}` } }),
        ]);
        const h = (await hRes.json()) as MemberHoldingsViewV5;
        const p = (await pRes.json()) as { indexUpToDate: boolean; primary: { name: string } | null };
        if (
          h.indexUpToDate &&
          p.indexUpToDate &&
          h.holdings.some((item) => item.name === expectedName) &&
          h.primary?.name === expectedName &&
          p.primary?.name === expectedName
        ) {
          return true;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };

    try {
      // =========================================================================
      // Point 3a: Timer OFF — claim with `selectAsPrimary: true` shows up in
      // `/holdings` and `/primary` automatically WITHOUT calling syncHoldingsIndex!
      // =========================================================================
      const cA = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r15-p3-claim-a-001",
          label: "fastclm01",
          tld: "testtld",
          selectAsPrimary: true,
        }),
      })).json()) as PirateClaimView;
      assert.equal(cA.state, "consumed");
      assert.equal(
        await waitForPrimaryAndHolding(tokA, "fastclm01.testtld"),
        true,
        "claimed name with selectAsPrimary must show up immediately in /holdings and /primary with timer off",
      );

      // =========================================================================
      // Point 3b: Timer OFF — gifted name chosen via `PUT /primary` shows up in
      // `/holdings` and `/primary` automatically WITHOUT calling syncHoldingsIndex!
      // =========================================================================
      const giftB = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "testtld",
        label: "fastput02",
        recipient: stack.accounts.memberB.address,
      });
      assert.equal(giftB.status, "gift_ready");
      await executePlannedRegistryActions(giftB.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      await stack.settle();

      const putB = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "fastput02" }),
      });
      assert.equal(putB.status, 200);
      assert.equal(
        await waitForPrimaryAndHolding(tokB, "fastput02.testtld"),
        true,
        "PUT /primary must show up immediately in /holdings and /primary with timer off",
      );

      // =========================================================================
      // Point 3c: If an index run is ALREADY going when a claim confirms, one
      // follow-up run executes right after it so the new name still shows up!
      // =========================================================================
      await stack.testClient.mine({ blocks: 1 });
      let hitFollowUpGate!: () => void;
      const followUpGateReached = new Promise<void>((r) => { hitFollowUpGate = r; });
      let releaseFollowUpGate!: () => void;
      rangeLogsGate = new Promise<void>((r) => { releaseFollowUpGate = r; });
      onRangeLogsHitGate = () => { hitFollowUpGate(); };
      const inFlightRun = server.syncHoldingsIndex();
      await followUpGateReached;
      // While the index run is held mid-flight, confirm a new claim with `selectAsPrimary: true`!
      const cA2 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r15-p3-queue-a-002",
          label: "queued003",
          tld: "secondtld",
          selectAsPrimary: false,
        }),
      })).json()) as PirateClaimView;
      assert.equal(cA2.state, "consumed");
      // Release the held run: the queued follow-up run must execute right after it!
      onRangeLogsHitGate = null;
      rangeLogsGate = null;
      releaseFollowUpGate();
      await inFlightRun;
      const holdingsAfterFollowUp = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(
        holdingsAfterFollowUp.holdings.some((item) => item.name === "queued003.secondtld"),
        true,
        "follow-up index run queued during an in-flight sync must pick up the new claim automatically",
      );

      // =========================================================================
      // Age-limit mutation test (`wf.nowMs - wf.lastSyncCompletedAtMs <= wf.maxAgeMs`):
      // moving the clock past maxAgeMs without a new run flips all 3 routes to false!
      // =========================================================================
      totalRpcCalls = 0;
      const freshBeforeAge = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokA}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(freshBeforeAge.indexUpToDate, true);
      assert.equal(totalRpcCalls, 0);

      fakeNowMs += 15_000; // > indexFreshnessMaxAgeMs (10_000) without a new run!
      totalRpcCalls = 0;
      const [hStale, rStale, pStale] = await Promise.all([
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<MemberHoldingsViewV5>,
        (await fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<MemberReceivedViewV5>,
        (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<{ indexUpToDate: boolean }>,
      ]);
      assert.equal(hStale.indexUpToDate, false, "advancing clock past maxAgeMs must flip /holdings indexUpToDate=false");
      assert.equal(rStale.indexUpToDate, false, "advancing clock past maxAgeMs must flip /received indexUpToDate=false");
      assert.equal(pStale.indexUpToDate, false, "advancing clock past maxAgeMs must flip /primary indexUpToDate=false");
      assert.equal(totalRpcCalls, 0, "stale-age checks on the three routes must still make 0 chain requests");
      await server.syncHoldingsIndex();

      // =========================================================================
      // Point 1a: `PUT /primary` with chain answer held -> member clears during
      // check -> expect 409 and NO choice saved!
      // =========================================================================
      // Clear Member B first so they start at selection_revision = 2 (cleared), then try PUT while held!
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/primary`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${tokB}` },
        })).status,
        200,
      );
      let hitClearGate!: () => void;
      const clearGateReached = new Promise<void>((r) => { hitClearGate = r; });
      let releaseClearGate!: () => void;
      ethCallGate = new Promise<void>((r) => { releaseClearGate = r; });
      onEthCallHitGate = () => { hitClearGate(); };

      // Omit `expectedSelectionRevision` to prove `selectPrimaryHandleV5` itself reads revision before asking the chain!
      const putDuringClearPromise = fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "testtld", label: "fastput02" }),
      });
      await clearGateReached;

      // Clear while the PUT's chain check is held!
      const concurrentClearRes = await fetch(`${server.url}/api/pirate-names/primary`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${tokB}` },
      });
      assert.equal(concurrentClearRes.status, 200);

      onEthCallHitGate = null;
      ethCallGate = null;
      releaseClearGate();

      const putDuringClearRes = await putDuringClearPromise;
      assert.equal(putDuringClearRes.status, 409, "PUT /primary cleared during held chain check MUST return 409");
      const priBAfterClearRace = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as { primary: unknown };
      assert.equal(priBAfterClearRace.primary, null, "no choice may be saved when cleared during PUT chain check");

      // =========================================================================
      // Point 1b: `PUT /primary` for brand-new member (no row!) with chain answer
      // held -> retire AND re-add TLD during check -> expect 409 and NO choice saved!
      // =========================================================================
      const giftC = await planOperatorGiftV5(await stack.sourceOptions(), {
        tld: "secondtld",
        label: "retput003",
        recipient: stack.accounts.holderC.address,
      });
      assert.equal(giftC.status, "gift_ready");
      await executePlannedRegistryActions(giftC.actions, async (action) => {
        const hash = await wAdmin.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        await stack.publicClient.waitForTransactionReceipt({ hash });
        return hash;
      });
      await stack.settle();
      await server.syncHoldingsIndex();

      let hitRetireGate!: () => void;
      const retireGateReached = new Promise<void>((r) => { hitRetireGate = r; });
      let releaseRetireGate!: () => void;
      ethCallGate = new Promise<void>((r) => { releaseRetireGate = r; });
      onEthCallHitGate = () => { hitRetireGate(); };

      const putDuringRetirePromise = fetch(`${server.url}/api/pirate-names/primary`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokC}`, "content-type": "application/json" },
        body: JSON.stringify({ tld: "secondtld", label: "retput003" }),
      });
      await retireGateReached;

      // Retire AND re-add `secondtld` while PUT's chain check is held!
      await server.retireTld("secondtld");
      await server.addTld(
        { tld: "secondtld", authorization: tld2.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash) },
      );

      onEthCallHitGate = null;
      ethCallGate = null;
      releaseRetireGate();

      const putDuringRetireRes = await putDuringRetirePromise;
      assert.equal(
        putDuringRetireRes.status,
        409,
        "PUT /primary across retire + re-add during held chain check MUST return 409",
      );
      await server.syncHoldingsIndex();
      const priCAfterRetireRace = (await (await fetch(`${server.url}/api/pirate-names/primary`, {
        headers: { authorization: `Bearer ${tokC}` },
      })).json()) as { primary: unknown };
      assert.equal(
        priCAfterRetireRace.primary,
        null,
        "no choice may be saved when TLD was retired and re-added during PUT chain check",
      );
      const roCheckC = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const rowC = roCheckC
          .prepare("SELECT status FROM pirate_v5_selected_handles WHERE subject_id=?")
          .get("club.local:acct-c") as { status?: string } | undefined;
        assert.equal(rowC, undefined, "rolled-back PUT across retire+re-add must leave no row in pirate_v5_selected_handles");
      } finally {
        roCheckC.close();
      }

      // =========================================================================
      // Point 2: Hold a short reorg replay with NO new TLD -> `/holdings`,
      // `/received`, and `/primary` immediately report `indexUpToDate: false`
      // (with 0 RPCs), and `true` again once recovery finishes!
      // =========================================================================
      const snapShortReorg = (await stack.testClient.request({ method: "evm_snapshot" as never })) as Hex;
      const fastTokenId = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "fastclm01"), 1n);
      await stack.publicClient.waitForTransactionReceipt({
        hash: await wMemberA.writeContract({
          address: stack.registry,
          abi: sharedRegistryV4Abi,
          functionName: "transferFrom",
          args: [stack.accounts.memberA.address, stack.accounts.memberB.address, fastTokenId],
        }),
      });
      await stack.settle();
      await server.syncHoldingsIndex();

      // Confirm caught-up and NO unbackfilled TLD before the reorg!
      const hBeforeShortReorg = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(hBeforeShortReorg.indexUpToDate, true);
      assert.equal(hBeforeShortReorg.holdings.some((item) => item.name === "fastclm01.testtld"), true);

      // Revert to retained ancestor and mine 1 empty replacement block (NO new TLD added!).
      assert.equal(await stack.testClient.request({ method: "evm_revert" as never, params: [snapShortReorg] as never }), true);
      await stack.testClient.mine({ blocks: 1 });

      let hitReplayGate!: () => void;
      const replayGateReached = new Promise<void>((r) => { hitReplayGate = r; });
      let releaseReplayGate!: () => void;
      rangeLogsGate = new Promise<void>((r) => { releaseReplayGate = r; });
      onRangeLogsHitGate = () => { hitReplayGate(); };

      const shortReorgSync = server.syncHoldingsIndex();
      await replayGateReached;

      // While the short replay is paused (after tip replacement was detected, BEFORE commit):
      // all three routes MUST report `indexUpToDate: false` with 0 RPC calls!
      const callsBeforeRead = totalRpcCalls;
      const [hDuringReorg, rDuringReorg, pDuringReorg] = await Promise.all([
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokB}` } })).json() as Promise<MemberHoldingsViewV5>,
        (await fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokB}` } })).json() as Promise<MemberReceivedViewV5>,
        (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<{ indexUpToDate: boolean }>,
      ]);
      assert.equal(totalRpcCalls, callsBeforeRead, "three routes during held reorg replay must make 0 RPC calls");
      assert.equal(hDuringReorg.indexUpToDate, false, "/holdings must report indexUpToDate=false while repairing a replaced block");
      assert.equal(rDuringReorg.indexUpToDate, false, "/received must report indexUpToDate=false while repairing a replaced block");
      assert.equal(pDuringReorg.indexUpToDate, false, "/primary must report indexUpToDate=false while repairing a replaced block");

      // Release the replay and wait for recovery -> all three routes flip back to `indexUpToDate: true`!
      onRangeLogsHitGate = null;
      rangeLogsGate = null;
      releaseReplayGate();
      const reorgRes = await shortReorgSync;
      assert.equal(reorgRes.reorged, true);

      const callsAfterRecovery = totalRpcCalls;
      const [hAfterReorgA, hAfterReorgB, rAfterReorgB, pAfterReorgA] = await Promise.all([
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<MemberHoldingsViewV5>,
        (await fetch(`${server.url}/api/pirate-names/holdings`, { headers: { authorization: `Bearer ${tokB}` } })).json() as Promise<MemberHoldingsViewV5>,
        (await fetch(`${server.url}/api/pirate-names/received`, { headers: { authorization: `Bearer ${tokB}` } })).json() as Promise<MemberReceivedViewV5>,
        (await fetch(`${server.url}/api/pirate-names/primary`, { headers: { authorization: `Bearer ${tokA}` } })).json() as Promise<{ indexUpToDate: boolean; primary: { name: string } | null }>,
      ]);
      assert.equal(totalRpcCalls, callsAfterRecovery, "three routes after reorg recovery must make 0 RPC calls");
      assert.equal(hAfterReorgA.indexUpToDate, true);
      assert.equal(hAfterReorgB.indexUpToDate, true);
      assert.equal(rAfterReorgB.indexUpToDate, true);
      assert.equal(pAfterReorgA.indexUpToDate, true);
      assert.equal(hAfterReorgA.holdings.some((item) => item.name === "fastclm01.testtld"), true);
      assert.equal(hAfterReorgB.holdings.some((item) => item.name === "fastclm01.testtld"), false);
      assert.equal(pAfterReorgA.primary?.name, "fastclm01.testtld");

      // =========================================================================
      // REVIEW-16: When a held index run FAILS once while a claim confirmed during
      // it (timer OFF), log the failure and run the queued follow-up ONCE so the
      // new name appears in `/holdings` without calling the index by hand!
      // =========================================================================
      const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "r16-t3", scopeTag: "r16-s3", communityId });
      await server.addTld(
        { tld: "thirdtld", authorization: tld3.scopeAuth, claimsEnabled: true },
        { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
      );
      await server.syncHoldingsIndex();
      await stack.testClient.mine({ blocks: 1 });

      const errCountBefore = loggedErrors.length;
      let hitFailGate!: () => void;
      const failGateReached = new Promise<void>((r) => { hitFailGate = r; });
      let releaseFailGate!: () => void;
      rangeLogsGate = new Promise<void>((r) => { releaseFailGate = r; });
      onRangeLogsHitGate = () => { hitFailGate(); };

      const heldFailedRun = server.syncHoldingsIndex();
      await failGateReached;

      // Confirm a claim on `thirdtld` WHILE the index run is held!
      const cFailFollowUp = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r16-fail-followup-01",
          label: "afterfail1",
          tld: "thirdtld",
          selectAsPrimary: false,
        }),
      })).json()) as PirateClaimView;
      assert.equal(cFailFollowUp.state, "consumed");

      // Let the held run FAIL ONCE -> the queued follow-up must still run once automatically!
      failRangeLogsCount = 1;
      onRangeLogsHitGate = null;
      rangeLogsGate = null;
      releaseFailGate();
      await assert.rejects(() => heldFailedRun, /simulated_held_run_failure/);
      assert.ok(
        loggedErrors.slice(errCountBefore).some((line) => line.includes("claim_server_holdings_sync_error")),
        "failed held run must still be logged before running the queued follow-up",
      );

      let foundAfterFail = false;
      for (let i = 0; i < 60; i++) {
        const hAfterFail = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
          headers: { authorization: `Bearer ${tokA}` },
        })).json()) as MemberHoldingsViewV5;
        if (hAfterFail.indexUpToDate && hAfterFail.holdings.some((item) => item.name === "afterfail1.thirdtld")) {
          foundAfterFail = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(
        foundAfterFail,
        true,
        "claim confirmed during a failing index run must still appear in /holdings via the single follow-up run",
      );

      // =========================================================================
      // REVIEW-16 Optional (`|| choiceApplied` coverage): claim is ALREADY
      // consumed on chain & in DB, while choice was deferred; ONLY the worker
      // saves the choice later (timer OFF), triggering immediate holdings sync!
      // =========================================================================
      // Fail `effectiveOwner` (called ONLY by observeLiveNameSafeAndLatestV5 inside
      // applyClaimAttachedPrimaryChoiceV5) so POST /claims confirms `consumed` (recording
      // `alreadyConsumed = true`) while leaving the wish undecided; also fail range eth_getLogs
      // so the claim-confirm sync fails and `workeronly2` is NOT in `pirate_v5_tokens` yet!
      failEffectiveOwnerCalls = true;
      failRangeLogsCount = 2;
      const cBWorkerRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokB}`, "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "r16-worker-only-b02",
          label: "workeronly2",
          tld: "thirdtld",
          selectAsPrimary: true,
        }),
      });
      assert.equal(cBWorkerRes.status, 200);
      const cBWorker = (await cBWorkerRes.json()) as PirateClaimView;
      assert.equal(cBWorker.state, "consumed");
      // Give the failing claim-confirm sync a moment to finish rejecting cleanly.
      await new Promise((r) => setTimeout(r, 150));

      // Verify `workeronly2` is NOT indexed yet and NOT decided yet (yet `consumed` IS recorded -> `alreadyConsumed = true`!).
      const hBNotYet = (await (await fetch(`${server.url}/api/pirate-names/holdings`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberHoldingsViewV5;
      assert.equal(hBNotYet.indexUpToDate, false);
      assert.equal(hBNotYet.holdings.some((item) => item.name === "workeronly2.thirdtld"), false);

      // Restore RPC, then run ONLY the worker's pending-choice pass (timer OFF, NO `syncHoldingsIndex()` call!):
      // `alreadyConsumed` is true, ONLY `choiceApplied` is true -> triggers immediate holdings sync!
      failEffectiveOwnerCalls = false;
      failRangeLogsCount = 0;
      server.services.get("thirdtld")!.config.isWalletLinked = async (subject, wallet) =>
        subject === "club.local:acct-b" && wallet === stack.accounts.memberB.address;
      const workerCount = await server.reconcilePendingPrimaryChoices();
      assert.ok(workerCount >= 1);
      assert.equal(
        await waitForPrimaryAndHolding(tokB, "workeronly2.thirdtld"),
        true,
        "when only the worker saves the choice on an already-consumed claim, || choiceApplied must trigger holdings sync",
      );
    } finally {
      ethCallGate = null;
      onEthCallHitGate = null;
      rangeLogsGate = null;
      onRangeLogsHitGate = null;
      failRangeLogsCount = 0;
      failEffectiveOwnerCalls = false;
      await server.close();
    }
  } finally {
    await new Promise<void>((r) => rpcServer.close(() => r()));
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
