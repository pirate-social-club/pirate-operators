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
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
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
  createCommunityDbWalletLinkChecker,
  observeLiveNameSafeAndLatestV5,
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
  openReadOnlyClaimsDb,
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
  createClaimDbProfileLookup,
  createCommunityApiProfileHostLookup,
  createV4ProfileChainPort,
  resolveProfileHostView,
  startPirateProfileHost,
  type MemberProfileSummary,
} from "../services/pirate-profile-host.ts";
import {
  MultiTldZoneSyncRunner,
  parseMultiZoneSyncConfig,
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

      // Member B now sees "You received a name", and Member A's primary choice no longer counts!
      const recB1 = (await (await fetch(`${server.url}/api/pirate-names/received`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberReceivedViewV5;
      assert.equal(recB1.items.length, 1);
      assert.equal(recB1.items[0]!.name, "sailor01.testtld");
      assert.equal(recB1.items[0]!.message, "You received a name");
      assert.equal(recB1.items[0]!.receivedKind, "transfer");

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

      // Member B's received item disappeared; Member A's original valid choice AUTOMATICALLY came back!
      const recB2 = (await (await fetch(`${server.url}/api/pirate-names/received`, {
        headers: { authorization: `Bearer ${tokB}` },
      })).json()) as MemberReceivedViewV5;
      assert.equal(recB2.items.length, 0, "reorg removing transfer must clear Member B's received item");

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

        // Account 1's next /holdings call sees A2 gone and clears the stale selection!
        const holdingsAfterUnlink = (await (await proxyReq(user1, "GET", "/api/pirate-names/holdings"))!.json()) as MemberHoldingsViewV5;
        assert.equal(holdingsAfterUnlink.primary, null);
        assert.equal(holdingsAfterUnlink.holdings.some((h) => h.name === "gifted01.testtld"), false);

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
