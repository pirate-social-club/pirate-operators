// End-to-end and behavioral tests for:
//  - GET /api/pirate-names/mine (null, pending, expired-unconsumed, consumed, wallet linkage, 409 conflict)
//  - Bounded per-caller rate limiting on GET /api/pirate-names/suggest (429 + Retry-After)
//  - Optional same-origin community-server proxy (/api/pirate-names/{mine,suggest,quote,claims,claims/:requestId})
//    mounted in communityFetch: 404 when unconfigured, 503 when misconfigured, 401 when signed out,
//    403 without CSRF, 400 on forged body fields, full SIWE session -> Ed25519 bearer -> claim server flow,
//    409 on second claim, 401 cross-community rejection, and safe 503 on upstream outage.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { getAddress, keccak256, stringToHex, type Address, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { isCanonicalSharedLabel } from "../packages/community-names/v4-codec.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import {
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
  type ClaimAuthConfig,
  type PirateClaimServerConfig,
} from "../services/pirate-name-claim-server.ts";
import type {
  PirateClaimQuoteView,
  PirateClaimSuggestionView,
  PirateClaimView,
  PirateNameMineView,
} from "../services/pirate-name-claim-service.ts";
import { communityRuntime } from "./community-runtime.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

test("GET /api/pirate-names/mine tracks claim lifecycle, enforces fail-closed account conflict, and GET /suggest enforces per-caller rate limit", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-mine-ratelimit-");
  const sqlitePath = join(tmpDir, "claims-mine.sqlite");
  const issuerA = generateKeyPairSync("ed25519");
  const issuerAPubPem = issuerA.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerAPrivPem = issuerA.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const audience = "pirate-name-claim-service:pirate";
  const testMnemonic = "test test test test test test test test test test test junk";
  const walletA = mnemonicToAccount(testMnemonic, { addressIndex: 11 }).address;
  const walletB = mnemonicToAccount(testMnemonic, { addressIndex: 12 }).address;
  let nowMs = Date.now();
  try {
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-mine-epoch-1",
      scopeTag: "pirate-mine-scope-1",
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
      ],
    };

    const config: PirateClaimServerConfig = {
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
        budgetBucket: keccak256(stringToHex("mine-ratelimit-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      auth: authConfig,
      suggestMaxAttempts: 4,
      suggestRateLimit: { windowMs: 60_000, maxRequests: 2 },
    };

    let failGrantOnce = false;
    const server = await startPirateNameClaimServer({
      config,
      proofs,
      sourceOptions: stack.sourceOptions,
      signGrant: async (typedData) => {
        if (failGrantOnce) {
          failGrantOnce = false;
          throw new Error("transient grant failure for pending state test");
        }
        return stack.accounts.grantSigner.signTypedData(typedData as never);
      },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
      nowMs: () => nowMs,
    });

    const mint = (subjectId: string, recipient: Address) => {
      const iat = Math.floor(Date.now() / 1000);
      return signEd25519ClaimAuthToken(
        issuerAPrivPem,
        {
          iss: "community-alpha",
          aud: audience,
          communityId: pirate.scopeAuth.communityId,
          subjectId,
          recipient,
          iat,
          exp: iat + 120,
        },
        "k1",
      );
    };

    try {
      // 1. /mine requires authentication (401) and rejects non-GET (405).
      assert.equal((await fetch(`${server.url}/api/pirate-names/mine`)).status, 401);
      const tokenA = await mint("acct-a", walletA);
      const tokenB = await mint("acct-b", walletB);
      assert.equal(
        (await fetch(`${server.url}/api/pirate-names/mine`, { method: "POST", headers: { authorization: `Bearer ${tokenA}` } })).status,
        405,
      );

      // 2. Never-claimed caller gets { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: null }.
      const mineEmptyRes = await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(mineEmptyRes.status, 200);
      assert.deepEqual(await mineEmptyRes.json(), {
        schema: "pirate.v4-name-mine/1",
        tld: "pirate",
        claim: null,
      });

      // 3. Per-caller bounded rate limiting on GET /api/pirate-names/suggest (maxRequests = 2 per 60s).
      assert.equal((await fetch(`${server.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${tokenA}` } })).status, 200);
      assert.equal((await fetch(`${server.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${tokenA}` } })).status, 200);
      const limitedRes = await fetch(`${server.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${tokenA}` } });
      assert.equal(limitedRes.status, 429);
      assert.ok(Number(limitedRes.headers.get("retry-after")) >= 1, "429 must include positive Retry-After header");
      assert.equal(((await limitedRes.json()) as Record<string, unknown>).error, "rate_limited");
      // Independent caller B is NOT rate-limited by caller A.
      assert.equal((await fetch(`${server.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${tokenB}` } })).status, 200);
      // Advancing time past windowMs restores caller A's quota.
      nowMs += 61_000;
      assert.equal((await fetch(`${server.url}/api/pirate-names/suggest`, { headers: { authorization: `Bearer ${tokenA}` } })).status, 200);

      // 4. Pending -> expired-unconsumed -> consumed progression observed via GET /mine.
      failGrantOnce = true;
      const pendingPost = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "mine-pending-00001", label: "minepending1" }),
      });
      assert.equal(pendingPost.status, 503);

      const minePending = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(minePending.schema, "pirate.v4-name-mine/1");
      assert.equal(minePending.tld, "pirate");
      assert.equal(minePending.claim?.state, "pending");
      assert.equal(minePending.claim?.label, "minepending1");

      // Advance past 900s grant deadline -> expired-unconsumed for same subject, null for unrelated subject with same wallet.
      await stack.testClient.increaseTime({ seconds: 1000 });
      await stack.settle();
      const mineExpired = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineExpired.claim?.state, "expired-unconsumed");

      const otherSubjectSameWallet = await mint("acct-other-device", walletA);
      const mineOtherAfterExpired = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${otherSubjectSameWallet}` },
      })).json()) as PirateNameMineView;
      assert.equal(mineOtherAfterExpired.claim, null, "unrelated subject must not see another subject's expired-unconsumed attempt");

      // Claim again with fresh idempotencyKey -> settles consumed.
      const settledA = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "mine-settled-00001", label: "minesettled1" }),
      })).json()) as PirateClaimView;
      assert.equal(settledA.state, "consumed");

      const mineConsumed = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateNameMineView;
      const byId = (await (await fetch(`${server.url}/api/pirate-names/claims/${settledA.requestId}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })).json()) as PirateClaimView;
      assert.deepEqual(mineConsumed.claim, byId, "GET /mine claim must match GET /claims/:requestId exactly");

      // Cross-community / new-device wallet linkage: different subjectId with SAME verified wallet sees settled handle AND can read /claims/:requestId!
      const mineByWallet = (await (await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${otherSubjectSameWallet}` },
      })).json()) as PirateNameMineView;
      assert.deepEqual(mineByWallet.claim, byId);
      const byIdWallet = await fetch(`${server.url}/api/pirate-names/claims/${settledA.requestId}`, {
        headers: { authorization: `Bearer ${otherSubjectSameWallet}` },
      });
      assert.equal(byIdWallet.status, 200);

      // 5. Account-claim conflict fails closed with 409 when subject and recipient hold two DIFFERENT settled claims!
      const settledB = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "mine-settled-b0001", label: "minesettled2" }),
      })).json()) as PirateClaimView;
      assert.equal(settledB.state, "consumed");

      const conflictedToken = await mint("acct-a", walletB);
      const conflictRes = await fetch(`${server.url}/api/pirate-names/mine`, {
        headers: { authorization: `Bearer ${conflictedToken}` },
      });
      assert.equal(conflictRes.status, 409);
      assert.equal(((await conflictRes.json()) as Record<string, unknown>).error, "account_claim_conflict");
    } finally {
      await server.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

test("Community server optional /api/pirate-names proxy stays 404 when unconfigured and runs full SIWE session -> Ed25519 -> claim server journey when configured", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const runtime = await communityRuntime();
  const tmpDir = makeTempDir("pirate-community-proxy-e2e-");
  const sqlitePath = join(tmpDir, "claims-proxy.sqlite");
  const browserUser = privateKeyToAccount(`0x${"33".repeat(32)}`);
  const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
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
  const posts = releasePostsFixture(publisher, communityConfig);

  const communityKey = generateKeyPairSync("ed25519");
  const communityPubPem = communityKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const communityPrivPem = communityKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const otherCommunityKey = generateKeyPairSync("ed25519");
  const otherCommunityPubPem = otherCommunityKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const otherCommunityPrivPem = otherCommunityKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const otherCommunityId = keccak256(stringToHex("untrusted-other-community"));
  const audience = "pirate-name-claim-service:pirate";

  try {
    // Admit `.pirate` scoped to the exact communityConfig.communityId.
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-proxy-epoch-1",
      scopeTag: "pirate-proxy-scope-1",
      communityId: communityConfig.communityId,
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: pirate.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: pirate.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };

    const claimServer = await startPirateNameClaimServer({
      config: {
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
          budgetBucket: keccak256(stringToHex("proxy-e2e-budget")),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [
            {
              issuer: "community-main",
              communityId: communityConfig.communityId,
              publicKeyPem: communityPubPem,
              keyId: "ed1",
            },
            {
              issuer: "community-other",
              communityId: otherCommunityId,
              publicKeyPem: otherCommunityPubPem,
              keyId: "ed1",
            },
          ],
        },
        suggestMaxAttempts: 6,
      },
      proofs,
      sourceOptions: stack.sourceOptions,
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    try {
      const baseEnv = {
        DB: runtime.db,
        MEDIA: runtime.media,
        JOBS: { send: async () => {} },
        ASSETS: {
          fetch: async () => new Response("<main>Community</main>", { headers: { "content-type": "text/html" } }),
        },
        COMMUNITY_NAME: firstSong.name,
        PLAN_ID: firstSong.planId,
        APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
        CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      } as unknown as CommunityEnv;

      const basePorts: CommunityDependencies = {
        publicReads: { client: posts.client, profile: posts.profile },
        configuration: async () => communityConfig,
        verifyLogin: verifyLoginOffline,
        creatorHealth: async () => true,
      };

      const callCommunity = (
        env: CommunityEnv,
        ports: CommunityDependencies,
        path: string,
        init: RequestInit = {},
      ) => communityFetch(new Request(firstSong.origin + path, init), env, ports);

      // 1. Default unconfigured community server returns 404 on every /api/pirate-names/* path!
      assert.equal((await callCommunity(baseEnv, basePorts, "/api/pirate-names/mine")).status, 404);
      assert.equal((await callCommunity(baseEnv, basePorts, "/api/pirate-names/suggest")).status, 404);
      assert.equal((await callCommunity(baseEnv, basePorts, "/api/pirate-names/quote?label=quiet-harbor-4821")).status, 404);
      assert.equal(
        (await callCommunity(baseEnv, basePorts, "/api/pirate-names/claims", { method: "POST", headers: { origin: firstSong.origin } })).status,
        404,
      );

      // 2. Partial/misconfigured env (config JSON without signing key PEM) fails closed with 503.
      const misconfiguredEnv = {
        ...baseEnv,
        PIRATE_NAMES_PROXY_CONFIG_JSON: JSON.stringify({
          claimServiceBaseUrl: claimServer.url,
          issuer: "community-main",
          audience,
          communityId: communityConfig.communityId,
          keyId: "ed1",
        }),
      } as CommunityEnv;
      const misconfRes = await callCommunity(misconfiguredEnv, basePorts, "/api/pirate-names/mine");
      assert.equal(misconfRes.status, 503);
      assert.equal(((await misconfRes.json()) as Record<string, unknown>).error, "pirate_names_proxy_misconfigured");

      // 3. Properly configured community env enables the same-origin proxy.
      const enabledEnv = {
        ...misconfiguredEnv,
        PIRATE_NAMES_PROXY_SIGNING_KEY_PEM: communityPrivPem,
      } as CommunityEnv;

      // Signed-out browser gets 401 session_required on all proxied endpoints.
      assert.equal((await callCommunity(enabledEnv, basePorts, "/api/pirate-names/mine")).status, 401);
      assert.equal((await callCommunity(enabledEnv, basePorts, "/api/pirate-names/suggest")).status, 401);
      assert.equal((await callCommunity(enabledEnv, basePorts, "/api/pirate-names/quote?label=quiet-harbor-4821")).status, 401);
      assert.equal(
        (
          await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
            method: "POST",
            headers: { origin: firstSong.origin, "content-type": "application/json" },
            body: JSON.stringify({ idempotencyKey: "signed-out-claim-01", label: "quiet-harbor-4821" }),
          })
        ).status,
        401,
      );

      // 4. Sign in browser via real SIWE challenge/verify on community server!
      const challengeRes = await callCommunity(enabledEnv, basePorts, "/api/auth/challenge", {
        method: "POST",
        headers: { origin: firstSong.origin, "content-type": "application/json" },
        body: JSON.stringify({ address: browserUser.address }),
      });
      assert.equal(challengeRes.status, 200);
      const challenge = (await challengeRes.json()) as { id: string; message: string };
      const signature = await browserUser.signMessage({ message: challenge.message });
      const verifyRes = await callCommunity(enabledEnv, basePorts, "/api/auth/verify", {
        method: "POST",
        headers: { origin: firstSong.origin, "content-type": "application/json" },
        body: JSON.stringify({ id: challenge.id, signature }),
      });
      assert.equal(verifyRes.status, 200);
      const setCookie = verifyRes.headers.get("set-cookie") ?? "";
      const cookiePair = setCookie.split(";")[0]!;
      assert.ok(cookiePair.startsWith("__Host-community_session="));
      const { csrf } = (await verifyRes.json()) as { csrf: string };
      assert.ok(csrf.length > 0);

      // 5. Full signed-in browser journey through same-origin community proxy -> Ed25519 bearer -> claim server!
      const mineBefore = (await (
        await callCommunity(enabledEnv, basePorts, "/api/pirate-names/mine", {
          headers: { cookie: cookiePair },
        })
      ).json()) as PirateNameMineView;
      assert.deepEqual(mineBefore, { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: null });

      const suggestRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/suggest", {
        headers: { cookie: cookiePair },
      });
      assert.equal(suggestRes.status, 200);
      const suggestion = (await suggestRes.json()) as PirateClaimSuggestionView;
      assert.equal(suggestion.schema, "pirate.v4-name-suggestion/1");
      assert.ok(isCanonicalSharedLabel(suggestion.label, 8));

      const quoteRes = await callCommunity(
        enabledEnv,
        basePorts,
        `/api/pirate-names/quote?label=${encodeURIComponent(suggestion.label)}`,
        { headers: { cookie: cookiePair } },
      );
      assert.equal(quoteRes.status, 200);
      const quote = (await quoteRes.json()) as PirateClaimQuoteView;
      assert.equal(quote.eligible, true);
      assert.equal(quote.label, suggestion.label);

      // POST /claims without X-CSRF-Token is rejected 403 csrf_required.
      const noCsrfRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
        method: "POST",
        headers: { origin: firstSong.origin, cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "proxy-nocsrf-00001", label: suggestion.label }),
      });
      assert.equal(noCsrfRes.status, 403);
      assert.equal(((await noCsrfRes.json()) as Record<string, unknown>).error, "csrf_required");

      // POST /claims attempting to inject recipient or subjectId in body is rejected 400 request_conflict!
      const forgedBodyRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
        method: "POST",
        headers: {
          origin: firstSong.origin,
          cookie: cookiePair,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          idempotencyKey: "proxy-forged-00001",
          label: suggestion.label,
          recipient: stack.accounts.memberB.address,
        }),
      });
      assert.equal(forgedBodyRes.status, 400);
      assert.equal(((await forgedBodyRes.json()) as Record<string, unknown>).error, "request_conflict");

      // POST /claims forwards maxAnnualRenewalPriceAtomic + renewalToken through the proxy:
      // a cap below the live renewal quote is refused 409 renewal_price_changed before signing.
      const tooLowCapRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
        method: "POST",
        headers: {
          origin: firstSong.origin,
          cookie: cookiePair,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          idempotencyKey: "proxy-lowcap-00001",
          label: suggestion.label,
          maxAnnualRenewalPriceAtomic: "0",
          renewalToken: quote.renewalToken,
        }),
      });
      assert.equal(tooLowCapRes.status, 409);
      assert.equal(((await tooLowCapRes.json()) as Record<string, unknown>).error, "renewal_price_changed");

      // Valid POST /claims with quoted renewal ceiling succeeds and binds recipient exclusively to the SIWE session wallet!
      const claimRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
        method: "POST",
        headers: {
          origin: firstSong.origin,
          cookie: cookiePair,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          idempotencyKey: "proxy-claim-000001",
          label: suggestion.label,
          maxAnnualRenewalPriceAtomic: quote.annualRenewalPriceAtomic,
          renewalToken: quote.renewalToken,
        }),
      });
      assert.equal(claimRes.status, 200);
      const claimView = (await claimRes.json()) as PirateClaimView;
      assert.equal(claimView.state, "consumed");
      assert.equal(claimView.label, suggestion.label);
      assert.equal(claimView.recipient, getAddress(browserUser.address));
      assert.ok(claimView.receipt);

      // GET /claims/:requestId and GET /mine both return the exact settled PirateClaimView!
      const statusRes = await callCommunity(
        enabledEnv,
        basePorts,
        `/api/pirate-names/claims/${claimView.requestId}`,
        { headers: { cookie: cookiePair } },
      );
      assert.equal(statusRes.status, 200);
      const statusView = (await statusRes.json()) as PirateClaimView;
      assert.deepEqual(statusView, claimView);

      const mineAfterRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/mine", {
        headers: { cookie: cookiePair },
      });
      assert.equal(mineAfterRes.status, 200);
      const mineAfter = (await mineAfterRes.json()) as PirateNameMineView;
      assert.deepEqual(mineAfter, { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: claimView });

      // Second free claim by the same signed-in user with a new idempotencyKey is rejected 409 already_claimed!
      const secondClaimRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/claims", {
        method: "POST",
        headers: {
          origin: firstSong.origin,
          cookie: cookiePair,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "proxy-claim-000002", label: "secondhandle99" }),
      });
      assert.equal(secondClaimRes.status, 409);
      assert.equal(((await secondClaimRes.json()) as Record<string, unknown>).error, "already_claimed");

      // 6. Cross-community issuer key rejection: a proxy minting with `community-other` key is rejected 401 by claim server!
      const crossCommunityEnv = {
        ...baseEnv,
        PIRATE_NAMES_PROXY_CONFIG_JSON: JSON.stringify({
          claimServiceBaseUrl: claimServer.url,
          issuer: "community-other",
          audience,
          communityId: communityConfig.communityId,
          keyId: "ed1",
        }),
        PIRATE_NAMES_PROXY_SIGNING_KEY_PEM: otherCommunityPrivPem,
      } as CommunityEnv;
      const crossRes = await callCommunity(crossCommunityEnv, basePorts, "/api/pirate-names/mine", {
        headers: { cookie: cookiePair },
      });
      assert.equal(crossRes.status, 401);

      // 7. Upstream claim service unreachable returns safe 503 claim_service_unavailable (no internal URL/key leak).
      await claimServer.close();
      const outageRes = await callCommunity(enabledEnv, basePorts, "/api/pirate-names/mine", {
        headers: { cookie: cookiePair },
      });
      assert.equal(outageRes.status, 503);
      const outageText = await outageRes.text();
      assert.ok(!outageText.includes(claimServer.url), "503 body must not leak internal claimServiceBaseUrl");
      assert.equal((JSON.parse(outageText) as Record<string, unknown>).error, "claim_service_unavailable");
    } finally {
      await claimServer.close();
    }
  } finally {
    await runtime.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

test("Compiled community Worker boots cleanly in workerd, mints WebCrypto Ed25519 bearer tokens inside workerd, and Node claim server verifies and settles them", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-workerd-proxy-");
  const sqlitePath = join(tmpDir, "claims-workerd.sqlite");
  const browserUser = privateKeyToAccount(`0x${"44".repeat(32)}`);
  const audience = "pirate-name-claim-service:pirate";
  const communityId = firstSong.directoryProfile.communityId;
  const workerKey = generateKeyPairSync("ed25519");
  const workerPubPem = workerKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const workerPrivPem = workerKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  // Compile the real Cloudflare Worker bundle exactly as `test/community-worker.test.ts` does.
  const bundle = await build({
    entryPoints: ["services/community-application.ts"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2024",
    external: ["node:*"],
    minify: true,
    logLevel: "silent",
  });
  const workerScript = bundle.outputFiles[0]!.text;
  assert.ok(!workerScript.includes("pirate-name-claims-v4.sql"), "compiled Worker must not pull Node claim server schema URL");
  assert.ok(!workerScript.includes("node:sqlite"), "compiled Worker must not pull node:sqlite");
  assert.ok(!workerScript.includes("node:http"), "compiled Worker must not pull node:http");

  const applyWorkerMigrations = async (db: Awaited<ReturnType<Miniflare["getD1Database"]>>) => {
    for (const name of [
      "0001_setup.sql",
      "0002_first_song.sql",
      "0003_publication_journal.sql",
      "0004_creator_connection.sql",
      "0008_karaoke.sql",
    ]) {
      const sql = await readFile(`apps/community-wizard/infra/migrations/${name}`, "utf8");
      await db.batch(
        sql
          .replace(/--[^\n]*/g, "")
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => db.prepare(s)),
      );
    }
  };

  let unconfiguredMf: Miniflare | undefined;
  let configuredMf: Miniflare | undefined;
  let claimServer: Awaited<ReturnType<typeof startPirateNameClaimServer>> | undefined;
  try {
    // 1. Unconfigured compiled Worker boots cleanly in workerd and returns 404 on /api/pirate-names/*.
    unconfiguredMf = new Miniflare({
      modules: true,
      script: workerScript,
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      d1Databases: ["DB"],
      bindings: {
        PLAN_ID: firstSong.planId,
        APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
        CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
      },
    });
    await applyWorkerMigrations(await unconfiguredMf.getD1Database("DB"));
    const uncfgMine = await unconfiguredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/mine`);
    assert.equal(uncfgMine.status, 404);
    const uncfgClaims = await unconfiguredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/claims`, {
      method: "POST",
      headers: { origin: firstSong.origin, "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "uncfg-key-00001", label: "uncfglabel1" }),
    });
    assert.equal(uncfgClaims.status, 404);

    // 2. Start live Node claim server trusting ONLY `compiled-worker-community` / `wk1`.
    const pirate = await stack.admitTld({
      tld: "pirate",
      authTag: "pirate-workerd-epoch-1",
      scopeTag: "pirate-workerd-scope-1",
      communityId,
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return { namespaceAuthorizationHash: pirate.authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: pirate.scopeAuth.evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    };
    claimServer = await startPirateNameClaimServer({
      config: {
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
          budgetBucket: keccak256(stringToHex("workerd-proxy-budget")),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [
            {
              issuer: "compiled-worker-community",
              communityId,
              publicKeyPem: workerPubPem,
              keyId: "wk1",
            },
          ],
        },
        suggestMaxAttempts: 6,
      },
      proofs,
      sourceOptions: stack.sourceOptions,
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    // 3. Boot compiled Worker in workerd WITH proxy configured and forward outboundService -> live Node claim server.
    const capturedTokens: string[] = [];
    let injectRedirect = false;
    const upstreamBase = "https://claim-service.invalid";
    configuredMf = new Miniflare({
      modules: true,
      script: workerScript,
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      d1Databases: ["DB"],
      bindings: {
        PLAN_ID: firstSong.planId,
        APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
        CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
        PIRATE_NAMES_PROXY_CONFIG_JSON: JSON.stringify({
          claimServiceBaseUrl: upstreamBase,
          issuer: "compiled-worker-community",
          audience,
          communityId,
          keyId: "wk1",
          tokenLifetimeSeconds: 60,
        }),
        PIRATE_NAMES_PROXY_SIGNING_KEY_PEM: workerPrivPem,
      },
      outboundService: async (request: {
        url: string;
        method: string;
        headers: { get(name: string): string | null };
        text(): Promise<string>;
      }) => {
        const reqUrl = new URL(request.url);
        assert.equal(reqUrl.origin, upstreamBase, `unexpected outbound request to ${request.url}`);
        const authHeader = request.headers.get("authorization") ?? "";
        assert.match(authHeader, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
        capturedTokens.push(authHeader.slice("Bearer ".length));
        if (injectRedirect) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://attacker.invalid/steal-token" },
          });
        }
        const forwardHeaders: Record<string, string> = {
          accept: request.headers.get("accept") ?? "application/json",
          authorization: authHeader,
        };
        const ct = request.headers.get("content-type");
        if (ct) forwardHeaders["content-type"] = ct;
        const body = request.method === "POST" ? await request.text() : undefined;
        const upstreamRes = await fetch(`${claimServer!.url}${reqUrl.pathname}${reqUrl.search}`, {
          method: request.method,
          headers: forwardHeaders,
          ...(body !== undefined ? { body } : {}),
        });
        const respHeaders = new Headers();
        const respCt = upstreamRes.headers.get("content-type");
        if (respCt) respHeaders.set("content-type", respCt);
        const retryAfter = upstreamRes.headers.get("retry-after");
        if (retryAfter) respHeaders.set("retry-after", retryAfter);
        return new Response(await upstreamRes.text(), {
          status: upstreamRes.status,
          headers: respHeaders,
        });
      },
    });

    const db = await configuredMf.getD1Database("DB");
    await applyWorkerMigrations(db);

    // Seed a real SIWE session in the Worker's D1 database.
    const authCtx = { communityId, origin: firstSong.origin };
    const challenge = await loginChallenge(db as never, authCtx, browserUser.address);
    const sig = await browserUser.signMessage({ message: challenge.message });
    const verified = await loginVerify(db as never, authCtx, challenge.id, sig, verifyLoginOffline);
    const cookiePair = verified.cookie.split(";")[0]!;
    const csrf = verified.csrf;

    // Signed-out request rejected 401 before minting any token.
    const signedOutRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/mine`);
    assert.equal(signedOutRes.status, 401);
    assert.equal(capturedTokens.length, 0);

    // Signed-in GET /mine mints Ed25519 token inside workerd -> Node claim server verifies it -> 200 claim: null.
    const mineBeforeRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/mine`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(mineBeforeRes.status, 200);
    assert.deepEqual(await mineBeforeRes.json(), {
      schema: "pirate.v4-name-mine/1",
      tld: "pirate",
      claim: null,
    });

    // Signed-in GET /suggest mints Ed25519 token inside workerd -> Node claim server verifies -> 200 valid label.
    const suggestRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/suggest`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(suggestRes.status, 200);
    const suggestion = (await suggestRes.json()) as PirateClaimSuggestionView;
    assert.ok(isCanonicalSharedLabel(suggestion.label, 8));

    // Signed-in POST /claims with Origin + CSRF mints Ed25519 token inside workerd -> Node claim server settles on-chain!
    const claimRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/claims`, {
      method: "POST",
      headers: {
        origin: firstSong.origin,
        cookie: cookiePair,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "workerd-claim-00001", label: suggestion.label }),
    });
    assert.equal(claimRes.status, 200);
    const settled = (await claimRes.json()) as PirateClaimView;
    assert.equal(settled.state, "consumed");
    assert.equal(settled.label, suggestion.label);
    assert.equal(settled.recipient, getAddress(browserUser.address));
    assert.ok(settled.receipt);

    // Signed-in GET /mine now returns the settled claim verified across workerd -> Node claim server!
    const mineAfterRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/mine`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(mineAfterRes.status, 200);
    assert.deepEqual(await mineAfterRes.json(), {
      schema: "pirate.v4-name-mine/1",
      tld: "pirate",
      claim: settled,
    });

    // Confirm every call minted a fresh WebCrypto Ed25519 token inside workerd with expected header & claims.
    assert.equal(capturedTokens.length, 4);
    const [headerB64, payloadB64] = capturedTokens[0]!.split(".");
    const decodedHeader = JSON.parse(Buffer.from(headerB64!, "base64url").toString("utf8")) as Record<string, unknown>;
    const decodedPayload = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8")) as Record<string, unknown>;
    assert.deepEqual(decodedHeader, { alg: "EdDSA", typ: "pirate-claim-auth+jwt", kid: "wk1" });
    assert.equal(decodedPayload.iss, "compiled-worker-community");
    assert.equal(decodedPayload.aud, audience);
    assert.equal(decodedPayload.communityId, communityId.toLowerCase());
    assert.equal(decodedPayload.recipient, getAddress(browserUser.address));

    // Confirm workerd refuses a 302 redirect from upstream (fail-closed 503, never follows to attacker origin).
    injectRedirect = true;
    const redirectRes = await configuredMf.dispatchFetch(`${firstSong.origin}/api/pirate-names/mine`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(redirectRes.status, 503);
    assert.equal(((await redirectRes.json()) as Record<string, unknown>).error, "claim_service_unavailable");
    assert.equal(capturedTokens.length, 5);
  } finally {
    if (configuredMf) await configuredMf.dispose();
    if (unconfiguredMf) await unconfiguredMf.dispose();
    if (claimServer) await claimServer.close();
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});
