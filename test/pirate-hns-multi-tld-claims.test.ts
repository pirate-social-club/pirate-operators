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
import { readFileSync } from "node:fs";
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

test("Slice 2: multi-TLD claim server, pre-sign special-rule refusal, policyRevision auto-resign, lapsed allowance recovery, and proxy forwarding", { timeout: 90_000 }, async () => {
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
      args: [tld1.namespaceId, ["reserved1", "pricedone"], [NOT_FOR_SALE, 25_000_000n]],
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
        gasLimit: 500_000n,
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

    const server = await startPirateNameClaimServer({
      config: {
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
              gasLimit: 500_000n,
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
              gasLimit: 500_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("s2-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath: ":memory:",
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
      },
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
          { tld: "testtld", claimsEnabled: true, order: 0 },
          { tld: "secondtld", claimsEnabled: true, order: 1 },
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

      // 4. Member 1 claims one 8L+ free name on BOTH testtld and secondtld!
      const claimTld1 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "s2-m1-tld1-000001", label: "sailor01", tld: "testtld" }),
      })).json()) as PirateClaimView;
      assert.equal(claimTld1.state, "consumed");
      assert.equal(claimTld1.tld, "testtld");

      const claimTld2 = (await (await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ idempotencyKey: "s2-m1-tld2-000001", label: "sailor01", tld: "secondtld" }),
      })).json()) as PirateClaimView;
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

      // 5. Policy revision auto-resign: create pending claim on testtld for member-2, bump policyRevision
      // on-chain via setPremiumPrices, then retry same idempotencyKey -> automatically re-signs and settles!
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
        args: [tld1.namespaceId, ["reserved2"], [NOT_FOR_SALE]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txBump });
      await stack.settle();

      // Same idempotencyKey retry automatically supersedes the stale policyRevision row and settles cleanly!
      const resignedRes = await fetch(`${server.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ idempotencyKey: "s2-m2-resign-0001", label: "mariner2", tld: "testtld" }),
      });
      assert.equal(resignedRes.status, 200);
      const resignedClaim = (await resignedRes.json()) as PirateClaimView;
      assert.equal(resignedClaim.state, "consumed");
      assert.equal(resignedClaim.label, "mariner2");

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
        args: [tld1.namespaceId, ["harbor04"], [NOT_FOR_SALE]],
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

      // 6. Closing claims on testtld leaves secondtld open!
      server.setClaimsEnabled("testtld", false);
      const closedQuote = (await (await fetch(`${server.url}/api/pirate-names/quote?label=openname1&tld=testtld`, {
        headers: { authorization: `Bearer ${tokenC}` },
      })).json()) as PirateClaimQuoteView;
      assert.equal(closedQuote.eligible, false);
      assert.equal(closedQuote.reason, "claims_closed");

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
      server.setClaimsEnabled("testtld", true);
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
      const auth2 = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "authority",
        args: [tld2.namespaceId],
      })) as { revision: bigint; freshnessVersion: bigint; maxAuthorityLifetime: bigint };
      const txRefresh2 = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "refreshNamespace",
        args: [
          tld2.namespaceId,
          tld2.authHash,
          keccak256(stringToHex("s2-refresh-after-lapse")),
          nowAfterLapse,
          nowAfterLapse + auth2.maxAuthorityLifetime,
          auth2.revision,
          auth2.freshnessVersion,
        ],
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
      })) as { revision: bigint; freshnessVersion: bigint; maxAuthorityLifetime: bigint };
      const txRefresh3 = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "refreshNamespace",
        args: [
          tld3.namespaceId,
          tld3.authHash,
          keccak256(stringToHex("s2-refresh-tld3")),
          nowAfterLapse,
          nowAfterLapse + auth3.maxAuthorityLifetime,
          auth3.revision,
          auth3.freshnessVersion,
        ],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txRefresh3 });
      await stack.settle();

      server.addTld(
        {
          tld: "thirdtld",
          authorization: tld3.scopeAuth,
          claimsEnabled: true,
          gas: {
            gasLimit: 500_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("s2-budget-tld3")),
            budgetLimitWei: 50_000_000_000_000_000n,
          },
        },
        { proofs: makeProofs(tld3.authHash, tld3.scopeAuth.evidenceHash) },
      );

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
    } finally {
      await server.close();
    }
  } finally {
    await runtime.dispose();
    await stack.dispose();
  }
});
