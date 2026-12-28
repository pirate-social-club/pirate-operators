// Delivery 2 Part 1 integration tests against the approved SharedNameRegistryV5 contract (0fda099b / 617c63a) on Anvil:
//  - `names-v5=` TXT 16-byte nonce length (<= 255 bytes), BIP-173 Bech32 checksum validation & full HNS resource wire size (<= 512 bytes)
//  - Independent stateless checker HTTP servers (2-of-3 quorum), statement agreement, 1-unreachable-checker refresh continuity, submitBy freshness
//  - Real hsd 8.0.0 response shape: gettxout omits covenant; GET /coin/:hash/:index supplies covenant+height+address
//  - Confirmation rules: Open (1), Refresh (1, also while issuanceEnabled=false), Rebind (12),
//    Pause (12 for confirmed TRANSFER/FINALIZE/REVOKED/valid replacement naming another holder or controller;
//    144 with owner warning for missing/duplicate/malformed/new-nonce/other-target with same holder+controller)
//  - Out-of-sync, timeout, moving tip, null UTXO, 404 /coin, mismatched /coin, incomplete RPC, bare absence (info:null) never sign and never pause
//  - Durable 1-tx opening restart recovery (mandatory journal, oversized refusal, safe/latest finality, settings comparison, idempotent local setup)
//  - Royalty ceiling defaulting to 0 on every path and retry (including raise before first claim, concurrent limit race, within-limit & over-limit replacements)
//  - Real tip-bracketed HNS issuance & resolution proof ports with live `finish()` rechecks and on-chain pause readback
//  - Operator-only `gift` planner & mainnet pause warning wording (never promises automatic mainnet pause)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createWalletClient,
  defineChain,
  encodeFunctionData,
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
  encodeHnsBech32Address,
  estimateHnsResourceWireBytes,
  formatHnsBindingRecordV5,
  HNS_MAX_RESOURCE_BYTES,
  HNS_MAX_TXT_STRING_BYTES,
  parseHnsBindingRecordsV5,
} from "../packages/community-names/hns-binding.ts";
import {
  HNS_COVENANT_TYPE_BY_ACTION,
  HsdRpcClient,
  type KnownHnsCovenant,
} from "../packages/community-names/hns-regtest-dns.ts";
import {
  executePlannedRegistryActions,
  NOT_FOR_SALE,
  openTldWithRecoveryV5,
  planOperatorGiftV5,
  planTldOpenV5,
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

const ADMISSION_CLI_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../harness/hns-tld-admission-cli.ts");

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
  infoNull?: boolean;
  expired?: boolean;
  transfer: number;
  omitTransfer?: boolean;
  revoked?: number;
  renewalPeriodEnd: number;
  ownerHash: string;
  ownerIndex: number;
  holderAddress: string;
  confirmations: number;
  covenantAction: string;
  utxoNull?: boolean;
  coinNull?: boolean;
  coinAddress?: string;
  coinHeight?: number;
  coinHeightOverride?: number;
  coinHash?: string;
  coinIndex?: number;
  omitBestBlock?: boolean;
  omitCoinHash?: boolean;
  omitCoinIndex?: boolean;
  overrideCovenantType?: number;
  omitCoinCovenant?: boolean;
  malformedResourceRecord?: boolean;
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
    const st = getState();
    if (st.rpcError) {
      res.writeHead(503).end("hsd down");
      return;
    }

    // Real hsd 8.0.0 REST `GET /coin/:hash/:index` (hsd/lib/node/http.js:241-257):
    // exposes covenant (with exact hsd type number per action), height, address, hash, index; 404 if missing.
    if (req.method === "GET") {
      const m = /^\/coin\/([0-9a-f]{64})\/(\d+)$/.exec(req.url ?? "");
      if (!m || st.utxoNull || st.coinNull || m[1] !== st.ownerHash || Number(m[2]) !== st.ownerIndex) {
        res.writeHead(404).end();
        return;
      }
      const height = st.coinHeightOverride ?? st.coinHeight ?? st.blocks - st.confirmations + 1;
      const covType =
        st.overrideCovenantType ??
        HNS_COVENANT_TYPE_BY_ACTION[st.covenantAction as KnownHnsCovenant] ??
        99;
      const coinPayload: Record<string, unknown> = {
        version: 0,
        height,
        value: 1,
        address: st.coinAddress ?? st.holderAddress,
        covenant: st.omitCoinCovenant ? null : { type: covType, action: st.covenantAction, items: [] },
        coinbase: false,
      };
      if (!st.omitCoinHash) coinPayload.hash = st.coinHash ?? st.ownerHash;
      if (!st.omitCoinIndex) coinPayload.index = st.coinIndex ?? st.ownerIndex;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(coinPayload));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params: unknown[] };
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
      if (st.infoNull) {
        ok({ info: null });
        return;
      }
      const infoObj: Record<string, unknown> = {
        state: st.nameState,
        expired: st.expired ?? false,
        revoked: st.revoked ?? 0,
        owner: { hash: st.ownerHash, index: st.ownerIndex },
        stats: { renewalPeriodEnd: st.renewalPeriodEnd },
      };
      if (!st.omitTransfer) {
        infoObj.transfer = st.transfer;
      }
      ok({ info: infoObj });
      return;
    }
    if (body.method === "getnameresource") {
      const records: unknown[] = [
        { type: "GLUE4", ns: "ns1.testtld.", address: "198.51.100.10" },
        ...st.txtRecords.map((txt) => ({ type: "TXT", txt })),
      ];
      if (st.malformedResourceRecord) {
        records.push({ type: "TXT", txt: "not-an-array" });
      }
      ok({ records });
      return;
    }
    if (body.method === "gettxout") {
      if (st.utxoNull) {
        ok(null);
        return;
      }
      // Real hsd 8.0.0 gettxout (hsd/lib/node/rpc.js:947-960) omits `covenant` completely!
      const txoutPayload: Record<string, unknown> = {
        confirmations: st.coinHeight !== undefined ? st.blocks - st.coinHeight + 1 : st.confirmations,
        value: 1,
        address: { version: 0, hash: "11".repeat(20), string: st.holderAddress },
        version: 0,
        coinbase: false,
      };
      if (!st.omitBestBlock) txoutPayload.bestblock = st.bestBlockHash;
      ok(txoutPayload);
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

function flipLastBech32Char(addr: string): string {
  const last = addr[addr.length - 1]!;
  return addr.slice(0, -1) + (last === "q" ? "p" : "q");
}

test("names-v5 TXT binding validates BIP-173 Bech32 checksum, fits <= 255 bytes with worst-case holder and <= 512 bytes for full HNS resource", () => {
  // Valid 32-byte witness v0 multisig bech32 address (62 chars) on mainnet chain 4326.
  const multisigHolder = encodeHnsBech32Address("hs", 0, new Uint8Array(32).fill(0xab));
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

  // Even an extreme valid 40-byte witness v1 program (74-char bech32) fits inside 255 bytes with a 16-byte nonce.
  const maxBech32Holder = encodeHnsBech32Address("hs", 1, new Uint8Array(40).fill(0xcd));
  assert.equal(maxBech32Holder.length, 74);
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

  // Corrupted Bech32 checksum (single-character typo) MUST be rejected by formatter AND classified as malformed by parser!
  const typoHolder = flipLastBech32Char(multisigHolder);
  assert.throws(
    () =>
      formatHnsBindingRecordV5({
        chainId: 4326,
        registry,
        controller,
        holder: typoHolder,
        nonce,
        expectedNetwork: "main",
      }),
    /checksum/i,
  );
  const txtWithTypo = txt.replace(multisigHolder, typoHolder);
  assert.equal(
    parseHnsBindingRecordsV5([[txtWithTypo]], "main", { chainId: 4326, registry }).status,
    "malformed",
    "mistyped holder with bad Bech32 checksum must count as malformed, never a valid replacement",
  );
  assert.throws(() => encodeHnsBech32Address("hs", 0, new Uint8Array(21).fill(0x11)), /invalid witness program length/);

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
  const holderA = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x51));
  const holderB = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x52));
  const nonce1 = "11223344556677889900aabbccddeeff";
  const nonce2 = "ffeeddccbbaa00998877665544332211";
  const tld = "openfive";
  const nsId = sharedNamespaceIdFor(tld);
  const closers: Array<() => Promise<void>> = [];
  let checkerSignerCalls = 0;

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
        signTypedData: (td) => {
          checkerSignerCalls += 1;
          return stack.accounts.checker1.signTypedData(td as never);
        },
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
        signTypedData: (td) => {
          checkerSignerCalls += 1;
          return stack.accounts.checker2.signTypedData(td as never);
        },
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
        signTypedData: (td) => {
          checkerSignerCalls += 1;
          return stack.accounts.checker3.signTypedData(td as never);
        },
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

    // 7a. Mandatory journal on execute + oversized reserved list refusal before sending!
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
      () =>
        openTldWithRecoveryV5({
          sourceOptions: () => stack.sourceOptions(),
          openConfig,
          dryRun: false,
          collectOpenQuorum: async () => {
            throw new Error("must reject missing journalPath before calling checkers");
          },
          submitTransaction: async () => {
            throw new Error("must reject missing journalPath before submitting");
          },
        }),
      /opening_journal_required/,
    );

    const oversizedOpen = await openTldWithRecoveryV5({
      sourceOptions: () => stack.sourceOptions(),
      openConfig: {
        ...openConfig,
        reservedLabels: ["club"],
        reservations: [
          { label: "founder1", claimant: stack.accounts.memberA.address },
          { label: "founder2", claimant: stack.accounts.memberB.address },
        ],
        rulesPerBatch: 2,
      },
      journalPath: join(tmpDir, "oversized-journal.json"),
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
      submitTransaction: async () => {
        throw new Error("oversized opening must refuse before sending");
      },
    });
    assert.equal(oversizedOpen.status, "blocked");
    assert.ok(
      oversizedOpen.reasons.some(
        (r) =>
          r.includes("too_many_reserved_names") &&
          r.includes("2") &&
          r.includes("salesEnabled=false") &&
          r.includes("no community scope"),
      ),
      `oversized refusal must count reservations and explain deferring scope & sales: ${oversizedOpen.reasons.join("; ")}`,
    );

    // 7b. Review-11 point 2: opening with `issuanceEnabled: false` MUST refuse before sending if scope or sales is on!
    const pausedInitQuorum = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(pausedInitQuorum.status, "quorum_met");
    const issuanceOffWithScope = await planTldOpenV5(await stack.sourceOptions(), {
      ...openConfig,
      issuanceEnabled: false,
      attestation: pausedInitQuorum.attestation,
      checkerSignatures: pausedInitQuorum.signatures,
    });
    assert.equal(issuanceOffWithScope.status, "blocked");
    assert.equal(issuanceOffWithScope.actions.length, 0);
    assert.ok(issuanceOffWithScope.reasons.some((r) => r.includes("issuance_off_forbids_scope_or_sales")));

    const issuanceOffWithSales = await planTldOpenV5(await stack.sourceOptions(), {
      ...openConfig,
      scope: undefined,
      issuanceEnabled: false,
      salesEnabled: true,
      attestation: pausedInitQuorum.attestation,
      checkerSignatures: pausedInitQuorum.signatures,
    });
    assert.equal(issuanceOffWithSales.status, "blocked");
    assert.equal(issuanceOffWithSales.actions.length, 0);
    assert.ok(issuanceOffWithSales.reasons.some((r) => r.includes("issuance_off_forbids_scope_or_sales")));

    // Valid issuance-off opening (no scope, salesEnabled=false) plans cleanly in 1 tx — and we execute it on real V5 below!
    const issuanceOffPlan = await planTldOpenV5(await stack.sourceOptions(), {
      ...openConfig,
      scope: undefined,
      issuanceEnabled: false,
      salesEnabled: false,
      attestation: pausedInitQuorum.attestation,
      checkerSignatures: pausedInitQuorum.signatures,
    });
    assert.equal(issuanceOffPlan.status, "ready");
    assert.equal(issuanceOffPlan.actions.length, 1);
    assert.match(issuanceOffPlan.actions[0]!.reason, /issuance=off/);

    // 7b2. Execute a REAL issuance-off opening on Anvil (`stagedoff`), add another reserved name while off,
    //      then enable issuance and verify every field directly from V5!
    const stagedTld = "stagedoff";
    const stagedNsId = sharedNamespaceIdFor(stagedTld);
    const stagedJournal = join(tmpDir, "stagedoff-journal.json");
    const stagedOpen = await openTldWithRecoveryV5({
      sourceOptions: () => stack.sourceOptions(),
      openConfig: {
        ...openConfig,
        tld: stagedTld,
        scope: undefined,
        issuanceEnabled: false,
        salesEnabled: false,
        reservedLabels: ["club"],
      },
      journalPath: stagedJournal,
      dryRun: false,
      collectOpenQuorum: async () =>
        collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "open",
          tld: stagedTld,
          controller: stack.accounts.admin.address,
          nowSeconds: () => evmNow,
        }),
      submitTransaction: async (action) => sendAs(stack.accounts.admin, action),
      waitForConfirmation: async (hash) => {
        await waitTx(hash);
        await stack.settle();
        evmNow = await stack.currentNow();
      },
    });
    assert.equal(stagedOpen.status, "opened");
    const stagedAuthBefore = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [stagedNsId],
    })) as { issuanceEnabled: boolean; paused: boolean; revision: bigint; authorizationHash: Hex };
    const stagedSaleBefore = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "saleConfig",
      args: [stagedNsId],
    })) as { salesEnabled: boolean };
    const stagedClubPrice = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [stagedNsId, "club"],
    })) as readonly [boolean, bigint, bigint];
    assert.equal(stagedAuthBefore.issuanceEnabled, false);
    assert.equal(stagedAuthBefore.revision, 1n);
    assert.equal(stagedSaleBefore.salesEnabled, false);
    assert.equal(stagedClubPrice[0], true);
    assert.equal(stagedClubPrice[1], NOT_FOR_SALE);
    // Add extra reserved name while issuance is off, then enable issuance!
    await stack.writeReg(7, "setPremiumPrices", [
      stagedNsId,
      [{ label: "extrareserved", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 100_000n }],
    ]);
    await stack.writeReg(0, "setNamespaceIssuance", [stagedNsId, true]);
    await stack.settle();
    evmNow = await stack.currentNow();
    const stagedAuthAfter = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [stagedNsId],
    })) as { issuanceEnabled: boolean; revision: bigint; authorizationHash: Hex };
    const stagedExtraPrice = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [stagedNsId, "extrareserved"],
    })) as readonly [boolean, bigint, bigint];
    assert.equal(stagedAuthAfter.issuanceEnabled, true);
    assert.equal(stagedAuthAfter.revision, 2n);
    assert.equal(stagedExtraPrice[0], true);
    assert.equal(stagedExtraPrice[1], NOT_FOR_SALE);

    // Review-12 point 4b: Finish the staged issuance-off opening to the end: authorize the community scope
    // with the new authority revision (2), then enable sales, and read BOTH back from the contract!
    const stagedScopeAuth = {
      namespaceId: stagedNsId,
      communityId: openConfig.scope.communityId,
      installationId: openConfig.scope.installationId,
      controller: stack.accounts.admin.address,
      namespaceAuthorizationHash: stagedAuthAfter.authorizationHash,
      namespaceAuthorizationRevision: stagedAuthAfter.revision,
      evidenceHash: openConfig.scope.evidenceHash,
    };
    const expectedStagedScopeAuthHash = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "scopeAuthorizationHash",
      args: [stagedScopeAuth],
    })) as Hex;
    await stack.writeReg(0, "authorizeScope", [
      stagedScopeAuth,
      openConfig.scope.submitter,
      openConfig.scope.grantSigner,
      openConfig.scope.totalClaimLimit,
      0n,
    ]);
    await stack.writeReg(7, "setSalesEnabled", [stagedNsId, true]);
    await stack.settle();
    evmNow = await stack.currentNow();
    const stagedScopeAfter = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "scope",
      args: [stagedNsId, openConfig.scope.communityId],
    })) as {
      submitter: Address;
      grantSigner: Address;
      totalClaimLimit: bigint;
      enabled: boolean;
      authorizationHash: Hex;
      namespaceAuthorizationHash: Hex;
      namespaceAuthorizationRevision: bigint;
    };
    const stagedSaleAfter = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "saleConfig",
      args: [stagedNsId],
    })) as { salesEnabled: boolean };
    assert.equal(stagedScopeAfter.enabled, true);
    assert.equal(getAddress(stagedScopeAfter.submitter), getAddress(openConfig.scope.submitter));
    assert.equal(getAddress(stagedScopeAfter.grantSigner), getAddress(openConfig.scope.grantSigner));
    assert.equal(stagedScopeAfter.totalClaimLimit, openConfig.scope.totalClaimLimit);
    assert.equal(stagedScopeAfter.namespaceAuthorizationHash, stagedAuthAfter.authorizationHash);
    assert.equal(stagedScopeAfter.namespaceAuthorizationRevision, stagedAuthAfter.revision);
    assert.equal(stagedScopeAfter.authorizationHash, expectedStagedScopeAuthHash);
    assert.equal(stagedSaleAfter.salesEnabled, true);

    // 7b3. Review-11 point 1: Unsent retry with changed nonce MUST refuse with conflict (never adopt new binding or send)!
    const unsentTld = "unsentnonce";
    const unsentJournalPath = join(tmpDir, "unsent-nonce-journal.json");
    const unsentAuthHash1 = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld: unsentTld,
      holder: holderA,
      nonce: nonce1,
      controller: stack.accounts.admin.address,
    });
    const bindingUnsentNonce2 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce2,
      expectedNetwork: "regtest",
    });
    syncAllHsd({ txtRecords: [[bindingUnsentNonce2]] });
    const changedNonceRetry = await openTldWithRecoveryV5({
      sourceOptions: () => stack.sourceOptions(),
      openConfig: { ...openConfig, tld: unsentTld, scope: undefined },
      expectedAuthorizationHash: unsentAuthHash1,
      expectedHolderAddress: holderA,
      journalPath: unsentJournalPath,
      dryRun: false,
      collectOpenQuorum: async () =>
        collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "open",
          tld: unsentTld,
          controller: stack.accounts.admin.address,
          nowSeconds: () => evmNow,
        }),
      submitTransaction: async () => {
        throw new Error("must NEVER send when fresh quorum changed nonce vs intended binding");
      },
    });
    assert.equal(changedNonceRetry.status, "conflict");
    assert.equal(existsSync(unsentJournalPath), false, "conflict must NEVER be written to journal");

    // 7b4. Review-12 point 4a: Restart after `intent_saved` WITHOUT any caller-supplied expected hash or holder,
    //      after the HNS TXT nonce changed -> leaves journal untouched on disk and sends NOTHING!
    const intentRestartTld = "intentrestart";
    const intentJournalPath = join(tmpDir, "intent-restart-journal.json");
    const intentAuthHash1 = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld: intentRestartTld,
      holder: holderA,
      nonce: nonce1,
      controller: stack.accounts.admin.address,
    });
    const bindingIntentNonce1 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    const bindingIntentNonce2 = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce2,
      expectedNetwork: "regtest",
    });
    syncAllHsd({ txtRecords: [[bindingIntentNonce1]] });
    await assert.rejects(
      () =>
        openTldWithRecoveryV5({
          sourceOptions: () => stack.sourceOptions(),
          openConfig: { ...openConfig, tld: intentRestartTld, scope: undefined },
          journalPath: intentJournalPath,
          dryRun: false,
          collectOpenQuorum: async () =>
            collectCheckerQuorumV5({
              sourceOptions: await stack.sourceOptions(),
              checkerUrls,
              action: "open",
              tld: intentRestartTld,
              controller: stack.accounts.admin.address,
              nowSeconds: () => evmNow,
            }),
          submitTransaction: async () => {
            throw new Error("simulated_crash_after_intent_saved");
          },
        }),
      /simulated_crash_after_intent_saved/,
    );
    const intentJournalBeforeBytes = readFileSync(intentJournalPath, "utf8");
    const intentJournalBefore = JSON.parse(intentJournalBeforeBytes) as {
      status: string;
      authorizationHash: Hex;
      expectedHolderAddress?: string;
      txHash?: Hex;
    };
    assert.equal(intentJournalBefore.status, "intent_saved");
    assert.equal(intentJournalBefore.authorizationHash, intentAuthHash1);
    assert.equal(intentJournalBefore.expectedHolderAddress, holderA);
    assert.equal(intentJournalBefore.txHash, undefined);

    syncAllHsd({ txtRecords: [[bindingIntentNonce2]] });
    let restartIntentSends = 0;
    const restartAfterIntentChangedNonce = await openTldWithRecoveryV5({
      sourceOptions: () => stack.sourceOptions(),
      openConfig: { ...openConfig, tld: intentRestartTld, scope: undefined },
      journalPath: intentJournalPath,
      dryRun: false,
      collectOpenQuorum: async () =>
        collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "open",
          tld: intentRestartTld,
          controller: stack.accounts.admin.address,
          nowSeconds: () => evmNow,
        }),
      submitTransaction: async () => {
        restartIntentSends += 1;
        throw new Error("must NEVER send when HNS nonce changed after intent_saved");
      },
    });
    assert.equal(restartAfterIntentChangedNonce.status, "conflict");
    assert.equal(restartIntentSends, 0);
    assert.equal(
      readFileSync(intentJournalPath, "utf8"),
      intentJournalBeforeBytes,
      "journal file must remain byte-for-byte untouched on conflict after intent_saved",
    );

    // 7b5. Review-12 point 1: Open requires a consistent holder across the quorum answers; missing holder or
    //      disagreeing holders among the answers that form the quorum sends NOTHING!
    syncAllHsd({ txtRecords: [[binding1]] });
    const stripHolderFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const body = (await res.json()) as Record<string, unknown>;
      delete body.holderAddress;
      return new Response(JSON.stringify(body), { status: res.status, headers: { "content-type": "application/json" } });
    };
    const missingHolderQuorum = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
      fetchImpl: stripHolderFetch,
    });
    assert.equal(missingHolderQuorum.status, "no_quorum");
    assert.ok(missingHolderQuorum.refusals.every((r) => r.code === "missing_holder"));

    // Two checkers sign the exact same open digest, but report different holderAddresses -> no quorum!
    const holderAlt = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x52));
    const twoCheckerUrls = checkerUrls.slice(0, 2);
    const disagreeingHolderFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const body = (await res.json()) as Record<string, unknown>;
      if (String(input).startsWith(twoCheckerUrls[1]!)) {
        body.holderAddress = holderAlt;
      }
      return new Response(JSON.stringify(body), { status: res.status, headers: { "content-type": "application/json" } });
    };
    const disagreeHolderQuorum = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls: twoCheckerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
      fetchImpl: disagreeingHolderFetch,
    });
    assert.equal(disagreeHolderQuorum.status, "no_quorum");
    assert.ok(disagreeHolderQuorum.refusals.some((r) => r.code === "holder_disagreement"));

    // Even if a custom quorum callback returns `quorum_met` without `holderAddress`, openTldWithRecoveryV5 refuses!
    const validOpenQuorum = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "open",
      tld,
      controller: stack.accounts.admin.address,
      nowSeconds: () => evmNow,
    });
    assert.equal(validOpenQuorum.status, "quorum_met");
    const missingHolderJournal = join(tmpDir, "missing-holder-fresh-journal.json");
    const blockedNoQuorumHolder = await openTldWithRecoveryV5({
      sourceOptions: () => stack.sourceOptions(),
      openConfig,
      journalPath: missingHolderJournal,
      dryRun: false,
      collectOpenQuorum: async () => {
        const withoutHolder = { ...validOpenQuorum };
        delete (withoutHolder as { holderAddress?: string }).holderAddress;
        return withoutHolder;
      },
      submitTransaction: async () => {
        throw new Error("must NEVER send when open quorum omits holderAddress");
      },
    });
    assert.equal(blockedNoQuorumHolder.status, "blocked");
    assert.ok(blockedNoQuorumHolder.reasons.some((r) => r.includes("missing_checker_holder")));
    assert.equal(existsSync(missingHolderJournal), false, "missing checker holder must not write journal");

    // 7c. Durable 1-tx opening with crash AFTER confirmation BEFORE local setup:
    //     First call simulates crash inside completeLocalSetup; restart completes local setup ONCE without opening twice!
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

    // Review-11 points 1 & 3 + Review-12 point 1:
    //  a) Recovering without a journal AND without `expectedHolderAddress` reports the missing holder + settings diffs
    //     and leaves the last step open (`confirmed_on_chain`, NEVER `local_setup_complete`) so retrying with the holder
    //     can finish local setup!
    let diffLocalSetupRuns = 0;
    let capturedRecoveredHolder = "";
    const diffRecoveryJournal = join(tmpDir, "settings-diff-journal.json");
    const diffOpenConfig = {
      ...openConfig,
      annualRenewalPrice: 999_999n,
      reservedLabels: ["club", "missinglabel"],
      scope: {
        ...openConfig.scope,
        installationId: keccak256(stringToHex("different-installation")),
        evidenceHash: keccak256(stringToHex("different-evidence")),
      },
    };
    const recoveredWithoutHolder = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig: diffOpenConfig,
      expectedAuthorizationHash: authHash1,
      journalPath: diffRecoveryJournal,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers when matching binding is already on safe block");
      },
      submitTransaction: async () => {
        throw new Error("must not mutate chain on settings difference");
      },
      completeLocalSetup: async () => {
        diffLocalSetupRuns += 1;
      },
    });
    assert.equal(recoveredWithoutHolder.status, "blocked");
    assert.ok(recoveredWithoutHolder.reasons.some((r) => r.includes("missing_holder_address")));
    assert.equal(diffLocalSetupRuns, 0, "must leave completeLocalSetup open when holder is missing");
    assert.equal(
      JSON.parse(readFileSync(diffRecoveryJournal, "utf8")).status,
      "confirmed_on_chain",
      "must NOT write local_setup_complete when holder is missing",
    );
    assert.ok(recoveredWithoutHolder.settingsDifferences && recoveredWithoutHolder.settingsDifferences.length >= 3);

    // Supplying `expectedHolderAddress` on the next run completes local setup ONCE, reports settings diffs, and
    // records `local_setup_complete`!
    const recoveredWithDiffs = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig: diffOpenConfig,
      expectedAuthorizationHash: authHash1,
      expectedHolderAddress: holderA,
      journalPath: diffRecoveryJournal,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers when matching binding is already on safe block");
      },
      submitTransaction: async () => {
        throw new Error("must not mutate chain on settings difference");
      },
      completeLocalSetup: async (info) => {
        diffLocalSetupRuns += 1;
        capturedRecoveredHolder = info.holderAddress;
      },
    });
    assert.equal(recoveredWithDiffs.status, "completed_after_recovery");
    assert.equal(diffLocalSetupRuns, 1);
    assert.equal(capturedRecoveredHolder, holderA);
    assert.equal(JSON.parse(readFileSync(diffRecoveryJournal, "utf8")).status, "local_setup_complete");
    assert.equal(JSON.parse(readFileSync(diffRecoveryJournal, "utf8")).expectedHolderAddress, holderA);
    assert.ok(recoveredWithDiffs.settingsDifferences && recoveredWithDiffs.settingsDifferences.length >= 3);
    assert.ok(recoveredWithDiffs.settingsDifferences.some((d) => d.includes("reserved_rule_mismatch(missinglabel)")));
    assert.ok(recoveredWithDiffs.settingsDifferences.some((d) => d.includes("lengthPrice_tier_")));
    assert.ok(
      recoveredWithDiffs.settingsDifferences.some((d) => d.includes("scope_authorization_hash_mismatch")),
      `must detect installationId/evidenceHash scope diff: ${recoveredWithDiffs.settingsDifferences.join("; ")}`,
    );

    //  b) Recovery without recorded expectedAuthorizationHash refuses AND NEVER stores the observed chain hash
    //     in the journal: repeating the EXACT same call MUST still report `conflict` (never adopt foreign value)!
    const noBindingJournal = join(tmpDir, "no-binding-journal.json");
    let noBindingLocalRuns = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const unknownBindingConflict = await openTldWithRecoveryV5({
        sourceOptions: await stack.sourceOptions(),
        openConfig,
        journalPath: noBindingJournal,
        dryRun: false,
        collectOpenQuorum: async () => {
          throw new Error("must not query checkers on unknown binding conflict");
        },
        submitTransaction: async () => {
          throw new Error("must not broadcast on unknown binding conflict");
        },
        completeLocalSetup: async () => {
          noBindingLocalRuns += 1;
        },
      });
      assert.equal(unknownBindingConflict.status, "conflict", `attempt ${attempt + 1} must still be conflict`);
      assert.equal(existsSync(noBindingJournal), false, "conflict must NEVER write observed hash into journal");
      assert.equal(noBindingLocalRuns, 0);
    }

    //  c) Conflict check: different controller stops with `conflict` and never writes journal.
    const conflictControllerJournal = join(tmpDir, "conflict-controller-journal.json");
    const conflictRes = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig: { ...openConfig, controller: stack.accounts.controllerB.address },
      journalPath: conflictControllerJournal,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers on conflict");
      },
      submitTransaction: async () => {
        throw new Error("must not rebind on conflict");
      },
    });
    assert.equal(conflictRes.status, "conflict");
    assert.equal(existsSync(conflictControllerJournal), false);

    // 8. Refresh while `issuanceEnabled == false` AND WITH ONE OF THREE CHECKERS UNREACHABLE (Review-10 point 2)!
    //    Controller switches issuance off (bumps `revision` to 2 while `bindingRevision` stays 1).
    await stack.writeReg(0, "setNamespaceIssuance", [nsId, false]);
    await stack.settle();

    // Review-11 point 1: A finished opening (`local_setup_complete` in `journalPath`) STAYS finished even after
    // the owner changed settings on chain (`issuanceEnabled = false`) — never turned into `conflict` or overwritten!
    const stillFinishedAfterOwnerChange = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig,
      journalPath,
      dryRun: false,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers when already local_setup_complete");
      },
      submitTransaction: async () => {
        throw new Error("must not submit when already local_setup_complete");
      },
      completeLocalSetup: async () => {
        localSetupRuns += 1;
      },
    });
    assert.equal(stillFinishedAfterOwnerChange.status, "already_complete");
    assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).status, "local_setup_complete");
    assert.equal(localSetupRuns, 1);

    // Also verify scope_namespace_revision_mismatch is detected when issuance was toggled off (revision bumped to 2)!
    const revDiffCheck = await openTldWithRecoveryV5({
      sourceOptions: await stack.sourceOptions(),
      openConfig,
      expectedAuthorizationHash: authHash1,
      dryRun: true,
      collectOpenQuorum: async () => {
        throw new Error("must not query checkers");
      },
      submitTransaction: async () => {
        throw new Error("must not submit");
      },
    });
    assert.equal(revDiffCheck.status, "dry_run");
    assert.ok(
      revDiffCheck.settingsDifferences?.some((d) => d.includes("scope_namespace_revision_mismatch")),
      `must report stale scope namespace revision after issuance toggle: ${revDiffCheck.settingsDifferences?.join("; ")}`,
    );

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

    // Simulate checker 3 unreachable (connection refused on unused port): 2-of-3 refresh MUST STILL SUCCEED!
    const deadCheckerConfig = {
      ...runnerConfig,
      checkerUrls: [checkerUrls[0]!, checkerUrls[1]!, "http://127.0.0.1:1"],
    };
    const refreshOneDownDry = await runTldRefreshCycle({
      config: deadCheckerConfig,
      execute: false,
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(
      refreshOneDownDry[0]?.status,
      "refresh_ready",
      "one unreachable checker out of 3 must NEVER block a healthy 2-of-3 refresh",
    );

    const refreshOffCycle = await runTldRefreshCycle({
      config: deadCheckerConfig,
      execute: true,
      submitAction: async (action) => {
        const hash = await sendAs(stack.accounts.refresher, action);
        await waitTx(hash);
        return hash;
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(refreshOffCycle[0]?.status, "refreshed_executed", "must refresh with 2-of-3 even while issuanceEnabled is false and 1 checker is down");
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
    assert.match(
      warnCycle[0]?.ownerWarning?.message ?? "",
      /never sent automatically/i,
      "owner warning must clarify mainnet never pauses automatically",
    );

    // 10. Out-of-sync, moving tip, null UTXO, 404 /coin, mismatched /coin, omitted bestblock/hash/index,
    //     mismatched covenant type, contradictory transfer height vs covenant, unknown covenant,
    //     incomplete RPC (missing transfer / malformed resource), and bare absence (info: null)
    //     NEVER sign anything (checkerSignerCalls stays unchanged!) and NEVER pause!
    const cleanFaultBase: Partial<MockHsdState> = {
      synced: true,
      initialBlockDownload: false,
      moveTipMidSnapshot: false,
      utxoNull: false,
      coinNull: false,
      coinAddress: undefined,
      coinHeight: undefined,
      coinHeightOverride: undefined,
      omitBestBlock: false,
      omitCoinHash: false,
      omitCoinIndex: false,
      overrideCovenantType: undefined,
      omitTransfer: false,
      malformedResourceRecord: false,
      infoNull: false,
      covenantAction: "UPDATE",
      transfer: 0,
      confirmations: 200,
    };
    const faultCases: Array<Partial<MockHsdState>> = [
      { synced: false, initialBlockDownload: true },
      { moveTipMidSnapshot: true },
      { utxoNull: true },
      { coinNull: true },
      { coinAddress: holderB },
      { coinHeightOverride: 1 },
      { omitBestBlock: true },
      { omitCoinHash: true },
      { omitCoinIndex: true },
      { overrideCovenantType: 9 }, // UPDATE action paired with TRANSFER numeric type (9)
      { covenantAction: "TRANSFER", transfer: 0 }, // TRANSFER covenant with transferHeight=0
      { covenantAction: "TRANSFER", transfer: 2630, coinHeight: 2600 }, // TRANSFER height !== coin height
      { covenantAction: "UPDATE", transfer: 2630 }, // non-TRANSFER covenant with transferHeight > 0
      { covenantAction: "UNKNOWN_COV" },
      { omitTransfer: true },
      { malformedResourceRecord: true },
      { infoNull: true },
    ];
    for (const fault of faultCases) {
      syncAllHsd({ ...cleanFaultBase, ...fault });
      const callsBefore = checkerSignerCalls;
      const faultCycle = await runTldRefreshCycle({
        config: runnerConfig,
        execute: true,
        submitAction: async () => {
          throw new Error("node fault or incomplete RPC must NEVER trigger pause");
        },
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      });
      assert.equal(faultCycle[0]?.status, "waiting");
      assert.equal(checkerSignerCalls, callsBefore, `checker must NOT invoke signer on fault: ${JSON.stringify(fault)}`);
    }

    // 11. Proven TRANSFER (Review-11 point 4): fix coinHeight = transfer = 2630 and ADVANCE TIP `blocks`
    //     from 2640 (11 confirmations -> waits, 0 signatures) to 2641 (12 confirmations -> signs Pause)!
    syncAllHsd({
      ...cleanFaultBase,
      covenantAction: "TRANSFER",
      transfer: 2630,
      coinHeight: 2630,
      blocks: 2640, // 2640 - 2630 + 1 = 11 confirmations
      confirmations: 11,
      txtRecords: [[binding1]],
    });
    const callsBeforeXfer11 = checkerSignerCalls;
    const xfer11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(xfer11.status, "no_quorum");
    assert.ok(xfer11.refusals.every((r) => r.code === "waiting_pause_confirmations"));
    assert.equal(checkerSignerCalls, callsBeforeXfer11);

    syncAllHsd({ blocks: 2641, confirmations: 12 }); // Advance tip by 1 block -> 12 confirmations!
    const xfer12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(xfer12.status, "quorum_met");
    assert.equal(xfer12.lossReason, "covenant_transfer");

    // Also test missing TXT at 144 confirmations pauses on Anvil and verify `authority(nsId).paused === true` on chain!
    syncAllHsd({
      ...cleanFaultBase,
      blocks: 2784,
      coinHeight: 2641,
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
    const authAfterPause = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [nsId],
    })) as { paused: boolean; bindingRevision: bigint };
    assert.equal(authAfterPause.paused, true, "authority.paused must read true on chain after pauseNamespace");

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
      coinHeight: 2690, // 2700 - 2690 + 1 = 11 confirmations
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

    syncAllHsd({ blocks: 2701, confirmations: 12 }); // Advance tip by 1 block -> 12 confirmations!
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
      coinHeight: 2799,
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

      // Mine 1 block ONLY so `latest` sees the opening while `safe` has NOT finalized it yet:
      // recovery MUST return `waiting_finality` and NOT run completeLocalSetup!
      await stack.testClient.mine({ blocks: 1 });
      evmNow = await stack.currentNow();
      const waitingSafe = await openTldWithRecoveryV5({
        sourceOptions: await stack.sourceOptions(),
        openConfig: { ...openConfig, tld: tldPending, scope: undefined },
        journalPath: pendingJournalPath,
        dryRun: false,
        collectOpenQuorum: async () => {
          throw new Error("must not call checkers while waiting for safe finality");
        },
        submitTransaction: async () => {
          pendingBroadcastCount += 1;
          throw new Error("must not broadcast again while waiting for safe finality");
        },
        completeLocalSetup: async () => {
          pendingLocalSetupRuns += 1;
        },
      });
      assert.equal(waitingSafe.status, "waiting_finality");
      assert.equal(pendingBroadcastCount, 1);
      assert.equal(pendingLocalSetupRuns, 0);

      // Review-11 point 1: While `latest` has `pendingtld` and `safe` does NOT yet, a separate caller WITHOUT
      // an intended authorizationHash MUST get `conflict` (never adopt `latest`'s hash into its journal!),
      // and repeating the exact same call MUST still get `conflict`!
      const latestOnlyForeignJournal = join(tmpDir, "latest-only-foreign-journal.json");
      for (let attempt = 0; attempt < 2; attempt++) {
        const latestForeignConflict = await openTldWithRecoveryV5({
          sourceOptions: await stack.sourceOptions(),
          openConfig: { ...openConfig, tld: tldPending, scope: undefined },
          journalPath: latestOnlyForeignJournal,
          dryRun: false,
          collectOpenQuorum: async () => {
            throw new Error("must not call checkers on latest-only foreign conflict");
          },
          submitTransaction: async () => {
            throw new Error("must not submit on latest-only foreign conflict");
          },
        });
        assert.equal(latestForeignConflict.status, "conflict");
        assert.equal(existsSync(latestOnlyForeignJournal), false, "latest-only conflict must not write journal");
      }

      // Mine remaining safe blocks, then restart again: completes local setup ONCE without opening twice!
      await stack.testClient.mine({ blocks: 2 });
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

test("Proven loss pause rules: 12 confirmations ONLY for TRANSFER/FINALIZE/REVOKED/other holder or controller; 144 for new nonce, other target, or Bech32 typo; bare absence signs nothing", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const holderA = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x61));
  const holderB = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x62));
  const nonce1 = "11223344556677889900aabbccddeeff";
  const nonce2 = "22334455667788990011bbccddeeff00";
  const tld = "losscheck";
  const closers: Array<() => Promise<void>> = [];
  let lossSignerCalls: number = 0;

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
    const bindingSameOwnerNewNonce = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce2,
      expectedNetwork: "regtest",
    });
    const bindingSameOwnerOtherChain = formatHnsBindingRecordV5({
      chainId: 6343,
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
    const bindingBadChecksumHolder = binding1.replace(holderA, flipLastBech32Char(holderA));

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
      confirmations: 11,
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
        signTypedData: (td) => {
          lossSignerCalls += 1;
          return stack.accounts.checker1.signTypedData(td as never);
        },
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
        signTypedData: (td) => {
          lossSignerCalls += 1;
          return stack.accounts.checker2.signTypedData(td as never);
        },
        sourceOptions: () => stack.sourceOptions(),
        nowSeconds: () => evmNow,
      }),
    ]);
    for (const c of checkers) closers.push(c.close);
    const checkerUrls = checkers.map((c) => c.url);

    // 1. FINALIZE waits at 11 confirmations (0 signatures), pauses at 12 confirmations!
    const fin11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(fin11.status, "no_quorum");
    assert.ok(fin11.refusals.every((r) => r.code === "waiting_pause_confirmations"));
    assert.equal(lossSignerCalls, 0);

    hsdState = { ...hsdState, confirmations: 12 };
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

    // 3. Strictly one valid record naming old holder while live holder changed -> 11 conf waits, 12 conf pauses!
    hsdState = {
      ...hsdState,
      holderAddress: holderB,
      confirmations: 11,
      txtRecords: [[binding1]],
    };
    const holder11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(holder11.status, "no_quorum");
    assert.ok(holder11.refusals.every((r) => r.code === "waiting_pause_confirmations"));

    hsdState = { ...hsdState, confirmations: 12 };
    const holder12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(holder12.status, "quorum_met");
    assert.equal(holder12.lossReason, "holder_mismatch");

    // 4. Review-10 point 4: New nonce with SAME holder & SAME controller waits 144 (NEVER 12)!
    for (const [label, txt, expectedReason] of [
      ["new nonce (same holder+controller)", bindingSameOwnerNewNonce, "binding_replaced"],
      ["other chain (same holder+controller)", bindingSameOwnerOtherChain, "target_mismatch"],
      ["Bech32 typo (bad checksum)", bindingBadChecksumHolder, "binding_malformed"],
    ] as const) {
      for (const conf of [12, 143]) {
        hsdState = {
          ...hsdState,
          holderAddress: holderA,
          confirmations: conf,
          txtRecords: [[txt]],
        };
        const callsBefore: number = lossSignerCalls;
        const waited = await collectCheckerQuorumV5({
          sourceOptions: await stack.sourceOptions(),
          checkerUrls,
          action: "pause",
          tld,
          nowSeconds: () => evmNow,
        });
        assert.equal(waited.status, "no_quorum", `${label} at ${conf} conf must wait 144, not pause`);
        assert.ok(
          waited.refusals.every((r) => r.code === "waiting_missing_record_confirmations"),
          `${label} at ${conf} conf must emit owner warning wait (got ${waited.refusals.map((r) => r.code).join(",")})`,
        );
        assert.equal(lossSignerCalls, callsBefore, `${label} at ${conf} conf must invoke signer 0 times`);
      }
      hsdState = { ...hsdState, confirmations: 144 };
      const paused144 = await collectCheckerQuorumV5({
        sourceOptions: await stack.sourceOptions(),
        checkerUrls,
        action: "pause",
        tld,
        nowSeconds: () => evmNow,
      });
      assert.equal(paused144.status, "quorum_met", `${label} must pause at 144 confirmations`);
      assert.equal(paused144.lossReason, expectedReason);
    }

    // 5. Review-10 point 5: REVOKED stays 12 blocks (11 waits, 12 pauses); bare absence (real hsd info: null) signs NOTHING!
    hsdState = {
      ...hsdState,
      nameState: "REVOKED",
      revoked: 3000,
      blocks: 3010, // 11 confirmations (3010 - 3000 + 1 = 11)
      txtRecords: [],
    };
    const rev11 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(rev11.status, "no_quorum");
    assert.ok(rev11.refusals.every((r) => r.code === "waiting_pause_confirmations"));

    hsdState = { ...hsdState, blocks: 3011 }; // 12 confirmations (3011 - 3000 + 1 = 12)
    const rev12 = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(rev12.status, "quorum_met");
    assert.equal(rev12.lossReason, "name_revoked");

    // Expired/unregistered name on real hsd returns info: null -> refuses `name_not_closed`, ZERO signatures!
    hsdState = {
      ...hsdState,
      infoNull: true,
      revoked: 0,
      blocks: 4000,
      txtRecords: [],
    };
    const callsBeforeAbsent: number = lossSignerCalls;
    const absentRes = await collectCheckerQuorumV5({
      sourceOptions: await stack.sourceOptions(),
      checkerUrls,
      action: "pause",
      tld,
      nowSeconds: () => evmNow,
    });
    assert.equal(absentRes.status, "no_quorum");
    assert.ok(absentRes.refusals.every((r) => r.code === "name_not_closed"));
    assert.equal(lossSignerCalls, callsBeforeAbsent, "bare absence (info: null) must sign nothing");
  } finally {
    await Promise.all(closers.map((fn) => fn().catch(() => {})));
    await stack.dispose();
  }
});

test("Royalty ceiling defaults to 0 on every path and every retry, rejects raise before first claim, concurrent limit race, within-limit & over-limit replacements, and enforces live HNS proof ports while paused on chain", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const holderA = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x71));
  const holderB = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x72));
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

    await stack.testClient.increaseTime({ seconds: 3600 });
    await stack.settle();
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
    const subjectC = { subjectId: "acct_c", recipient: stack.accounts.holderC.address };

    // 1. Quote exposes royaltyBps (250).
    const quote = await service.quoteLabel("sailor001", subjectA.recipient);
    assert.equal(quote.eligible, true);
    assert.equal(quote.royaltyBps, 250);

    // 1b. Operator raises royalty between initial quote (250) and FIRST POST (to 300) -> 409 royalty_above_max!
    await stack.writeReg(7, "setRoyaltyBps", [admitted.namespaceId, 300]);
    await stack.settle();
    await assert.rejects(
      () =>
        service.claimFreeName(subjectA, {
          idempotencyKey: "royalty-before-first-001",
          label: "sailor001",
          maxRoyaltyBps: quote.royaltyBps,
        }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "royalty_above_max" && err.status === 409,
    );
    // Restore 250 bps for the following cases.
    await stack.writeReg(7, "setRoyaltyBps", [admitted.namespaceId, 250]);
    await stack.settle();

    // 2. Omitting maxRoyaltyBps defaults strictly to 0 -> refused when royaltyBps=250!
    await assert.rejects(
      () => service.claimFreeName(subjectA, { idempotencyKey: "royalty-omit-0001", label: "sailor001" }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "royalty_above_max" && err.status === 409,
    );

    // 3. Race two concurrent first requests with same idempotencyKey and DIFFERENT maxRoyaltyBps:
    //    one succeeds and the other MUST reject with 409 request_conflict!
    const [race1, race2] = await Promise.allSettled([
      service.claimFreeName(subjectA, {
        idempotencyKey: "royalty-ok-000001",
        label: "sailor001",
        maxRoyaltyBps: 250,
      }),
      service.claimFreeName(subjectA, {
        idempotencyKey: "royalty-ok-000001",
        label: "sailor001",
        maxRoyaltyBps: 300,
      }),
    ]);
    const fulfilledRace = [race1, race2].filter((r) => r.status === "fulfilled");
    const rejectedRace = [race1, race2].filter((r) => r.status === "rejected");
    assert.equal(fulfilledRace.length, 1, "exactly one concurrent request with conflicting maxRoyaltyBps may succeed");
    assert.equal(rejectedRace.length, 1);
    const raceErr = (rejectedRace[0] as PromiseRejectedResult).reason;
    assert.ok(raceErr instanceof PirateClaimServiceError && raceErr.code === "request_conflict" && raceErr.status === 409);
    const claimedA = (fulfilledRace[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof service.claimFreeName>>>).value;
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

    // 5a. Complete a WITHIN-LIMIT policy-revision replacement:
    //     Prepared at royalty 250 with maxRoyaltyBps=400, stopped right before broadcast (verify prepared row in DB!),
    //     operator raises royalty to 350 (<= 400, bumps policy.revision), restart & retry -> succeeds and mints at 350!
    const failingService = makeService({ failBroadcast: true });
    await assert.rejects(
      () =>
        failingService.claimFreeName(subjectC, {
          idempotencyKey: "royalty-within-limit-01",
          label: "sailor003",
          maxRoyaltyBps: 400,
        }),
      (err: unknown) => err instanceof Error && /simulated_stop_before_tx|service_unavailable/.test(err.message),
    );
    const preparedWithin = await stack.db
      .prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE idempotency_key = ?")
      .bind("royalty-within-limit-01")
      .first<{ request_id: string; prepared_json: string }>();
    assert.ok(preparedWithin, "first try must have persisted pirate_v4_claims row before stopping");
    const withinGrant = await stack.db
      .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE request_id = ?")
      .bind(preparedWithin.request_id)
      .all<{ kind: string }>();
    assert.deepEqual(withinGrant.results.map((r) => r.kind), ["grant"], "first try must have signed grant and stopped right at signSubmitterTx");
    assert.equal(JSON.parse(preparedWithin.prepared_json).acceptedMaxRoyaltyBps, 400);

    await stack.writeReg(7, "setRoyaltyBps", [admitted.namespaceId, 350]);
    await stack.settle();
    const restartedServiceWithin = makeService();
    const replacedOk = await restartedServiceWithin.claimFreeName(subjectC, {
      idempotencyKey: "royalty-within-limit-01",
      label: "sailor003",
      maxRoyaltyBps: 400,
    });
    assert.equal(replacedOk.state, "consumed");
    assert.equal(replacedOk.receipt?.royaltyBps, 350);

    // 5b. Reject a LATER OVER-LIMIT replacement:
    //     Prepared at royalty 350 with maxRoyaltyBps=400, stopped before broadcast (verify prepared row in DB!),
    //     operator raises royalty to 500 (> 400), restart & retry -> MUST REFUSE 409 royalty_above_max!
    await assert.rejects(
      () =>
        failingService.claimFreeName(subjectB, {
          idempotencyKey: "royalty-retry-001",
          label: "sailor002",
          maxRoyaltyBps: 400,
        }),
      (err: unknown) => err instanceof Error && /simulated_stop_before_tx|service_unavailable/.test(err.message),
    );
    const preparedOver = await stack.db
      .prepare("SELECT request_id, prepared_json FROM pirate_v4_claims WHERE idempotency_key = ?")
      .bind("royalty-retry-001")
      .first<{ request_id: string; prepared_json: string }>();
    assert.ok(preparedOver, "first try must have persisted pirate_v4_claims row before stopping");
    const overGrant = await stack.db
      .prepare("SELECT kind FROM pirate_v4_claim_artifacts WHERE request_id = ?")
      .bind(preparedOver.request_id)
      .all<{ kind: string }>();
    assert.deepEqual(overGrant.results.map((r) => r.kind), ["grant"], "first try must have signed grant and stopped right at signSubmitterTx");
    assert.equal(JSON.parse(preparedOver.prepared_json).acceptedMaxRoyaltyBps, 400);

    await stack.writeReg(7, "setRoyaltyBps", [admitted.namespaceId, 500]);
    await stack.settle();

    const restartedService = makeService();
    await assert.rejects(
      () =>
        restartedService.claimFreeName(subjectB, {
          idempotencyKey: "royalty-retry-001",
          label: "sailor002",
          maxRoyaltyBps: 400,
        }),
      (err: unknown) => err instanceof PirateClaimServiceError && err.code === "royalty_above_max" && err.status === 409,
    );

    // 6. Live HNS issuance proof port refuses FINALIZE, TRANSFER, changed holder, and missing TXT!
    for (const badState of [
      { covenantAction: "FINALIZE", transfer: 0 },
      { covenantAction: "TRANSFER", transfer: 3996, coinHeight: 3996 },
      { covenantAction: "UPDATE", transfer: 0, coinHeight: undefined, holderAddress: holderB },
      { covenantAction: "UPDATE", transfer: 0, coinHeight: undefined, holderAddress: holderA, txtRecords: [] },
    ]) {
      hsdState = { ...hsdState, ...badState };
      await assert.rejects(
        () => restartedService.quoteLabel("sailor004", subjectB.recipient),
        (err: unknown) => err instanceof PirateClaimServiceError && err.code === "authority_stale",
      );
    }

    // 7. Pause `royaltytld` ON CHAIN via real checkers, read `authority(nsId).paused === true` directly from V5,
    //    and confirm holder-resolution proof port keeps resolving existing active name (`sailor001.royaltytld`)!
    const pauseCheckers = await Promise.all([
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
    for (const c of pauseCheckers) closers.push(c.close);

    hsdState = {
      ...hsdState,
      covenantAction: "UPDATE",
      transfer: 0,
      holderAddress: holderA,
      confirmations: 144,
      txtRecords: [],
    };
    const localChain = defineChain({
      id: 31337,
      name: "pirate-v5-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const pauseRun = await runTldRefreshCycle({
      config: {
        mode: "once",
        intervalSeconds: 300,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 600,
        checkerUrls: pauseCheckers.map((c) => c.url),
        tlds: [{ tld }],
      },
      execute: true,
      submitAction: async (action) => {
        const w = createWalletClient({ chain: localChain, account: stack.accounts.refresher, transport: http(stack.rpcUrl) });
        const h = await w.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
        const r = await stack.publicClient.waitForTransactionReceipt({ hash: h });
        assert.equal(r.status, "success");
        return h;
      },
      sourceOptions: () => stack.sourceOptions(),
      nowSeconds: () => evmNow,
    });
    assert.equal(pauseRun[0]?.status, "paused_executed");
    await stack.settle();
    const pausedAuth = (await stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [admitted.namespaceId],
    })) as { paused: boolean };
    assert.equal(pausedAuth.paused, true, "royaltytld authority.paused must be true on chain before resolution check");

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

test("Review-11 checker canonical finish guard: safe block changing mid-read refuses without signing", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const holderA = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x91));
  const nonce1 = "0123456789abcdef0123456789abcdef";
  const tld = "reorgcheck";
  const closers: Array<() => Promise<void>> = [];

  try {
    const evmNow = await stack.currentNow();
    const bindingTxt = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: stack.registry,
      controller: stack.accounts.admin.address,
      holder: holderA,
      nonce: nonce1,
      expectedNetwork: "regtest",
    });
    const hsdState: MockHsdState = {
      chain: "regtest",
      blocks: 5000,
      bestBlockHash: "9".repeat(64),
      blockTime: Number(evmNow) - 30,
      synced: true,
      nameState: "CLOSED",
      transfer: 0,
      renewalPeriodEnd: 55_000,
      ownerHash: "d".repeat(64),
      ownerIndex: 0,
      holderAddress: holderA,
      confirmations: 5,
      covenantAction: "UPDATE",
      txtRecords: [[bindingTxt]],
    };
    const hsd = await startMockHsdServer(() => hsdState);
    closers.push(hsd.close);

    // Build an EVM RPC proxy in front of Anvil:
    // - Passes EVERY deployment check and contract read (`isChecker`, `checkerEpoch`, `authority`) cleanly.
    // - Arms ONLY when `authority(namespaceId)` (`services/pirate-tld-checker.ts:183`) is called, so ONLY
    //   `await v.finish()` (`services/pirate-tld-checker.ts:190`) receives the reorged safe block hash!
    //   Removing `await v.finish()` causes this test to fail immediately (HTTP 200 and reorgSignerCalls === 1).
    const authorityCalldata = encodeFunctionData({
      abi: sharedRegistryV4Abi,
      functionName: "authority",
      args: [sharedNamespaceIdFor(tld)],
    }).toLowerCase();
    let sawAuthorityCall = false;
    let reorgInjected = false;
    const rpcProxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(rawBody) as { method?: string; params?: Array<{ data?: string }> };
      const upstream = await fetch(stack.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      const json = (await upstream.json()) as { result?: Record<string, unknown> };
      if (
        parsed.method === "eth_call" &&
        typeof parsed.params?.[0]?.data === "string" &&
        parsed.params[0].data.toLowerCase() === authorityCalldata
      ) {
        sawAuthorityCall = true;
      } else if (
        parsed.method === "eth_getBlockByNumber" &&
        sawAuthorityCall &&
        json.result &&
        typeof json.result === "object" &&
        typeof json.result.hash === "string"
      ) {
        reorgInjected = true;
        json.result = { ...json.result, hash: `0x${"ba".repeat(32)}` };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json));
    });
    await new Promise<void>((resolve) => rpcProxy.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((r) => rpcProxy.close(() => r())));
    const proxyAddr = rpcProxy.address();
    assert.ok(proxyAddr && typeof proxyAddr !== "string");
    const proxyRpcUrl = `http://127.0.0.1:${proxyAddr.port}`;

    let reorgSignerCalls = 0;
    const checker = await startPirateTldCheckerServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        rpcUrl: proxyRpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 600,
        hsd: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
        checkerAddress: stack.accounts.checker1.address,
      },
      signTypedData: (td) => {
        reorgSignerCalls += 1;
        return stack.accounts.checker1.signTypedData(td as never);
      },
      sourceOptions: async () => ({
        ...(await stack.sourceOptions()),
        rpcUrl: proxyRpcUrl,
        cacheVerifiedDeployment: true,
      }),
      nowSeconds: () => evmNow,
    });
    closers.push(checker.close);

    const res = await fetch(`${checker.url}/v5/attest/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tld, controller: stack.accounts.admin.address }),
    });
    const body = (await res.json()) as { error?: string };
    assert.equal(sawAuthorityCall, true, "checker must have reached authority() read before v.finish()");
    assert.equal(reorgInjected, true, "proxy must have injected safe-block hash change during v.finish()");
    assert.equal(res.status, 503, `expected 503 source_unconfirmed on safe-block change, got ${res.status} ${JSON.stringify(body)}`);
    assert.equal(body.error, "source_unconfirmed");
    assert.equal(reorgSignerCalls, 0, "checker MUST NOT invoke signer when safe block changes before v.finish()");
  } finally {
    await Promise.all(closers.map((fn) => fn().catch(() => {})));
    await stack.dispose();
  }
});

test("Review-12 CLI --save-holder recovery refuses missing holder, leaves confirmed_on_chain retryable, and writes verified holder file on retry", { timeout: 45_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-cli-saveholder-");
  try {
    const tld = "saveholdertld";
    const holderA = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x55));
    const nonce = "1234567890abcdef1234567890abcdef";
    const authHash = computeHnsAuthorizationHashV5({
      network: "regtest",
      tld,
      holder: holderA,
      nonce,
      controller: stack.accounts.admin.address,
    });
    await stack.admitTld({
      tld,
      authTag: "saveholder-auth",
      scopeTag: "saveholder-scope",
      authorizationHash: authHash,
      reservedLabels: ["club"],
    });
    // Anvil mines blocks with +1s timestamps faster than wall clock; let wall clock catch up to safe block
    // so the spawned CLI process (which uses real Date.now()) passes clock_skew checks cleanly.
    const safeBlock = await stack.publicClient.getBlock({ blockTag: "safe" });
    const waitMs = (Number(safeBlock.timestamp) - Math.floor(Date.now() / 1000) + 1) * 1000;
    if (waitMs > 0 && waitMs <= 15_000) {
      await new Promise((r) => setTimeout(r, waitMs));
    }

    const cliSourceOpts = await stack.sourceOptions();
    const cliRecoveryJournal = join(tmpDir, "cli-recovery-journal.json");
    const cliSavedHolderPath = join(tmpDir, "cli-saved-holder.json");
    const cliCfgPath = join(tmpDir, "cli-open-recovery.json");
    const baseCliCfg = {
      source: cliSourceOpts.source,
      rpcUrl: cliSourceOpts.rpcUrl,
      checkerUrls: ["http://127.0.0.1:1"],
      tld,
      controller: stack.accounts.admin.address,
      operator: stack.accounts.admin.address,
      payee: stack.accounts.admin.address,
      maxPirateFeeBps: 1000,
      royaltyBps: 0,
      annualRenewalPrice: "100000",
      namespaceClaimLimit: "100",
      minFreeLabelLength: 8,
      reservedLabels: ["club"],
      expectedAuthorizationHash: authHash,
    };
    writeFileSync(cliCfgPath, JSON.stringify(baseCliCfg));

    // Dry-run with --save-holder and no holder must report missing_holder_address and exit non-zero.
    const cliDryMissing = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "open", "--config", cliCfgPath, "--save-holder", cliSavedHolderPath],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.notEqual(cliDryMissing.status, 0, "dry-run --save-holder without holder must exit non-zero");
    assert.equal(existsSync(cliSavedHolderPath), false);
    assert.ok(cliDryMissing.stdout.trim().length > 0, `expected JSON stdout, got stderr=${cliDryMissing.stderr}`);
    const cliDryParsed = JSON.parse(cliDryMissing.stdout) as { status: string; reasons: string[] };
    assert.equal(cliDryParsed.status, "dry_run");
    assert.ok(cliDryParsed.reasons.some((r) => r.includes("missing_holder_address")));

    // Execute with --save-holder and no holder must exit non-zero, leave confirmed_on_chain, and NOT create holder file.
    const cliMissingHolder = spawnSync(
      process.execPath,
      [
        ADMISSION_CLI_SCRIPT,
        "open",
        "--config",
        cliCfgPath,
        "--execute",
        "--journal",
        cliRecoveryJournal,
        "--save-holder",
        cliSavedHolderPath,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.notEqual(cliMissingHolder.status, 0, "--execute --save-holder without holder must exit non-zero");
    assert.ok(cliMissingHolder.stdout.trim().length > 0, `expected JSON stdout, got stderr=${cliMissingHolder.stderr}`);
    const cliMissingParsed = JSON.parse(cliMissingHolder.stdout) as { status: string; reasons: string[] };
    assert.equal(cliMissingParsed.status, "blocked");
    assert.ok(cliMissingParsed.reasons.some((r) => r.includes("missing_holder_address")));
    assert.equal(existsSync(cliSavedHolderPath), false, "holder file must not exist on missing holder error");
    assert.equal(JSON.parse(readFileSync(cliRecoveryJournal, "utf8")).status, "confirmed_on_chain");

    // Retry with expectedHolderAddress finishes local setup, verifies holder file, and records local_setup_complete.
    writeFileSync(cliCfgPath, JSON.stringify({ ...baseCliCfg, expectedHolderAddress: holderA }));
    const cliWithHolder = spawnSync(
      process.execPath,
      [
        ADMISSION_CLI_SCRIPT,
        "open",
        "--config",
        cliCfgPath,
        "--execute",
        "--journal",
        cliRecoveryJournal,
        "--save-holder",
        cliSavedHolderPath,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(cliWithHolder.status, 0, cliWithHolder.stderr);
    const cliWithHolderParsed = JSON.parse(cliWithHolder.stdout) as { status: string };
    assert.equal(cliWithHolderParsed.status, "completed_after_recovery");
    assert.equal(existsSync(cliSavedHolderPath), true, "holder file must be created and verified on retry");
    assert.equal(JSON.parse(readFileSync(cliSavedHolderPath, "utf8")).expectedHolderAddress, holderA);
    assert.equal(JSON.parse(readFileSync(cliRecoveryJournal, "utf8")).status, "local_setup_complete");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

// Unused import suppression check
void (async () => {
  const _t: ScopeAuthorizationV4 | undefined = undefined;
  void _t;
})();
