// End-to-end tests for Claim Server dropped-tx nonce recovery across multi-TLD claims
// sharing one submitter and SQLite store:
//  1. Member A's signed tx on TLD 1 is dropped from Anvil's mempool and A disconnects;
//     Member B's claim on TLD 2 is saved unsigned on nonce contention and B disconnects;
//     after restarting the claim server against the same SQLite DB, the bounded startup
//     recovery pass settles A with its exact original tx hash and B with exactly one tx,
//     creating zero extra claim rows and zero extra gas-budget reservations.
//  2. Contention-triggered recovery unblocks B without requiring a server restart or timer.
//  3. RPC uncertainty checking receipt/mempool tx NEVER releases or replaces A's nonce.
//  4. Post-submitBy and superseded claims are NEVER rebroadcast and retain existing safe
//     expiry rules.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import {
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
} from "../services/pirate-name-claim-server.ts";
import type { PirateClaimView, PirateNameMineView } from "../services/pirate-name-claim-service.ts";

interface RpcProxyController {
  url: string;
  sentRawTxs: Hex[];
  blockSendRaw: boolean;
  failReceiptAndTxForHash: Hex | null;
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
    if (method === "eth_sendRawTransaction") {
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
  return { authConfig, tokenFor };
}

test(
  "Claim recovery E2E: dropped tx on TLD 1 + unsigned contention claim on TLD 2 settle across server restart with exact original tx hash and zero extra reservations",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-restart-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-restart-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:restart");
    const memberA = privateKeyToAccount(`0x${"a1".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"b2".repeat(32)}`);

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
              budgetBucket: keccak256(stringToHex("rec1-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("rec1-budget-tld2")),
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
          budgetBucket: keccak256(stringToHex("rec1-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };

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
        // Pause automine so member A's signed transaction enters Anvil's mempool unmined.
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

        // Wait until member A's transaction is persisted in active_nonces AND present in Anvil mempool.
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

        // Drop member A's signed transaction from Anvil's mempool unmined, then member A disconnects.
        await stack.testClient.dropTransaction({ hash: origTxHashA });
        assert.equal(
          await stack.publicClient.request({ method: "eth_getTransactionByHash", params: [origTxHashA] }),
          null,
        );
        assert.equal(
          await stack.publicClient.request({ method: "eth_getTransactionReceipt", params: [origTxHashA] }),
          null,
        );
        abortA.abort();

        // While sendRawTransaction is unavailable, member B submits on TLD 2 (selectAsPrimary: false):
        // B persists its claim row unsigned, hits active nonce contention, receives 503, and disconnects.
        rpcProxy.blockSendRaw = true;
        const resB = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-b", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "recovery-member-b-claim-0002",
            tld: "secondtld",
            label: "harbor0002",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 503);

        await server1.close();
        await claimAPromise;

        // Snapshot DB counts & budget reservations right before restart.
        const preRestartSnapshot = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const claims = ro.prepare("SELECT request_id, tld, label FROM pirate_v4_claims ORDER BY created_at_ms ASC").all() as Array<{
              request_id: Hex;
              tld: string;
              label: string;
            }>;
            const txArtifacts = ro.prepare("SELECT request_id, transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction'").all() as Array<{
              request_id: Hex;
              transaction_hash: Hex;
            }>;
            const budgets = ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
            return { claims, txArtifacts, budgets };
          } finally {
            ro.close();
          }
        })();
        assert.equal(preRestartSnapshot.claims.length, 2, "both A and B persisted before restart");
        assert.equal(preRestartSnapshot.txArtifacts.length, 1, "only A has a signed tx before restart; B is unsigned");
        assert.equal(preRestartSnapshot.txArtifacts[0]!.transaction_hash.toLowerCase(), origTxHashA.toLowerCase());

        // Restore chain mining & RPC send, then restart the claim server against the SAME SQLite DB.
        rpcProxy.blockSendRaw = false;
        rpcProxy.resetLog();
        await stack.testClient.setAutomine(true);

        // Start server2 with indexerIntervalSeconds: 0 and default startup recovery (NO manual
        // recoverPendingClaims() call and NO client retries from A or B!).
        const server2 = await startServer(true);
        try {
          const tokenA = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor0001"), 1n);
          const tokenB = sharedTokenIdFor(sharedNameKeyFor(tld2.namespaceId, "harbor0002"), 1n);

          // Verify default startup recovery settles both A and B purely through observed effects.
          await waitFor(async () => {
            const [mineAResCheck, mineBResCheck] = await Promise.all([
              fetch(`${server2.url}/api/pirate-names/mine?tld=testtld`, {
                headers: { authorization: `Bearer ${await tokenFor("member-a", memberA.address)}` },
              }),
              fetch(`${server2.url}/api/pirate-names/mine?tld=secondtld`, {
                headers: { authorization: `Bearer ${await tokenFor("member-b", memberB.address)}` },
              }),
            ]);
            if (mineAResCheck.status !== 200 || mineBResCheck.status !== 200) return false;
            const a = (await mineAResCheck.json()) as PirateNameMineView;
            const b = (await mineBResCheck.json()) as PirateNameMineView;
            return a.claim?.state === "consumed" && b.claim?.state === "consumed";
          });

          // Verify member A settled with its EXACT original raw bytes and tx hash, and member B with 1 tx.
          assert.equal(rpcProxy.sentRawTxs.length, 2, "exact 2 raw sends: rebroadcast A + single fresh tx for B");
          assert.equal(rpcProxy.sentRawTxs[0]!.toLowerCase(), origRawA.toLowerCase());
          assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), origTxHashA.toLowerCase());
          const txHashB = keccak256(rpcProxy.sentRawTxs[1]!);
          assert.notEqual(txHashB.toLowerCase(), origTxHashA.toLowerCase());

          // Verify ZERO extra claim rows, ZERO extra gas-budget reservations, and ZERO nonce releases.
          const postSnapshot = (() => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const claimCount = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claims").get() as { n: number }).n;
              const txCount = (
                ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_claim_artifacts WHERE kind='transaction'").get() as { n: number }
              ).n;
              const nonceReleaseCount = (
                ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_nonce_releases").get() as { n: number }
              ).n;
              const budgets = ro
                .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
                .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
              return { claimCount, txCount, nonceReleaseCount, budgets };
            } finally {
              ro.close();
            }
          })();
          assert.equal(postSnapshot.claimCount, 2);
          assert.equal(postSnapshot.txCount, 2);
          assert.equal(postSnapshot.nonceReleaseCount, 0);
          assert.deepEqual(postSnapshot.budgets, preRestartSnapshot.budgets);

          // Verify on-chain ownership for both names.
          const ownerA = (await stack.publicClient.readContract({
            address: stack.source.registry,
            abi: sharedRegistryV4Abi,
            functionName: "ownerOf",
            args: [tokenA],
          })) as Address;
          const ownerB = (await stack.publicClient.readContract({
            address: stack.source.registry,
            abi: sharedRegistryV4Abi,
            functionName: "ownerOf",
            args: [tokenB],
          })) as Address;
          assert.equal(getAddress(ownerA), getAddress(memberA.address));
          assert.equal(getAddress(ownerB), getAddress(memberB.address));

          // Verify `/mine` for both members reports consumed with the exact expected transaction hashes.
          const mineARes = await fetch(`${server2.url}/api/pirate-names/mine?tld=testtld`, {
            headers: { authorization: `Bearer ${await tokenFor("member-a", memberA.address)}` },
          });
          assert.equal(mineARes.status, 200);
          const mineA = (await mineARes.json()) as PirateNameMineView;
          assert.equal(mineA.claim?.state, "consumed");
          assert.equal(mineA.claim?.transactionHash?.toLowerCase(), origTxHashA.toLowerCase());
          assert.equal(mineA.claim?.receipt?.transactionHash.toLowerCase(), origTxHashA.toLowerCase());

          const mineBRes = await fetch(`${server2.url}/api/pirate-names/mine?tld=secondtld`, {
            headers: { authorization: `Bearer ${await tokenFor("member-b", memberB.address)}` },
          });
          assert.equal(mineBRes.status, 200);
          const mineB = (await mineBRes.json()) as PirateNameMineView;
          assert.equal(mineB.claim?.state, "consumed");
          assert.equal(mineB.claim?.transactionHash?.toLowerCase(), txHashB.toLowerCase());
          assert.equal(mineB.claim?.receipt?.transactionHash.toLowerCase(), txHashB.toLowerCase());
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
  "Claim recovery E2E: contention-triggered recovery unblocks B without server restart or background timer",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-contention-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-contention-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:contention");
    const memberA = privateKeyToAccount(`0x${"c3".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"d4".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "rec2-tld1", scopeTag: "rec2-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "rec2-tld2", scopeTag: "rec2-scope2", communityId });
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
            {
              tld: "testtld",
              authorization: tld1.scopeAuth,
              claimsEnabled: true,
              gas: {
                gasLimit: 800_000n,
                maxFeePerGas: 2_000_000_000n,
                maxPriorityFeePerGas: 1_000_000_000n,
                budgetBucket: keccak256(stringToHex("rec2-budget-tld1")),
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
                budgetBucket: keccak256(stringToHex("rec2-budget-tld2")),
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
            budgetBucket: keccak256(stringToHex("rec2-budget-tld1")),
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
        const claimAPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-c", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "contention-member-a-0001",
            tld: "testtld",
            label: "mariner01",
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
        const origTxHashA = storedA.transaction_hash;

        // Drop A's tx from mempool, disconnect A, and re-enable automine without restarting the server.
        await stack.testClient.dropTransaction({ hash: origTxHashA });
        abortA.abort();
        await stack.testClient.setAutomine(true);
        rpcProxy.resetLog();

        // Member B submits on TLD 2: hitting A's reserved nonce triggers the bounded recovery pass
        // automatically, rebroadcasting A's exact stored signed tx and unblocking B in-process.
        const resB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-d", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "contention-member-b-0002",
            tld: "secondtld",
            label: "beacon002",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 200);
        const viewB = (await resB.json()) as PirateClaimView;
        assert.equal(viewB.state, "consumed");

        // Ensure the in-flight contention recovery pass finishes reconciling A as well.
        await server.recoverPendingClaims();
        await claimAPromise;

        const mineARes = await fetch(`${server.url}/api/pirate-names/mine?tld=testtld`, {
          headers: { authorization: `Bearer ${await tokenFor("member-c", memberA.address)}` },
        });
        assert.equal(mineARes.status, 200);
        const mineA = (await mineARes.json()) as PirateNameMineView;
        assert.equal(mineA.claim?.state, "consumed");
        assert.equal(mineA.claim?.receipt?.transactionHash.toLowerCase(), origTxHashA.toLowerCase());
        assert.equal(rpcProxy.sentRawTxs.length, 2);
        assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), origTxHashA.toLowerCase());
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
  "Claim recovery E2E: RPC uncertainty preserves A's nonce; post-submitBy and superseded claims are never rebroadcast and retain safe expiry",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-guards-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-guards-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:guards");
    const memberA = privateKeyToAccount(`0x${"e5".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"f6".repeat(32)}`);
    const memberC = privateKeyToAccount(`0x${"19".repeat(32)}`);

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
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "rec3-tld1", scopeTag: "rec3-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "rec3-tld2", scopeTag: "rec3-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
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
                budgetBucket: keccak256(stringToHex("rec3-budget-tld1")),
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
                budgetBucket: keccak256(stringToHex("rec3-budget-tld2")),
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
            budgetBucket: keccak256(stringToHex("rec3-budget-tld1")),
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
          return {
            ...base,
            rpcUrl: rpcProxy.url,
            maxAgeSeconds: 5400,
          };
        },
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
        // --- Guard 1: Uncertainty NEVER releases or replaces A's nonce ---
        await stack.testClient.setAutomine(false);
        const abortA = new AbortController();
        const claimAPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-e", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "guard-uncertain-member-a-001",
            tld: "testtld",
            label: "compass01",
            selectAsPrimary: false,
          }),
          signal: abortA.signal,
        }).catch(() => null);

        const storedA = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT request_id, nonce, transaction_hash, revision FROM pirate_v4_active_nonces LIMIT 1")
              .get() as { request_id: Hex; nonce: string; transaction_hash: Hex; revision: number } | undefined;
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
        await stack.testClient.setAutomine(true);
        rpcProxy.resetLog();

        // Simulate RPC uncertainty on receipt + mempool lookup for A's tx hash.
        rpcProxy.failReceiptAndTxForHash = storedA.transaction_hash;
        const uncertainSummary = await server.recoverPendingClaims();
        assert.equal(uncertainSummary.rebroadcastCount, 0);
        assert.equal(uncertainSummary.uncertainCount, 1);
        assert.equal(rpcProxy.sentRawTxs.length, 0, "no rebroadcast under RPC uncertainty");

        const nonceAfterUncertainty = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare("SELECT request_id, nonce, transaction_hash, revision FROM pirate_v4_active_nonces WHERE nonce=?")
              .get(storedA.nonce) as { request_id: Hex; nonce: string; transaction_hash: Hex; revision: number };
            const releases = (ro.prepare("SELECT COUNT(*) AS n FROM pirate_v4_nonce_releases").get() as { n: number }).n;
            return { row, releases };
          } finally {
            ro.close();
          }
        })();
        assert.equal(nonceAfterUncertainty.row.request_id, storedA.request_id);
        assert.equal(nonceAfterUncertainty.row.transaction_hash, storedA.transaction_hash);
        assert.equal(nonceAfterUncertainty.row.revision, 1);
        assert.equal(nonceAfterUncertainty.releases, 0);

        // --- Guard 2: Post-submitBy claim is NEVER rebroadcast and retains safe expiry ---
        rpcProxy.failReceiptAndTxForHash = null;
        // Advance clock past submitBy (900s) and past deadline (~960s) on chain.
        await stack.testClient.increaseTime({ seconds: 1200 });
        await stack.settle();
        rpcProxy.resetLog();

        const postSubmitBySummary = await server.recoverPendingClaims();
        assert.equal(postSubmitBySummary.rebroadcastCount, 0, "post-submitBy claim must never be rebroadcast");
        assert.equal(rpcProxy.sentRawTxs.length, 0);

        const mineAAfterExpiry = (await (
          await fetch(`${server.url}/api/pirate-names/mine?tld=testtld`, {
            headers: { authorization: `Bearer ${await tokenFor("member-e", memberA.address)}` },
          })
        ).json()) as PirateNameMineView;
        assert.equal(mineAAfterExpiry.claim?.state, "expired-unconsumed");

        // Confirm existing safe expiry rule still allows a subsequent claim to release A's expired nonce.
        const resB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-f", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "guard-after-expiry-member-b-002",
            tld: "secondtld",
            label: "lantern02",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 200);
        const viewB = (await resB.json()) as PirateClaimView;
        assert.equal(viewB.state, "consumed");

        // --- Guard 3: Superseded claim (policy_revision_superseded) is NEVER rebroadcast ---
        await stack.testClient.setAutomine(false);
        const abortC = new AbortController();
        const claimCPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-g", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "guard-superseded-member-c-003",
            tld: "testtld",
            label: "voyager03",
            selectAsPrimary: false,
          }),
          signal: abortC.signal,
        }).catch(() => null);

        const storedC = await waitFor(async () => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const row = ro
              .prepare(
                `SELECT n.request_id, n.nonce, n.transaction_hash
                 FROM pirate_v4_active_nonces n
                 JOIN pirate_v4_claims c ON c.request_id = n.request_id
                 WHERE c.label = 'voyager03'
                 LIMIT 1`,
              )
              .get() as { request_id: Hex; nonce: string; transaction_hash: Hex } | undefined;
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
        await stack.testClient.dropTransaction({ hash: storedC.transaction_hash });
        abortC.abort();
        await stack.testClient.setAutomine(true);

        // Bump on-chain policyRevision on testtld so storedC's old grant/tx is invalidated.
        const bumpTx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld1.namespaceId, [{ label: "unrelated9", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
        await stack.settle();
        rpcProxy.resetLog();

        // Recovery must NOT rebroadcast storedC's invalidated tx hash.
        const supersededRecovery = await server.recoverPendingClaims();
        assert.equal(supersededRecovery.rebroadcastCount, 0);
        assert.equal(
          rpcProxy.sentRawTxs.some((raw) => keccak256(raw).toLowerCase() === storedC.transaction_hash.toLowerCase()),
          false,
          "policy-invalidated tx must never be rebroadcast",
        );

        // Same-key retry supersedes storedC with a fresh policyRevision claim and settles cleanly;
        // afterwards, recovery must still never rebroadcast storedC's superseded tx hash.
        const resC = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-g", memberC.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "guard-superseded-member-c-003",
            tld: "testtld",
            label: "voyager03",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resC.status, 200);
        const viewC = (await resC.json()) as PirateClaimView;
        assert.equal(viewC.state, "consumed");
        assert.notEqual(viewC.requestId, storedC.request_id);

        rpcProxy.resetLog();
        await server.recoverPendingClaims();
        assert.equal(rpcProxy.sentRawTxs.length, 0);

        await claimAPromise;
        await claimCPromise;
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
  "Claim recovery regression: policy bump on B's TLD before restart creates zero replacement claim and zero second gas reservation (including between submitBy and deadline)",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-policy-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-policy-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:policy");
    const memberA = privateKeyToAccount(`0x${"21".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"22".repeat(32)}`);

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
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "pol-tld1", scopeTag: "pol-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "pol-tld2", scopeTag: "pol-scope2", communityId });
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
              budgetBucket: keccak256(stringToHex("pol-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("pol-budget-tld2")),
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
          budgetBucket: keccak256(stringToHex("pol-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };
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
          startRecoveryOnLaunch,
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
            authorization: `Bearer ${await tokenFor("member-p1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "policy-reg-member-a-0001",
            tld: "testtld",
            label: "anchor001",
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
        const resB = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-p2", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "policy-reg-member-b-0002",
            tld: "secondtld",
            label: "channel02",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 503);
        await server1.close();
        await claimAPromise;

        const preBudgets = (() => {
          const ro = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            return ro
              .prepare("SELECT bucket, reserved_wei, revision FROM pirate_v4_claim_budgets ORDER BY bucket ASC")
              .all() as Array<{ bucket: string; reserved_wei: string; revision: number }>;
          } finally {
            ro.close();
          }
        })();

        // Bump policyRevision on B's TLD (secondtld) for an unrelated label before restart.
        rpcProxy.blockSendRaw = false;
        await stack.testClient.setAutomine(true);
        const bumpTx = await adminWallet.writeContract({
          address: stack.source.registry,
          abi: sharedRegistryV4Abi,
          functionName: "setPremiumPrices",
          args: [tld2.namespaceId, [{ label: "unrelated8", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }]],
        });
        await stack.publicClient.waitForTransactionReceipt({ hash: bumpTx });
        await stack.settle();
        rpcProxy.resetLog();

        const server2 = await startServer(true);
        try {
          await server2.recoverPendingClaims();

          // A settles with its original hash, while B is NOT replaced and ZERO second gas reservation occurs.
          assert.equal(rpcProxy.sentRawTxs.length, 1, "only A is rebroadcast; B must not be policy-replaced");
          assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), storedA.transaction_hash.toLowerCase());

          // Also advance into the interval between submitBy (~900s) and deadline (~930s) and re-run recovery:
          // background recovery must STILL never create a replacement claim or revive past submitBy.
          await stack.testClient.increaseTime({ seconds: 905 });
          await stack.settle();
          rpcProxy.resetLog();
          await server2.recoverPendingClaims();
          assert.equal(rpcProxy.sentRawTxs.length, 0);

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
          assert.equal(postSnapshot.claimCount, 2, "zero replacement claim row created for B");
          assert.equal(postSnapshot.txCount, 1, "B was never signed/sent after policy bump");
          assert.deepEqual(postSnapshot.budgets, preBudgets, "zero second gas reservation");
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
  "Claim recovery regression: closed TLD (claimsEnabled=false) blocks recovery sign/send on restart and chain 4326 refuses autonomous recovery sends",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-closed-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const sqlitePath4326 = join(tmpDir, "claims-4326.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-closed-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:closed");
    const memberA = privateKeyToAccount(`0x${"31".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"32".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "cls-tld1", scopeTag: "cls-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "cls-tld2", scopeTag: "cls-scope2", communityId });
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
        return { ...base, rpcUrl: rpcProxy.url, maxAgeSeconds: 900 };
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
              budgetBucket: keccak256(stringToHex("cls-budget-tld1")),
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
              budgetBucket: keccak256(stringToHex("cls-budget-tld2")),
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
          budgetBucket: keccak256(stringToHex("cls-budget-tld1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: authConfig,
        suggestMaxAttempts: 8,
      };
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
          startRecoveryOnLaunch,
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
            authorization: `Bearer ${await tokenFor("member-cls1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "closed-tld-member-a-0001",
            tld: "testtld",
            label: "clipper01",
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
        const resB = await fetch(`${server1.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-cls2", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "closed-tld-member-b-0002",
            tld: "secondtld",
            label: "galleon02",
            selectAsPrimary: false,
          }),
        });
        assert.equal(resB.status, 503);

        // Close secondtld before restarting!
        await server1.setClaimsEnabled("secondtld", false);
        await server1.close();
        await claimAPromise;

        rpcProxy.blockSendRaw = false;
        rpcProxy.resetLog();
        await stack.testClient.setAutomine(true);

        const server2 = await startServer(true);
        try {
          await server2.recoverPendingClaims();
          // Open testtld claim A settles with its exact original tx hash; closed secondtld claim B is NEVER signed or sent!
          assert.equal(rpcProxy.sentRawTxs.length, 1);
          assert.equal(keccak256(rpcProxy.sentRawTxs[0]!).toLowerCase(), storedA.transaction_hash.toLowerCase());

          const txArtifacts = (() => {
            const ro = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              return ro
                .prepare("SELECT request_id, transaction_hash FROM pirate_v4_claim_artifacts WHERE kind='transaction'")
                .all() as Array<{ request_id: Hex; transaction_hash: Hex }>;
            } finally {
              ro.close();
            }
          })();
          assert.equal(txArtifacts.length, 1, "closed TLD claim B must not be signed or sent");
          assert.equal(txArtifacts[0]!.transaction_hash.toLowerCase(), storedA.transaction_hash.toLowerCase());
        } finally {
          await server2.close();
        }
      } finally {
        await server1.close().catch(() => {});
      }

      // Chain 4326 pre-launch refusal: autonomous recovery must refuse signing/sending/rebroadcasting on chain 4326.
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
        const summary4326 = await server4326.recoverPendingClaims();
        assert.equal(summary4326.rebroadcastCount, 0);
        assert.equal(summary4326.resumedCount, 0);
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
  "Claim recovery regression: concurrent live retry and background recovery race broadcasts B strictly once",
  { timeout: 90_000 },
  async () => {
    const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(join(tmpBase, "pirate-claim-recovery-race-"));
    const sqlitePath = join(tmpDir, "claims.sqlite");
    const stack = await startLocalV4Stack();
    const rpcProxy = await startRpcProxy(stack.rpcUrl);
    const communityId = keccak256(stringToHex("recovery-e2e-race-community"));
    const { authConfig, tokenFor } = makeTestAuthHelper(communityId, "pirate-claim-recovery:race");
    const memberA = privateKeyToAccount(`0x${"41".repeat(32)}`);
    const memberB = privateKeyToAccount(`0x${"42".repeat(32)}`);

    try {
      const tld1 = await stack.admitTld({ tld: "testtld", authTag: "race-tld1", scopeTag: "race-scope1", communityId });
      const tld2 = await stack.admitTld({ tld: "secondtld", authTag: "race-tld2", scopeTag: "race-scope2", communityId });
      const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
        async verifyNamespace() {
          return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
        async verifyScope() {
          return { evidenceHash, validUntil: (await stack.currentNow()) + 7200n, finish: async () => {} };
        },
      });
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
                budgetBucket: keccak256(stringToHex("race-budget-tld1")),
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
                budgetBucket: keccak256(stringToHex("race-budget-tld2")),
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
            budgetBucket: keccak256(stringToHex("race-budget-tld1")),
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
        const claimAPromise = fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r1", memberA.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "race-test-member-a-0001",
            tld: "testtld",
            label: "horizon01",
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

        // Save B unsigned while sendRawTransaction is blocked.
        rpcProxy.blockSendRaw = true;
        const firstB = await fetch(`${server.url}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await tokenFor("member-r2", memberB.address)}`,
          },
          body: JSON.stringify({
            idempotencyKey: "race-test-member-b-0002",
            tld: "secondtld",
            label: "nautilus2",
            selectAsPrimary: false,
          }),
        });
        assert.equal(firstB.status, 503);
        await claimAPromise;

        // Re-enable sending and automine, then race a live same-key retry of B concurrently
        // against background recovery!
        rpcProxy.blockSendRaw = false;
        rpcProxy.resetLog();
        await stack.testClient.setAutomine(true);

        const tokenB = await tokenFor("member-r2", memberB.address);
        const [liveRetryRes] = await Promise.all([
          fetch(`${server.url}/api/pirate-names/claims`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${tokenB}`,
            },
            body: JSON.stringify({
              idempotencyKey: "race-test-member-b-0002",
              tld: "secondtld",
              label: "nautilus2",
              selectAsPrimary: false,
            }),
          }),
          server.recoverPendingClaims(),
        ]);
        assert.equal(liveRetryRes.status, 200);
        const viewB = (await liveRetryRes.json()) as PirateClaimView;
        assert.equal(viewB.state, "consumed");
        assert.ok(viewB.transactionHash);

        // Count eth_sendRawTransaction calls for B's raw bytes: MUST be strictly 1!
        const bSendCount = rpcProxy.sentRawTxs.filter(
          (raw) => keccak256(raw).toLowerCase() === viewB.transactionHash!.toLowerCase(),
        ).length;
        assert.equal(bSendCount, 1, "B must be broadcast strictly once even under live + recovery race");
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
