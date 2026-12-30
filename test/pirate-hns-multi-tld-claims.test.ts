// Integration tests for Slice 2 (multi-TLD claim service, server, proxy, schema):
//  - Multi-TLD configuration, `/api/pirate-names/tlds`, `(tld, label)` routing on every route,
//    and adding a 3rd TLD purely from settings with zero code changes.
//  - Closing claims on one TLD refuses claims/suggest on that TLD while leaving other TLDs open.
//  - Pre-sign refusal for reserved (`NOT_FOR_SALE`), explicitly priced, and unknown open-list special rules.
//  - Automatic grant re-signing when an operator batch raises `policyRevision` mid-claim (and refusal if
//    the pending claim's own label became reserved).
//  - Lapsed-name free-claim allowance fix: after 365d + 30d grace (`Status.Released`), the member's
//    free-claim allowance on that TLD is released (`released_generation`), while an active transfer does NOT release it.
//  - Freshness defaults (`>= 900` on MegaETH chains) and 503 `Retry-After` on stale safe block.
//  - Same-origin community proxy forwards `/tlds`, `?tld=`, and `{ idempotencyKey, label, tld }` while still
//    rejecting forged body fields like `recipient`.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createWalletClient,
  defineChain,
  getAddress,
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
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import {
  DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS,
  parseClaimServerConfig,
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
} from "../services/pirate-name-claim-server.ts";
import type {
  PirateClaimQuoteView,
  PirateClaimView,
  PirateNameMineView,
  PirateTldsView,
} from "../services/pirate-name-claim-service.ts";
import { communityRuntime } from "./community-runtime.ts";

test("Shared emoji/display label parser counts visual characters (never bytes), restores emoji colour, and validates xn-- TLDs", () => {
  const wave = parseNameLabel("🌊");
  assert.deepEqual(wave, { ascii: "xn--qg8h", display: "🌊\ufe0f", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("xn--qg8h"), wave);
  // Point 26: heart and keycap keep colour presentation (U+FE0F) without a table; tone and flags stay clean.
  assert.deepEqual(parseNameLabel("❤️"), { ascii: "xn--qei", display: "❤️", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("❤"), { ascii: "xn--qei", display: "❤️", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("xn--qei"), { ascii: "xn--qei", display: "❤️", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("👍🏽"), { ascii: "xn--on8h5e", display: "👍🏽", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("🇳🇱"), { ascii: "xn--p77hd", display: "🇳🇱", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("1️⃣"), { ascii: "xn--1-2sn", display: "1️⃣", visualLength: 1, isEmoji: true });
  assert.deepEqual(parseNameLabel("xn--1-2sn"), { ascii: "xn--1-2sn", display: "1️⃣", visualLength: 1, isEmoji: true });
  const combo = parseNameLabel("night🌊");
  assert.deepEqual(combo, { ascii: "xn--night-5d93d", display: "night🌊\ufe0f", visualLength: 6, isEmoji: true });

  // Browser-refused ZWJ emoji, non-emoji scripts, decoded hyphen rules (UTS 46 / NameLabel.sol), and URL delimiters MUST be refused.
  assert.equal(parseNameLabel("👨‍👩‍👧"), null);
  assert.equal(parseNameLabel("🏴‍☠️"), null);
  assert.equal(parseNameLabel("а"), null);
  assert.equal(parseNameLabel("بحر"), null);
  assert.equal(parseNameLabel("ab--cd"), null);
  assert.equal(parseNameLabel("-🌊"), null);
  assert.equal(parseNameLabel("🌊-"), null);
  assert.equal(parseNameLabel("ab--🌊"), null);
  assert.equal(parseNameLabel("👍🏽--a"), null);
  assert.equal(parseNameLabel("night?owl"), null);
  assert.equal(parseNameLabel("night#owl"), null);

  // Point 27: TLDs allow valid xn-- punycode and refuse query/hash/percent/broken xn--.
  assert.equal(parseTldLabel("xn--qg8h"), "xn--qg8h");
  assert.equal(parseTldLabel("🌊"), "xn--qg8h");
  assert.equal(parseTldLabel("pirate"), "pirate");
  assert.equal(parseTldLabel("ab--cd"), null);
  assert.equal(parseTldLabel("har?bor"), null);
  assert.equal(parseTldLabel("har#bor"), null);
  assert.equal(parseTldLabel("%68arbor"), null);
  assert.equal(parseTldLabel("xn--zzzzzzzz"), null);

  // formatShownName matches the contract picture rule: emoji label and emoji TLD show colour display,
  // while non-emoji xn-- TLDs keep their ASCII address form.
  assert.equal(formatShownName("sailor01", "testtld"), "sailor01.testtld");
  assert.equal(
    formatShownName("xn--1-2sn360a5p05cja68nfd94cbwhy35e", "xn--qg8h"),
    "🌊\ufe0f🔥\ufe0f❤️🇳🇱👍🏽1️⃣🎧\ufe0f🌙\ufe0f.🌊\ufe0f",
  );
  assert.equal(formatShownName("nightowl", "xn--80ak6aa92e"), "nightowl.xn--80ak6aa92e");
});

test("Slice 2: multi-TLD claim server, persistent pirate_v4_tlds across restart, concurrent multi-TLD claims, old-DB refusal, pre-sign refusals, policyRevision auto-resign, lapsed allowance recovery, and proxy forwarding", { timeout: 90_000 }, async () => {
  const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(tmpBase, { recursive: true });
  const tmpDir = mkdtempSync(join(tmpBase, "pirate-s2-persist-"));
  const sqlitePath = join(tmpDir, "claims.sqlite");
  const oldSchemaPath = join(tmpDir, "old-claims.sqlite");
  const stack = await startLocalV4Stack();
  const runtime = await communityRuntime();
  const issuer = generateKeyPairSync("ed25519");
  const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const audience = "pirate-name-claim-service:multi";
  const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
  const browserUser = privateKeyToAccount(`0x${"77".repeat(32)}`);
  const deployment = JSON.parse(
    readFileSync(
      new URL("../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
      "utf8",
    ),
  );
  const communityConfig = validateConfig({
    ...deployment.configuration,
    publisher: publisher.address.toLowerCase(),
  });
  const communityId = communityConfig.communityId;

  const localChain = defineChain({
    id: 31337,
    name: "pirate-v4-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [stack.rpcUrl] } },
  });
  const walletFor = (account: typeof stack.accounts.admin) =>
    createWalletClient({ chain: localChain, account, transport: http(stack.rpcUrl) });

  try {
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "s2-tld1", scopeTag: "s2-scope1", communityId });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "s2-tld2", scopeTag: "s2-scope2", communityId });
    const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "s2-tld3", scopeTag: "s2-scope3", communityId });

    // Set on-chain reserved (NOT_FOR_SALE) and explicitly priced labels on testtld.
    const adminWallet = walletFor(stack.accounts.admin);
    const txRules = await adminWallet.writeContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "setPremiumPrices",
      args: [
        tld1.namespaceId,
        [
          { label: "reserved1", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n },
          { label: "pricedone", primaryPrice: 25_000_000n, annualRenewalPrice: 100_000n },
        ],
      ],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: txRules });
    await stack.settle();

    // Verify freshness defaults (>= 900) and MegaETH >= 900 enforcement.
    const parsedDefault = parseClaimServerConfig({
      host: "127.0.0.1",
      port: 0,
      tld: "testtld",
      sqlitePath: ":memory:",
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      authorization: tld1.scopeAuth,
      gas: {
        gasLimit: 800_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("s2-default-bucket")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
    });
    assert.equal(parsedDefault.maxSourceAgeSeconds, DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS);
    assert.ok(parsedDefault.maxSourceAgeSeconds >= 900);

    const megaSource = { ...stack.source, chainId: 6343 as const };
    assert.throws(
      () =>
        parseClaimServerConfig({
          host: "127.0.0.1",
          port: 0,
          tld: "testtld",
          sqlitePath: ":memory:",
          rpcUrl: stack.rpcUrl,
          source: megaSource,
          expectedSourceSha256: sharedSourceSha256V4(megaSource),
          maxSourceAgeSeconds: 300,
          authorization: tld1.scopeAuth,
          gas: parsedDefault.gas,
        }),
      /maxSourceAgeSeconds must be >= 900/,
    );

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });

    let grantSignCount = 0;
    let failGrantOnce = false;
    let simulateStale = false;
    const sourceOptions = async () => {
      const base = await stack.sourceOptions();
      if (simulateStale) {
        return { ...base, maxAgeSeconds: 10, now: () => base.now!() + 500n };
      }
      return { ...base, maxAgeSeconds: 900 };
    };

    const serverConfig = {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            specialNameRules: [{ label: "auctioned1", kind: "dutch_auction" }],
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("s2-budget-tld1")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
          {
            tld: "secondtld",
            authorization: tld2.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("s2-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: parsedDefault.gas,
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [{ issuer: "community-multi", communityId, publicKeyPem: issuerPubPem, keyId: "k1" }],
        },
        suggestMaxAttempts: 6,
      };

    // Point 25: existing claims DB with old table CHECK constraints must refuse to start!
    {
      const oldDb = new DatabaseSync(oldSchemaPath);
      oldDb.exec(`
        CREATE TABLE pirate_v4_claims (request_id TEXT PRIMARY KEY, label TEXT CHECK(length(label) BETWEEN 8 AND 63));
        CREATE TABLE pirate_v4_active_slots (label TEXT CHECK(length(label) BETWEEN 8 AND 63));
        CREATE TABLE pirate_v4_slot_releases (reason TEXT CHECK(reason IN ('expired_unconsumed','released_generation')));
        CREATE TABLE pirate_v4_nonce_releases (reason TEXT CHECK(reason IN ('expired_unconsumed')));
        CREATE TABLE pirate_v4_account_claim_releases (reason TEXT CHECK(reason IN ('expired_unconsumed')));
      `);
      oldDb.close();
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            config: { ...serverConfig, sqlitePath: oldSchemaPath },
            proofsByTld: {
              testtld: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
              secondtld: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
            },
            sourceOptions,
            signGrant: async (td) => {
          if (failGrantOnce) {
            failGrantOnce = false;
            throw new Error("injected_grant_outage_p8");
          }
          return stack.accounts.grantSigner.signTypedData(td as never);
        },
            submitterAddress: stack.accounts.submitter.address,
            signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
          }),
        /claims_schema_outdated/,
      );
    }

    let server = await startPirateNameClaimServer({
      config: serverConfig,
      proofsByTld: {
        testtld: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
      },
      sourceOptions,
      signGrant: async (td) => {
        if (failGrantOnce) {
          failGrantOnce = false;
          throw new Error("simulated grant outage for policyRevision test");
        }
        grantSignCount += 1;
        return stack.accounts.grantSigner.signTypedData(td as never);
      },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const mint = (subjectId: string, recipient: Address) => {
      const iat = Math.floor(Date.now() / 1000);
      return signEd25519ClaimAuthToken(
        issuerPrivPem,
        { iss: "community-multi", aud: audience, communityId, subjectId, recipient, iat, exp: iat + 120 },
        "k1",
      );
    };

    try {
      const tokenA = await mint("member-1", stack.accounts.memberA.address);
      const tokenB = await mint("member-2", stack.accounts.memberB.address);
      const tokenC = await mint("member-3", stack.accounts.holderC.address);

      // 1. GET /api/pirate-names/tlds returns both TLDs in configured order.
      const tldsRes = await fetch(`${server.url}/api/pirate-names/tlds`, {
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(tldsRes.status, 200);
      const tldsBody = (await tldsRes.json()) as PirateTldsView;
      assert.deepEqual(tldsBody, {
        schema: "pirate.v4-name-tlds/1",
        tlds: [
          { tld: "testtld", shownTld: "testtld", claimsEnabled: true, order: 0 },
          { tld: "secondtld", shownTld: "secondtld", claimsEnabled: true, order: 1 },
        ],
      });

      // 2. Stale safe block returns 503 stale_state with Retry-After header.
      simulateStale = true;
      const staleQuote = await fetch(`${server.url}/api/pirate-names/quote?label=sailor01&tld=testtld`, {
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(staleQuote.status, 503);
      assert.equal(staleQuote.headers.get("retry-after"), "15");
      assert.equal(((await staleQuote.json()) as Record<string, unknown>).error, "stale_state");
      simulateStale = false;

      // 3. Pre-sign refusal for reserved (`NOT_FOR_SALE`), priced, and unknown open-list rule kinds!
      const signCountBefore = grantSignCount;
      for (const [label, expectedReason] of [
        ["reserved1", "name_reserved"],
        ["pricedone", "not_free"],
        ["auctioned1", "name_unavailable"],
      ] as const) {
        const qRes = await fetch(`${server.url}/api/pirate-names/quote?label=${label}&tld=testtld`, {
          headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(qRes.status, 200);
        const q = (await qRes.json()) as PirateClaimQuoteView;
        assert.equal(q.eligible, false);
        assert.equal(q.reason, expectedReason);
        if (label === "auctioned1") assert.equal(q.specialRuleKind, "dutch_auction");

        const cRes = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ idempotencyKey: `refuse-${label}-00001`, label, tld: "testtld" }),
        });
        assert.equal(cRes.status, 409);
        assert.equal(((await cRes.json()) as Record<string, unknown>).error, expectedReason);
      }
      assert.equal(grantSignCount, signCountBefore, "refused special/reserved names must NEVER trigger grant signing");

      // Emoji 1-char / 8-byte punycode (`xn--qg8h` / `🌊`) and 7-emoji MUST NEVER pass the 8-char free check or sign!
      const signBeforeEmojiRefusal = grantSignCount;
      for (const shortEmoji of ["xn--qg8h", "🌊", "xn--r7hz259nkba10bxc02ir9c"]) {
        const qShort = await fetch(`${server.url}/api/pirate-names/quote?label=${encodeURIComponent(shortEmoji)}&tld=testtld`, {
          headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(qShort.status, 422, `${shortEmoji} must be refused on quote as < 8 visual chars`);
        const cShort = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ idempotencyKey: `short-emoji-refuse-${shortEmoji.length}`, label: shortEmoji, tld: "testtld" }),
        });
        assert.equal(cShort.status, 422, `${shortEmoji} must be refused on claim before signing`);
      }
      assert.equal(grantSignCount, signBeforeEmojiRefusal, "short emoji refusals must NEVER trigger grant signing");

      // 4. Point 11: Member 1 claims one 8L+ free name on BOTH testtld and secondtld CONCURRENTLY
      // sharing ONE submitter account -> BOTH settle 200 consumed without 503 nonce collision!
      const [resTld1, resTld2] = await Promise.all([
        fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ idempotencyKey: "s2-m1-tld1-000001", label: "sailor01", tld: "testtld" }),
        }),
        fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ idempotencyKey: "s2-m1-tld2-000001", label: "sailor01", tld: "secondtld" }),
        }),
      ]);
      assert.equal(resTld1.status, 200);
      assert.equal(resTld2.status, 200);
      const claimTld1 = (await resTld1.json()) as PirateClaimView;
      const claimTld2 = (await resTld2.json()) as PirateClaimView;
      assert.equal(claimTld1.state, "consumed");
      assert.equal(claimTld1.tld, "testtld");
      assert.equal(claimTld2.state, "consumed");
      assert.equal(claimTld2.tld, "secondtld");

      // GET /mine returns all TLDs; GET /mine?tld=secondtld returns exact single-TLD view; /claims/:id routes automatically!
      const mineAll = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineAll.tlds?.length, 2);
      assert.equal(mineAll.tlds?.[0]?.claim?.requestId, claimTld1.requestId);
      assert.equal(mineAll.tlds?.[1]?.claim?.requestId, claimTld2.requestId);

      const mineTld2 = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=secondtld`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineTld2.tld, "secondtld");
      assert.equal(mineTld2.claim?.requestId, claimTld2.requestId);
      assert.equal(mineTld2.tlds, undefined);

      const byIdAuto = (await (await fetch(`${server.url}/api/pirate-names/claims/${claimTld2.requestId}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateClaimView;
      assert.equal(byIdAuto.requestId, claimTld2.requestId);
      assert.equal(byIdAuto.tld, "secondtld");

      // 5. Policy revision update: create pending unsigned claim on testtld for member-2, bump policyRevision
      // on-chain via setPremiumPrices -> same idempotencyKey returns 409 policy_changed (no auto-replacement),
      // /mine proves state === "superseded", and a fresh key succeeds with 2 reservations and 1 send!
      failGrantOnce = true;
      const pendingPolicyRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "s2-m2-resign-0001", label: "mariner2", tld: "testtld" }),
      });
      assert.equal(pendingPolicyRes.status, 503);

      // Operator writes a new reserved batch, raising policy.revision on testtld!
      const txBump = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld1.namespaceId, [{ label: "reserved2", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txBump });
      await stack.settle();

      const signBeforePolicyRefusal = grantSignCount;
      const sameKeyAfterBump = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "s2-m2-resign-0001", label: "mariner2", tld: "testtld" }),
      });
      assert.equal(sameKeyAfterBump.status, 409);
      assert.equal(((await sameKeyAfterBump.json()) as Record<string, unknown>).error, "policy_changed");
      assert.equal(grantSignCount, signBeforePolicyRefusal, "same-key retry after policy bump must not sign");

      const mineSuperseded = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=testtld`, {
        headers: { authorization: `Bearer ${tokenB}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineSuperseded.claim?.state, "superseded");

      // Fresh key succeeds via ordinary slot/account release (2 reservations total, 1 send).
      const freshKeyRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "s2-m2-resign-0002", label: "mariner2", tld: "testtld" }),
      });
      assert.equal(freshKeyRes.status, 200);
      const resignedClaim = (await freshKeyRes.json()) as PirateClaimView;
      assert.equal(resignedClaim.state, "consumed");
      assert.equal(resignedClaim.label, "mariner2");
      assert.equal(grantSignCount, signBeforePolicyRefusal + 1);

      const mineAfterFresh = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=testtld`, {
        headers: { authorization: `Bearer ${tokenB}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineAfterFresh.claim?.requestId, resignedClaim.requestId);
      assert.equal(mineAfterFresh.claim?.state, "consumed");

      // Verify: if a pending claim's OWN label becomes reserved during a policy bump, retry refuses pre-sign!
      failGrantOnce = true;
      const pendingBlocked = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenC}` },
        body: JSON.stringify({ idempotencyKey: "s2-m3-blocked-001", label: "harbor04", tld: "testtld" }),
      });
      assert.equal(pendingBlocked.status, 503);
      const txReserveOwn = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld1.namespaceId, [{ label: "harbor04", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txReserveOwn });
      await stack.settle();
      const signBeforeRefusedResign = grantSignCount;
      const refusedResign = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenC}` },
        body: JSON.stringify({ idempotencyKey: "s2-m3-blocked-001", label: "harbor04", tld: "testtld" }),
      });
      assert.equal(refusedResign.status, 409);
      assert.equal(((await refusedResign.json()) as Record<string, unknown>).error, "name_reserved");
      assert.equal(grantSignCount, signBeforeRefusedResign);

      // Renewal ceiling protection (CONTRACT-RENEWALS.md):
      //  a) Quote -> operator raises renewal -> POST with old maxAnnualRenewalPriceAtomic refuses 409 before signing.
      //  b) Wrong renewalToken refuses 409 renewal_terms_changed before signing.
      //  c) Pending claim -> operator raises renewal (or sets higher premium renewal) -> retry refuses 409
      //     renewal_price_changed without signing; lowering renewal -> auto-resign keeps original ceiling;
      //     re-submitting with new idempotencyKey and accepted higher maxAnnualRenewalPriceAtomic succeeds!
      const tokenD = await mint("member-renewal-guard", stack.accounts.payeeB.address);
      const quoteBeforeRise = (await (await fetch(`${server.url}/api/pirate-names/quote?label=tidepool1&tld=secondtld`, {
        headers: { authorization: `Bearer ${tokenD}` },
      })).json()) as PirateClaimQuoteView;
      assert.equal(quoteBeforeRise.annualRenewalPriceAtomic, "100000");

      // Raise renewal price on secondtld (all lengths -> 500_000) between quote and POST!
      const txRaiseTld2 = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setLengthPrices",
        args: [tld2.namespaceId, [{ primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 500_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRaiseTld2 });
      await stack.settle();

      const signBeforeCeiling = grantSignCount;
      const postAboveCap = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-post-cap-01",
          label: "tidepool1",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: quoteBeforeRise.annualRenewalPriceAtomic,
          renewalToken: quoteBeforeRise.renewalToken,
        }),
      });
      assert.equal(postAboveCap.status, 409);
      assert.equal(((await postAboveCap.json()) as Record<string, unknown>).error, "renewal_price_changed");
      assert.equal(grantSignCount, signBeforeCeiling, "must never sign when renewal exceeds maxAnnualRenewalPriceAtomic");

      const postWrongToken = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-post-tok-01",
          label: "tidepool1",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: "500000",
          renewalToken: stack.accounts.treasury.address,
        }),
      });
      assert.equal(postWrongToken.status, 409);
      assert.equal(((await postWrongToken.json()) as Record<string, unknown>).error, "renewal_terms_changed");
      assert.equal(grantSignCount, signBeforeCeiling);

      // Create pending claim at 500_000 (without explicit max -> first quote 500_000 is stored as the limit),
      // then operator raises renewal to 900_000 -> retry MUST refuse 409 renewal_price_changed and NOT sign!
      failGrantOnce = true;
      const pendingRenRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({ idempotencyKey: "s2-ren-retry-cap-01", label: "tidepool1", tld: "secondtld" }),
      });
      assert.equal(pendingRenRes.status, 503);

      // Replaying same idempotencyKey with a conflicting maxAnnualRenewalPriceAtomic refuses 409 request_conflict.
      const conflictingReplay = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-retry-cap-01",
          label: "tidepool1",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: "999999",
        }),
      });
      assert.equal(conflictingReplay.status, 409);
      assert.equal(((await conflictingReplay.json()) as Record<string, unknown>).error, "request_conflict");

      const txRaiseAgain = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setLengthPrices",
        args: [tld2.namespaceId, [{ primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 900_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRaiseAgain });
      await stack.settle();

      const signBeforeRetryRefusal = grantSignCount;
      const retryAboveCap = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({ idempotencyKey: "s2-ren-retry-cap-01", label: "tidepool1", tld: "secondtld" }),
      });
      assert.equal(retryAboveCap.status, 409);
      assert.equal(((await retryAboveCap.json()) as Record<string, unknown>).error, "renewal_price_changed");
      assert.equal(grantSignCount, signBeforeRetryRefusal, "retry must never auto-resign after renewal price increase");

      // Lowering renewal back to 400_000 (<= original 500_000 limit) still moved policyRevision forward:
      // same idempotencyKey refuses 409 policy_changed, /mine proves superseded, and a fresh key settles at 400_000!
      const txLowerBack = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setLengthPrices",
        args: [tld2.namespaceId, [{ primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 400_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txLowerBack });
      await stack.settle();

      const retryOldKeyAfterLower = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({ idempotencyKey: "s2-ren-retry-cap-01", label: "tidepool1", tld: "secondtld" }),
      });
      assert.equal(retryOldKeyAfterLower.status, 409);
      assert.equal(((await retryOldKeyAfterLower.json()) as Record<string, unknown>).error, "policy_changed");

      const mineLowered = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=secondtld`, {
        headers: { authorization: `Bearer ${tokenD}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineLowered.claim?.state, "superseded");

      const retryFreshKeyWithinCap = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenD}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-retry-cap-02",
          label: "tidepool1",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: "500000",
        }),
      });
      assert.equal(retryFreshKeyWithinCap.status, 200);
      const settledWithinCap = (await retryFreshKeyWithinCap.json()) as PirateClaimView;
      assert.equal(settledWithinCap.state, "consumed");
      assert.equal(settledWithinCap.receipt?.annualRenewalPriceAtomic, "400000");

      // Also verify a fresh request after a 409 renewal_price_changed refusal can accept the new higher rate!
      const tokenE = await mint("member-renewal-reaccept", stack.accounts.operatorB.address);
      failGrantOnce = true;
      const pendingE = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenE}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-reaccept-01",
          label: "seabird01",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: "400000",
        }),
      });
      assert.equal(pendingE.status, 503);
      const txRaiseE = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld2.namespaceId, [{ label: "seabird01", primaryPrice: 0n, annualRenewalPrice: 750_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRaiseE });
      await stack.settle();
      const refusedE = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenE}` },
        body: JSON.stringify({ idempotencyKey: "s2-ren-reaccept-01", label: "seabird01", tld: "secondtld" }),
      });
      assert.equal(refusedE.status, 409);
      assert.equal(((await refusedE.json()) as Record<string, unknown>).error, "renewal_price_changed");
      const acceptedE = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenE}` },
        body: JSON.stringify({
          idempotencyKey: "s2-ren-reaccept-02",
          label: "seabird01",
          tld: "secondtld",
          maxAnnualRenewalPriceAtomic: "750000",
        }),
      });
      assert.equal(acceptedE.status, 200);
      const viewE = (await acceptedE.json()) as PirateClaimView;
      assert.equal(viewE.state, "consumed");
      assert.equal(viewE.receipt?.annualRenewalPriceAtomic, "750000");

      // 6. Point 7: Closing claims on testtld persists in pirate_v4_tlds across a full server restart!
      await server.setClaimsEnabled("testtld", false);
      await server.close();
      server = await startPirateNameClaimServer({
        config: serverConfig,
        proofsByTld: {
          testtld: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          secondtld: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
          thirdtld: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash),
        },
        sourceOptions,
        signGrant: async (td) => {
          grantSignCount += 1;
          return stack.accounts.grantSigner.signTypedData(td as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => { await stack.settle(); },
      });
      const closedQuote = (await (await fetch(`${server.url}/api/pirate-names/quote?label=openname1&tld=testtld`, {
        headers: { authorization: `Bearer ${tokenC}` },
      })).json()) as PirateClaimQuoteView;
      assert.equal(closedQuote.eligible, false);
      assert.equal(closedQuote.reason, "claims_closed", "closed TLD MUST stay closed after restart");

      const closedSuggest = await fetch(`${server.url}/api/pirate-names/suggest?tld=testtld`, {
        headers: { authorization: `Bearer ${tokenC}` },
      });
      assert.equal(closedSuggest.status, 409);

      const closedClaim = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenC}` },
        body: JSON.stringify({ idempotencyKey: "s2-closed-tld1-01", label: "openname1", tld: "testtld" }),
      });
      assert.equal(closedClaim.status, 409);
      assert.equal(((await closedClaim.json()) as Record<string, unknown>).error, "claims_closed");

      // Meanwhile member-2 can still claim cleanly on secondtld!
      const openClaimTld2 = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "s2-m2-tld2-000001", label: "mariner2", tld: "secondtld" }),
      });
      assert.equal(openClaimTld2.status, 200);
      assert.equal(((await openClaimTld2.json()) as PirateClaimView).state, "consumed");

      // 7. Transferring an active name does NOT release the free allowance, whereas lapsing (365d+30d) DOES!
      const tokenIdTld1 = sharedTokenIdFor(sharedNameKeyFor(sharedNamespaceIdFor("testtld"), "sailor01"), 1n);
      const txTransfer = await walletFor(stack.accounts.memberA).writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "transferFrom",
        args: [stack.accounts.memberA.address, stack.accounts.holderC.address, tokenIdTld1],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txTransfer });
      await stack.settle();
      await server.setClaimsEnabled("testtld", true);
      const afterTransferClaim = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "s2-m1-after-xfer1", label: "afterxfer1", tld: "testtld" }),
      });
      assert.equal(afterTransferClaim.status, 409);
      assert.equal(((await afterTransferClaim.json()) as Record<string, unknown>).error, "already_claimed");

      // Advance past 365d + 30d grace so `sailor01.secondtld` lapses to Status.Released, and refresh secondtld!
      await stack.testClient.increaseTime({ seconds: 396 * 86400 });
      await stack.settle();
      const nowAfterLapse = await stack.currentNow();
      const checkerEpochNow = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "checkerEpoch",
      })) as bigint;
      const auth2 = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "authority",
        args: [tld2.namespaceId],
      })) as { controller: Address; bindingRevision: bigint };
      const att2 = {
        action: 2,
        namespaceId: tld2.namespaceId,
        controller: auth2.controller,
        authorizationHash: tld2.authHash,
        evidenceHash: keccak256(stringToHex("s2-refresh-after-lapse")),
        observedAt: nowAfterLapse,
        validUntil: nowAfterLapse + 30n * 86400n,
        submitBy: nowAfterLapse + 4n * 3600n,
        checkerEpoch: checkerEpochNow,
        expectedRevision: auth2.bindingRevision,
      };
      const sigs2 = await stack.signAttestation(att2);
      const txRefresh2 = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "refreshNamespace",
        args: [att2, sigs2],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRefresh2 });
      await stack.settle();

      const mineAfterLapse = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=secondtld`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineAfterLapse.claim, null, "lapsed handle must clear /mine so member can reclaim");

      const reclaimAfterLapse = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "s2-m1-reclaim-001", label: "reborn01", tld: "secondtld" }),
      });
      assert.equal(reclaimAfterLapse.status, 200);
      const rebornView = (await reclaimAfterLapse.json()) as PirateClaimView;
      assert.equal(rebornView.state, "consumed");
      assert.equal(rebornView.label, "reborn01");

      const releaseRow = await server.service.config.db
        .prepare("SELECT count(*) AS n FROM pirate_v4_account_claim_releases WHERE reason='released_generation'")
        .first<{ n: number }>();
      assert.equal(releaseRow?.n, 2, "lapsed allowance recovery records both subject and recipient released_generation provenance");

      // 8. Adding a 3rd TLD (`thirdtld`) via settings alone works immediately with zero code changes!
      const auth3 = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "authority",
        args: [tld3.namespaceId],
      })) as { controller: Address; bindingRevision: bigint };
      const att3 = {
        action: 2,
        namespaceId: tld3.namespaceId,
        controller: auth3.controller,
        authorizationHash: tld3.authHash,
        evidenceHash: keccak256(stringToHex("s2-refresh-tld3")),
        observedAt: nowAfterLapse,
        validUntil: nowAfterLapse + 30n * 86400n,
        submitBy: nowAfterLapse + 4n * 3600n,
        checkerEpoch: checkerEpochNow,
        expectedRevision: auth3.bindingRevision,
      };
      const sigs3 = await stack.signAttestation(att3);
      const txRefresh3 = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "refreshNamespace",
        args: [att3, sigs3],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRefresh3 });
      await stack.settle();

      await server.addTld(
        {
          tld: "thirdtld",
          authorization: tld3.scopeAuth,
          claimsEnabled: true,
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("s2-budget-tld3")),
            budgetLimitWei: 50_000_000_000_000_000n,
          },
        },
        { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
      );

      // Verify thirdtld ALSO survives a server restart purely from pirate_v4_tlds!
      await server.close();
      server = await startPirateNameClaimServer({
        config: serverConfig,
        proofsByTld: {
          testtld: makeProofs(tld1.authHash, tld1.scopeAuth.evidenceHash),
          secondtld: makeProofs(tld2.authHash, tld2.scopeAuth.evidenceHash),
          thirdtld: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash),
        },
        sourceOptions,
        signGrant: async (td) => {
          if (failGrantOnce) {
            failGrantOnce = false;
            throw new Error("injected_grant_outage_p8");
          }
          return stack.accounts.grantSigner.signTypedData(td as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => { await stack.settle(); },
      });

      // 9. Test same-origin community proxy forwarding `/tlds`, `?tld=thirdtld`, and POST `{ idempotencyKey, label, tld }`!
      const authCtx = { communityId, origin: firstSong.origin };
      const challenge = await loginChallenge(runtime.db, authCtx, browserUser.address);
      const sig = await browserUser.signMessage({ message: challenge.message });
      const verified = await loginVerify(runtime.db, authCtx, challenge.id, sig, verifyLoginOffline);
      const cookiePair = verified.cookie.split(";")[0]!;
      const proxyPorts = {
        db: runtime.db,
        context: authCtx,
        proxyConfig: {
          claimServiceBaseUrl: server.url,
          issuer: "community-multi",
          audience,
          communityId,
          keyId: "k1",
          signingKeyPem: issuerPrivPem,
        },
      };

      const proxyTldsRes = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}/api/pirate-names/tlds`, { headers: { cookie: cookiePair } }),
        proxyPorts,
      );
      assert.equal(proxyTldsRes?.status, 200);
      const proxyTlds = (await proxyTldsRes!.json()) as PirateTldsView;
      assert.deepEqual(proxyTlds.tlds.map((t) => t.tld), ["testtld", "secondtld", "thirdtld"]);

      // Forged recipient field is still rejected 400 by proxy.
      const forgedProxy = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            origin: firstSong.origin,
            cookie: cookiePair,
            "x-csrf-token": verified.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            idempotencyKey: "proxy-forged-multi-1",
            label: "captain3",
            tld: "thirdtld",
            recipient: stack.accounts.memberB.address,
          }),
        }),
        proxyPorts,
      );
      assert.equal(forgedProxy?.status, 400);

      // Valid multi-TLD claim through proxy settles cleanly on thirdtld!
      const proxyClaimRes = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            origin: firstSong.origin,
            cookie: cookiePair,
            "x-csrf-token": verified.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            idempotencyKey: "proxy-thirdtld-0001",
            label: "captain3",
            tld: "thirdtld",
            selectAsPrimary: true,
          }),
        }),
        proxyPorts,
      );
      assert.equal(proxyClaimRes?.status, 200);
      const proxyClaim = (await proxyClaimRes!.json()) as PirateClaimView;
      assert.equal(proxyClaim.state, "consumed");
      assert.equal(proxyClaim.tld, "thirdtld");
      assert.equal(proxyClaim.label, "captain3");
      assert.equal(proxyClaim.recipient, getAddress(browserUser.address));

      // Review-2 Point 3: Verify proxy signed `author_id` into the bearer token and claim server stored it!
      const storedClaim = openReadOnlyClaimsDb(sqlitePath);
      try {
        const hit = storedClaim.findClaimedName("thirdtld", "captain3");
        assert.ok(hit && hit.authorId && /^0x[0-9a-f]{64}$/.test(hit.authorId), "proxy must persist author_id on pirate_v4_claims");
      } finally {
        storedClaim.close();
      }

      // Review-2 Point 8: When member 1's claim is superseded by a policy revision and member 2 takes
      // the same label, retrying member 1's original idempotencyKey MUST return 409 `name_taken` (NOT 404 `not_found`)!
      const thirdSvc = server.services.get("thirdtld")!;
      failGrantOnce = true;
      const m1First = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await mint("member-p8-first", stack.accounts.memberA.address)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "p8-first-member-key", label: "lighthouse", tld: "thirdtld" }),
      });
      assert.equal(m1First.status, 503);
      // Raise policyRevision on thirdtld via operator reserved-name batch.
      const bumpTx = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld3.namespaceId, [{ label: "otherres8", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
      await stack.settle();
      // Member 2 claims `lighthouse` now that member 1's old-revision slot is superseded!
      const m2Claim = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await mint("member-p8-second", stack.accounts.holderC.address)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "p8-second-member-key", label: "lighthouse", tld: "thirdtld" }),
      });
      assert.equal(m2Claim.status, 200);
      assert.equal(((await m2Claim.json()) as PirateClaimView).state, "consumed");
      // Now member 1 retries their original idempotencyKey -> MUST receive 409 `name_taken`!
      const m1Retry = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await mint("member-p8-first", stack.accounts.memberA.address)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "p8-first-member-key", label: "lighthouse", tld: "thirdtld" }),
      });
      assert.equal(m1Retry.status, 409);
      assert.equal(((await m1Retry.json()) as Record<string, unknown>).error, "name_taken");

      // V5 emoji TLD (`xn--qg8h`) + 8-emoji name (typed as Unicode!) + longest 63-byte 19-emoji name!
      const emojiTld = await stack.admitTld({
        tld: "xn--qg8h",
        authTag: "emoji-tld-epoch-1",
        scopeTag: "emoji-tld-scope-1",
        communityId,
      });
      const emojiProofs = makeProofs(emojiTld.authHash, emojiTld.scopeAuth.evidenceHash);
      await server.addTld(
        {
          tld: "xn--qg8h",
          authorization: emojiTld.scopeAuth,
          claimsEnabled: true,
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("slice2-budget-emoji")),
            budgetLimitWei: 20_000_000_000_000_000n,
          },
        },
        { proofs: emojiProofs },
      );
      const expectedEmojiShown = "🌊\ufe0f🔥\ufe0f❤️🇳🇱👍🏽1️⃣🎧\ufe0f🌙\ufe0f.🌊\ufe0f";
      const emojiQuoteRes = await fetch(
        `${server.url}/api/pirate-names/quote?label=${encodeURIComponent("🌊🔥❤️🇳🇱👍🏽1️⃣🎧🌙")}&tld=xn--qg8h`,
        { headers: { authorization: `Bearer ${tokenA}` } },
      );
      assert.equal(emojiQuoteRes.status, 200);
      const emojiQuote = (await emojiQuoteRes.json()) as PirateClaimQuoteView;
      assert.equal(emojiQuote.name, "xn--1-2sn360a5p05cja68nfd94cbwhy35e.xn--qg8h");
      assert.equal(emojiQuote.shownName, expectedEmojiShown);

      const eightEmojiClaim = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "v5-8-emoji-claim-01", label: "🌊🔥❤️🇳🇱👍🏽1️⃣🎧🌙", tld: "xn--qg8h" }),
      });
      assert.equal(eightEmojiClaim.status, 200);
      const eightEmojiView = (await eightEmojiClaim.json()) as PirateClaimView;
      assert.equal(eightEmojiView.state, "consumed");
      assert.equal(eightEmojiView.label, "xn--1-2sn360a5p05cja68nfd94cbwhy35e");
      assert.equal(eightEmojiView.tld, "xn--qg8h");
      assert.equal(eightEmojiView.shownName, expectedEmojiShown);

      const mineEmoji = (await (await fetch(`${server.url}/api/pirate-names/mine?tld=xn--qg8h`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineEmoji.claim?.name, "xn--1-2sn360a5p05cja68nfd94cbwhy35e.xn--qg8h");
      assert.equal(mineEmoji.claim?.shownName, expectedEmojiShown);

      // Longest 63-byte emoji name (19 visible chars) succeeds within 800,000 gas limit!
      const longestEmojiLabel = "xn--1-2sn79w2xa4388nla07qpdx1dncvem88f85a00gzshxprzhai6gta8d13c";
      const longestClaim = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await mint("member-longest-emoji", stack.accounts.memberB.address)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "v5-longest-emoji-01", label: longestEmojiLabel, tld: "xn--qg8h" }),
      });
      assert.equal(longestClaim.status, 200);
      const longestView = (await longestClaim.json()) as PirateClaimView;
      assert.equal(longestView.state, "consumed");
      assert.equal(longestView.label, longestEmojiLabel);
      void thirdSvc;
    } finally {
      await server.close();
    }

    // Verify separate read-only Unix user access (0444 file in 0555 dir) works after server closes (DELETE journal mode).
    chmodSync(sqlitePath, 0o444);
    chmodSync(tmpDir, 0o555);
    try {
      const ro = openReadOnlyClaimsDb(sqlitePath);
      try {
        assert.deepEqual(ro.listTlds().map((t) => t.tld), ["testtld", "secondtld", "thirdtld", "xn--qg8h"]);
        const owners = ro.readHostedOwners("thirdtld");
        assert.equal(owners.get("captain3"), browserUser.address.toLowerCase());
      } finally {
        ro.close();
      }
    } finally {
      chmodSync(tmpDir, 0o755);
      chmodSync(sqlitePath, 0o644);
    }
  } finally {
    await runtime.dispose();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
