// Integration tests for Slice 3 (standalone cookie-free HTTPS profile host):
//  - One fixed ECDSA P-256 key mints exact-name self-signed X.509 v3 certs per `<label>.<tld>`.
//  - Every name on every TLD matches both Node (checkHost + tls.checkServerIdentity) AND OpenSSL 3,
//    and shares the identical DANE-EE `TLSA 3 1 1 <spkiSha256>` pin.
//  - Cookie-free, sign-in-free, strict SNI === Host (421), rejects excluded entrance host (`club.<tld>`).
//  - Anti-deanonymization (Change 3): a name opens a profile ONLY when claimed in the app AND
//    the chain still shows that member's wallet as active owner; transferring an ERC-721 name
//    to another community member's wallet renders a plain page instead of exposing their profile.
//  - Blocked members, lapsed names, and unclaimed names render the plain page; stale safe blocks return 503 Retry-After.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { createWalletClient, defineChain, http, keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  ExactNameCertCache,
  generateProfileHostKeyPair,
  loadProfileHostKeyPair,
  mintExactNameCertificate,
  parseProfileHostname,
} from "../packages/community-names/profile-host-certs.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { openClaimsSqliteD1 } from "../services/pirate-name-claim-server.ts";
import { PirateNameClaimService } from "../services/pirate-name-claim-service.ts";
import {
  createCachedCommunityProfileReader,
  createCachedProfileChainPort,
  createClaimDbProfileLookup,
  createCommunityApiProfileHostLookup,
  createV4ProfileChainPort,
  fetchCommunityPublicProfile,
  startPirateProfileHost,
} from "../services/pirate-profile-host.ts";
import { upsertStoredTld } from "../packages/community-names/tld-store.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { communityProfilesApi } from "../services/community-profiles.ts";
import { communityRuntime } from "./community-runtime.ts";
import { privateKeyToAccount } from "viem/accounts";
import {
  fetchDaneVerifiedHttps,
  InMemoryProfileHostLookup,
} from "./helpers/profile-host-test-helpers.ts";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

test("Exact-name X.509 v3 certificates from one fixed key verify in both Node and OpenSSL 3 with identical TLSA 3 1 1", () => {
  const keyMaterial = generateProfileHostKeyPair();
  const reloaded = loadProfileHostKeyPair(keyMaterial.privateKeyPem);
  assert.equal(reloaded.spkiSha256, keyMaterial.spkiSha256);
  assert.equal(reloaded.tlsaRecord, `3 1 1 ${keyMaterial.spkiSha256}`);

  const longLabel = "a".repeat(59); // 59 + 1 + 7 = 67 chars (> 64 CN limit, relies on SAN)
  const hosts = ["sailor01.testtld", "sailor01.secondtld", "captain3.thirdtld", `${longLabel}.testtld`];
  const tmpDir = makeTempDir("pirate-exact-cert-");
  try {
    for (const hostname of hosts) {
      const minted = mintExactNameCertificate({ hostname, keyMaterial });
      assert.equal(minted.spkiSha256, keyMaterial.spkiSha256);
      // Point 23: certificate notBefore must start ~2 days back to tolerate visitor clock skew.
      assert.ok(Date.now() - minted.validFromMs >= 47 * 3600 * 1000, "cert validFrom must be backdated ~2 days");

      const x509 = new X509Certificate(minted.certPem);
      assert.equal(x509.checkHost(hostname, { wildcards: false, subject: "never" }), hostname);
      assert.equal(x509.checkHost("mariner2.testtld", { wildcards: false, subject: "never" }), undefined);
      assert.ok(!x509.subjectAltName?.includes("*"), "exact-name cert must never include wildcard SAN");

      // Cross-check with OpenSSL CLI (3.0.13 on host): exact hostname matches, wrong name fails, SPKI SHA-256 matches.
      const certPath = join(tmpDir, `${hostname}.pem`);
      writeFileSync(certPath, minted.certPem, "utf8");
      const okCheck = spawnSync("openssl", ["x509", "-in", certPath, "-noout", "-checkhost", hostname], {
        encoding: "utf8",
      });
      assert.equal(okCheck.status, 0, `openssl checkhost failed: ${okCheck.stderr}`);
      assert.match(okCheck.stdout, /does match certificate/);

      const badCheck = spawnSync("openssl", ["x509", "-in", certPath, "-noout", "-checkhost", "stranger9.testtld"], {
        encoding: "utf8",
      });
      assert.equal(badCheck.status, 0);
      assert.match(badCheck.stdout, /does NOT match certificate/);

      const pubRes = spawnSync("openssl", ["x509", "-in", certPath, "-pubkey", "-noout"], { encoding: "utf8" });
      assert.equal(pubRes.status, 0);
      const derRes = spawnSync("openssl", ["pkey", "-pubin", "-outform", "der"], { input: pubRes.stdout });
      assert.equal(derRes.status, 0);
      const opensslSpkiSha256 = createHash("sha256").update(derRes.stdout).digest("hex");
      assert.equal(opensslSpkiSha256, keyMaterial.spkiSha256);
    }

    // Verify bounded cache reuse and invalid host parsing.
    assert.equal(parseProfileHostname("*.testtld"), null);
    assert.equal(parseProfileHostname("a.b.testtld"), null);
    assert.equal(parseProfileHostname("sailor01.localhost"), null);
    const cache = new ExactNameCertCache({ keyMaterial, maxEntries: 2 });
    const c1 = cache.getOrMint("sailor01.testtld");
    const c1Again = cache.getOrMint("sailor01.testtld");
    assert.equal(c1.minted.certPem, c1Again.minted.certPem);
    cache.getOrMint("mariner2.testtld");
    cache.getOrMint("captain3.secondtld");
    assert.equal(cache.size(), 2);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Standalone profile host serves verified app-claimed profiles over DANE TLS 1.3, blocks ERC-721 transfer deanonymization, and stays cookie-free", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const sqlite = openClaimsSqliteD1(":memory:");
  try {
    await sqlite.bootstrap();
    const tld1 = await stack.admitTld({ tld: "testtld", authTag: "ph-tld1", scopeTag: "ph-scope1" });
    const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "ph-tld2", scopeTag: "ph-scope2" });
    const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "ph-tld3", scopeTag: "ph-scope3" });

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const makeClaimService = (tld: string, admitted: typeof tld1) =>
      new PirateNameClaimService({
        db: sqlite.db,
        tld,
        authorization: admitted.scopeAuth,
        sourceOptions: stack.sourceOptions,
        proofs: makeProofs(admitted.authHash, admitted.scopeAuth.evidenceHash),
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex(`ph-budget-${tld}`)),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => { await stack.settle(); },
      });

    const svc1 = makeClaimService("testtld", tld1);
    const svc2 = makeClaimService("secondtld", tld2);
    const svc3 = makeClaimService("thirdtld", tld3);

    // Member 1 claims sailor01 on testtld (explicitly choosing it as primary) and secondtld; Member 2 claims mariner2 on testtld.
    await upsertStoredTld(sqlite.db, { tld: "testtld", sortOrder: 0, claimsEnabled: true });
    const author1Hex = `0x${"a1".repeat(32)}` as Hex;
    const c1 = await svc1.claimFreeName(
      { subjectId: "member-1", authorId: author1Hex, recipient: stack.accounts.memberA.address },
      { idempotencyKey: "ph-claim-m1-tld1-01", label: "sailor01", selectAsPrimary: true },
    );
    const c2 = await svc2.claimFreeName(
      { subjectId: "member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "ph-claim-m1-tld2-01", label: "sailor01" },
    );
    const c3 = await svc1.claimFreeName(
      { subjectId: "member-2", recipient: stack.accounts.memberB.address },
      { idempotencyKey: "ph-claim-m2-tld1-01", label: "mariner2" },
    );
    assert.equal(c1.state, "consumed");
    assert.equal(c2.state, "consumed");
    assert.equal(c3.state, "consumed");

    // Populate InMemoryProfileHostLookup (and verify ClaimDb lookup parity separately).
    const lookup = new InMemoryProfileHostLookup();
    lookup.setProfile("author-rand-01", {
      displayName: "Harbor DJ",
      bio: "Sharing coastal dub records.",
      posts: [{ postId: "post-1", title: "Night Tide", artist: "Sound System", postUrl: "/posts/post-1" }],
    });
    lookup.setProfile("author-rand-02", {
      displayName: "Deck Crew",
      bio: "Late-night synth tapes.",
      posts: [],
    });
    lookup.registerClaimedName({
      tld: "testtld",
      label: "sailor01",
      claimedWallet: stack.accounts.memberA.address,
      authorId: "author-rand-01",
      tokenId: c1.receipt!.tokenId,
    });
    lookup.registerClaimedName({
      tld: "secondtld",
      label: "sailor01",
      claimedWallet: stack.accounts.memberA.address,
      authorId: "author-rand-01",
      tokenId: c2.receipt!.tokenId,
    });
    lookup.registerClaimedName({
      tld: "testtld",
      label: "mariner2",
      claimedWallet: stack.accounts.memberB.address,
      authorId: "author-rand-02",
      tokenId: c3.receipt!.tokenId,
    });

    // Also verify createClaimDbProfileLookup reads directly from `pirate_v5_selected_handles`.
    const dbLookup = createClaimDbProfileLookup({
      db: sqlite.db,
      readPublicProfile: (authorId) => lookup.readPublicProfile(authorId),
    });
    const dbLink = await dbLookup.findClaimedName("testtld", "sailor01");
    assert.equal(dbLink?.authorId, author1Hex);
    assert.equal(dbLink?.tokenId, c1.receipt!.tokenId);

    let simulateStale = false;
    let chainNowMs = Date.now();
    const chain = createV4ProfileChainPort(
      async () => {
        const base = await stack.sourceOptions();
        if (simulateStale) {
          return { ...base, maxAgeSeconds: 10, now: () => base.now!() + 500n };
        }
        return { ...base, maxAgeSeconds: 900 };
      },
      { freshTtlMs: 15_000, staleGraceMs: 60_000, nowMs: () => chainNowMs },
    );

    const keyMaterial = generateProfileHostKeyPair();
    const profileHost = await startPirateProfileHost({
      communityName: "Sound Harbor",
      communityOrigin: "https://club.testtld",
      allowedTlds: ["testtld", "secondtld"],
      excludedHostnames: ["club.testtld"],
      keyMaterial,
      lookup,
      chain,
      staleRetryAfterSeconds: 20,
    });

    try {
      // 1. Both member-1 names open Harbor DJ's profile over DANE TLS 1.3 with exact-name certs and zero cookies.
      for (const hostname of ["sailor01.testtld", "sailor01.secondtld"]) {
        const res = await fetchDaneVerifiedHttps({
          connectHost: profileHost.host,
          connectPort: profileHost.port,
          hostname,
          expectedTlsaRecords: [profileHost.tlsaRecord],
        });
        assert.equal(res.status, 200);
        assert.equal(res.tlsProtocol, "TLSv1.3");
        assert.equal(res.peerSpkiSha256, profileHost.spkiSha256);
        assert.equal(res.peerSan, `DNS:${hostname}`);
        assert.equal(res.headers["set-cookie"], undefined, "profile host must never set cookies");
        assert.match(res.body, /data-profile-kind="profile"/);
        assert.match(res.body, /Harbor DJ/);
        assert.match(res.body, /https:\/\/club\.testtld/);
        assert.match(res.body, /https:\/\/club\.testtld\/posts\/post-1/);
      }

      // 2. Unknown route & removed /.well-known/pirate-profile.json return 404; mismatched Host vs SNI returns 421.
      const wellKnownRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
        path: "/.well-known/pirate-profile.json",
      });
      assert.equal(wellKnownRes.status, 404, "removed brand well-known JSON endpoint must return 404");

      const loginRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
        path: "/api/auth/challenge",
      });
      assert.equal(loginRes.status, 404);

      const misdirected = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.testtld",
        hostHeader: "mariner2.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(misdirected.status, 421);

      await assert.rejects(
        fetchDaneVerifiedHttps({
          connectHost: profileHost.host,
          connectPort: profileHost.port,
          hostname: "sailor01.testtld",
          expectedTlsaRecords: [`3 1 1 ${"0".repeat(64)}`],
        }),
        /dane_tlsa_mismatch/,
      );

      // 3. Excluded entrance hostname `club.testtld` and unknown TLD are refused at TLS SNI handshake.
      for (const refusedHost of ["club.testtld", "sailor01.unknown"]) {
        await assert.rejects(
          new Promise<void>((resolve, reject) => {
            const s = tlsConnect({
              host: profileHost.host,
              port: profileHost.port,
              servername: refusedHost,
              rejectUnauthorized: false,
              minVersion: "TLSv1.3",
            });
            s.once("secureConnect", () => {
              s.destroy();
              resolve();
            });
            s.once("error", reject);
          }),
        );
      }

      // 4. Unclaimed name renders plain page with hostname and community link.
      const unclaimedRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "unclaimed1.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(unclaimedRes.status, 200);
      assert.match(unclaimedRes.body, /data-profile-kind="plain"/);
      assert.match(unclaimedRes.body, /unclaimed1\.testtld/);
      assert.match(unclaimedRes.body, /https:\/\/club\.testtld/);
      assert.ok(!unclaimedRes.body.includes("Harbor DJ"));

      // 4b. Unclaimed emoji name on an emoji TLD renders readable shownName in title and h1
      // while keeping data-hostname as the ASCII punycode address.
      profileHost.addTld("xn--qg8h");
      const emojiHost = "xn--1-2sn360a5p05cja68nfd94cbwhy35e.xn--qg8h";
      const emojiShown = "🌊\ufe0f🔥\ufe0f❤️🇳🇱👍🏽1️⃣🎧\ufe0f🌙\ufe0f.🌊\ufe0f";
      const unclaimedEmojiRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: emojiHost,
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(unclaimedEmojiRes.status, 200);
      assert.match(unclaimedEmojiRes.body, /data-profile-kind="plain"/);
      assert.ok(unclaimedEmojiRes.body.includes(`data-hostname="${emojiHost}"`));
      assert.ok(unclaimedEmojiRes.body.includes(`<title>${emojiShown}</title>`));
      assert.ok(unclaimedEmojiRes.body.includes(`<h1>${emojiShown}</h1>`));

      // 5. Change 3 anti-deanonymization: Member A transfers `sailor01.testtld` ERC-721 to Member B's wallet!
      // Member B has an active profile ("Deck Crew"), yet `sailor01.testtld` MUST show a plain page
      // (neither Harbor DJ nor Deck Crew) because Member B never claimed it in the app!
      const tokenId1 = sharedTokenIdFor(sharedNameKeyFor(sharedNamespaceIdFor("testtld"), "sailor01"), 1n);
      const localChain = defineChain({
        id: 31337,
        name: "pirate-v4-local",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [stack.rpcUrl] } },
      });
      const memberAWallet = createWalletClient({
        chain: localChain,
        account: stack.accounts.memberA,
        transport: http(stack.rpcUrl),
      });
      const txTransfer = await memberAWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "transferFrom",
        args: [stack.accounts.memberA.address, stack.accounts.memberB.address, tokenId1],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txTransfer });
      await stack.settle();
      // Advance past 60s ownership cache TTL so transfer is re-read from chain.
      chainNowMs += 65_000;

      const afterTransfer = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(afterTransfer.status, 200);
      assert.match(afterTransfer.body, /data-profile-kind="plain"/);
      assert.ok(!afterTransfer.body.includes("Harbor DJ"), "previous owner profile must disappear after transfer");
      assert.ok(!afterTransfer.body.includes("Deck Crew"), "recipient wallet must NEVER be deanonymized via ERC-721 transfer");

      // Member B's own app-claimed `mariner2.testtld` still opens Deck Crew!
      const memberBRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "mariner2.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.match(memberBRes.body, /data-profile-kind="profile"/);
      assert.match(memberBRes.body, /Deck Crew/);

      // 6. Blocking Member 1 hides their profile on `sailor01.secondtld`.
      lookup.setBlocked("author-rand-01", true);
      const blockedRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(blockedRes.status, 200);
      assert.match(blockedRes.body, /data-profile-kind="plain"/);
      assert.ok(!blockedRes.body.includes("Harbor DJ"));
      lookup.setBlocked("author-rand-01", false);

      // 7. Delivery 2 outage cap: up to 60s stale grace fallback during chain outage, then plain page past 60s!
      chain.clearCache();
      const confirmedFresh = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(confirmedFresh.status, 200);
      assert.match(confirmedFresh.body, /Harbor DJ/);

      // Chain goes stale/unreachable: within 60s grace (+30s), last confirmed profile stays live!
      simulateStale = true;
      chainNowMs += 30_000;
      const graceRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(graceRes.status, 200, "confirmed ownership must survive outage up to 60 seconds");
      assert.match(graceRes.body, /Harbor DJ/);

      // Past 60s grace (+65s total), serve the neutral plain page!
      chainNowMs += 35_000;
      const staleRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(staleRes.status, 200);
      assert.match(staleRes.body, /data-profile-kind="plain"/);
      assert.ok(!staleRes.body.includes("Harbor DJ"), "past 60s outage cap, profile must fall back to plain page");
      simulateStale = false;
      chain.clearCache();

      // 8. Adding a 3rd TLD (`thirdtld`) via runtime settings alone works with the exact same key & TLSA!
      const c4 = await svc3.claimFreeName(
        { subjectId: "member-1", recipient: stack.accounts.memberA.address },
        { idempotencyKey: "ph-claim-m1-tld3-01", label: "captain3" },
      );
      assert.equal(c4.state, "consumed");
      lookup.registerClaimedName({
        tld: "thirdtld",
        label: "captain3",
        claimedWallet: stack.accounts.memberA.address,
        authorId: "author-rand-01",
        tokenId: c4.receipt!.tokenId,
      });
      profileHost.addTld("thirdtld");
      const thirdRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "captain3.thirdtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(thirdRes.status, 200);
      assert.equal(thirdRes.peerSpkiSha256, profileHost.spkiSha256);
      assert.equal(thirdRes.peerSan, "DNS:captain3.thirdtld");
      assert.match(thirdRes.body, /data-profile-kind="profile"/);
      assert.match(thirdRes.body, /Harbor DJ/);

      // 9. Lapsed name (past 365d expiry) immediately renders the plain page once cache refreshes!
      await stack.testClient.increaseTime({ seconds: 366 * 86400 });
      await stack.settle();
      chain.clearCache();
      const lapsedRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "captain3.thirdtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(lapsedRes.status, 200);
      assert.match(lapsedRes.body, /data-profile-kind="plain"/);

      // 10. Point 8: Caddy loopback mode (loopback-only plain HTTP + get_certificate HTTP PEM endpoint).
      await assert.rejects(
        () =>
          startPirateProfileHost({
            mode: "caddy-loopback",
            host: "0.0.0.0",
            communityName: "Sound Harbor",
            communityOrigin: "https://club.testtld",
            allowedTlds: ["testtld"],
            keyMaterial,
            lookup,
            chain,
          }),
        /caddy_loopback_requires_loopback_host/,
      );
      const caddyMode = await startPirateProfileHost({
        mode: "caddy-loopback",
        host: "127.0.0.1",
        communityName: "Sound Harbor",
        communityOrigin: "https://club.testtld",
        allowedTlds: ["testtld", "secondtld"],
        excludedHostnames: ["club.testtld"],
        keyMaterial,
        lookup,
        chain,
      });
      try {
        assert.ok(caddyMode.certUrl);
        assert.match(caddyMode.certUrl, /\/cert\/[a-zA-Z0-9_-]{16,}/);
        // Point 9: Missing or wrong secret path MUST be refused 403 (never hands out private key).
        const noSecret = await fetch(`http://${caddyMode.host}:${caddyMode.certPort}/?server_name=mariner2.testtld`);
        assert.equal(noSecret.status, 403);
        const wrongSecret = await fetch(`http://${caddyMode.host}:${caddyMode.certPort}/cert/wrongsecret000000?server_name=mariner2.testtld`);
        assert.equal(wrongSecret.status, 403);

        // Point 1: Caddy sends `?server_name=<hostname>`, gets 200 PEM for ours and 204 for unknown/excluded names.
        const certOk = await fetch(`${caddyMode.certUrl}?server_name=mariner2.testtld`);
        assert.equal(certOk.status, 200);
        assert.equal(certOk.headers.get("content-type"), "application/x-pem-file");
        const pemText = await certOk.text();
        assert.match(pemText, /-----BEGIN CERTIFICATE-----/);
        assert.match(pemText, /-----BEGIN PRIVATE KEY-----/);
        const parsedCert = new X509Certificate(pemText);
        assert.equal(parsedCert.checkHost("mariner2.testtld", { wildcards: false, subject: "never" }), "mariner2.testtld");
        assert.equal((await fetch(`${caddyMode.certUrl}?server_name=club.testtld`)).status, 204);
        assert.equal((await fetch(`${caddyMode.certUrl}?server_name=foo.unknown`)).status, 204);

        // Plain HTTP loopback profile request (as forwarded by Caddy reverse_proxy).
        // Use node:http request() so custom Host header is sent verbatim (fetch strips Host).
        const httpRes = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
          (resolveReq, rejectReq) => {
            const req = httpRequest(
              {
                host: caddyMode.host,
                port: caddyMode.port,
                path: "/",
                method: "GET",
                headers: { host: "mariner2.testtld" },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                res.on("end", () =>
                  resolveReq({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString("utf8"),
                  }),
                );
              },
            );
            req.on("error", rejectReq);
            req.end();
          },
        );
        assert.equal(httpRes.status, 200);
        assert.equal(httpRes.headers["set-cookie"], undefined);
        assert.match(httpRes.body, /data-profile-kind="plain"|data-profile-kind="profile"/);
        assert.match(httpRes.body, /mariner2\.testtld/);
      } finally {
        await caddyMode.close();
      }
    } finally {
      await profileHost.close();
    }
  } finally {
    sqlite.close();
    await stack.dispose();
  }
});

test("Profile host reads public community author API (real migrations + blocks), works read-only on 0444/0555 claims DB, refuses missing pirate_v4_tlds, and applies 30s outage cooldown", async () => {
  // Delivery 2: Verify immediate-fallback outage cooldown within 60s cap!
  let fakeClockMs = 1_000_000;
  let chainCalls = 0;
  let chainDown = false;
  const cachedPort = createCachedProfileChainPort(
    {
      async observeOwnership() {
        chainCalls += 1;
        if (chainDown) throw new Error("rpc_down");
        return { active: true, holder: "0x1111111111111111111111111111111111111111", tokenId: 1n };
      },
    },
    { freshTtlMs: 15_000, staleGraceMs: 60_000, outageCooldownMs: 10_000, nowMs: () => fakeClockMs },
  );
  // Seed cache for two names.
  await cachedPort.observeOwnership("testtld", "sailor01");
  await cachedPort.observeOwnership("testtld", "mariner2");
  assert.equal(chainCalls, 2);
  // Expire 15s fresh TTL (staying within 60s stale grace), bring chain down: first request hits chain once and sets 10s cooldown.
  fakeClockMs += 20_000;
  chainDown = true;
  const fallback1 = await cachedPort.observeOwnership("testtld", "sailor01");
  assert.equal(fallback1.active, true);
  assert.equal(chainCalls, 3);
  // Second name during the 10s cooldown MUST return saved answer immediately WITHOUT calling chain again!
  fakeClockMs += 5_000;
  const fallback2 = await cachedPort.observeOwnership("testtld", "mariner2");
  assert.equal(fallback2.active, true);
  assert.equal(chainCalls, 3, "during outage cooldown, cached answer must be returned immediately without probing down chain");
  // After 10s cooldown expires, it probes again (and recovers when chain comes back).
  fakeClockMs += 11_000;
  chainDown = false;
  await cachedPort.observeOwnership("testtld", "sailor01");
  assert.equal(chainCalls, 4);

  // Verify 30s profile cache, concurrent request coalescing, 60s outage fallback cap,
  // and immediate 404 (null) cache update so blocked/missing members disappear immediately!
  let profClockMs = 2_000_000;
  let profCalls = 0;
  let profDown = false;
  let prof404 = false;
  let releasePending: (() => void) | null = null;
  const cachedProfileReader = createCachedCommunityProfileReader(
    async () => {
      profCalls += 1;
      if (releasePending) {
        await new Promise<void>((r) => {
          const prev = releasePending!;
          releasePending = () => {
            prev();
            r();
          };
        });
      }
      if (profDown) throw new Error("site_restarting");
      if (prof404) return null;
      return { displayName: "Coalesced DJ", bio: "Live", posts: [] };
    },
    { freshTtlMs: 30_000, staleGraceMs: 60_000, outageCooldownMs: 10_000, nowMs: () => profClockMs },
  );
  // Concurrent visitors share ONE upstream request.
  releasePending = () => {};
  const pA = cachedProfileReader("0x" + "11".repeat(32));
  const pB = cachedProfileReader("0x" + "11".repeat(32));
  const donePending = releasePending;
  releasePending = null;
  donePending();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(profCalls, 1, "concurrent visitors for same author must coalesce onto one request");
  assert.equal(resA?.displayName, "Coalesced DJ");
  assert.equal(resB?.displayName, "Coalesced DJ");
  // Within 30s, cached response requires 0 upstream calls.
  profClockMs += 15_000;
  assert.equal((await cachedProfileReader("0x" + "11".repeat(32)))?.displayName, "Coalesced DJ");
  assert.equal(profCalls, 1);
  // During site outage after 30s TTL expires (at 35s <= 60s cap), falls back to last confirmed profile.
  profClockMs += 20_000;
  profDown = true;
  assert.equal((await cachedProfileReader("0x" + "11".repeat(32)))?.displayName, "Coalesced DJ");
  assert.equal(profCalls, 2);
  // During 10s outage cooldown (at 40s <= 60s), returns cached profile immediately without probing down site.
  profClockMs += 5_000;
  assert.equal((await cachedProfileReader("0x" + "11".repeat(32)))?.displayName, "Coalesced DJ");
  assert.equal(profCalls, 2);
  // Once site returns 404 (null) after cooldown, 404 applies immediately (no stale non-null fallback!).
  profClockMs += 11_000;
  profDown = false;
  prof404 = true;
  assert.equal(await cachedProfileReader("0x" + "11".repeat(32)), null);
  assert.equal(profCalls, 3);

  // Review-3 Item 1: Refusing plain local fetch without siteUpstream!
  await assert.rejects(
    () =>
      fetchCommunityPublicProfile("0x" + "11".repeat(32), {
        communityOrigin: "https://club.testtld",
        siteBaseUrl: "http://127.0.0.1:8788",
      }),
    /site_upstream_required/,
  );

  // Review-3 Item 7: Mid-stream socket break and slow trickle response reject within timeoutMs
  // without stranding the coalesced in-flight slot, and fall back to saved answers cleanly.
  {
    const upstreamName = "community-upstream.local";
    const upstreamKey = generateProfileHostKeyPair();
    const upstreamCert = mintExactNameCertificate({ hostname: upstreamName, keyMaterial: upstreamKey });
    let siteMode: "ok" | "cut" | "slow" = "ok";
    let siteRequests = 0;
    const responseBody = JSON.stringify({ profile: { displayName: "Night Owl", bio: "test" }, items: [] });
    const flakySite = createHttpsServer({ key: upstreamKey.privateKeyPem, cert: upstreamCert.certPem }, (req, res) => {
      siteRequests += 1;
      res.writeHead(200, { "content-type": "application/json", "content-length": String(responseBody.length) });
      if (siteMode === "ok") {
        res.end(responseBody);
        return;
      }
      res.write(responseBody.slice(0, 20));
      if (siteMode === "cut") {
        setTimeout(() => req.socket.destroy(), 25);
        return;
      }
      let idx = 20;
      const timer = setInterval(() => {
        if (idx >= responseBody.length || res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(responseBody[idx++]!);
      }, 250);
      res.once("close", () => clearInterval(timer));
    });
    await new Promise<void>((resolveListen) => flakySite.listen(0, "127.0.0.1", resolveListen));
    try {
      const addr = flakySite.address();
      assert.ok(addr && typeof addr !== "string");
      const upstream = {
        upstreamUrl: `https://127.0.0.1:${addr.port}`,
        upstreamCaPem: upstreamCert.certPem,
        upstreamServerName: upstreamName,
      };
      const author = `0x${"55".repeat(32)}`;
      const makeReader = (opts = {}) =>
        createCachedCommunityProfileReader(
          (a) =>
            fetchCommunityPublicProfile(a, {
              communityOrigin: "https://club.testtld",
              siteUpstream: upstream,
              timeoutMs: 600,
            }),
          opts,
        );

      const r1 = makeReader();
      siteMode = "cut";
      const t0 = Date.now();
      await assert.rejects(() => r1(author), /community_public_profile|aborted|ECONNRESET|socket/i);
      assert.ok(Date.now() - t0 < 1000, "mid-stream broken response must reject promptly");

      siteMode = "ok";
      siteRequests = 0;
      const recovered = await r1(author);
      assert.equal(recovered?.displayName, "Night Owl");
      assert.equal(siteRequests, 1, "next visitor after broken response must not be stuck on old inFlight promise");

      const r2 = makeReader({ freshTtlMs: 1, outageCooldownMs: 0 });
      assert.equal((await r2(author))?.displayName, "Night Owl");
      await new Promise((r) => setTimeout(r, 15));
      siteMode = "cut";
      assert.equal((await r2(author))?.displayName, "Night Owl", "broken response with saved cache must return saved answer");

      const r3 = makeReader();
      siteMode = "slow";
      const tSlow = Date.now();
      await assert.rejects(() => r3(author), /community_public_profile_timeout|AbortError|TimeoutError/i);
      assert.ok(Date.now() - tSlow < 1500, "slow trickle response must time out within overall timeoutMs budget");
    } finally {
      flakySite.closeAllConnections();
      await new Promise<void>((resolveClose) => flakySite.close(() => resolveClose()));
    }
  }

  // Point 3: Verify createCommunityApiProfileHostLookup against REAL community migrations + communityProfilesApi!
  const tmpDir = makeTempDir("pirate-profile-api-");
  const claimsDir = join(tmpDir, "claims");
  mkdirSync(claimsDir, { recursive: true });
  const claimsDbPath = join(claimsDir, "claims.sqlite");
  const badDbPath = join(tmpDir, "missing-tlds.sqlite");

  const keyMaterial = generateProfileHostKeyPair();
  const writer = openClaimsSqliteD1(claimsDbPath);
  const runtime = await communityRuntime({ profiles: true });
  try {
    const communityId = keccak256(stringToHex("comm-profile-api"));
    const communityOrigin = "https://club.testtld";
    const authCtx = { communityId, origin: communityOrigin };
    const memberWallet = privateKeyToAccount(`0x${"42".repeat(32)}`);
    const ch = await loginChallenge(runtime.db, authCtx, memberWallet.address);
    const sig = await memberWallet.signMessage({ message: ch.message });
    const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
    const cookie = ver.cookie.split(";")[0]!;
    const sess = await accountSession(new Request(communityOrigin, { headers: { cookie } }), runtime.db, authCtx);

    const profilePorts = {
      db: runtime.db,
      context: authCtx,
      publicPosts: async (
        authorId: string,
        page: (songs: readonly { postId: string; transactionHash: string }[]) => Promise<readonly string[]>,
      ) => {
        const postId = "0x" + "ab".repeat(32);
        const transactionHash = `0x${"cd".repeat(32)}`;
        await page([{ postId, transactionHash }]);
        return {
          communityId,
          posts: [
            {
              manifest: {
                schema: "pirate.song-manifest/1" as const,
                postId,
                authorId,
                title: "Evening Dub",
                language: "en",
                rating: "clean" as const,
                publishedAt: "2026-12-28T00:00:00Z",
              },
              artist: "Sound System",
              audioUrl: `/api/public/posts/${postId}/audio`,
              postUrl: `/#song-${postId}`,
              transactionHash,
            },
          ],
        };
      },
    };

    // Save real profile through real communityProfilesApi!
    const saveRes = await communityProfilesApi(
      new Request(`${communityOrigin}/api/profile/owner`, {
        method: "PUT",
        headers: {
          origin: communityOrigin,
          cookie,
          "x-csrf-token": ver.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mutationId: "11111111-1111-4111-8111-111111111111",
          expectedRevision: 0,
          displayName: "Harbor Selector",
          bio: "Live dub sets.",
          avatarRef: null,
          coverRef: null,
        }),
      }),
      profilePorts as never,
    );
    assert.equal(saveRes?.status, 200);

    await writer.bootstrap();
    await upsertStoredTld(writer.db, { tld: "testtld", sortOrder: 0, claimsEnabled: true });
    const nsId = sharedNamespaceIdFor("testtld");
    const reqId = keccak256(stringToHex("req-ro-0001"));
    const nowMs = Date.now();
    await writer.db
      .prepare(
        `INSERT INTO pirate_v4_claims(
           request_id, namespace_id, community_id, tld, label, generation, recipient, subject_id, author_id,
           idempotency_key, source_sha256, request_hash, prepared_digest, prepared_json, max_gas_wei, created_at_ms
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        reqId,
        nsId,
        communityId,
        "testtld",
        "sailor01",
        "1",
        memberWallet.address,
        `community-issuer:${sess.account_id}`,
        sess.author_id,
        "idem-ro-00000001",
        "a".repeat(64),
        keccak256(stringToHex("reqhash-ro-0001")),
        keccak256(stringToHex("prep-ro-0001")),
        "{}",
        "1000000000000",
        nowMs,
      )
      .run();
    await writer.db
      .prepare(
        `INSERT INTO pirate_v4_active_slots(namespace_id, label, request_id, generation, revision, updated_at_ms) VALUES(?,?,?,?,?,?)`,
      )
      .bind(nsId, "sailor01", reqId, "1", 1, nowMs)
      .run();
    await writer.db
      .prepare(
        `INSERT INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms) VALUES(?,?,?,?,?)`,
      )
      .bind(reqId, keccak256(stringToHex("obs-ro-0001")), "consumed", '{"state":"consumed"}', nowMs)
      .run();
    const roTokenId = sharedTokenIdFor(sharedNameKeyFor(nsId, "sailor01"), 1n).toString();
    await writer.db
      .prepare(
        `INSERT INTO pirate_v5_selected_handles(
           community_id, subject_id, author_id, status, tld, namespace_id, label,
           token_id, generation, expected_record_version, chosen_wallet,
           selection_revision, chosen_at_ms, updated_at_ms, source_request_id
         ) VALUES(?,?,?,'selected','testtld',?,'sailor01',?,'1','0',?,1,?,?,?)`,
      )
      .bind(
        communityId.toLowerCase(),
        `community-issuer:${sess.account_id}`,
        sess.author_id.toLowerCase(),
        nsId.toLowerCase(),
        roTokenId,
        memberWallet.address.toLowerCase(),
        nowMs,
        nowMs,
        reqId,
      )
      .run();

    // Create a DB missing `pirate_v4_tlds` and verify startup refuses it loudly!
    const bad = new DatabaseSync(badDbPath);
    bad.exec("CREATE TABLE pirate_v4_claims (request_id TEXT PRIMARY KEY);");
    bad.close();

    const apiFetch: typeof fetch = async (input, init) => {
      const req = new Request(typeof input === "string" ? input : input instanceof URL ? input.toString() : input, init);
      const res = await communityProfilesApi(req, profilePorts as never);
      return res ?? new Response("Not Found", { status: 404 });
    };

    await assert.rejects(
      () =>
        startPirateProfileHost({
          communityName: "Sound Harbor",
          communityOrigin,
          claimsDbPath: badDbPath,
          keyMaterial,
          lookup: createCommunityApiProfileHostLookup({ claimsDbPath: badDbPath, communityOrigin, fetch: apiFetch }),
          chain: { async observeOwnership() { return { active: false }; } },
        }),
      /claims_schema_missing_tables/,
    );

    // Close claim writer, then lock claims DB to 0444 inside a 0555 directory (simulating another Unix user with read-only access).
    writer.close();
    chmodSync(claimsDbPath, 0o444);
    chmodSync(claimsDir, 0o555);

    const lookup = createCommunityApiProfileHostLookup({
      claimsDbPath,
      communityOrigin,
      fetch: apiFetch,
      profileCache: { freshTtlMs: 0, staleGraceMs: 0, outageCooldownMs: 0 },
    });
    const found = await lookup.findClaimedName("testtld", "sailor01");
    assert.ok(found, "createCommunityApiProfileHostLookup must resolve author_id on 0444/0555 read-only claims DB");
    assert.equal(found.authorId, sess.author_id);
    assert.equal(found.claimedWallet, memberWallet.address);

    const profile = await lookup.readPublicProfile(found.authorId);
    assert.equal(profile?.displayName, "Harbor Selector");
    assert.equal(profile?.bio, "Live dub sets.");
    assert.equal(profile?.posts.length, 1);
    assert.equal(profile?.posts[0]!.title, "Evening Dub");

    // Block member using the real community blocks store -> community public API hides name, bio, and media
    // (matching the community site's own public visibility rule: "A blocked account's name, text and pictures are hidden").
    await runtime.db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(blockKey(sess.account_id), JSON.stringify({ at: Date.now() }))
      .run();
    const blockedProfile = await lookup.readPublicProfile(found.authorId);
    assert.ok(blockedProfile, "blocked member matches community public API response");
    assert.equal(blockedProfile.displayName, null, "blocked member displayName must be hidden");
    assert.equal(blockedProfile.bio, null, "blocked member bio must be hidden");
    assert.equal(blockedProfile.avatarUrl, null, "blocked member avatar must be hidden");
    assert.equal(blockedProfile.coverUrl, null, "blocked member cover must be hidden");

    // Missing/unknown authorId returns 404 -> null (plain page).
    assert.equal(await lookup.readPublicProfile(`0x${"99".repeat(32)}`), null);

    const roHost = await startPirateProfileHost({
      communityName: "Sound Harbor",
      communityOrigin,
      claimsDbPath,
      keyMaterial,
      lookup,
      chain: {
        async observeOwnership() {
          return { active: true, holder: memberWallet.address, tokenId: BigInt(found.tokenId!) };
        },
      },
    });
    try {
      assert.deepEqual(roHost.allowedTlds(), ["testtld"]);
    } finally {
      await roHost.close();
    }
  } finally {
    try { chmodSync(claimsDir, 0o755); } catch {}
    try { chmodSync(claimsDbPath, 0o644); } catch {}
    writer.close();
    await runtime.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
