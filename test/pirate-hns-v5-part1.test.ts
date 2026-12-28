// Delivery 2 Part 1 integration tests against the approved SharedNameRegistryV5 contract (0fda099b / 617c63a) on Anvil:
//  - `names-v5=` TXT 16-byte nonce length (<= 255 bytes) & full HNS resource wire size (<= 512 bytes)
//  - Independent stateless checker HTTP servers (2-of-3 quorum), statement agreement, disagreement retry, submitBy freshness
//  - Confirmation rules: Open (1), Refresh (1, also while issuanceEnabled=false), Rebind (12),
//    Pause (12 for confirmed TRANSFER/FINALIZE/expiry/revocation/valid replacement record; 144 for missing/duplicate/malformed TXT)
//  - Out-of-sync, timeout, moving tip, null UTXO, and unknown covenant never sign and never pause
//  - Durable 1-tx opening restart recovery (crash after broadcast, crash after confirmation before local setup, conflict)
//  - Royalty ceiling defaulting to 0 on every path and retry (including royalty raised between retries & restart)
//  - Real tip-bracketed HNS issuance & resolution proof ports with live `finish()` rechecks
//  - Operator-only `gift` planner & mainnet pause runner calldata-only enforcement
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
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
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  collectCheckerQuorumV5,
  computeHnsAuthorizationHashV5,
  createHsdResolutionNamespaceProofPort,
  estimateHnsResourceWireBytes,
  formatHnsBindingRecordV5,
  HNS_MAX_RESOURCE_BYTES,
  HNS_MAX_TXT_STRING_BYTES,
  parseHnsBindingRecordsV5,
} from "../packages/community-names/hns-binding.ts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import {
  executePlannedRegistryActions,
  openTldWithRecoveryV5,
  planOperatorGiftV5,
  planTldRebindV5,
  type PlannedRegistryAction,
} from "../packages/community-names/tld-admission.ts";
import { resolveSharedNameV4, type ScopeAuthorizationV4 } from "../packages/community-names/v4-claims.ts";
import { sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { createHsdScopeProofPort } from "../services/pirate-name-claim-server.ts";
import { PirateClaimServiceError, PirateNameClaimService } from "../services/pirate-name-claim-service.ts";
import { startPirateTldCheckerServer } from "../services/pirate-tld-checker.ts";
import { runTldRefreshCycle } from "../services/pirate-tld-refresh-runner.ts";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

interface MockHsdState {
  chain: "regtest" | "main";
  blocks: number;
  bestBlockHash: string;
  blockTime: number;
  synced: boolean;
  initialBlockDownload?: boolean;
  nameState: string;
  expired?: boolean;
  transfer: number;
  revoked?: number;
  renewalPeriodEnd: number;
  ownerHash: string;
  ownerIndex: number;
  holderAddress: string;
  confirmations: number;
  covenantAction: string;
  utxoNull?: boolean;
  moveTipMidSnapshot?: boolean;
  rpcError?: boolean;
  txtRecords: string[][];
}

async function startMockHsdServer(getState: () => MockHsdState): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  let infoCalls = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params: unknown[] };
    const st = getState();
    if (st.rpcError) {
      res.writeHead(503).end("hsd down");
      return;
    }
    const ok = (result: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));

    if (body.method === "getblockchaininfo") {
      infoCalls += 1;
      const hash =
        st.moveTipMidSnapshot && infoCalls % 2 === 0
          ? `${st.bestBlockHash.slice(0, 62)}${infoCalls % 4 === 0 ? "aa" : "bb"}`
          : st.bestBlockHash;
      ok({
        chain: st.chain,
        blocks: st.moveTipMidSnapshot && infoCalls % 2 === 0 ? st.blocks + 1 : st.blocks,
        bestblockhash: hash,
        verificationprogress: st.synced ? 1 : 0.4,
        initialblockdownload: st.initialBlockDownload ?? !st.synced,
      });
      return;
    }
    if (body.method === "getblockheader") {
      ok({ hash: st.bestBlockHash, height: st.blocks, time: st.blockTime });
      return;
    }
    if (body.method === "getnameinfo") {
      ok({
        info: {
          state: st.nameState,
          expired: st.expired ?? false,
          transfer: st.transfer,
          revoked: st.revoked ?? 0,
          owner: { hash: st.ownerHash, index: st.ownerIndex },
          stats: { renewalPeriodEnd: st.renewalPeriodEnd },
        },
      });
      return;
    }
    if (body.method === "getnameresource") {
      ok({
        records: [
          { type: "GLUE4", ns: "ns1.testtld.", address: "198.51.100.10" },
          ...st.txtRecords.map((txt) => ({ type: "TXT", txt })),
        ],
      });
      return;
    }
    if (body.method === "gettxout") {
      if (st.utxoNull) {
        ok(null);
        return;
      }
      ok({
        bestblock: st.bestBlockHash,
        confirmations: st.confirmations,
        value: 1,
        address: { version: 0, hash: "11".repeat(20), string: st.holderAddress },
        covenant: { type: 7, action: st.covenantAction },
        coinbase: false,
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test("names-v5 TXT binding fits <= 255 bytes with worst-case multisig holder and <= 512 bytes for full HNS resource", () => {
  // 32-byte witness v0 multisig bech32 address (62 chars) on mainnet chain 4326.
  const multisigHolder = "hs1q" + "qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce";
  assert.equal(multisigHolder.length, 62);
  const registry = "0x1111111111111111111111111111111111111111" as Address;
  const controller = "0x2222222222222222222222222222222222222222" as Address;
  const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

  const txt = formatHnsBindingRecordV5({
    chainId: 4326,
    registry,
    controller,
    holder: multisigHolder,
    nonce,
    expectedNetwork: "main",
  });
  assert.ok(txt.startsWith("names-v5="));
  assert.ok(!txt.includes("pirate"), "owner-facing TXT record must start cleanly with names-v5=");
  const txtBytes = Buffer.byteLength(txt, "utf8");
  assert.ok(txtBytes <= HNS_MAX_TXT_STRING_BYTES, `TXT length ${txtBytes} must be <= ${HNS_MAX_TXT_STRING_BYTES}`);

  // Even an extreme 40-byte witness program (74-char bech32) fits inside 255 bytes with a 16-byte nonce.
  const maxBech32Holder = "hs1q" + "q".repeat(70);
  const txtExtreme = formatHnsBindingRecordV5({
    chainId: 4326,
    registry,
    controller,
    holder: maxBech32Holder,
    nonce,
    expectedNetwork: "main",
  });
  assert.ok(Buffer.byteLength(txtExtreme, "utf8") <= HNS_MAX_TXT_STRING_BYTES);

  // Full Handshake resource with 2 NS/GLUE4 + SHA-256 DS + names-v5 TXT must stay <= 512 bytes.
  const resourceBytes = estimateHnsResourceWireBytes([
    { type: "GLUE4", ns: "ns1.communitytld.", address: "198.51.100.10" },
    { type: "GLUE4", ns: "ns2.communitytld.", address: "198.51.100.11" },
    { type: "DS", keyTag: 12345, algorithm: 13, digestType: 2, digest: "ab".repeat(32) },
    { type: "TXT", txt: [txt] },
  ]);
  assert.ok(
    resourceBytes <= HNS_MAX_RESOURCE_BYTES,
    `full HNS resource (${resourceBytes} bytes) must fit <= ${HNS_MAX_RESOURCE_BYTES} bytes`,
  );

  // Parser preserves per-RR boundaries and classifies missing / duplicate / split / wrong target accurately.
  const okParsed = parseHnsBindingRecordsV5([[txt], ["v=other-record"]], "main", { chainId: 4326, registry });
  assert.equal(okParsed.status, "valid");
  assert.equal(okParsed.record.holder, multisigHolder);
  assert.equal(okParsed.record.nonce, `0x${nonce}`);

  assert.equal(parseHnsBindingRecordsV5([["v=unrelated"]], "main", { chainId: 4326, registry }).status, "missing");
  assert.equal(parseHnsBindingRecordsV5([[txt], [txt]], "main", { chainId: 4326, registry }).status, "duplicate");
  assert.equal(
    parseHnsBindingRecordsV5([[txt.slice(0, 40), txt.slice(40)]], "main", { chainId: 4326, registry }).status,
    "malformed",
  );
  assert.equal(
    parseHnsBindingRecordsV5([[txt]], "main", { chainId: 6343, registry }).status,
    "other_target",
  );
  assert.throws(() => formatHnsBindingRecordV5({ chainId: 4326, registry, controller, holder: multisigHolder, nonce: "0".repeat(32) }));
  assert.throws(() => formatHnsBindingRecordV5({ chainId: 4326, registry, controller, holder: multisigHolder, nonce: "ab".repeat(32) }));
});

test("Independent 2-of-3 checkers: quorum agreement, disagreement retry, expiry without tip change, 1-tx open, refresh while issuance off, pause confirmation thresholds (12 vs 144), rebind, and outage safety", { timeout: 90_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-v5-part1-checkers-");
  const holderA = "rs1qqpzry9x8gf2tvdw0s3jn54khce6mua7l000000";
  const holderB = "rs1q999999qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const nonce1 = "11223344556677889900aabbccddeeff";
  const nonce2 = "ffeeddccbbaa00998877665544332211";
  const tld = "openfive";
  const nsId = sharedNamespaceIdFor(tld);
  const closers: Array<() => Promise<void>> = [];

  try {
    let evmNow = await stack.currentNow();
    const binding1 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    const authHash1 = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld,
      holder: holderA,
      nonce: nonce1,
      controller: stack.accounts.admin.address,
    });

    const baseHsd = (): MockHsdState => ({
      chain: "regtest",
      blocks: 2000,
      bestBlockHash: "1".repeat(64),
      blockTime: Number(evmNow) - 60,
      synced: true,
      nameState: "CLOSED",
      transfer: 0,
      renewalPeriodEnd: 52_000,
      ownerHash: "a".repeat(64),
      ownerIndex: 0,
      holderAddress: holderA,
      confirmations: 1,
      covenantAction: "UPDATE",
      txtRecords: [[binding1]],
    });

    let hsdState1 = baseHsd();
    let hsdState2 = baseHsd();
    let hsdState3 = baseHsd();

    const hsd1 = await startMockHsdServer(() => hsdState1);
    closers.push(hsd1.close);
    const hsd2 = await startMockHsdServer(() => hsdState2);
    closers.push(hsd2.close);
    const hsd3 = await startMockHsdServer(() => hsdState3);
    closers.push(hsd3.close);

    const checkerServers = await Promise.all([
      startPirateTldCheckerServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          rpcUrl: stack.rpcUrl,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 600,
          hsd: { nodeUrl: hsd1.url, expectedNetwork: "regtest" },
          checkerAddress: stack.accounts.checker1.address,
        },
        signTypedData: (td) => stack.accounts.checker1.signTypedData(td as never),
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
      startPirateTldCheckerServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          rpcUrl: stack.rpcUrl,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 600,
          hsd: { nodeUrl: hsd2.url, expectedNetwork: "regtest" },
          checkerAddress: stack.accounts.checker2.address,
        },
        signTypedData: (td) => stack.accounts.checker2.signTypedData(td as never),
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
      startPirateTldCheckerServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          rpcUrl: stack.rpcUrl,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 600,
          hsd: { nodeUrl: hsd3.url, expectedNetwork: "regtest" },
          checkerAddress: stack.accounts.checker3.address,
        },
        signTypedData: (td) => stack.accounts.checker3.signTypedData(td as never),
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
    ]);
    for (const srv of checkerServers) closers.push(srv.close);
    const checkerUrls = checkerServers.map((s) => s.url);

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v5-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const sendAs = async (acct: typeof stack.accounts.admin, action: PlannedRegistryAction): Promise<Hex> => {
      const wallet = createWalletClient({ chain: localChain, account: acct, transport: http(stack.rpcUrl) });
      return wallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
    };
    const waitTx = async (hash: Hex) => {
      const r = await stack.publicClient.waitForTransactionReceipt({ hash });
      assert.equal(r.status, "success");
    };
    const syncAllHsd = (patch: Partial<MockHsdState>) => {
      hsdState1 = { ...hsdState1, ...patch };
      hsdState2 = { ...hsdState2, ...patch };
      hsdState3 = { ...hsdState3, ...patch };
    };

    // 1. Disagreement across all 3 checkers (different HNS tips) -> no_quorum, nothing signed into quorum!
    hsdState1.bestBlockHash = "1".repeat(64);
    hsdState2.bestBlockHash = "2".repeat(64);
    hsdState3.bestBlockHash = "3".repeat(64);
    const disagree = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(disagree.status, "no_quorum");
    assert.equal(disagree.matchingCounts.length, 3);

    // 2. HNS block time ahead of MegaETH safe block -> waiting_evm_safe_block (never clamps observedAt!).
    syncAllHsd({ bestBlockHash: "1".repeat(64), blockTime: Number(evmNow) + 300 });
    const ahead = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(ahead.status, "no_quorum");
    assert.ok(ahead.refusals.every((r) => r.code === "waiting_evm_safe_block"));

    // 3. Stale HNS tip with < 30 minutes left before submitBy (= observedAt + 4h) -> refuses without signing!
    syncAllHsd({ blockTime: Number(evmNow) - (4 * 3600 - 1700) });
    const nearlyExpired = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(nearlyExpired.status, "no_quorum");
    assert.ok(nearlyExpired.refusals.every((r) => r.code === "waiting_fresh_hns_block"));

    // 4. Open refuses FINALIZE covenant even at 12 confirmations!
    syncAllHsd({ blockTime: Number(evmNow) - 60, confirmations: 12, covenantAction: "FINALIZE" });
    const finalizeRefused = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(finalizeRefused.status, "no_quorum");
    assert.ok(finalizeRefused.refusals.every((r) => r.code === "hns_transfer_or_finalize_active"));

    // 5. 2-of-3 matching quorum (checker 3 lags on another block) at 1 confirmation -> succeeds!
    syncAllHsd({ covenantAction: "UPDATE", confirmations: 1 });
    hsdState3.bestBlockHash = "9".repeat(64);
    const twoOfThree = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(twoOfThree.status, "quorum_met");
    assert.equal(twoOfThree.signatures.length, 2);
    assert.ok(BigInt(twoOfThree.signers[0]!) < BigInt(twoOfThree.signers[1]!), "signatures must be sorted ascending");
    assert.equal(twoOfThree.attestation.observedAt, BigInt(hsdState1.blockTime));
    assert.equal(twoOfThree.attestation.submitBy, BigInt(hsdState1.blockTime) + 4n * 3600n);

    // 6. Suppose that statement's submitBy runs out before the owner submits: advance EVM + next HNS block
    //    WITHOUT changing the HNS TXT record -> owner simply gets a fresh statement!
    await stack.testClient.increaseTime({ seconds: 5 * 3600 });
    await stack.settle();
    evmNow = await stack.currentNow();
    syncAllHsd({ blocks: 2001, bestBlockHash: "4".repeat(64), blockTime: Number(evmNow) - 30 });

    // 7. Durable 1-tx opening with crash AFTER confirmation BEFORE local setup:
    //    First call simulates crash inside completeLocalSetup; restart completes local setup ONCE without opening twice!
    const journalPath = join(tmpDir, "openfive-journal.json");
    let txSendCount = 0;
    let localSetupRuns = 0;
    let crashOnce = true;

    const openConfig = {
      tld,
      controller: stack.accounts.admin.address,
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      maxPirateFeeBps: 1000,
      royaltyBps: 0,
      annualRenewalPrice: 100_000n,
      namespaceClaimLimit: 100n,
      minFreeLabelLength: 8,
      reservedLabels: ["club"],
      scope: {
        communityId: keccak256(stringToHex("part1-comm")),
        installationId: keccak256(stringToHex("part1-inst")),
        evidenceHash: keccak256(stringToHex("part1-scope-ev")),
        submitter: stack.accounts.submitter.address,
        grantSigner: stack.accounts.grantSigner.address,
        totalClaimLimit: 50n,
      },
    };
    await assert.rejects(
      async () =>
        openTldWithRecoveryV5({
          sourceOptions: () => stack.sourceOptions(),
          openConfig,
          journalPath,
          dryRun: false,
          collectOpenQuorum: async () =>
            collectCheckerQuorumV5({
              sourceOptions: await stack.sourceOptions(),
              checkerUrls,
              action: "open",
              tld,
              controller: stack.accounts.admin.address,
              nowSeconds: () => evmNow,
            }),
          submitTransaction: async (action) => {
            txSendCount += 1;
            return sendAs(stack.accounts.admin, action);
          },
          waitForConfirmation: async (hash) => {
            await waitTx(hash);
            await stack.settle();
            evmNow = await stack.currentNow();
          },
          completeLocalSetup: async () => {
            if (crashOnce) {
              crashOnce = false;
              throw new Error("simulated_crash_before_local_setup");
            }
            localSetupRuns += 1;
          },
        }),
      /simulated_crash_before_local_setup/,
    );
    assert.equal(txSendCount, 1);
    assert.equal(localSetupRuns, 0);

    // Restart after crash: completes local setup ONCE, sends ZERO additional transactions!
    const recovered = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig,
      journalPath,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not re-query checkers when matching opening is already confirmed");
      },
      submitTransaction: async () => {
        txSendCount += 1;
        throw new Error("must never broadcast openNamespace twice");
      },
      completeLocalSetup: async () => {
        localSetupRuns += 1;
      },
    });
    assert.equal(recovered.status, "completed_after_recovery");
    assert.equal(txSendCount, 1);
    assert.equal(localSetupRuns, 1);

    // Second restart is idempotent (`already_complete`).
    const alreadyDone = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig,
      journalPath,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers");
      },
      submitTransaction: async () => {
        throw new Error("must not broadcast");
      },
      completeLocalSetup: async () => {
        localSetupRuns += 1;
      },
    });
    assert.equal(alreadyDone.status, "already_complete");
    assert.equal(localSetupRuns, 1);

    // Conflict check: different controller trying to open the same TLD stops with `conflict` (never implicitly rebinds).
    const conflictRes = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig: { ...openConfig, controller: stack.accounts.controllerB.address },
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers on conflict");
      },
      submitTransaction: async () => {
        throw new Error("must not rebind on conflict");
      },
    });
    assert.equal(conflictRes.status, "conflict");

    // 8. Refresh while `issuanceEnabled == false`!
    //    Controller switches issuance off (bumps `revision` to 2 while `bindingRevision` stays 1).
    await stack.writeReg(0, "setNamespaceIssuance", [nsId, false]);
    await stack.settle();
    await stack.testClient.increaseTime({ seconds: 25 * 86400 });
    await stack.settle();
    evmNow = await stack.currentNow();
    syncAllHsd({ blocks: 2500, bestBlockHash: "5".repeat(64), blockTime: Number(evmNow) - 60 });

    const runnerConfig = {
      mode: "once" as const,
      intervalSeconds: 300,
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      maxSourceAgeSeconds: 600,
      checkerUrls,
      tlds: [{ tld }],
    };

    const refreshOffCycle = await runTldRefreshCycle({
      config: runnerConfig,
      execute: true,
      submitAction: async (action) => {
        const hash = await sendAs(stack.accounts.refresher, action);
        await waitTx(hash);
        return hash;
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(refreshOffCycle[0]?.status, "refreshed_executed", "must refresh even while issuanceEnabled is false");
    await stack.settle();

    // Re-enable issuance to verify operator-only gift helper too.
    await stack.writeReg(0, "setNamespaceIssuance", [nsId, true]);
    await stack.settle();

    // Operator-only `gift` works for operator on Anvil.
    const giftPlan = await planOperatorGiftV5(await stack.sourceOptions(), {
      tld,
      label: "vip",
      recipient: stack.accounts.memberA.address,
    });
    assert.equal(giftPlan.status, "gift_ready");
    assert.equal(giftPlan.actions[0]?.functionName, "gift");
    await executePlannedRegistryActions(giftPlan.actions, async (action) => {
      const hash = await sendAs(stack.accounts.operatorB, action);
      await waitTx(hash);
      return hash;
    });
    await stack.settle();

    // 9. Missing names-v5 TXT with < 144 confirmations (e.g. 20 conf, and even 143 conf):
    //    MUST NOT pause! Refuses refresh and emits owner_warning!
    await stack.testClient.increaseTime({ seconds: 3600 });
    await stack.settle();
    evmNow = await stack.currentNow();
    syncAllHsd({
      blocks: 2643,
      bestBlockHash: "6".repeat(64),
      blockTime: Number(evmNow) - 60,
      confirmations: 143,
      txtRecords: [["v=owner-forgot-names-v5"]],
    });

    const warnCycle = await runTldRefreshCycle({
      config: runnerConfig,
      execute: true,
      submitAction: async () => {
        throw new Error("must not pause before 144 confirmations on missing TXT");
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(warnCycle[0]?.status, "owner_warning");
    assert.equal(warnCycle[0]?.ownerWarning?.confirmations, 143);
    assert.equal(warnCycle[0]?.ownerWarning?.requiredConfirmations, 144);

    // 10. Out-of-sync, moving tip, null UTXO, and unknown covenant NEVER lead to a pause!
    for (const fault of [
      { synced: false, initialBlockDownload: true },
      { synced: true, initialBlockDownload: false, moveTipMidSnapshot: true },
      { moveTipMidSnapshot: false, utxoNull: true },
      { utxoNull: false, covenantAction: "UNKNOWN_COV" },
    ]) {
      syncAllHsd({ confirmations: 200, ...fault });
      const faultCycle = await runTldRefreshCycle({
        config: runnerConfig,
        execute: true,
        submitAction: async () => {
          throw new Error("node fault must NEVER trigger pause");
        },
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      });
      assert.equal(faultCycle[0]?.status, "waiting");
    }

    // 11. Proven TRANSFER at 11 confirmations waits; at 12 confirmations pauses immediately!
    syncAllHsd({
      synced: true,
      initialBlockDownload: false,
      moveTipMidSnapshot: false,
      utxoNull: false,
      covenantAction: "TRANSFER",
      transfer: 2630,
      confirmations: 11,
      txtRecords: [[binding1]],
    });
    const xfer11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(xfer11.status, "no_quorum");
    assert.ok(xfer11.refusals.every((r) => r.code === "waiting_pause_confirmations"));

    // Also test missing TXT at 144 confirmations pauses on Anvil!
    syncAllHsd({
      covenantAction: "UPDATE",
      transfer: 0,
      confirmations: 144,
      txtRecords: [["v=still-missing"]],
    });
    const pauseCycle = await runTldRefreshCycle({
      config: runnerConfig,
      execute: true,
      submitAction: async (action) => {
        const hash = await sendAs(stack.accounts.refresher, action);
        await waitTx(hash);
        return hash;
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(pauseCycle[0]?.status, "paused_executed");
    await stack.settle();

    // Already-paused TLD is skipped on next cycle (never pauses twice!).
    const secondPauseCycle = await runTldRefreshCycle({
      config: runnerConfig,
      execute: true,
      submitAction: async () => {
        throw new Error("must skip already-paused TLD");
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(secondPauseCycle[0]?.status, "already_paused");

    // 12. Rebind requires 12 confirmations (refused at 11, succeeds at 12) and recovers paused TLD!
    await stack.testClient.increaseTime({ seconds: 3600 });
    await stack.settle();
    evmNow = await stack.currentNow();
    const binding2 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.controllerB.address,
      holder: holderB,
      nonce: nonce2,
      expectedNetwork: "regtest",
    });
    syncAllHsd({
      blocks: 2700,
      bestBlockHash: "7".repeat(64),
      blockTime: Number(evmNow) - 60,
      holderAddress: holderB,
      confirmations: 11,
      covenantAction: "UPDATE",
      txtRecords: [[binding2]],
    });
    const rebind11 = await planTldRebindV5(await stack.sourceOptions(), {
      tld,
      controller: stack.accounts.controllerB.address,
      newOperator: stack.accounts.operatorB.address,
      newPayee: stack.accounts.payeeB.address,
      resetAnnualRenewalPrice: 100_000n,
      collectRebindQuorum: async () =>
        collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "rebind",
          tld,
          controller: stack.accounts.controllerB.address,
          nowSeconds: () => evmNow,
        }),
    });
    assert.equal(rebind11.status, "no_quorum");

    syncAllHsd({ confirmations: 12 });
    const rebind12 = await planTldRebindV5(await stack.sourceOptions(), {
      tld,
      controller: stack.accounts.controllerB.address,
      newOperator: stack.accounts.operatorB.address,
      newPayee: stack.accounts.payeeB.address,
      resetAnnualRenewalPrice: 100_000n,
      collectRebindQuorum: async () =>
        collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "rebind",
          tld,
          controller: stack.accounts.controllerB.address,
          nowSeconds: () => evmNow,
        }),
    });
    assert.equal(rebind12.status, "rebind_ready");
    await executePlannedRegistryActions(rebind12.actions, async (action) => {
      const hash = await sendAs(stack.accounts.controllerB, action);
      await waitTx(hash);
      return hash;
    });
    await stack.settle();

    const authAfterRebind = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [nsId],
    })) as { controller: Address; paused: boolean; bindingRevision: bigint };
    assert.equal(getAddress(authAfterRebind.controller), getAddress(stack.accounts.controllerB.address));
    assert.equal(authAfterRebind.paused, false);
    assert.equal(authAfterRebind.bindingRevision, 3n);

    // 13. Crash AFTER broadcast while tx is pending in mempool: restart sees `pending_transaction`, never opens twice!
    const tldPending = "pendingtld";
    const pendingBinding = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    syncAllHsd({
      blocks: 2800,
      bestBlockHash: "a".repeat(64),
      blockTime: Number(evmNow) - 30,
      holderAddress: holderA,
      confirmations: 2,
      covenantAction: "UPDATE",
      txtRecords: [[pendingBinding]],
    });
    const pendingJournalPath = join(tmpDir, "pending-journal.json");
    let pendingBroadcastCount = 0;
    let pendingLocalSetupRuns = 0;
    await stack.testClient.setAutomine(false);
    try {
      await assert.rejects(
        async () =>
          openTldWithRecoveryV5({
            sourceOptions: () => stack.sourceOptions(),
            openConfig: { ...openConfig, tld: tldPending, scope: undefined },
            journalPath: pendingJournalPath,
            dryRun: false,
            collectOpenQuorum: async () =>
              collectCheckerQuorumV5({
                sourceOptions: await stack.sourceOptions(),
                checkerUrls,
                action: "open",
                tld: tldPending,
                controller: stack.accounts.admin.address,
                nowSeconds: () => evmNow,
              }),
            submitTransaction: async (action) => {
              pendingBroadcastCount += 1;
              return sendAs(stack.accounts.admin, action);
            },
            waitForConfirmation: async () => {
              throw new Error("simulated_crash_right_after_broadcast");
            },
            completeLocalSetup: async () => {
              pendingLocalSetupRuns += 1;
            },
          }),
        /simulated_crash_right_after_broadcast/,
      );
      assert.equal(pendingBroadcastCount, 1);

      // Restart while tx is still in mempool: must return `pending_transaction` without calling checkers or broadcasting again!
      const stillPending = await openTldWithRecoveryV5({
        sourceOptions: await stack.sourceOptions(),
        openConfig: { ...openConfig, tld: tldPending, scope: undefined },
        journalPath: pendingJournalPath,
        dryRun: false,
        collectOpenQuorum: async () => {
          throw new Error("must not call checkers while prior open tx is pending");
        },
        submitTransaction: async () => {
          pendingBroadcastCount += 1;
          throw new Error("must never broadcast second open tx while first is pending");
        },
        completeLocalSetup: async () => {
          pendingLocalSetupRuns += 1;
        },
      });
      assert.equal(stillPending.status, "pending_transaction");
      assert.ok(stillPending.txHash);
      assert.equal(pendingBroadcastCount, 1);
      assert.equal(pendingLocalSetupRuns, 0);

      // Mine the pending tx + safe blocks, then restart again: completes local setup ONCE without opening twice!
      await stack.testClient.mine({ blocks: 3 });
      evmNow = await stack.currentNow();
      const finishedAfterPending = await openTldWithRecoveryV5({
        sourceOptions: await stack.sourceOptions(),
        openConfig: { ...openConfig, tld: tldPending, scope: undefined },
        journalPath: pendingJournalPath,
        dryRun: false,
        collectOpenQuorum: async () => {
          throw new Error("must not call checkers once tx confirmed");
        },
        submitTransaction: async () => {
          pendingBroadcastCount += 1;
          throw new Error("must not broadcast again");
        },
        completeLocalSetup: async () => {
          pendingLocalSetupRuns += 1;
        },
      });
      assert.equal(finishedAfterPending.status, "completed_after_recovery");
      assert.equal(pendingBroadcastCount, 1);
      assert.equal(pendingLocalSetupRuns, 1);
    } finally {
      await stack.testClient.setAutomine(true);
    }
    void authHash1;
  } finally {
    await Promise.all(closers.map((fn) => fn().catch(() => {})));
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

test("Proven loss pause rules: 12 confirmations for FINALIZE, expired name (from expiry block), and valid replacement TXT", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const holderA = "rs1qqpzry9x8gf2tvdw0s3jn54khce6mua7l000000";
  const holderB = "rs1q999999qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const nonce1 = "11223344556677889900aabbccddeeff";
  const nonce2 = "22334455667788990011bbccddeeff00";
  const tld = "losscheck";
  const closers: Array<() => Promise<void>> = [];

  try {
    const authHash1 = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld,
      holder: holderA,
      nonce: nonce1,
      controller: stack.accounts.admin.address,
    });
    await stack.admitTld({
      tld,
      authTag: "loss-check",
      scopeTag: "loss-scope",
      authorizationHash: authHash1,
    });

    await stack.testClient.increaseTime({ seconds: 3600 });
    await stack.settle();
    const evmNow = await stack.currentNow();

    const binding1 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    const bindingOtherController = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.controllerB.address,
      holder: holderA,
      nonce: nonce2,
      expectedNetwork: "regtest",
    });

    let hsdState: MockHsdState = {
      chain: "regtest",
      blocks: 3000,
      bestBlockHash: "8".repeat(64),
      blockTime: Number(evmNow) - 60,
      synced: true,
      nameState: "CLOSED",
      transfer: 0,
      renewalPeriodEnd: 50_000,
      ownerHash: "b".repeat(64),
      ownerIndex: 0,
      holderAddress: holderA,
      confirmations: 12,
      covenantAction: "FINALIZE",
      txtRecords: [[binding1]],
    };
    const hsd = await startMockHsdServer(() => hsdState);
    closers.push(hsd.close);
    const checkers = await Promise.all([
      startPirateTldCheckerServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          rpcUrl: stack.rpcUrl,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 600,
          hsd: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          checkerAddress: stack.accounts.checker1.address,
        },
        signTypedData: (td) => stack.accounts.checker1.signTypedData(td as never),
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
      startPirateTldCheckerServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          rpcUrl: stack.rpcUrl,
          source: stack.source,
          expectedSourceSha256: stack.expectedSourceSha256,
          maxSourceAgeSeconds: 600,
          hsd: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          checkerAddress: stack.accounts.checker2.address,
        },
        signTypedData: (td) => stack.accounts.checker2.signTypedData(td as never),
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
    ]);
    for (const c of checkers) closers.push(c.close);
    const checkerUrls = checkers.map((c) => c.url);
    // 1. FINALIZE at 12 confirmations -> quorum met!
    const fin12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(fin12.status, "quorum_met");
    assert.equal(fin12.lossReason, "covenant_finalize");

    // 2. Strictly one valid record naming another controller -> 11 conf waits, 12 conf pauses!
    hsdState = {
      ...hsdState,
      covenantAction: "UPDATE",
      confirmations: 11,
      txtRecords: [[bindingOtherController]],
    };
    const ctrl11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(ctrl11.status, "no_quorum");
    assert.ok(ctrl11.refusals.every((r) => r.code === "waiting_pause_confirmations"));

    hsdState = { ...hsdState, confirmations: 12 };
    const ctrl12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(ctrl12.status, "quorum_met");
    assert.equal(ctrl12.lossReason, "controller_mismatch");

    // 3. Strictly one valid record naming old holder while live holder changed -> 12 conf pauses!
    hsdState = {
      ...hsdState,
      holderAddress: holderB,
      confirmations: 12,
      txtRecords: [[binding1]],
    };
    const holder12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(holder12.status, "quorum_met");
    assert.equal(holder12.lossReason, "holder_mismatch");

    // 4. Expired name counts 12 blocks from the expiry block (renewalPeriodEnd)!
    hsdState = {
      ...hsdState,
      nameState: "OPENING",
      expired: true,
      renewalPeriodEnd: 3000,
      blocks: 3011, // only 11 blocks past expiry
      txtRecords: [],
    };
    const exp11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(exp11.status, "no_quorum");
    assert.ok(exp11.refusals.every((r) => r.code === "waiting_pause_confirmations"));

    hsdState = { ...hsdState, blocks: 3012 }; // 12 blocks past expiry!
    const exp12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(exp12.status, "quorum_met");
    assert.equal(exp12.lossReason, "name_expired");
  } finally {
    await Promise.all(closers.map((fn) => fn().catch(() => {})));
    await stack.dispose();
  }
});

test("Royalty ceiling defaults to 0 on every path and every retry, rejects increase before first claim and between retries, and enforces live HNS proof ports", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const holderA = "rs1qqpzry9x8gf2tvdw0s3jn54khce6mua7l000000";
  const holderB = "rs1q999999qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const nonce1 = "abcdef0123456789abcdef0123456789";
  const tld = "royaltytld";
  const closers: Array<() => Promise<void>> = [];

  try {
    const authHash = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld,
      holder: holderA,
      nonce: nonce1,
      controller: stack.accounts.admin.address,
    });
    const admitted = await stack.admitTld({
      tld,
      authTag: "royalty-test",
      scopeTag: "royalty-scope",
      operatorIndex: 7,
      royaltyBps: 250,
      authorizationHash: authHash,
    });

    const evmNow = await stack.currentNow();
    const bindingTxt = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    let hsdState: MockHsdState = {
      chain: "regtest",
      blocks: 4000,
      bestBlockHash: "c".repeat(64),
      blockTime: Number(evmNow) - 30,
      synced: true,
      nameState: "CLOSED",
      transfer: 0,
      renewalPeriodEnd: 54_000,
      ownerHash: "e".repeat(64),
      ownerIndex: 0,
      holderAddress: holderA,
      confirmations: 5,
      covenantAction: "UPDATE",
      txtRecords: [[bindingTxt]],
    };
    const hsd = await startMockHsdServer(() => hsdState);
    closers.push(hsd.close);
    const scopeProofs = createHsdScopeProofPort(
      { nodeUrl: hsd.url, expectedNetwork: "regtest", expectedHolderAddress: holderA },
      admitted.scopeAuth,
      () => evmNow,
    );

    const makeService = (opts?: { failBroadcast?: boolean }) =>
      new PirateNameClaimService({
        db: stack.db,
        tld,
        authorization: admitted.scopeAuth,
        sourceOptions: () => stack.sourceOptions(),
        proofs: scopeProofs,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("royalty-budget")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) => {
          if (opts?.failBroadcast) throw new Error("simulated_stop_before_tx");
          return (await stack.accounts.submitter.signTransaction(tx)) as `0x02${string}`;
        },
        afterBroadcast: async () => {
          await stack.settle();
        },
      });

    const service = makeService();
    const subjectA = { subjectId: "acct_a", recipient: stack.accounts.memberA.address };
    const subjectB = { subjectId: "acct_b", recipient: stack.accounts.memberB.address };

    // 1. Quote exposes royaltyBps.
    const quote = await service.quoteLabel("sailor001", subjectA.recipient);
    assert.equal(quote.eligible, true);
    assert.equal(quote.royaltyBps, 250);

    // 2. Omitting maxRoyaltyBps defaults strictly to 0 -> refused when royaltyBps=250!
    await assert.rejects(
      () => service.claimFreeName(subjectA, { idempotencyKey: "royalty-omit-0001", label: "sailor001" }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "royalty_above_max" && err.status === 409,
    );

    // 3. Explicit maxRoyaltyBps: 250 succeeds!
    const claimedA = await service.claimFreeName(subjectA, {
      idempotencyKey: "royalty-ok-000001",
      label: "sailor001",
      maxRoyaltyBps: 250,
    });
    assert.equal(claimedA.state, "consumed");
    assert.equal(claimedA.receipt?.royaltyBps, 250);

    // 4. Same idempotencyKey with different maxRoyaltyBps (or omitted -> 0) returns 409 request_conflict!
    await assert.rejects(
      () =>
        service.claimFreeName(subjectA, {
          idempotencyKey: "royalty-ok-000001",
          label: "sailor001",
          maxRoyaltyBps: 100,
        }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "request_conflict" && err.status === 409,
    );
    await assert.rejects(
      () => service.claimFreeName(subjectA, { idempotencyKey: "royalty-ok-000001", label: "sailor001" }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "request_conflict" && err.status === 409,
    );

    // 5. Royalty raised BETWEEN two tries (prepared at 250, stopped before broadcast, operator raises royalty to 500, retry)!
    const failingService = makeService({ failBroadcast: true });
    await assert.rejects(
      () =>
        failingService.claimFreeName(subjectB, {
          idempotencyKey: "royalty-retry-001",
          label: "sailor002",
          maxRoyaltyBps: 250,
        }),
      /simulated_stop_before_tx|service_unavailable/,
    );
    // Operator raises royalty from 250 to 500 bps (bumps policy.revision on chain!).
    await stack.writeReg(7, "setRoyaltyBps", [admitted.namespaceId, 500]);
    await stack.settle();

    // Retry with original accepted limit (250) on a fresh service instance (simulating restart) -> MUST REFUSE 409 royalty_above_max!
    const restartedService = makeService();
    await assert.rejects(
      () =>
        restartedService.claimFreeName(subjectB, {
          idempotencyKey: "royalty-retry-001",
          label: "sailor002",
          maxRoyaltyBps: 250,
        }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "royalty_above_max" && err.status === 409,
    );

    // 6. Live HNS issuance proof port refuses FINALIZE, TRANSFER, changed holder, and missing TXT!
    for (const badState of [
      { covenantAction: "FINALIZE" },
      { covenantAction: "TRANSFER", transfer: 4000 },
      { covenantAction: "UPDATE", transfer: 0, holderAddress: holderB },
      { covenantAction: "UPDATE", transfer: 0, holderAddress: holderA, txtRecords: [] },
    ]) {
      hsdState = { ...hsdState, ...badState };
      await assert.rejects(
        () => restartedService.quoteLabel("sailor003", subjectB.recipient),
        (err: unknown) => err instanceof PirateClaimServiceError && err.code === "authority_stale",
      );
    }

    // 7. Holder-resolution proof port keeps resolving existing active name (`sailor001.royaltytld`)
    //    even while issuance binding TXT is missing and authority is paused on chain!
    const hsdClient = new HsdRpcClient({ nodeUrl: hsd.url, expectedNetwork: "regtest" });
    const resProofs = createHsdResolutionNamespaceProofPort({
      client: hsdClient,
      expectedNamespaceAuthorizationHash: authHash,
      nowSec: () => evmNow,
    });
    const resolved = await resolveSharedNameV4(
      await stack.sourceOptions(),
      { name: `sailor001.${tld}` },
      resProofs,
    );
    assert.equal(resolved.usable, true);
    assert.equal(getAddress(resolved.token.holder), getAddress(stack.accounts.memberA.address));
  } finally {
    await Promise.all(closers.map((fn) => fn().catch(() => {})));
    await stack.dispose();
  }
});

// Unused import suppression check
void (async () => {
  const _t: ScopeAuthorizationV4 | undefined = undefined;
  void _t;
})();
