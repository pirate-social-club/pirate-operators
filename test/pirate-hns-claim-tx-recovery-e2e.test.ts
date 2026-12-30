// End-to-end tests for Claim Server dropped-tx signed-only recovery + authenticated member
// `POST /api/pirate-names/claims/:requestId/resume` route:
//  1. Exact last gas reservation + drop A + restart (indexerIntervalSeconds=0) -> startup recovery
//     settles A with its original tx hash while NEVER autonomously signing B; proxy enforces
//     Origin+CSRF & POST-only; authenticated B calls POST .../resume through the real proxy and
//     settles with 1 tx, zero extra claim rows, and zero extra gas reservations.
//  2. Closing B's TLD during pending-nonce RPC inside POST .../resume produces zero new signatures,
//     zero durable nonce rows for the closed TLD, and keeps another open TLD unblocked.
//  3. Auth (strict subjectId && recipient), newly added special-label reservation, paused authority,
//     policy bump (zero replacement/budget), and exact submitBy < now < deadline (unchanged policy)
//     all refuse POST .../resume cleanly.
//  4. Concurrent POST .../resume tabs broadcast B strictly once; signed recovery with cap=1 rotates
//     past a persistent mempool tx to settle a second TLD's dropped tx; non-empty chain-4326 DB
//     refuses sends; RPC uncertainty preserves nonce custody without releasing or replacing it.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import {
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
} from "../services/pirate-name-claim-server.ts";
import type { PirateClaimView, PirateNameMineView } from "../services/pirate-name-claim-service.ts";
import { communityRuntime } from "./community-runtime.ts";

interface RpcProxyController {
  url: string;
  sentRawTxs: Hex[];
  blockSendRaw: boolean;
  failReceiptAndTxForHash: Hex | null;
  onGetTransactionCount?: () => Promise<void>;
  onSendRawTransaction?: () => Promise<void>;
  resetLog: () => void;
  close: () => Promise<void>;
}

async function startRpcProxy(upstreamUrl: string): Promise<RpcProxyController> {
  const controller: RpcProxyController = {
    url: "",
    sentRawTxs: [],
    blockSendRaw: false,
    failReceiptAndTxForHash: null,
    resetLog() {
      controller.sentRawTxs.length = 0;
    },
    close: async () => {},
  };

  const handleOne = async (payload: { id?: unknown; method?: string; params?: unknown[] }) => {
    const method = payload.method;
    const params = Array.isArray(payload.params) ? payload.params : [];
    if (method === "eth_getTransactionCount" && controller.onGetTransactionCount) {
      await controller.onGetTransactionCount();
    }
    if (method === "eth_sendRawTransaction") {
      if (controller.onSendRawTransaction) {
        await controller.onSendRawTransaction();
      }
      const raw = typeof params[0] === "string" ? (params[0] as Hex) : undefined;
      if (controller.blockSendRaw) {
        return {
          jsonrpc: "2.0",
          id: payload.id ?? null,
          error: { code: -32000, message: "simulated sendRawTransaction outage" },
        };
      }
      if (raw) controller.sentRawTxs.push(raw);
    }
    if (
      controller.failReceiptAndTxForHash &&
      (method === "eth_getTransactionReceipt" || method === "eth_getTransactionByHash") &&
      typeof params[0] === "string" &&
      params[0].toLowerCase() === controller.failReceiptAndTxForHash.toLowerCase()
    ) {
      return {
        jsonrpc: "2.0",
        id: payload.id ?? null,
        error: { code: -32000, message: "simulated rpc uncertainty" },
      };
    }
    const upstreamRes = await fetch(upstreamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return upstreamRes.json();
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const out = Array.isArray(parsed)
        ? await Promise.all(parsed.map((item) => handleOne(item)))
        : await handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  controller.url = `http://127.0.0.1:${addr.port}`;
  controller.close = () =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.closeAllConnections();
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
  return controller;
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTestAuthHelper(communityId: Hex, audience: string) {
  const issuer = generateKeyPairSync("ed25519");
  const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const authConfig = {
    audience,
    issuers: [{ issuer: "community-test", communityId, publicKeyPem: issuerPubPem, keyId: "k1" }],
  };
  const tokenFor = async (subjectId: string, recipient: Address): Promise<string> =>
    signEd25519ClaimAuthToken(
      issuerPrivPem,
      {
        iss: "community-test",
        aud: audience,
        communityId,
        subjectId,
        recipient,
        iat: Math.floor(Date.now() / 1000) - 5,
        exp: Math.floor(Date.now() / 1000) + 240,
      },
      "k1",
    );
  return { authConfig, issuerPrivPem, tokenFor };
}

test(
  "Claim recovery E2E: last reservation + drop A + restart settles A automatically while worker never signs B; B settles via proxied POST .../resume with Origin+CSRF",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-proxy-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const runtime = await communityRuntime();
    const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
    const memberA = privateKeyToAccount(`0x${"a1".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b2".repeat(32)}`);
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
    const audience = "pirate-claim-recovery:proxy";
    const { authConfig, issuerPrivPem, tokenFor } = makeTestAuthHelper(communityId, audience);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "rec1-tld1", scopeTag: "rec1-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "rec1-tld2", scopeTag: "rec1-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
        },
      });
      const proofsByTld = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 900 };
      };

      // Shared gas bucket holds EXACTLY 2 reservations (A + B fill it 100%).
      const sharedExactTwoClaimBucket = keccak256(stringToHex("rec1-exact-two-budget"));
      const exactTwoClaimLimitWei = 2n * 800_000n * 2_000_000_000n;
      const baseConfig = {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: sharedExactTwoClaimBucket,
              budgetLimitWei: exactTwoClaimLimitWei,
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
              budgetBucket: sharedExactTwoClaimBucket,
              budgetLimitWei: exactTwoClaimLimitWei,
            },
          },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.url,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: sharedExactTwoClaimBucket,
          budgetLimitWei: exactTwoClaimLimitWei,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };

      // Log in memberB on the community runtime to obtain a real browser session cookie + CSRF token.
      const origin = "https://community.example";
      const authContext = { communityId, origin };
      const chal = await loginChallenge(runtime.db, authContext, memberB.address);
      const sigB = await memberB.signMessage({ message: chal.message });
      const verified = await loginVerify(runtime.db, authContext, chal.id, sigB, verifyLoginOffline);
      const cookieHeader = verified.cookie.split(";")[0]!;
      const csrfToken = verified.csrf;
      assert.ok(cookieHeader.length > 0 && csrfToken.length > 0);

      const startServer = (startRecoveryOnLaunch: boolean) =>
        startPirateNameClaimServer({
          config: baseConfig,
          proofsByTld,
          sourceOptions,
          signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
          submitterAddress: stack.accounts.submitter.address,
          signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
          afterBroadcast: async () => {
            await stack.settle();
          },
          startIndexerOnLaunch: false,
          ...(startRecoveryOnLaunch ? {} : { startRecoveryOnLaunch: false }),
          indexerIntervalSeconds: 0,
        });

      const server1 = await startServer(false);
      try {
        await stack.testClient.setAutomine(false);
        const abortA = new AbortController();
        const claimAPromise = fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "recovery-member-a-claim-0001",
            tld: "testtld",
            label: "sailor0001",
            selectAsPrimary: false,
          }),
          signal: abortA.signal,
        }).catch(() => null);

        const storedA = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.request_id, n.nonce, n.transaction_hash, a.payload_json
                 FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claim_artifacts a ON a.request_id = n.request_id AND a.kind = 'transaction'
                 LIMIT 1`,
              )
              .get() as { request_id: Hex; nonce: string; transaction_hash: Hex; payload_json: string } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        const origTxHashA = storedA.transaction_hash;
        const origRawA = (JSON.parse(storedA.payload_json) as { raw: Hex }).raw;

        await stack.testClient.dropTransaction({ hash: origTxHashA });
        abortA.abort();

        // Member B submits through the real community proxy while sendRawTransaction is blocked -> 503, saved unsigned!
        rpcProxy.blockSendRaw = true;
        const proxyPortsFor = (baseUrl: string) => ({
          db: runtime.db,
          context: authContext,
          proxyConfig: {
            claimServiceBaseUrl: baseUrl,
            issuer: "community-test",
            audience,
            communityId,
            keyId: "k1",
            signingKeyPem: issuerPrivPem,
          },
        });
        const resB = await pirateNamesCommunityProxyApi(
          new Request(`${origin}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: cookieHeader,
              origin,
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify({
              idempotencyKey: "recovery-member-b-claim-0002",
              tld: "secondtld",
              label: "harbor0002",
              selectAsPrimary: false,
            }),
          }),
          proxyPortsFor(server1.url),
        );
        assert.ok(resB);
        assert.equal(resB.status, 503);

        await server1.close();
        await claimAPromise;

        // Snapshot DB counts & exact budget reservation before restart.
        const preRestart = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const claims = ro
              .prepare("SELECT request_id, tld, label FROM pirate_v4_claims ORDER BY created_at_ms ASC")
              .all() as Array<{ request_id: Hex; tld: string; label: string }>;
            const budgets = ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
            return { claims, budgets };
          } finally {
            ro.close();
          }
        })();
        assert.equal(preRestart.claims.length, 2);
        const requestIdB = preRestart.claims.find((c) => c.tld === "secondtld")!.request_id;

        // Restore chain mining & RPC send, then restart with indexerIntervalSeconds: 0 (default startup recovery ON).
        rpcProxy.blockSendRaw = false;
        rpcProxy.resetLog();
        await stack.testClient.setAutomine(true);

        const server2 = await startServer(true);
        try {
          // 1) A settles automatically with its EXACT original hash via signed-only startup recovery.
          await waitFor(async () => {
            const res = await fetch(`${server2.url}/api/pirate-names/mine?tld=testtld`, {
              headers: { authorization: `Bearer ${await tokenFor("member-a", memberA.address)}` },
            });
            if (res.status !== 200) return false;
            const body = (await res.json()) as PirateNameMineView;
            return body.claim?.state === "consumed";
          });

          // 2) Confirm worker NEVER autonomously signed or sent B!
          await server2.recoverPendingClaims();
          assert.equal(rpcProxy.sentRawTxs.length, 1, "signed-only worker must rebroadcast ONLY A and never sign B");
          assert.equal(rpcProxy.sentRawTxs[0]!.toLowerCase(), origRawA.toLowerCase());
          assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), origTxHashA.toLowerCase());
          const mineBBeforeResume = (await (
            await pirateNamesCommunityProxyApi(
              new Request(`${origin}/api/pirate-names/mine?tld=secondtld`, {
                method: "GET",
                headers: { cookie: cookieHeader },
              }),
              proxyPortsFor(server2.url),
            )
          )!.json()) as PirateNameMineView;
          assert.equal(mineBBeforeResume.claim?.state, "pending");
          assert.equal(mineBBeforeResume.claim?.transactionHash, undefined);

          // 3) Proxy rejects missing Origin/CSRF (403) and non-POST method (405 Allow: POST) on .../resume.
          const badMethodRes = await pirateNamesCommunityProxyApi(
            new Request(`${origin}/api/pirate-names/claims/${requestIdB}/resume?tld=secondtld`, {
              method: "GET",
              headers: { cookie: cookieHeader },
            }),
            proxyPortsFor(server2.url),
          );
          assert.equal(badMethodRes?.status, 405);
          assert.equal(badMethodRes?.headers.get("allow"), "POST");

          const missingCsrfRes = await pirateNamesCommunityProxyApi(
            new Request(`${origin}/api/pirate-names/claims/${requestIdB}/resume?tld=secondtld`, {
              method: "POST",
              headers: { cookie: cookieHeader, origin },
            }),
            proxyPortsFor(server2.url),
          );
          assert.equal(missingCsrfRes?.status, 403);

          // 4) Member B reopens and calls authenticated POST .../resume through the real proxy -> settles under last reservation!
          const resumeBRes = await pirateNamesCommunityProxyApi(
            new Request(`${origin}/api/pirate-names/claims/${requestIdB}/resume?tld=secondtld`, {
              method: "POST",
              headers: {
                cookie: cookieHeader,
                origin,
                "x-csrf-token": csrfToken,
              },
            }),
            proxyPortsFor(server2.url),
          );
          assert.ok(resumeBRes);
          assert.equal(resumeBRes.status, 200);
          const resumedB = (await resumeBRes.json()) as PirateClaimView;
          assert.equal(resumedB.state, "consumed");
          assert.equal(resumedB.requestId, requestIdB);
          assert.ok(resumedB.transactionHash);

          assert.equal(rpcProxy.sentRawTxs.length, 2, "exact 2 sends: rebroadcast A + single tx for B");
          const txHashB = keccak256(rpcProxy.sentRawTxs[1]!);
          assert.equal(resumedB.transactionHash.toLowerCase(), txHashB.toLowerCase());

          // Verify ZERO extra claim rows, ZERO extra gas reservations, and on-chain ownership for both.
          const postSnapshot = (() => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const claimCount = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims").get() as { n: number }).n;
              const txCount = (
                ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='transaction'").get() as { n: number }
              ).n;
              const budgets = ro
                .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
                .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
              return { claimCount, txCount, budgets };
            } finally {
              ro.close();
            }
          })();
          assert.equal(postSnapshot.claimCount, 2);
          assert.equal(postSnapshot.txCount, 2);
          assert.deepEqual(postSnapshot.budgets, preRestart.budgets);

          const ownerA = (await stack.publicClient.readContract({
            address: stack.source.registry,
            abi: sharedRegistryV4Abi,
            functionName: "ownerOf",
            args: [sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor0001"), 1n)],
          })) as Address;
          const ownerB = (await stack.publicClient.readContract({
            address: stack.source.registry,
            abi: sharedRegistryV4Abi,
            functionName: "ownerOf",
            args: [sharedTokenIdFor(sharedNameKeyFor(tld2.namespaceId, "harbor0002"), 1n)],
          })) as Address;
          assert.equal(getAddress(ownerA), getAddress(memberA.address));
          assert.equal(getAddress(ownerB), getAddress(memberB.address));
        } finally {
          await server2.close();
        }
      } finally {
        await server1.close().catch(() => {});
      }
    } finally {
      await runtime.dispose();
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery E2E: closing TLD during pending-nonce RPC inside POST .../resume prevents signing & nonce-custody commit and keeps open TLD unblocked",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-midrpc-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-midrpc-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:midrpc");
    const memberA = privateKeyToAccount(`0x${"51".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"52".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"53".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "mid-tld1", scopeTag: "mid-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "mid-tld2", scopeTag: "mid-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      let submitterSignCount = 0;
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
              gas: {
                gasLimit: 800_000n,
                maxFeePerGas: 2_000_000_000n,
                maxPriorityFeePerGas: 1_000_000_000n,
                budgetBucket: keccak256(stringToHex("mid-budget-tld1")),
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
                budgetBucket: keccak256(stringToHex("mid-budget-tld2")),
                budgetLimitWei: 50_000_000_000_000_000n,
              },
            },
          ],
          sqlitePath,
          rpcUrl: rpcProxy.url,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 900,
          authorization: tld1.scopeAuth,
          timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("mid-budget-tld1")),
            budgetLimitWei: 50_000_000_000_000_000n,
          },
          auth: authConfig,
          suggestMaxAttempts: 8,
        },
        proofsByTld: {
          testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
          secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
        },
        sourceOptions: async () => {
          const base = await stack.sourceOptions();
          return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 900 };
        },
        signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => {
          submitterSignCount += 1;
          return (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`;
        },
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });

      try {
        await stack.testClient.setAutomine(false);
        const abortA = new AbortController();
        const claimAPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-m1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "midrpc-member-a-0001",
            tld: "testtld",
            label: "drift0001",
            selectAsPrimary: false,
          }),
          signal: abortA.signal,
        }).catch(() => null);

        const storedA = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT transaction_hash FROM pirate_v4_active_nonces LIMIT 1")
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedA.transaction_hash });
        abortA.abort();

        rpcProxy.blockSendRaw = true;
        const resB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-m2", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "midrpc-member-b-0002",
            tld: "secondtld",
            label: "lagoon002",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 503);
        await claimAPromise;

        // Recover & settle A first so nonce advances cleanly.
        rpcProxy.blockSendRaw = false;
        await stack.testClient.setAutomine(true);
        await server.recoverPendingClaims();

        const reqIdB = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE tld='secondtld' LIMIT 1").get() as { request_id: Hex }).request_id;
          } finally {
            ro.close();
          }
        })();

        // Hold eth_getTransactionCount during POST .../resume, close secondtld, then release!
        let resolveNonceEntered!: () => void;
        const nonceEntered = new Promise<void>((r) => {
          resolveNonceEntered = r;
        });
        let releaseNonceRpc!: () => void;
        const nonceGate = new Promise<void>((r) => {
          releaseNonceRpc = r;
        });
        rpcProxy.onGetTransactionCount = async () => {
          resolveNonceEntered();
          await nonceGate;
        };
        const signCountBefore = submitterSignCount;
        const resumePromise = fetch(`${server.url}/api/pirate-names/claims/${reqIdB}/resume?tld=secondtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-m2", memberB.address)}` },
        });
        await nonceEntered;
        await server.setClaimsEnabled("secondtld", false);
        releaseNonceRpc();
        rpcProxy.onGetTransactionCount = undefined;

        const resumeRes = await resumePromise;
        assert.equal(resumeRes.status, 409);
        assert.equal(submitterSignCount, signCountBefore, "closing TLD during nonce RPC must prevent signSubmitterTx");

        const nonceRowsForSecondTld = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (
              ro
                .prepare(
                  `SELECT COUNT(*) AS n FROM pirate_v4_active_nonces n
                   JOIN pirate_v4_claims c ON c.request_id = n.request_id
                   WHERE c.tld = 'secondtld'`,
                )
                .get() as { n: number }
            ).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(nonceRowsForSecondTld, 0, "closed TLD must leave zero durable nonce reservations");

        // Open testtld still submits & settles cleanly.
        const resC = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-m3", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "midrpc-member-c-0003",
            tld: "testtld",
            label: "pelican03",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resC.status, 200);
        assert.equal(((await resC.json()) as PirateClaimView).state, "consumed");

        // Also test: policy change during held pending-nonce RPC prevents signing & nonce-custody commit!
        const memberD = privateKeyToAccount(`0x${"54".repeat(32)}`);
        const localChain = defineChain({
          id: 31337,
          name: "pirate-v4-local",
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: { default: { http: [stack.rpcUrl] } },
        });
        const adminWallet = createWalletClient({
          chain: localChain,
          account: stack.accounts.admin,
          transport: http(stack.rpcUrl),
        });
        await server.setClaimsEnabled("secondtld", true);
        // Re-seed unsigned claim D on testtld by blocking with a dropped tx on secondtld.
        const memberE = privateKeyToAccount(`0x${"55".repeat(32)}`);
        await stack.testClient.setAutomine(false);
        const abortE = new AbortController();
        const claimEPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-m5", memberE.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "midrpc-member-e-0005",
            tld: "secondtld",
            label: "harbor005",
            selectAsPrimary: false,
          }),
          signal: abortE.signal,
        }).catch(() => null);
        const storedE = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.transaction_hash FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'harbor005' LIMIT 1`,
              )
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedE.transaction_hash });
        abortE.abort();

        rpcProxy.blockSendRaw = true;
        const resDInit = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-m4", memberD.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "midrpc-member-d-0004",
            tld: "testtld",
            label: "mariner04",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resDInit.status, 503);
        await claimEPromise;

        rpcProxy.blockSendRaw = false;
        await stack.testClient.setAutomine(true);
        await server.recoverPendingClaims();
        const reqIdD = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='mariner04'").get() as { request_id: Hex }).request_id;
          } finally {
            ro.close();
          }
        })();

        let resolveNonce2!: () => void;
        const nonce2Entered = new Promise<void>((r) => {
          resolveNonce2 = r;
        });
        let releaseNonce2!: () => void;
        const nonce2Gate = new Promise<void>((r) => {
          releaseNonce2 = r;
        });
        rpcProxy.onGetTransactionCount = async () => {
          resolveNonce2();
          await nonce2Gate;
        };
        const signCountBeforePolicy = submitterSignCount;
        const resumeDPromise = fetch(`${server.url}/api/pirate-names/claims/${reqIdD}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-m4", memberD.address)}` },
        });
        await nonce2Entered;
        // Bump on-chain policyRevision on testtld while D is paused inside pending-nonce RPC!
        const bumpTx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld1.namespaceId, [{ label: "unrelated7", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
        await stack.settle();
        releaseNonce2();
        rpcProxy.onGetTransactionCount = undefined;

        const resumeDRes = await resumeDPromise;
        assert.equal(resumeDRes.status, 409);
        assert.equal(submitterSignCount, signCountBeforePolicy, "policy change during nonce RPC must prevent signSubmitterTx");
        const nonceRowsForD = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_active_nonces WHERE request_id=?").get(reqIdD) as { n: number }
            ).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(nonceRowsForD, 0, "policy change during nonce RPC must leave zero durable nonce row");
      } finally {
        await server.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery E2E: POST .../resume enforces strict subjectId && recipient auth, special-label rules, paused authority, policy bump (no replacement), and exact submitBy < now < deadline cutoff",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-refusals-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-refusals-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:refusals");
    const memberA = privateKeyToAccount(`0x${"61".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"62".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"63".repeat(32)}`);
    const memberD = privateKeyToAccount(`0x${"64".repeat(32)}`);
    const otherWallet = privateKeyToAccount(`0x${"65".repeat(32)}`);

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const adminWallet = createWalletClient({
      chain: localChain,
      account: stack.accounts.admin,
      transport: http(stack.rpcUrl),
    });

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "ref-tld1", scopeTag: "ref-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "ref-tld2", scopeTag: "ref-scope2", communityId });
      const tld3 = await stack.admitTld({ tld: "thirdtld", authTag: "ref-tld3", scopeTag: "ref-scope3", communityId });
      let authorityPaused = false;
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          if (authorityPaused) throw new Error("authority paused");
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
        thirdtld: makeProofs(tld3.scopeAuth.namespaceAuthorizationHash, tld3.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
      };
      const makeConfig = (
        specialRulesTld2?: Array<{ label: string; kind: string }>,
        specialRulesTld1?: Array<{ label: string; kind: string }>,
      ) => ({
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            ...(specialRulesTld1 ? { specialNameRules: specialRulesTld1 } : {}),
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("ref-budget-tld1")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
          {
            tld: "secondtld",
            authorization: tld2.scopeAuth,
            claimsEnabled: true,
            ...(specialRulesTld2 ? { specialNameRules: specialRulesTld2 } : {}),
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("ref-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
          {
            tld: "thirdtld",
            authorization: tld3.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("ref-budget-tld3")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.url,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("ref-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      });

      const server1 = await startPirateNameClaimServer({
        config: makeConfig(),
        proofsByTld,
        sourceOptions,
        signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });
      try {
        await stack.testClient.setAutomine(false);
        const abortA = new AbortController();
        const claimAPromise = fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-ref1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "refusal-member-a-0001",
            tld: "testtld",
            label: "skiff0001",
            selectAsPrimary: false,
          }),
          signal: abortA.signal,
        }).catch(() => null);

        const storedA = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT transaction_hash FROM pirate_v4_active_nonces LIMIT 1")
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedA.transaction_hash });
        abortA.abort();

        // Save 3 unsigned claims while sendRawTransaction is blocked:
        //  B on secondtld ("harbor901" -> will be locally reserved)
        //  C on secondtld ("strait902" -> will hit policy bump on secondtld)
        //  D on thirdtld  ("compass93" -> unchanged valid policy for exact submitBy < now < deadline check)
        rpcProxy.blockSendRaw = true;
        for (const [sub, acct, key, tld, label] of [
          ["member-ref2", memberB, "refusal-member-b-0002", "secondtld", "harbor901"],
          ["member-ref3", memberC, "refusal-member-c-0003", "secondtld", "strait902"],
          ["member-ref4", memberD, "refusal-member-d-0004", "thirdtld", "compass93"],
        ] as const) {
          const r = await fetch(`${server1.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await tokenFor(sub, acct.address)}`,
            },
            body: JSON.stringify({ idempotencyKey: key, tld, label, selectAsPrimary: false }),
          });
          assert.equal(r.status, 503);
        }
        await server1.close();
        await claimAPromise;

        const { reqIdA, reqIdB, reqIdC, reqIdD, preBudgets, boundsD } = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const a = ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='skiff0001'").get() as { request_id: Hex };
            const b = ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='harbor901'").get() as { request_id: Hex };
            const c = ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='strait902'").get() as { request_id: Hex };
            const d = ro.prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE label='compass93'").get() as {
              request_id: Hex;
              prepared_json: string;
            };
            const parsedD = JSON.parse(d.prepared_json) as {
              prepared: { submitBy: { __bigint: string }; claim: { deadline: { __bigint: string } } };
            };
            const budgets = ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
            return {
              reqIdA: a.request_id,
              reqIdB: b.request_id,
              reqIdC: c.request_id,
              reqIdD: d.request_id,
              preBudgets: budgets,
              boundsD: {
                submitBy: BigInt(parsedD.prepared.submitBy.__bigint),
                deadline: BigInt(parsedD.prepared.claim.deadline.__bigint),
              },
            };
          } finally {
            ro.close();
          }
        })();

        rpcProxy.blockSendRaw = false;
        await stack.testClient.setAutomine(true);
        const server2 = await startPirateNameClaimServer({
          config: makeConfig(
            [{ label: "harbor901", kind: "reserved" }],
            [{ label: "skiff0001", kind: "reserved" }],
          ),
          proofsByTld,
          sourceOptions,
          signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
          submitterAddress: stack.accounts.submitter.address,
          signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
          afterBroadcast: async () => {
            await stack.settle();
          },
          startIndexerOnLaunch: false,
          startRecoveryOnLaunch: false,
          indexerIntervalSeconds: 0,
        });
        try {
          // 0) Dropped signed claim A whose label ("skiff0001") is now locally reserved:
          //    neither the signed-only worker nor POST .../resume may rebroadcast A!
          rpcProxy.resetLog();
          await server2.recoverPendingClaims();
          assert.equal(rpcProxy.sentRawTxs.length, 0, "worker must not rebroadcast locally reserved dropped signed claim");
          const resumeDroppedSignedA = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdA}/resume?tld=testtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref1", memberA.address)}` },
          });
          assert.equal(resumeDroppedSignedA.status, 200);
          assert.equal(((await resumeDroppedSignedA.json()) as PirateClaimView).state, "pending");
          assert.equal(rpcProxy.sentRawTxs.length, 0, "POST .../resume must reconcile already-signed claim without rebroadcasting");

          // 1) Strict auth: wrong subject (same recipient) OR wrong recipient (same subject) MUST fail closed (404),
          //    even though GET /claims/:requestId allows either!
          const getBySameWallet = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}?tld=thirdtld`, {
            headers: { authorization: `Bearer ${await tokenFor("different-subject", memberD.address)}` },
          });
          assert.equal(getBySameWallet.status, 200);
          const resumeWrongSubject = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}/resume?tld=thirdtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("different-subject", memberD.address)}` },
          });
          assert.equal(resumeWrongSubject.status, 404);
          const resumeWrongRecipient = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}/resume?tld=thirdtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref4", otherWallet.address)}` },
          });
          assert.equal(resumeWrongRecipient.status, 404);

          // 2) Newly added local special-label rule refuses B without replacing row or reserving gas.
          const resumeReservedB = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdB}/resume?tld=secondtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref2", memberB.address)}` },
          });
          assert.equal(resumeReservedB.status, 409);

          // 3) Paused/unverified authority refuses D without replacing row or reserving gas.
          authorityPaused = true;
          const resumePausedD = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}/resume?tld=thirdtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref4", memberD.address)}` },
          });
          assert.equal(resumePausedD.status, 503);
          authorityPaused = false;

          // 4) Policy bump on secondtld refuses C without creating a second claim or second gas reservation.
          const bumpTx = await adminWallet.writeContract({
            address: stack.source.registry,
            abi: sharedRegistryV4Abi,
            functionName: "setPremiumPrices",
            args: [tld2.namespaceId, [{ label: "unrelated8", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
          });
          await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
          await stack.settle();
          const resumePolicyC = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdC}/resume?tld=secondtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref3", memberC.address)}` },
          });
          assert.equal(resumePolicyC.status, 409);

          // 5) Exact now === submitBy AND strictly submitBy < now < deadline with UNCHANGED valid policy on thirdtld refuse D!
          const nowBefore = await stack.currentNow();
          assert.ok(boundsD.deadline > boundsD.submitBy + 5n);
          // Pin exact timestamp === submitBy using evm_setNextBlockTimestamp + mine.
          await stack.testClient.setNextBlockTimestamp({ timestamp: boundsD.submitBy });
          await stack.testClient.mine({ blocks: 1 });
          const nowAtExactCutoff = await stack.currentNow();
          assert.equal(nowAtExactCutoff, boundsD.submitBy, "clock must equal exact submitBy");
          const resumeAtExactCutoffD = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}/resume?tld=thirdtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref4", memberD.address)}` },
          });
          assert.equal(resumeAtExactCutoffD.status, 409, "exact now === submitBy must be rejected");

          const targetNow = boundsD.submitBy + 5n;
          await stack.testClient.increaseTime({ seconds: Number(targetNow - nowAtExactCutoff) });
          await stack.settle();
          const nowAtCheck = await stack.currentNow();
          assert.ok(nowAtCheck > boundsD.submitBy && nowAtCheck < boundsD.deadline);

          const resumePastCutoffD = await fetch(`${server2.url}/api/pirate-names/claims/${reqIdD}/resume?tld=thirdtld`, {
            method: "POST",
            headers: { authorization: `Bearer ${await tokenFor("member-ref4", memberD.address)}` },
          });
          assert.equal(resumePastCutoffD.status, 409);

          // Assert ZERO raw sends for B/C/D, ZERO extra claim rows, and ZERO extra gas reservations!
          assert.equal(rpcProxy.sentRawTxs.length, 0);
          const postSnapshot = (() => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const claimCount = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims").get() as { n: number }).n;
              const budgets = ro
                .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
                .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
              return { claimCount, budgets };
            } finally {
              ro.close();
            }
          })();
          assert.equal(postSnapshot.claimCount, 4);
          assert.deepEqual(postSnapshot.budgets, preBudgets);
        } finally {
          await server2.close();
        }
      } finally {
        await server1.close().catch(() => {});
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery E2E: concurrent POST .../resume tabs broadcast B once; signed cap=1 rotation settles TLD 2; non-empty chain-4326 DB & RPC uncertainty preserve safety",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-race-rot-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const sqlitePath4326 = join(tmpDir, "claims-4326.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-race-rot-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:race-rot");
    const memberA = privateKeyToAccount(`0x${"81".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"82".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"83".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "rr-tld1", scopeTag: "rr-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "rr-tld2", scopeTag: "rr-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const baseConfig = {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("rr-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("rr-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.url,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("rr-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };

      let grantSignCount = 0;
      let failNextGrant = false;
      const server = await startPirateNameClaimServer({
        config: baseConfig,
        proofsByTld,
        sourceOptions: async () => {
          const base = await stack.sourceOptions();
          return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 900 };
        },
        signGrant: async (typedData) => {
          if (failNextGrant) {
            failNextGrant = false;
            throw new Error("simulated grant outage");
          }
          grantSignCount += 1;
          await sleep(80);
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        recoveryMaxRowsPerPass: 1,
        indexerIntervalSeconds: 0,
      });

      try {
        // --- Part A: Signed recovery cap=1 rotation + RPC uncertainty ---
        // Submit A (nonce N, stays in mempool) on testtld, and C (nonce N+1, dropped) on secondtld while automine is off.
        await stack.testClient.setAutomine(false);
        const abortA = new AbortController();
        const claimAPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-rr1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "rr-member-a-0001",
            tld: "testtld",
            label: "beacon001",
            selectAsPrimary: false,
          }),
          signal: abortA.signal,
        }).catch(() => null);

        const storedA = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT nonce, transaction_hash FROM pirate_v4_active_nonces ORDER BY CAST(nonce AS INTEGER) ASC LIMIT 1")
              .get() as { nonce: string; transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });

        const abortC = new AbortController();
        const claimCPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-rr3", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "rr-member-c-0003",
            tld: "secondtld",
            label: "voyage003",
            selectAsPrimary: false,
          }),
          signal: abortC.signal,
        }).catch(() => null);

        const storedC = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT nonce, transaction_hash FROM pirate_v4_active_nonces WHERE transaction_hash <> ? LIMIT 1")
              .get(storedA.transaction_hash) as { nonce: string; transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });

        // Drop ONLY C (nonce N+1); keep A (nonce N) in Anvil's mempool!
        await stack.testClient.dropTransaction({ hash: storedC.transaction_hash });
        abortC.abort();

        // First verify RPC uncertainty on C preserves its nonce custody cleanly.
        rpcProxy.resetLog();
        const pass1 = await server.recoverPendingClaims();
        // Pass 1 (cap=1): inspects A (nonce N, still in mempool -> skipped/already_present), advances signedCursor past A!
        assert.equal(pass1.rebroadcastCount, 0);

        rpcProxy.failReceiptAndTxForHash = storedC.transaction_hash;
        const pass2Uncertain = await server.recoverPendingClaims();
        assert.equal(pass2Uncertain.rebroadcastCount, 0);
        assert.equal(pass2Uncertain.uncertainCount, 1);
        assert.equal(rpcProxy.sentRawTxs.length, 0);
        rpcProxy.failReceiptAndTxForHash = null;

        // Now mine A and verify rotation reaches C on secondtld and rebroadcasts C's exact stored bytes!
        await stack.testClient.setAutomine(true);
        await stack.settle();
        await claimAPromise;
        await claimCPromise;

        // Advance cursor back to C and rebroadcast C cleanly.
        rpcProxy.resetLog();
        const pass3 = await server.recoverPendingClaims();
        const pass4 = pass3.rebroadcastCount === 0 ? await server.recoverPendingClaims() : pass3;
        assert.equal(pass4.rebroadcastCount, 1);
        assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), storedC.transaction_hash.toLowerCase());

        const mineC = (await (
          await fetch(`${server.url}/api/pirate-names/mine?tld=secondtld`, {
            headers: { authorization: `Bearer ${await tokenFor("member-rr3", memberC.address)}` },
          })
        ).json()) as PirateNameMineView;
        assert.equal(mineC.claim?.state, "consumed");
        assert.equal(mineC.claim?.receipt?.transactionHash.toLowerCase(), storedC.transaction_hash.toLowerCase());

        // --- Part B: Two concurrent POST .../resume tabs with MISSING GRANT + UNSIGNED tx ---
        // Persist B with NO grant artifact and NO tx artifact (simulating grant outage on initial POST /claims).
        failNextGrant = true;
        const initB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-rr2", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "rr-member-b-0002",
            tld: "testtld",
            label: "nautilus2",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initB.status, 503);

        const { reqIdB, grantCountBeforeB, txCountBeforeB } = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='nautilus2'").get() as { request_id: Hex };
            const grantN = (
              ro
                .prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='grant'")
                .get(row.request_id) as { n: number }
            ).n;
            const txN = (
              ro
                .prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='transaction'")
                .get(row.request_id) as { n: number }
            ).n;
            return { reqIdB: row.request_id, grantCountBeforeB: grantN, txCountBeforeB: txN };
          } finally {
            ro.close();
          }
        })();
        assert.equal(grantCountBeforeB, 0, "B must have missing grant before concurrent tabs race");
        assert.equal(txCountBeforeB, 0, "B must be unsigned before concurrent tabs race");
        const grantSignsBeforeRace = grantSignCount;
        rpcProxy.resetLog();

        // Pause automining BEFORE racing the two tabs so the winning tab waits for receipt while
        // the losing tab MUST return immediately with state="pending" (never waiting for receipt!).
        await stack.testClient.setAutomine(false);
        const tokenB = await tokenFor("member-rr2", memberB.address);
        const tab1Promise = fetch(`${server.url}/api/pirate-names/claims/${reqIdB}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokenB}` },
        }).then(async (res) => ({ status: res.status, view: (await res.json()) as PirateClaimView }));
        const tab2Promise = fetch(`${server.url}/api/pirate-names/claims/${reqIdB}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokenB}` },
        }).then(async (res) => ({ status: res.status, view: (await res.json()) as PirateClaimView }));

        // The losing tab MUST resolve while automine is still OFF and the tx is still unmined!
        const firstDone = await Promise.race([
          tab1Promise.then((r) => ({ which: 1, ...r })),
          tab2Promise.then((r) => ({ which: 2, ...r })),
        ]);
        assert.equal(firstDone.status, 200);
        assert.equal(firstDone.view.state, "pending", "losing tab must return pending immediately without waiting for receipt");
        assert.ok(firstDone.view.transactionHash, "losing tab sees winner's persisted transaction hash");

        // Now re-enable automining and mine so the winning tab finishes and settles cleanly.
        await stack.testClient.setAutomine(true);
        await stack.settle();
        const [res1, res2] = await Promise.all([tab1Promise, tab2Promise]);
        assert.equal(res1.status, 200);
        assert.equal(res2.status, 200);
        assert.equal(grantSignCount - grantSignsBeforeRace, 1, "concurrent missing-grant tabs must invoke signGrant strictly once");
        assert.ok(res1.view.state === "consumed" || res2.view.state === "consumed", "winning tab must settle B");
        const settledTxHash = res1.view.transactionHash ?? res2.view.transactionHash;
        assert.ok(settledTxHash);
        const bSendCount = rpcProxy.sentRawTxs.filter(
          (raw) => keccak256(raw).toLowerCase() === settledTxHash.toLowerCase(),
        ).length;
        assert.equal(bSendCount, 1, "concurrent POST .../resume tabs must broadcast B strictly once");
      } finally {
        await server.close();
      }

      // --- Part C: Non-empty chain 4326 DB refuses autonomous signed recovery and member resume ---
      const source4326 = { ...stack.source, chainId: 4326 as const };
      let signTxCalledOn4326 = false;
      rpcProxy.resetLog();
      const server4326 = await startPirateNameClaimServer({
        config: {
          ...baseConfig,
          tlds: undefined,
          sqlitePath: sqlitePath4326,
          source: source4326,
          expectedSourceSha256: sharedSourceSha256V4(source4326),
        },
        proofs: proofsByTld.testtld,
        sourceOptions: async () => ({
          source: source4326,
          expectedSourceSha256: sharedSourceSha256V4(source4326),
          rpcUrl: rpcProxy.url,
          maxAgeSeconds: 900,
          now: () => BigInt(Math.floor(Date.now() / 1000)),
        }),
        signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async () => {
          signTxCalledOn4326 = true;
          throw new Error("must not sign on chain 4326");
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });
      try {
        const rw4326 = new DatabaseSync(sqlitePath4326);
        const seedReqUnsigned = keccak256(stringToHex("seed-4326-unsigned-req"));
        const seedReqSigned = keccak256(stringToHex("seed-4326-signed-req"));
        const seedTxHash = keccak256(stringToHex("seed-4326-signed-tx"));
        try {
          const roSrc = new DatabaseSync(sqlitePath, { readOnly: true });
          const sampleRow = roSrc
            .prepare("SELECT * FROM pirate_v4_claims WHERE tld='testtld' LIMIT 1")
            .get() as Record<string, unknown>;
          const sampleGrant = roSrc
            .prepare("SELECT payload_json, payload_digest FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='grant'")
            .get(String(sampleRow.request_id)) as { payload_json: string; payload_digest: string };
          const sampleTx = roSrc
            .prepare("SELECT payload_json, payload_digest, transaction_hash FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='transaction'")
            .get(String(sampleRow.request_id)) as { payload_json: string; payload_digest: string; transaction_hash: Hex };
          roSrc.close();
          const prepared4326Json = String(sampleRow.prepared_json).replaceAll('"chainId":31337', '"chainId":4326');
          const prepared4326Digest = hashJson(JSON.parse(prepared4326Json));
          const nowMs = Date.now();
          for (const [reqId, label, key] of [
            [seedReqUnsigned, "chain4326u", "seed-4326-unsigned-key-0001"],
            [seedReqSigned, "chain4326s", "seed-4326-signed-key-0002"],
          ] as const) {
            rw4326
              .prepare(
                `INSERT INTO pirate_v4_claims(request_id, namespace_id, community_id, tld, label, generation, recipient, subject_id, author_id,
                  idempotency_key, source_sha256, request_hash, prepared_digest, prepared_json, max_gas_wei, created_at_ms)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              )
              .run(
                reqId,
                tld1.namespaceId,
                communityId,
                "testtld",
                label,
                "1",
                getAddress(memberA.address),
                `community-test:sub-${label}`,
                null,
                key,
                sharedSourceSha256V4(source4326),
                keccak256(stringToHex(`reqhash-${label}`)),
                prepared4326Digest,
                prepared4326Json,
                String(800_000n * 2_000_000_000n),
                nowMs,
              );
            rw4326
              .prepare(
                `INSERT INTO pirate_v4_active_slots(namespace_id, label, request_id, generation, revision, updated_at_ms)
                 VALUES(?,?,?,'1',1,?)`,
              )
              .run(tld1.namespaceId, label, reqId, nowMs);
          }
          // Seed real grant + transaction artifacts for seedReqSigned so the 4326 guard itself blocks sending.
          rw4326
            .prepare(
              `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, created_at_ms)
               VALUES(?,'grant',?,?,?)`,
            )
            .run(seedReqSigned, sampleGrant.payload_json, sampleGrant.payload_digest, nowMs);
          rw4326
            .prepare(
              `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, chain_id, sender, nonce, transaction_hash, created_at_ms)
               VALUES(?,'transaction',?,?,4326,?,'0',?,?)`,
            )
            .run(
              seedReqSigned,
              sampleTx.payload_json,
              sampleTx.payload_digest,
              stack.accounts.submitter.address.toLowerCase(),
              sampleTx.transaction_hash,
              nowMs,
            );
          rw4326
            .prepare(
              `INSERT INTO pirate_v4_active_nonces(chain_id, sender, nonce, request_id, transaction_hash, revision, updated_at_ms)
               VALUES(4326,?,'0',?,?,1,?)`,
            )
            .run(stack.accounts.submitter.address.toLowerCase(), seedReqSigned, sampleTx.transaction_hash, nowMs);
        } finally {
          rw4326.close();
        }

        const summary4326 = await server4326.recoverPendingClaims();
        assert.equal(summary4326.rebroadcastCount, 0);
        const resume4326 = await fetch(`${server4326.url}/api/pirate-names/claims/${seedReqUnsigned}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("sub-chain4326u", memberA.address)}` },
        });
        assert.equal(resume4326.status, 409);
        assert.equal(signTxCalledOn4326, false);
        assert.equal(rpcProxy.sentRawTxs.length, 0);
      } finally {
        await server4326.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery R4 regression: post-quote rechecks abort on TLD close during pre-commit quote (0 nonce, 0 send) and on now === submitBy during missing-grant quote (0 grant sign, 0 grant artifact)",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-r4-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-r4-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:r4");
    const memberA = privateKeyToAccount(`0x${"91".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"92".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r4-tld1", scopeTag: "r4-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r4-tld2", scopeTag: "r4-scope2", communityId });

      let onVerifyScope: (() => Promise<void>) | undefined;
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          if (onVerifyScope) await onVerifyScope();
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      let failNextGrant = false;
      let grantSignCalls = 0;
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
              gas: {
                gasLimit: 800_000n,
                maxFeePerGas: 2_000_000_000n,
                maxPriorityFeePerGas: 1_000_000_000n,
                budgetBucket: keccak256(stringToHex("r4-budget-tld1")),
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
                budgetBucket: keccak256(stringToHex("r4-budget-tld2")),
                budgetLimitWei: 50_000_000_000_000_000n,
              },
            },
          ],
          sqlitePath,
          rpcUrl: rpcProxy.url,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 900,
          authorization: tld1.scopeAuth,
          timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("r4-budget-tld1")),
            budgetLimitWei: 50_000_000_000_000_000n,
          },
          auth: authConfig,
          suggestMaxAttempts: 8,
        },
        proofsByTld: {
          testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
          secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
        },
        sourceOptions: async () => {
          const base = await stack.sourceOptions();
          return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
        },
        signGrant: async (typedData) => {
          if (failNextGrant) {
            failNextGrant = false;
            throw new Error("simulated grant outage");
          }
          grantSignCalls += 1;
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });

      try {
        // (a) Seed unsigned claim A on testtld (missing grant -> no grant, no tx yet), then
        //     hold the pre-commit eligibility quote (4th verifyScope call during resume: entry + beforeGrant + beforeSign + beforeCommit)
        //     across closing testtld -> assert 409, 0 durable nonce row, and 0 raw send!
        failNextGrant = true;
        const initA = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-a-0001",
            tld: "testtld",
            label: "beacon901",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initA.status, 503);
        const reqIdA = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='beacon901'").get() as { request_id: Hex }).request_id;
          } finally {
            ro.close();
          }
        })();

        let quoteCountA = 0;
        rpcProxy.resetLog();
        onVerifyScope = async () => {
          quoteCountA += 1;
          // 1: entry, 2: beforeGrant, 3: beforeSign, 4: beforeCommit (right before SQLite nonce commit!)
          if (quoteCountA === 4) {
            await server.setClaimsEnabled("testtld", false);
          }
        };
        const resResumeA = await fetch(`${server.url}/api/pirate-names/claims/${reqIdA}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-r4a", memberA.address)}` },
        });
        onVerifyScope = undefined;
        assert.equal(resResumeA.status, 409);
        assert.equal(quoteCountA, 4, "must have reached the pre-commit eligibility quote");
        assert.equal(rpcProxy.sentRawTxs.length, 0, "no raw send after TLD closed during pre-commit quote");
        const nonceCountA = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_active_nonces WHERE request_id=?").get(reqIdA) as { n: number }
            ).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(nonceCountA, 0, "zero durable nonce row committed when TLD closes during pre-commit quote");

        // Verify another open TLD (secondtld) on the same submitter submits & settles cleanly, AND
        // assert that ZERO slow eligibility quotes run AFTER SQLite commits nonce custody during resume!
        const memberC = privateKeyToAccount(`0x${"93".repeat(32)}`);
        failNextGrant = true;
        const initC = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4c", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-c-0003",
            tld: "secondtld",
            label: "compass93",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initC.status, 503);
        const reqIdC = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='compass93'").get() as { request_id: Hex }).request_id;
          } finally {
            ro.close();
          }
        })();
        let postCommitQuoteCalls = 0;
        onVerifyScope = async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const committed = (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_active_nonces WHERE request_id=?").get(reqIdC) as { n: number }
            ).n;
            if (committed > 0) postCommitQuoteCalls += 1;
          } finally {
            ro.close();
          }
        };
        const resResumeC = await fetch(`${server.url}/api/pirate-names/claims/${reqIdC}/resume?tld=secondtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-r4c", memberC.address)}` },
        });
        onVerifyScope = undefined;
        assert.equal(resResumeC.status, 200);
        assert.equal(((await resResumeC.json()) as PirateClaimView).state, "consumed");
        assert.equal(postCommitQuoteCalls, 0, "no slow eligibility quote may run after SQLite commits nonce custody");

        // (c) Commit wins before close: close secondtld right as sendRawTransaction runs (after SQLite
        //     committed nonce custody!) -> send STILL completes before submitBy!
        const memberD = privateKeyToAccount(`0x${"94".repeat(32)}`);
        failNextGrant = true;
        const initD = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4d", memberD.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-d-0004",
            tld: "secondtld",
            label: "horizon94",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initD.status, 503);
        const reqIdD = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (ro.prepare("SELECT request_id FROM pirate_v4_claims WHERE label='horizon94'").get() as { request_id: Hex }).request_id;
          } finally {
            ro.close();
          }
        })();
        rpcProxy.onSendRawTransaction = async () => {
          rpcProxy.onSendRawTransaction = undefined;
          await server.setClaimsEnabled("secondtld", false);
        };
        const resResumeD = await fetch(`${server.url}/api/pirate-names/claims/${reqIdD}/resume?tld=secondtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-r4d", memberD.address)}` },
        });
        assert.equal(resResumeD.status, 200, "committed tx must still be sent even if TLD closes after SQLite commit");
        assert.equal(((await resResumeD.json()) as PirateClaimView).state, "consumed");

        // (d) Dropped committed tx + TLD closed (claimsEnabled=0) + restart -> signed-only worker STILL
        //     resends identical committed bytes for closed testtld so open secondtld is never jammed!
        await server.setClaimsEnabled("testtld", true);
        await server.setClaimsEnabled("secondtld", true);
        const memberE = privateKeyToAccount(`0x${"95".repeat(32)}`);
        const memberF = privateKeyToAccount(`0x${"96".repeat(32)}`);
        await stack.testClient.setAutomine(false);
        const abortE = new AbortController();
        const claimEPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4e", memberE.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-e-0005",
            tld: "testtld",
            label: "pelican95",
            selectAsPrimary: false,
          }),
          signal: abortE.signal,
        }).catch(() => null);
        const storedE = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.transaction_hash FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'pelican95' LIMIT 1`,
              )
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedE.transaction_hash });
        abortE.abort();
        // Close testtld BEFORE restart while its committed tx is dropped!
        await server.setClaimsEnabled("testtld", false);
        await claimEPromise;

        await stack.testClient.setAutomine(true);
        rpcProxy.resetLog();
        const closedRecovery = await server.recoverPendingClaims();
        assert.equal(closedRecovery.rebroadcastCount, 1, "worker must resend already-committed dropped tx even after local claimsEnabled=0");
        assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), storedE.transaction_hash.toLowerCase());

        // Open secondtld on the same submitter now claims cleanly without being jammed!
        const resF = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4f", memberF.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-f-0006",
            tld: "secondtld",
            label: "voyager96",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resF.status, 200);
        assert.equal(((await resF.json()) as PirateClaimView).state, "consumed");

        // (b) Seed missing-grant claim B on secondtld, then advance clock to exact now === submitBy
        //     DURING the missing-grant eligibility quote (2nd verifyScope call: beforeGrant) ->
        //     assert 409 claim_expired, ZERO grant signer calls, and ZERO grant artifact!
        failNextGrant = true;
        const initB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r4b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r4-member-b-0002",
            tld: "secondtld",
            label: "lantern92",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initB.status, 503);
        const { reqIdB, submitByB } = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE label='lantern92'")
              .get() as { request_id: Hex; prepared_json: string };
            const parsed = JSON.parse(row.prepared_json) as { prepared: { submitBy: { __bigint: string } } };
            return { reqIdB: row.request_id, submitByB: BigInt(parsed.prepared.submitBy.__bigint) };
          } finally {
            ro.close();
          }
        })();

        let quoteCountB = 0;
        const grantCallsBeforeB = grantSignCalls;
        onVerifyScope = async () => {
          quoteCountB += 1;
          // 1: entry quote, 2: beforeGrant quote -> advance Anvil clock to exact submitByB mid-quote!
          if (quoteCountB === 2) {
            await stack.testClient.setNextBlockTimestamp({ timestamp: submitByB });
            await stack.testClient.mine({ blocks: 1 });
          }
        };
        const resResumeB = await fetch(`${server.url}/api/pirate-names/claims/${reqIdB}/resume?tld=secondtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-r4b", memberB.address)}` },
        });
        onVerifyScope = undefined;
        assert.equal(resResumeB.status, 409);
        assert.equal(quoteCountB, 2, "must have reached the beforeGrant eligibility quote");
        assert.equal(grantSignCalls, grantCallsBeforeB, "clock reaching exact submitBy during beforeGrant quote must prevent signGrant");
        const grantArtifactsB = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (
              ro
                .prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='grant'")
                .get(reqIdB) as { n: number }
            ).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(grantArtifactsB, 0, "zero grant artifact persisted when clock reaches submitBy during beforeGrant quote");
      } finally {
        await server.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery R6 regression: ordinary now===submitBy, ordinary same-key local reservation, SQLite batch rollback on mid-sign close, closed-TLD restart recovery, and retire+re-add epoch block",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-r6-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-r6-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:r6");
    const memberA = privateKeyToAccount(`0x${"a6".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b6".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"c6".repeat(32)}`);
    const memberD = privateKeyToAccount(`0x${"d6".repeat(32)}`);
    const memberE = privateKeyToAccount(`0x${"e6".repeat(32)}`);
    const memberF = privateKeyToAccount(`0x${"f6".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r6-tld1", scopeTag: "r6-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r6-tld2", scopeTag: "r6-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
      };
      const makeConfig = (specialRulesTld1?: Array<{ label: string; kind: string }>) => ({
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            ...(specialRulesTld1 ? { specialNameRules: specialRulesTld1 } : {}),
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("r6-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("r6-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.url,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("r6-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      });

      let failNextGrant = false;
      let onSignSubmitterTx: (() => Promise<void>) | undefined;
      const startServer = (opts: {
        startRecoveryOnLaunch: boolean;
        specialRulesTld1?: Array<{ label: string; kind: string }>;
      }) =>
        startPirateNameClaimServer({
          config: makeConfig(opts.specialRulesTld1),
          proofsByTld,
          sourceOptions,
          signGrant: async (typedData) => {
            if (failNextGrant) {
              failNextGrant = false;
              throw new Error("simulated grant outage");
            }
            return stack.accounts.grantSigner.signTypedData(typedData as never);
          },
          submitterAddress: stack.accounts.submitter.address,
          signSubmitterTx: async (tx) => {
            const signed = (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`;
            if (onSignSubmitterTx) await onSignSubmitterTx();
            return signed;
          },
          afterBroadcast: async () => {
            await stack.settle();
          },
          startIndexerOnLaunch: false,
          ...(opts.startRecoveryOnLaunch ? {} : { startRecoveryOnLaunch: false }),
          indexerIntervalSeconds: 0,
        });

      // --- Part 1: SQLite batch rollback when close wins during signSubmitterTx ---
      const server1 = await startServer({ startRecoveryOnLaunch: false });
      try {
        // Close testtld right inside signSubmitterTx (after pre-sign check, before SQLite batch commit!)
        rpcProxy.resetLog();
        onSignSubmitterTx = async () => {
          onSignSubmitterTx = undefined;
          // Close directly in SQLite (simulating concurrent writeClaimsEnabledWithAudit winning BEGIN IMMEDIATE)
          const rw = new DatabaseSync(sqlitePath);
          try {
            rw.prepare("UPDATE pirate_v4_tlds SET claims_enabled = 0 WHERE tld = 'testtld'").run();
          } finally {
            rw.close();
          }
        };
        const rollbackRes = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r6a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r6-rollback-member-a-001",
            tld: "testtld",
            label: "anchor901",
            selectAsPrimary: false,
          }),
        });
        assert.equal(rollbackRes.status, 409, "atomic SQLite TLD guard must roll back batch with 409 claims_closed");
        assert.equal(rpcProxy.sentRawTxs.length, 0, "rolled-back batch must never broadcast");
        const rolledBackArtifacts = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const grantN = (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='grant'").get() as { n: number }
            ).n;
            const txN = (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='transaction'").get() as { n: number }
            ).n;
            const nonceN = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_active_nonces").get() as { n: number }).n;
            return { grantN, txN, nonceN };
          } finally {
            ro.close();
          }
        })();
        assert.equal(rolledBackArtifacts.grantN, 0, "zero durable grant artifact after submitter-close SQLite batch rollback");
        assert.equal(rolledBackArtifacts.txN, 0, "zero durable signed tx artifact after SQLite batch rollback");
        assert.equal(rolledBackArtifacts.nonceN, 0, "zero active nonce custody row after SQLite batch rollback");

        // Re-open testtld for the next checks.
        await server1.setClaimsEnabled("testtld", true);

        // --- Part 2: Seed two unsigned ordinary claims (B for local reservation retry, C for exact now===submitBy) ---
        failNextGrant = true;
        const initB = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r6b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r6-reserved-member-b-002",
            tld: "testtld",
            label: "harbor902",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initB.status, 503);

        failNextGrant = true;
        const initC = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r6c", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r6-cutoff-member-c-003",
            tld: "secondtld",
            label: "beacon903",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initC.status, 503);

        // --- Part 3: Drop a committed tx on testtld, close testtld (claimsEnabled=0), and close server1 ---
        await stack.testClient.setAutomine(false);
        const abortD = new AbortController();
        const claimDPromise = fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r6d", memberD.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r6-closed-restart-d-004",
            tld: "testtld",
            label: "voyage904",
            selectAsPrimary: false,
          }),
          signal: abortD.signal,
        }).catch(() => null);
        const storedD = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.transaction_hash FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'voyage904' LIMIT 1`,
              )
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedD.transaction_hash });
        abortD.abort();
        await server1.setClaimsEnabled("testtld", false);
        await server1.close();
        await claimDPromise;

        // --- Part 4: Restart NEW server2 (default startup recovery ON, indexerIntervalSeconds=0) ---
        // Verify dropped tx on closed testtld settles automatically across restart while open secondtld succeeds!
        await stack.testClient.setAutomine(true);
        rpcProxy.resetLog();
        const server2 = await startServer({
          startRecoveryOnLaunch: true,
          specialRulesTld1: [{ label: "harbor902", kind: "reserved" }],
        });
        try {
          await waitFor(async () => {
            const res = await fetch(`${server2.url}/api/pirate-names/mine?tld=testtld`, {
              headers: { authorization: `Bearer ${await tokenFor("member-r6d", memberD.address)}` },
            });
            if (res.status !== 200) return false;
            const body = (await res.json()) as PirateNameMineView;
            return body.claim?.state === "consumed";
          });
          assert.equal(
            rpcProxy.sentRawTxs.some((raw) => keccak256(raw).toLowerCase() === storedD.transaction_hash.toLowerCase()),
            true,
            "restarted server must recover closed non-retired TLD's committed dropped tx automatically",
          );

          // Open secondtld on the same submitter claims cleanly!
          const resE = await fetch(`${server2.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await tokenFor("member-r6e", memberE.address)}`,
            },
            body: JSON.stringify({
              idempotencyKey: "r6-open-secondtld-e-005",
              tld: "secondtld",
              label: "clipper95",
              selectAsPrimary: false,
            }),
          });
          assert.equal(resE.status, 200);
          assert.equal(((await resE.json()) as PirateClaimView).state, "consumed");

          // Ordinary same-key retry for B ("harbor902") on re-opened testtld MUST be blocked by local reservation!
          await server2.setClaimsEnabled("testtld", true);
          rpcProxy.resetLog();
          const retryReservedB = await fetch(`${server2.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await tokenFor("member-r6b", memberB.address)}`,
            },
            body: JSON.stringify({
              idempotencyKey: "r6-reserved-member-b-002",
              tld: "testtld",
              label: "harbor902",
              selectAsPrimary: false,
            }),
          });
          assert.equal(retryReservedB.status, 409, "ordinary same-key retry must be blocked when label becomes locally reserved");
          assert.equal(rpcProxy.sentRawTxs.length, 0);

          // --- Part 5: Retire + re-add non-primary TLD claim with dropped signed tx -> worker refuses resend ---
          await stack.testClient.setAutomine(false);
          const abortF = new AbortController();
          const claimFPromise = fetch(`${server2.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await tokenFor("member-r6f", memberF.address)}`,
            },
            body: JSON.stringify({
              idempotencyKey: "r6-retire-readd-f-006",
              tld: "testtld",
              label: "galleon96",
              selectAsPrimary: false,
            }),
            signal: abortF.signal,
          }).catch(() => null);
          const storedF = await waitFor(async () => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const row = ro
                .prepare(
                  `SELECT n.transaction_hash FROM pirate_v4_active_nonces n
                   JOIN pirate_v4_claims c ON c.request_id = n.request_id
                   WHERE c.label = 'galleon96' LIMIT 1`,
                )
                .get() as { transaction_hash: Hex } | undefined;
              if (!row) return null;
              const memTx = await stack.publicClient.request({
                method: "eth_getTransactionByHash",
                params: [row.transaction_hash],
              });
              return memTx ? row : null;
            } finally {
              ro.close();
            }
          });
          await stack.testClient.dropTransaction({ hash: storedF.transaction_hash });
          abortF.abort();
          await claimFPromise;
          await stack.testClient.setAutomine(true);

          // Retire testtld (increments enrollment_epoch) and re-add testtld with same namespace!
          await server2.retireTld("testtld");
          await server2.addTld(
            {
              tld: "testtld",
              authorization: tld1.scopeAuth,
              claimsEnabled: true,
              gas: {
                gasLimit: 800_000n,
                maxFeePerGas: 2_000_000_000n,
                maxPriorityFeePerGas: 1_000_000_000n,
                budgetBucket: keccak256(stringToHex("r6-budget-tld1")),
                budgetLimitWei: 50_000_000_000_000_000n,
              },
            },
            { proofs: proofsByTld.testtld, sourceOptions },
          );
          rpcProxy.resetLog();
          const readdRecovery = await server2.recoverPendingClaims();
          assert.equal(readdRecovery.rebroadcastCount, 0, "worker must refuse resending old enrollment bytes after retire + re-add");
          assert.equal(rpcProxy.sentRawTxs.length, 0);

          // --- Part 6: Ordinary claim exact now === submitBy rejection ---
          const submitByC = (() => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const row = ro
                .prepare("SELECT prepared_json FROM pirate_v4_claims WHERE label='beacon903'")
                .get() as { prepared_json: string };
              const parsed = JSON.parse(row.prepared_json) as { prepared: { submitBy: { __bigint: string } } };
              return BigInt(parsed.prepared.submitBy.__bigint);
            } finally {
              ro.close();
            }
          })();
          await stack.testClient.setNextBlockTimestamp({ timestamp: submitByC });
          await stack.testClient.mine({ blocks: 1 });
          assert.equal(await stack.currentNow(), submitByC);
          rpcProxy.resetLog();
          const retryAtExactCutoffC = await fetch(`${server2.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await tokenFor("member-r6c", memberC.address)}`,
            },
            body: JSON.stringify({
              idempotencyKey: "r6-cutoff-member-c-003",
              tld: "secondtld",
              label: "beacon903",
              selectAsPrimary: false,
            }),
          });
          assert.equal(retryAtExactCutoffC.status, 200);
          const viewC = (await retryAtExactCutoffC.json()) as PirateClaimView;
          assert.equal(viewC.state, "pending");
          assert.equal(viewC.transactionHash, undefined, "ordinary claim at exact now === submitBy must not sign or send");
          assert.equal(rpcProxy.sentRawTxs.length, 0);
        } finally {
          await server2.close();
        }
      } finally {
        await server1.close().catch(() => {});
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery R7 regression: ordinary retry never resends signed row after retire+re-add, legacy null-epoch & stale-epoch policy-bump refuse without extra budget, grant-close rollback leaves 0 grants, ordinary 4326 refused, and worker post-SQLite cutoff refuses send",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-r7-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const sqlitePath4326 = join(tmpDir, "claims-4326.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-r7-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:r7");
    const memberA = privateKeyToAccount(`0x${"a7".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b7".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"c7".repeat(32)}`);
    const memberD = privateKeyToAccount(`0x${"d7".repeat(32)}`);
    const memberE = privateKeyToAccount(`0x${"e7".repeat(32)}`);

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const adminWallet = createWalletClient({
      chain: localChain,
      account: stack.accounts.admin,
      transport: http(stack.rpcUrl),
    });

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r7-tld1", scopeTag: "r7-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r7-tld2", scopeTag: "r7-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
      };
      const baseConfig = {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("r7-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("r7-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath,
        rpcUrl: rpcProxy.url,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("r7-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };

      let failNextGrant = false;
      let onSignGrant: (() => Promise<void>) | undefined;
      const server = await startPirateNameClaimServer({
        config: baseConfig,
        proofsByTld,
        sourceOptions,
        signGrant: async (typedData) => {
          if (failNextGrant) {
            failNextGrant = false;
            throw new Error("simulated grant outage");
          }
          const sig = await stack.accounts.grantSigner.signTypedData(typedData as never);
          if (onSignGrant) await onSignGrant();
          return sig;
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });

      try {
        // --- (1) Close winning during ordinary signGrant leaves ZERO grant artifact, ZERO tx, ZERO nonce, ZERO send ---
        rpcProxy.resetLog();
        onSignGrant = async () => {
          onSignGrant = undefined;
          const rw = new DatabaseSync(sqlitePath);
          try {
            rw.prepare("UPDATE pirate_v4_tlds SET claims_enabled = 0 WHERE tld = 'testtld'").run();
          } finally {
            rw.close();
          }
        };
        const closeDuringGrantRes = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-grant-close-member-a-001",
            tld: "testtld",
            label: "anchor701",
            selectAsPrimary: false,
          }),
        });
        assert.equal(closeDuringGrantRes.status, 409, "atomic grant-insert guard must roll back on close during signGrant");
        assert.equal(rpcProxy.sentRawTxs.length, 0);
        const afterGrantRollback = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const grants = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='grant'").get() as { n: number }).n;
            const txs = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='transaction'").get() as { n: number }).n;
            const nonces = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_active_nonces").get() as { n: number }).n;
            return { grants, txs, nonces };
          } finally {
            ro.close();
          }
        })();
        assert.equal(afterGrantRollback.grants, 0, "zero grant artifact persisted after close wins");
        assert.equal(afterGrantRollback.txs, 0);
        assert.equal(afterGrantRollback.nonces, 0);

        await server.setClaimsEnabled("testtld", true);

        // --- (2) Ordinary POST retry of dropped already-signed row after retire+re-add MUST NOT resend ---
        // Also seed unsigned stale-epoch claim C on testtld BEFORE retire+re-add!
        failNextGrant = true;
        const initC = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7c", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-stale-policy-member-c-003",
            tld: "testtld",
            label: "beacon703",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initC.status, 503);

        await stack.testClient.setAutomine(false);
        const abortB = new AbortController();
        const claimBPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-signed-retry-member-b-002",
            tld: "testtld",
            label: "harbor702",
            selectAsPrimary: false,
          }),
          signal: abortB.signal,
        }).catch(() => null);
        const storedB = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.transaction_hash FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'harbor702' LIMIT 1`,
              )
              .get() as { transaction_hash: Hex } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedB.transaction_hash });
        abortB.abort();
        await claimBPromise;
        await stack.testClient.setAutomine(true);

        // Retire & re-add testtld (increments enrollment_epoch from 1 -> 2).
        await server.retireTld("testtld");
        await server.addTld(
          {
            tld: "testtld",
            authorization: tld1.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("r7-budget-tld1")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
          { proofs: proofsByTld.testtld, sourceOptions },
        );

        // Ordinary same-key retry for dropped already-signed B MUST NOT resend old enrollment bytes!
        rpcProxy.resetLog();
        const ordinaryRetryB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-signed-retry-member-b-002",
            tld: "testtld",
            label: "harbor702",
            selectAsPrimary: false,
          }),
        });
        assert.equal(ordinaryRetryB.status, 200);
        assert.equal(((await ordinaryRetryB.json()) as PirateClaimView).state, "pending");
        assert.equal(rpcProxy.sentRawTxs.length, 0, "ordinary POST retry must never resend an already-signed row");

        // --- (3) Stale-epoch unsigned row under advanced policy refuses BEFORE consuming a second sponsor reservation ---
        const preBumpBudgets = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
          } finally {
            ro.close();
          }
        })();
        const bumpTx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld1.namespaceId, [{ label: "unrelated7", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
        await stack.settle();

        const stalePolicyRetryC = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7c", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-stale-policy-member-c-003",
            tld: "testtld",
            label: "beacon703",
            selectAsPrimary: false,
          }),
        });
        assert.equal(stalePolicyRetryC.status, 409, "stale-epoch unsigned row under policy bump must refuse before reserving gas");
        const postBumpBudgets = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
          } finally {
            ro.close();
          }
        })();
        assert.deepEqual(postBumpBudgets, preBumpBudgets, "stale-epoch policy bump must not consume a second sponsor reservation");

        // --- (4) Legacy unsigned row WITHOUT claimTimeTldEpoch (at CURRENT policy) refuses to adopt enrollment ---
        failNextGrant = true;
        const initLegacyD = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7d", memberD.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-current-policy-template-004",
            tld: "testtld",
            label: "legacy704",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initLegacyD.status, 503);
        const legacyReqId = keccak256(stringToHex("r7-legacy-null-epoch-current-policy-req"));
        (() => {
          const rw = new DatabaseSync(sqlitePath);
          try {
            const sample = rw
              .prepare("SELECT * FROM pirate_v4_claims WHERE label='legacy704' LIMIT 1")
              .get() as Record<string, unknown>;
            const parsedEnv = JSON.parse(String(sample.prepared_json)) as Record<string, unknown>;
            delete parsedEnv.claimTimeTldEpoch;
            const legacyJson = JSON.stringify(parsedEnv);
            const legacyDigest = hashJson(JSON.parse(legacyJson));
            const nowMs = Date.now();
            rw.prepare(
              `INSERT INTO pirate_v4_claims(request_id, namespace_id, community_id, tld, label, generation, recipient, subject_id, author_id,
                idempotency_key, source_sha256, request_hash, prepared_digest, prepared_json, max_gas_wei, created_at_ms)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              legacyReqId,
              String(sample.namespace_id),
              String(sample.community_id),
              String(sample.tld),
              "legacy705",
              String(sample.generation),
              String(sample.recipient),
              String(sample.subject_id),
              null,
              "r7-legacy-null-epoch-key-004",
              String(sample.source_sha256),
              keccak256(stringToHex("r7-legacy-null-epoch-reqhash")),
              legacyDigest,
              legacyJson,
              String(sample.max_gas_wei),
              nowMs,
            );
            rw.prepare(
              `INSERT INTO pirate_v4_active_slots(namespace_id, label, request_id, generation, revision, updated_at_ms)
               VALUES(?,?,?,'1',1,?)`,
            ).run(String(sample.namespace_id), "legacy705", legacyReqId, nowMs);
          } finally {
            rw.close();
          }
        })();
        rpcProxy.resetLog();
        const legacyResume = await fetch(`${server.url}/api/pirate-names/claims/${legacyReqId}/resume?tld=testtld`, {
          method: "POST",
          headers: { authorization: `Bearer ${await tokenFor("member-r7d", memberD.address)}` },
        });
        assert.equal(legacyResume.status, 409, "legacy unsigned row without claimTimeTldEpoch must refuse to adopt enrollment");
        const legacyBody = (await legacyResume.json()) as { error?: string };
        assert.equal(
          legacyBody.error,
          "claims_closed",
          "current-policy legacy row must fail specifically on missing-epoch claims_closed guard (not policy_changed)",
        );
        assert.equal(rpcProxy.sentRawTxs.length, 0);

        // --- (5) Worker final cutoff check AFTER awaiting SQLite enrollment reads ---
        // Advance past storedB's deadline so safe expiry releases nonce 0 cleanly for E.
        await stack.testClient.increaseTime({ seconds: 1200 });
        await stack.settle();
        // Create a dropped signed claim E on secondtld (which is not retired), then advance clock to exact submitBy
        // INSIDE the worker's final canSend callback -> worker MUST refuse to dispatch!
        await stack.testClient.setAutomine(false);
        const abortE = new AbortController();
        const claimEPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7e", memberE.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-worker-cutoff-member-e-005",
            tld: "secondtld",
            label: "clipper75",
            selectAsPrimary: false,
          }),
          signal: abortE.signal,
        }).catch(() => null);
        const storedE = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.request_id, n.nonce, n.transaction_hash, c.prepared_json
                 FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'clipper75' LIMIT 1`,
              )
              .get() as { request_id: Hex; nonce: string; transaction_hash: Hex; prepared_json: string } | undefined;
            if (!row) return null;
            const memTx = await stack.publicClient.request({
              method: "eth_getTransactionByHash",
              params: [row.transaction_hash],
            });
            return memTx ? row : null;
          } finally {
            ro.close();
          }
        });
        await stack.testClient.dropTransaction({ hash: storedE.transaction_hash });
        abortE.abort();
        await claimEPromise;
        await stack.testClient.setAutomine(true);

        const submitByE = BigInt(
          (JSON.parse(storedE.prepared_json) as { prepared: { submitBy: { __bigint: string } } }).prepared.submitBy.__bigint,
        );
        const svc2 = server.services.get("secondtld")!;
        let canSendCalls = 0;
        rpcProxy.resetLog();
        const postSqliteCutoff = await svc2.recoverActiveNonceClaim(
          storedE.request_id,
          Number(storedE.nonce),
          storedE.transaction_hash,
          {
            canSend: async () => {
              canSendCalls += 1;
              // On the 2nd canSend (the final pre-dispatch check after quote & presence reads),
              // advance Anvil clock to exact submitByE!
              if (canSendCalls === 2) {
                await stack.testClient.setNextBlockTimestamp({ timestamp: submitByE });
                await stack.testClient.mine({ blocks: 1 });
              }
              return true;
            },
          },
        );
        assert.equal(postSqliteCutoff.outcome, "expired", "worker must recheck cutoff AFTER final SQLite/canSend reads");
        assert.equal(rpcProxy.sentRawTxs.length, 0);
      } finally {
        await server.close();
      }

      // --- (6) Ordinary claim submission on chain 4326 is refused (409 chain_not_permitted, zero reservation/grant/tx/send) ---
      const source4326 = { ...stack.source, chainId: 4326 as const };
      rpcProxy.resetLog();
      const server4326 = await startPirateNameClaimServer({
        config: {
          ...baseConfig,
          tlds: undefined,
          sqlitePath: sqlitePath4326,
          source: source4326,
          expectedSourceSha256: sharedSourceSha256V4(source4326),
        },
        proofs: proofsByTld.testtld,
        sourceOptions: async () => ({
          source: source4326,
          expectedSourceSha256: sharedSourceSha256V4(source4326),
          rpcUrl: rpcProxy.url,
          maxAgeSeconds: 900,
          now: () => BigInt(Math.floor(Date.now() / 1000)),
        }),
        signGrant: () => {
          throw new Error("must not sign grant on chain 4326");
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: () => {
          throw new Error("must not sign tx on chain 4326");
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });
      try {
        const ord4326 = await fetch(`${server4326.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r7-4326", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r7-ordinary-4326-member-a-01",
            tld: "testtld",
            label: "chain4326o",
            selectAsPrimary: false,
          }),
        });
        assert.equal(ord4326.status, 409, "ordinary POST /claims on chain 4326 must be refused with 409");
        assert.equal(rpcProxy.sentRawTxs.length, 0);
        const rows4326 = (() => {
          const ro = new DatabaseSync(sqlitePath4326, { readOnly: true });
          try {
            return (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims").get() as { n: number }).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(rows4326, 0, "zero claim row or reservation created on chain 4326");
      } finally {
        await server4326.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery R8 regression: 1-claim bucket ordinary policy replacement reuses reservation without doubling and refuses at exact original submitBy",
  { timeout: 120_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-r8-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-r8-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:r8");
    const memberA = privateKeyToAccount(`0x${"a8".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b8".repeat(32)}`);

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const adminWallet = createWalletClient({
      chain: localChain,
      account: stack.accounts.admin,
      transport: http(stack.rpcUrl),
    });

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r8-tld1", scopeTag: "r8-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r8-tld2", scopeTag: "r8-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld: Record<string, V4ScopeProofPort> = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
      };

      const singleClaimMaxGasWei = 800_000n * 2_000_000_000n;
      const bucketTld1 = keccak256(stringToHex("r8-1claim-bucket-tld1"));
      const bucketTld2 = keccak256(stringToHex("r8-1claim-bucket-tld2"));

      let failNextGrant = false;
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
              gas: {
                gasLimit: 800_000n,
                maxFeePerGas: 2_000_000_000n,
                maxPriorityFeePerGas: 1_000_000_000n,
                budgetBucket: bucketTld1,
                budgetLimitWei: singleClaimMaxGasWei,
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
                budgetBucket: bucketTld2,
                budgetLimitWei: singleClaimMaxGasWei,
              },
            },
          ],
          sqlitePath,
          rpcUrl: rpcProxy.url,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 900,
          authorization: tld1.scopeAuth,
          timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: bucketTld1,
            budgetLimitWei: singleClaimMaxGasWei,
          },
          auth: authConfig,
          suggestMaxAttempts: 8,
        },
        proofsByTld,
        sourceOptions,
        signGrant: async (typedData) => {
          if (failNextGrant) {
            failNextGrant = false;
            throw new Error("simulated grant outage before signing");
          }
          return stack.accounts.grantSigner.signTypedData(typedData as never);
        },
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
        afterBroadcast: async () => {
          await stack.settle();
        },
        startIndexerOnLaunch: false,
        startRecoveryOnLaunch: false,
        indexerIntervalSeconds: 0,
      });

      try {
        // --- (a) 1-claim bucket: unsigned first attempt fails, policy updates, same-key retry BEFORE submitBy succeeds with 1x budget and capped bounds ---
        failNextGrant = true;
        const initA = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r8a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r8-1claim-policy-a-001",
            tld: "testtld",
            label: "compass801",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initA.status, 503);

        const origA = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE label='compass801' LIMIT 1")
              .get() as { request_id: Hex; prepared_json: string };
            const parsed = JSON.parse(row.prepared_json) as {
              prepared: { submitBy: { __bigint: string }; claim: { deadline: { __bigint: string } } };
            };
            return {
              requestId: row.request_id,
              submitBy: BigInt(parsed.prepared.submitBy.__bigint),
              deadline: BigInt(parsed.prepared.claim.deadline.__bigint),
            };
          } finally {
            ro.close();
          }
        })();

        // Advance time slightly (still well before submitBy) and bump policy on testtld.
        await stack.testClient.increaseTime({ seconds: 15 });
        const bump1Tx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld1.namespaceId, [{ label: "unrelated81", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bump1Tx });
        await stack.settle();

        const retryA = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r8a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r8-1claim-policy-a-001",
            tld: "testtld",
            label: "compass801",
            selectAsPrimary: false,
          }),
        });
        assert.equal(retryA.status, 200, "same-key retry after policy update must succeed on a 1-claim bucket");
        const viewA = (await retryA.json()) as PirateClaimView;
        assert.equal(viewA.state, "consumed");

        const afterA = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const budget = ro
              .prepare("SELECT reserved_wei FROM pirate_v4_claim_budgets WHERE bucket=?")
              .get(bucketTld1) as { reserved_wei: string };
            const rep = ro
              .prepare("SELECT prepared_json FROM pirate_v4_claims WHERE label='compass801' AND request_id != ? LIMIT 1")
              .get(origA.requestId) as { prepared_json: string };
            const parsed = JSON.parse(rep.prepared_json) as {
              prepared: { submitBy: { __bigint: string }; claim: { deadline: { __bigint: string } } };
            };
            return {
              reservedWei: BigInt(budget.reserved_wei),
              repSubmitBy: BigInt(parsed.prepared.submitBy.__bigint),
              repDeadline: BigInt(parsed.prepared.claim.deadline.__bigint),
            };
          } finally {
            ro.close();
          }
        })();
        assert.equal(
          afterA.reservedWei,
          singleClaimMaxGasWei,
          "policy replacement must reuse original reservation (1x total reserved_wei, NOT 2x)",
        );
        assert.ok(afterA.repSubmitBy <= origA.submitBy, "replacement submitBy must never exceed original submitBy");
        assert.ok(afterA.repDeadline <= origA.deadline, "replacement deadline must never exceed original deadline");

        // --- (b) At exact now === original.submitBy after policy update, same-key retry MUST NOT replace, sign, or send ---
        failNextGrant = true;
        const initB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r8b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r8-cutoff-policy-b-002",
            tld: "secondtld",
            label: "sextant802",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initB.status, 503);

        const origB = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE label='sextant802' LIMIT 1")
              .get() as { request_id: Hex; prepared_json: string };
            const budget = ro
              .prepare("SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
              .get(bucketTld2) as { reserved_wei: string; revision: number };
            const parsed = JSON.parse(row.prepared_json) as {
              prepared: { submitBy: { __bigint: string } };
            };
            return {
              requestId: row.request_id,
              submitBy: BigInt(parsed.prepared.submitBy.__bigint),
              reservedWei: budget.reserved_wei,
              budgetRevision: budget.revision,
            };
          } finally {
            ro.close();
          }
        })();

        // Bump policy on secondtld and advance clock to exact original.submitBy.
        const bump2Tx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld2.namespaceId, [{ label: "unrelated82", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bump2Tx });
        await stack.testClient.setNextBlockTimestamp({ timestamp: origB.submitBy });
        await stack.testClient.mine({ blocks: 1 });
        assert.equal(await stack.currentNow(), origB.submitBy);

        rpcProxy.resetLog();
        const retryAtCutoffB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r8b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r8-cutoff-policy-b-002",
            tld: "secondtld",
            label: "sextant802",
            selectAsPrimary: false,
          }),
        });
        assert.equal(retryAtCutoffB.status, 200);
        const viewB = (await retryAtCutoffB.json()) as PirateClaimView;
        assert.equal(viewB.state, "pending");
        assert.equal(viewB.transactionHash, undefined);
        assert.equal(rpcProxy.sentRawTxs.length, 0, "must never broadcast at exact original.submitBy after policy bump");

        const afterB = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const claimCount = (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims WHERE label='sextant802'").get() as { n: number }
            ).n;
            const artifactCount = (
              ro
                .prepare(
                  `SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts a
                   JOIN pirate_v4_claims c ON c.request_id = a.request_id
                   WHERE c.label='sextant802'`,
                )
                .get() as { n: number }
            ).n;
            const budget = ro
              .prepare("SELECT reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
              .get(bucketTld2) as { reserved_wei: string; revision: number };
            return { claimCount, artifactCount, reservedWei: budget.reserved_wei, budgetRevision: budget.revision };
          } finally {
            ro.close();
          }
        })();
        assert.equal(afterB.claimCount, 1, "zero replacement claim row at exact original.submitBy");
        assert.equal(afterB.artifactCount, 0, "zero grant or tx artifacts at exact original.submitBy");
        assert.equal(afterB.reservedWei, origB.reservedWei, "zero extra reservation at exact original.submitBy");
        assert.equal(afterB.budgetRevision, origB.budgetRevision, "zero budget revision bump at exact original.submitBy");
      } finally {
        await server.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "Claim recovery R9 regression: mined 0x0 revert with policy bump never replaces or resends; fee-cap drop+restore across unsigned replacements keeps 1x high-water reservation",
  { timeout: 120_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-r9-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-r9-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:r9");
    const memberA = privateKeyToAccount(`0x${"a9".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b9".repeat(32)}`);

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const adminWallet = createWalletClient({
      chain: localChain,
      account: stack.accounts.admin,
      transport: http(stack.rpcUrl),
    });

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "r9-tld1", scopeTag: "r9-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "r9-tld2", scopeTag: "r9-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
      const proofsByTld: Record<string, V4ScopeProofPort> = {
        testtld: makeProofs(tld1.scopeAuth.namespaceAuthorizationHash, tld1.scopeAuth.evidenceHash),
        secondtld: makeProofs(tld2.scopeAuth.namespaceAuthorizationHash, tld2.scopeAuth.evidenceHash),
      };
      const sourceOptions = async () => {
        const base = await stack.sourceOptions();
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 5400 };
      };

      const bucketTld1 = keccak256(stringToHex("r9-revert-bucket-tld1"));
      const bucketTld2 = keccak256(stringToHex("r9-highwater-bucket-tld2"));
      const singleClaimMaxGasWei = 800_000n * 2_000_000_000n;

      let failNextGrant = false;
      const startServerWithTld2Fee = async (maxFeePerGas: bigint, maxPriorityFeePerGas: bigint) =>
        startPirateNameClaimServer({
          config: {
            host: "127.0.0.1",
            port: 0,
            tld: "testtld",
            tlds: [
              {
                tld: "testtld",
                authorization: tld1.scopeAuth,
                claimsEnabled: true,
                gas: {
                  // Low gas limit: high enough for block inclusion, too low for claimFreeName -> mines status 0x0.
                  gasLimit: 60_000n,
                  maxFeePerGas: 2_000_000_000n,
                  maxPriorityFeePerGas: 1_000_000_000n,
                  budgetBucket: bucketTld1,
                  budgetLimitWei: 60_000n * 2_000_000_000n,
                },
              },
              {
                tld: "secondtld",
                authorization: tld2.scopeAuth,
                claimsEnabled: true,
                gas: {
                  gasLimit: 800_000n,
                  maxFeePerGas,
                  maxPriorityFeePerGas,
                  budgetBucket: bucketTld2,
                  budgetLimitWei: singleClaimMaxGasWei,
                },
              },
            ],
            sqlitePath,
            rpcUrl: rpcProxy.url,
            source: stack.source,
            expectedSourceSha256: stack.expectedSourceSha256,
            maxSourceAgeSeconds: 900,
            authorization: tld1.scopeAuth,
            timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
            gas: {
              gasLimit: 60_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: bucketTld1,
              budgetLimitWei: 60_000n * 2_000_000_000n,
            },
            auth: authConfig,
            suggestMaxAttempts: 8,
          },
          proofsByTld,
          sourceOptions,
          signGrant: async (typedData) => {
            if (failNextGrant) {
              failNextGrant = false;
              throw new Error("simulated grant outage");
            }
            return stack.accounts.grantSigner.signTypedData(typedData as never);
          },
          submitterAddress: stack.accounts.submitter.address,
          signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`,
          afterBroadcast: async () => {
            await stack.settle();
          },
          startIndexerOnLaunch: false,
          startRecoveryOnLaunch: false,
          indexerIntervalSeconds: 0,
        });

      // --- (1) Mined 0x0 revert with a policy bump visible before receipt handling: 1 send, 0 replacement, 0 second send ---
      const server1 = await startServerWithTld2Fee(2_000_000_000n, 1_000_000_000n);
      try {
        rpcProxy.resetLog();
        await stack.testClient.setAutomine(false);
        const revertClaimPromise = fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r9a", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r9-mined-revert-a-001",
            tld: "testtld",
            label: "revert901",
            selectAsPrimary: false,
          }),
        });
        // Wait until the claim tx is broadcast into the mempool.
        await waitFor(async () => (rpcProxy.sentRawTxs.length >= 1 ? true : null));
        // Bump policy on testtld and mine both transactions + settle so the new policy revision is visible
        // at the safe block right as the 0x0 receipt is observed.
        const bump1Tx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld1.namespaceId, [{ label: "unrelated91", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.testClient.setAutomine(true);
        await stack.testClient.mine({ blocks: 1 });
        await stack.publicClient.waitForTransactionReceipt({ hash: bump1Tx });
        await stack.settle();

        const revertRes = await revertClaimPromise;
        assert.equal(revertRes.status, 503, "mined 0x0 revert must fail without replacing or resending");
        assert.equal(rpcProxy.sentRawTxs.length, 1, "mined 0x0 revert must produce exactly 1 raw send and 0 second sends");
        const revertClaimCount = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return (
              ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims WHERE label='revert901'").get() as { n: number }
            ).n;
          } finally {
            ro.close();
          }
        })();
        assert.equal(revertClaimCount, 1, "mined 0x0 revert must create zero replacement claim rows");

        // --- (2) Fee-cap drop (2 gwei -> 1 gwei) + restore (2 gwei) across 2 unsigned policy replacements on 1-claim bucket ---
        failNextGrant = true;
        const initB = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r9b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r9-highwater-b-002",
            tld: "secondtld",
            label: "highwater9",
            selectAsPrimary: false,
          }),
        });
        assert.equal(initB.status, 503);
      } finally {
        await server1.close();
      }

      // Bump policy #1 on secondtld and restart at lower fee cap (1 gwei) while grant signer still fails.
      const bump2Tx = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld2.namespaceId, [{ label: "unrelated92", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: bump2Tx });
      await stack.settle();

      const server2 = await startServerWithTld2Fee(1_000_000_000n, 500_000_000n);
      try {
        failNextGrant = true;
        const lowerFeeRetry = await fetch(`${server2.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r9b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r9-highwater-b-002",
            tld: "secondtld",
            label: "highwater9",
            selectAsPrimary: false,
          }),
        });
        assert.equal(lowerFeeRetry.status, 503);
      } finally {
        await server2.close();
      }

      // Bump policy #2 on secondtld and restore 2 gwei fee cap with a working grant signer.
      const bump3Tx = await adminWallet.writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "setPremiumPrices",
        args: [tld2.namespaceId, [{ label: "unrelated93", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: bump3Tx });
      await stack.settle();

      const server3 = await startServerWithTld2Fee(2_000_000_000n, 1_000_000_000n);
      try {
        failNextGrant = false;
        const restoredRetry = await fetch(`${server3.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r9b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "r9-highwater-b-002",
            tld: "secondtld",
            label: "highwater9",
            selectAsPrimary: false,
          }),
        });
        assert.equal(restoredRetry.status, 200, "restored 2 gwei retry must succeed on 1-claim bucket without double-reserving");
        const viewB = (await restoredRetry.json()) as PirateClaimView;
        assert.equal(viewB.state, "consumed");

        const finalReservedWei = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT reserved_wei FROM pirate_v4_claim_budgets WHERE bucket=?")
              .get(bucketTld2) as { reserved_wei: string };
            return BigInt(row.reserved_wei);
          } finally {
            ro.close();
          }
        })();
        assert.equal(
          finalReservedWei,
          singleClaimMaxGasWei,
          "fee-cap drop+restore across unsigned replacements must keep total reserved_wei at 1.6e15 (NOT 2.4e15)",
        );
      } finally {
        await server3.close();
      }
    } finally {
      await rpcProxy.close();
      await stack.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
