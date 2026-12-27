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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  createClaimDbProfileLookup,
  createV4ProfileChainPort,
  fetchDaneVerifiedHttps,
  InMemoryProfileHostLookup,
  startPirateProfileHost,
} from "../services/pirate-profile-host.ts";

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
          gasLimit: 500_000n,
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

    // Member 1 claims sailor01 on testtld and secondtld; Member 2 claims mariner2 on testtld.
    const c1 = await svc1.claimFreeName(
      { subjectId: "member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "ph-claim-m1-tld1-01", label: "sailor01" },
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

    // Also verify createClaimDbProfileLookup reads directly from schema/pirate-name-claims-v4.sql.
    const subjectToAuthor = new Map([["member-1", "author-rand-01"], ["member-2", "author-rand-02"]]);
    const dbLookup = createClaimDbProfileLookup({
      db: sqlite.db,
      resolveAuthorIdBySubject: async (sub) => subjectToAuthor.get(sub) ?? null,
      readPublicProfile: (authorId) => lookup.readPublicProfile(authorId),
    });
    const dbLink = await dbLookup.findClaimedName("testtld", "sailor01");
    assert.equal(dbLink?.authorId, "author-rand-01");
    assert.equal(dbLink?.tokenId, c1.receipt!.tokenId);

    let simulateStale = false;
    const chain = createV4ProfileChainPort(async () => {
      const base = await stack.sourceOptions();
      if (simulateStale) {
        return { ...base, maxAgeSeconds: 10, now: () => base.now!() + 500n };
      }
      return { ...base, maxAgeSeconds: 900 };
    });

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

      // 2. Unknown route returns 404; mismatched Host vs SNI returns 421; wrong TLSA pin fails client verification.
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

      // 7. Stale safe block returns 503 with Retry-After instead of serving stale data.
      simulateStale = true;
      const staleRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(staleRes.status, 503);
      assert.equal(staleRes.headers["retry-after"], "20");
      simulateStale = false;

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

      // 9. Lapsed name (past 365d expiry) immediately renders the plain page!
      await stack.testClient.increaseTime({ seconds: 366 * 86400 });
      await stack.settle();
      const lapsedRes = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "captain3.thirdtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.equal(lapsedRes.status, 200);
      assert.match(lapsedRes.body, /data-profile-kind="plain"/);
    } finally {
      await profileHost.close();
    }
  } finally {
    sqlite.close();
    await stack.dispose();
  }
});
