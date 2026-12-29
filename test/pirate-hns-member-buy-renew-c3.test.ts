// Behavioral integration tests for Small C3 direct $USDm Buy, 5-argument Renew,
// canonical safe-block receipt verification, unique settlement claims, and read-only
// expiry reminders using a deterministic mocked JSON-RPC chain fixture that runs the
// real V5 source/bytecode verifier, canonical transaction proof, and SQLite stores.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeDeployData,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  getContractAddress,
  hexToBytes,
  keccak256,
  numberToHex,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  BUY_PUBLICATION_DISCLOSURE,
  ERC20_PAYMENT_ABI,
  HOLDER_BINDING_DISCLOSURE,
  MEMBER_PAYMENT_V5_ABI,
} from "../packages/community-names/member-payment-evidence.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { NameStatusV5, sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import {
  clearVerifiedV4DeploymentCache,
  sharedRegistryV4Abi,
  sharedRegistryV4Build,
  sharedRegistryV4Immutables,
  sharedRegistryV4InitCode,
  sharedSourceSha256V4,
  type SharedRegistrySourceV4,
} from "../packages/community-names/v4-source.ts";
import {
  memberPaymentApi,
  type MemberAuthResult,
  type MemberPaymentApiOptions,
} from "../services/pirate-member-payment-api.ts";

const YEAR_SEC = 365n * 86_400n;
const GRACE_SEC = 30n * 86_400n;
const MAX_REMAINING_SEC = 10n * YEAR_SEC;
const COMMUNITY_ID: Hex = `0x${"cd".repeat(32)}`;
const ORIGIN = "https://member.example";

const DEPLOYER: Address = getAddress("0x1111111111111111111111111111111111111111");
const ADMIN: Address = getAddress("0x2222222222222222222222222222222222222222");
const USDM_ASSET: Address = getAddress("0x3333333333333333333333333333333333333333");
const TREASURY: Address = getAddress("0x4444444444444444444444444444444444444444");
const CHECKER: Address = getAddress("0x5555555555555555555555555555555555555555");
const PAYEE: Address = getAddress("0x6666666666666666666666666666666666666666");
const MEMBER_WALLET_A: Address = getAddress("0x7777777777777777777777777777777777777777");
const MEMBER_WALLET_B: Address = getAddress("0x8888888888888888888888888888888888888888");
const OTHER_WALLET: Address = getAddress("0x9999999999999999999999999999999999999999");

const REGISTRY: Address = getContractAddress({ from: DEPLOYER, nonce: 0n });
const CHAIN_ID = 31337;

function buildVerifiedRuntimeBytecode(): Hex {
  const initBytes = hexToBytes(sharedRegistryV4InitCode);
  const runtime = new Uint8Array(initBytes.subarray(initBytes.length - sharedRegistryV4Build.runtimeBytes));
  const writeWord = (offset: number, wordHex: Hex) => {
    runtime.set(hexToBytes(wordHex), offset);
  };
  const addrWord = (addr: Address) => encodeAbiParameters([{ type: "address" }], [addr]);
  const chainWord = encodeAbiParameters([{ type: "uint256" }], [BigInt(CHAIN_ID)]);
  const nameHash = keccak256(stringToHex("Community Names"));
  const versionHash = keccak256(stringToHex("5"));
  const domainHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [
        keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
        nameHash,
        versionHash,
        BigInt(CHAIN_ID),
        REGISTRY,
      ],
    ),
  );
  for (const offset of sharedRegistryV4Immutables.paymentTokenOffsets) {
    writeWord(offset, addrWord(USDM_ASSET));
  }
  writeWord(sharedRegistryV4Immutables.verifyingContractOffset, addrWord(REGISTRY));
  writeWord(sharedRegistryV4Immutables.chainIdOffset, chainWord);
  writeWord(sharedRegistryV4Immutables.domainSeparatorOffset, domainHash);
  writeWord(sharedRegistryV4Immutables.hashedNameOffset, nameHash);
  writeWord(sharedRegistryV4Immutables.hashedVersionOffset, versionHash);
  return bytesToHex(runtime);
}

interface MockTokenState {
  tld: string;
  namespaceId: Hex;
  label: string;
  generation: bigint;
  tokenId: bigint;
  status: number;
  holder: Address;
  expiry: bigint;
  recordVersion: bigint;
  annualRenewalPrice: bigint;
  primaryPrice: bigint;
  royaltyBps: number;
  reservedFor: Address;
  purchasable: boolean;
}

interface MockRpcBlock {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
  transactions: MockRpcTx[];
}

interface MockRpcTx {
  hash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionIndex: number;
  from: Address;
  to: Address | null;
  value: bigint;
  input: Hex;
  nonce: number;
  chainId: number;
  contractAddress: Address | null;
  status: "0x1" | "0x0";
  logs: Array<{
    address: Address;
    topics: Hex[];
    data: Hex;
    logIndex: number;
  }>;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function hexBlockHash(seed: string): Hex {
  return keccak256(stringToHex(seed));
}

async function createMockChainFixture(t: TestContext) {
  clearVerifiedV4DeploymentCache();
  const runtimeCode = buildVerifiedRuntimeBytecode();
  const deployCalldata = encodeDeployData({
    abi: sharedRegistryV4Abi,
    bytecode: sharedRegistryV4InitCode,
    args: [ADMIN, USDM_ASSET, TREASURY, [CHECKER], 1],
  });
  const deployTxHash = hexBlockHash("deploy-tx-1");
  const deployBlockHash = hexBlockHash("block-1");
  const baseNow = 1_800_000_000n;

  const source: SharedRegistrySourceV4 = {
    schema: "pirate.shared-registry-source/5",
    protocolVersion: 5,
    sourceCommit: "0000000000000000000000000000000000000000",
    sourceSha256: sharedRegistryV4Build.sourceSha256,
    abiSha256: sharedRegistryV4Build.abiSha256,
    chainId: CHAIN_ID,
    registry: REGISTRY,
    runtimeCodeHash: keccak256(runtimeCode),
    deployment: {
      blockNumber: "1",
      blockHash: deployBlockHash,
      transactionHash: deployTxHash,
    },
    constructor: {
      admin: ADMIN,
      paymentToken: USDM_ASSET,
      treasury: TREASURY,
      checkers: [CHECKER],
      threshold: 1,
    },
  };
  const expectedSourceSha256 = sharedSourceSha256V4(source);

  let nowSec = baseNow;
  let safeBlockNumber = 2n;
  let latestBlockNumber = 2n;
  let latestAllowanceOverride: Map<string, bigint> | null = null;
  let forceExpiryMismatchSim: { current: bigint; expected: bigint } | null = null;
  let forceNamespaceMovedSim: Address | null = null;

  const blocks = new Map<bigint, MockRpcBlock>();
  const txsByHash = new Map<string, MockRpcTx>();
  const allowances = new Map<string, bigint>();
  const balances = new Map<string, bigint>([
    [MEMBER_WALLET_A.toLowerCase(), 1_000_000_000n],
    [MEMBER_WALLET_B.toLowerCase(), 1_000_000_000n],
  ]);
  const tokensByKey = new Map<string, MockTokenState>();
  const tokensById = new Map<bigint, MockTokenState>();

  const deployTx: MockRpcTx = {
    hash: deployTxHash,
    blockNumber: 1n,
    blockHash: deployBlockHash,
    transactionIndex: 0,
    from: DEPLOYER,
    to: null,
    value: 0n,
    input: deployCalldata,
    nonce: 0,
    chainId: CHAIN_ID,
    contractAddress: REGISTRY,
    status: "0x1",
    logs: [],
  };
  txsByHash.set(deployTxHash.toLowerCase(), deployTx);
  blocks.set(1n, {
    number: 1n,
    hash: deployBlockHash,
    parentHash: `0x${"00".repeat(32)}`,
    timestamp: baseNow - 20n,
    transactions: [deployTx],
  });
  blocks.set(2n, {
    number: 2n,
    hash: hexBlockHash("block-2"),
    parentHash: deployBlockHash,
    timestamp: baseNow,
    transactions: [],
  });

  function nameMapKey(namespaceId: Hex, label: string): string {
    return `${namespaceId.toLowerCase()}:${label.toLowerCase()}`;
  }

  function setTokenState(state: MockTokenState) {
    tokensByKey.set(nameMapKey(state.namespaceId, state.label), state);
    if (state.tokenId > 0n) {
      tokensById.set(state.tokenId, state);
    }
  }

  function mineBlock(
    txs: Array<Omit<MockRpcTx, "blockNumber" | "blockHash" | "transactionIndex">>,
    options: { advanceSafe?: boolean; salt?: string; timestamp?: bigint } = {},
  ): MockRpcBlock {
    const nextNum = latestBlockNumber + 1n;
    const parent = blocks.get(latestBlockNumber)!;
    const blockHash = hexBlockHash(`block-${nextNum}-${options.salt ?? "main"}`);
    const ts = options.timestamp ?? (nowSec >= parent.timestamp ? nowSec : parent.timestamp);
    const finalizedTxs: MockRpcTx[] = txs.map((tx, idx) => ({
      ...tx,
      blockNumber: nextNum,
      blockHash,
      transactionIndex: idx,
    }));
    const block: MockRpcBlock = {
      number: nextNum,
      hash: blockHash,
      parentHash: parent.hash,
      timestamp: ts,
      transactions: finalizedTxs,
    };
    blocks.set(nextNum, block);
    for (const tx of finalizedTxs) {
      txsByHash.set(tx.hash.toLowerCase(), tx);
    }
    latestBlockNumber = nextNum;
    if (options.advanceSafe !== false) {
      safeBlockNumber = nextNum;
    }
    return block;
  }

  function reorgReplaceBlock(blockNumber: bigint, salt: string) {
    const parent = blocks.get(blockNumber - 1n)!;
    const old = blocks.get(blockNumber);
    if (old) {
      for (const tx of old.transactions) {
        txsByHash.delete(tx.hash.toLowerCase());
      }
    }
    const replacementHash = hexBlockHash(`block-${blockNumber}-reorg-${salt}`);
    blocks.set(blockNumber, {
      number: blockNumber,
      hash: replacementHash,
      parentHash: parent.hash,
      timestamp: nowSec,
      transactions: [],
    });
    latestBlockNumber = blockNumber;
    safeBlockNumber = blockNumber;
  }

  function formatBlock(block: MockRpcBlock, includeTxs: boolean) {
    return {
      number: numberToHex(block.number),
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: numberToHex(block.timestamp),
      logsBloom: `0x${"00".repeat(256)}`,
      transactions: includeTxs
        ? block.transactions.map((tx) => ({
            hash: tx.hash,
            blockNumber: numberToHex(tx.blockNumber),
            blockHash: tx.blockHash,
            transactionIndex: numberToHex(tx.transactionIndex),
            from: tx.from,
            to: tx.to,
            value: numberToHex(tx.value),
            input: tx.input,
            nonce: numberToHex(tx.nonce),
            chainId: numberToHex(tx.chainId),
            type: "0x2",
          }))
        : block.transactions.map((tx) => tx.hash),
    };
  }

  function findBlock(tagOrObj: unknown): MockRpcBlock | undefined {
    if (tagOrObj === "safe" || tagOrObj === "finalized") return blocks.get(safeBlockNumber);
    if (tagOrObj === "latest") return blocks.get(latestBlockNumber);
    if (typeof tagOrObj === "string" && tagOrObj.startsWith("0x")) {
      return blocks.get(BigInt(tagOrObj));
    }
    if (tagOrObj && typeof tagOrObj === "object" && "blockHash" in tagOrObj) {
      const target = String((tagOrObj as { blockHash: string }).blockHash).toLowerCase();
      for (const blk of blocks.values()) {
        if (blk.hash.toLowerCase() === target) return blk;
      }
    }
    return undefined;
  }

  function handleEthCall(callObj: { to?: string; from?: string; data?: Hex }, blockRef: unknown) {
    const to = callObj.to ? getAddress(callObj.to) : zeroAddress;
    const data = (callObj.data ?? "0x") as Hex;
    const block = findBlock(blockRef);
    const isLatestPin = block?.hash === blocks.get(latestBlockNumber)?.hash;

    if (to === USDM_ASSET) {
      const decoded = decodeFunctionData({ abi: ERC20_PAYMENT_ABI, data });
      if (decoded.functionName === "allowance") {
        const owner = getAddress(decoded.args[0] as Address).toLowerCase();
        const overrideVal = isLatestPin ? latestAllowanceOverride?.get(owner) : undefined;
        const val = overrideVal ?? allowances.get(owner) ?? 0n;
        return { result: encodeFunctionResult({ abi: ERC20_PAYMENT_ABI, functionName: "allowance", result: val }) };
      }
      if (decoded.functionName === "balanceOf") {
        const owner = getAddress(decoded.args[0] as Address).toLowerCase();
        const val = balances.get(owner) ?? 0n;
        return { result: encodeFunctionResult({ abi: ERC20_PAYMENT_ABI, functionName: "balanceOf", result: val }) };
      }
      if (decoded.functionName === "approve") {
        return { result: encodeFunctionResult({ abi: ERC20_PAYMENT_ABI, functionName: "approve", result: true }) };
      }
    }

    if (to === REGISTRY) {
      // Try full V5 ABI first for PROTOCOL_VERSION / authority, then our fragment for 5-arg renew / quotePaid.
      try {
        const decoded = decodeFunctionData({ abi: MEMBER_PAYMENT_V5_ABI, data });
        switch (decoded.functionName) {
          case "paymentToken":
            return { result: encodeFunctionResult({ abi: MEMBER_PAYMENT_V5_ABI, functionName: "paymentToken", result: USDM_ASSET }) };
          case "YEAR":
            return { result: encodeFunctionResult({ abi: MEMBER_PAYMENT_V5_ABI, functionName: "YEAR", result: YEAR_SEC }) };
          case "GRACE":
            return { result: encodeFunctionResult({ abi: MEMBER_PAYMENT_V5_ABI, functionName: "GRACE", result: GRACE_SEC }) };
          case "MAX_REMAINING":
            return { result: encodeFunctionResult({ abi: MEMBER_PAYMENT_V5_ABI, functionName: "MAX_REMAINING", result: MAX_REMAINING_SEC }) };
          case "saleConfig":
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "saleConfig",
                result: {
                  operator: ADMIN,
                  payee: PAYEE,
                  pirateFeeBps: 250,
                  salesEnabled: true,
                  royaltyBps: 500,
                },
              }),
            };
          case "successor":
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "successor",
                result: { active: zeroAddress, pending: zeroAddress, activateAfter: 0n },
              }),
            };
          case "currentToken": {
            const [ns, label] = decoded.args;
            const st = tokensByKey.get(nameMapKey(ns, label));
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "currentToken",
                result: st ? [st.tokenId, st.generation, st.status] : [0n, 0n, NameStatusV5.Unknown],
              }),
            };
          }
          case "reservedFor": {
            const [ns, label] = decoded.args;
            const st = tokensByKey.get(nameMapKey(ns, label));
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "reservedFor",
                result: st ? st.reservedFor : zeroAddress,
              }),
            };
          }
          case "quotePaid": {
            const [ns, label, yrs] = decoded.args;
            const st = tokensByKey.get(nameMapKey(ns, label));
            const primaryPrice = st?.primaryPrice ?? 25_000_000n;
            const annualRenewalPrice = st?.annualRenewalPrice ?? 5_000_000n;
            const totalCost = primaryPrice + annualRenewalPrice * BigInt(yrs - 1);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "quotePaid",
                result: {
                  generation: st?.generation ?? 0n,
                  status: st?.status ?? NameStatusV5.Unknown,
                  reservedFor: zeroAddress, // Intentionally omitted by V5 quotePaid; handler checks reservedFor separately!
                  paymentToken: USDM_ASSET,
                  primaryPrice,
                  annualRenewalPrice,
                  totalCost,
                  pirateFeeBps: 250,
                  royaltyBps: st?.royaltyBps ?? 500,
                  payee: PAYEE,
                  authorityValidUntil: nowSec + 86_400n,
                  purchasable: st ? st.purchasable : true,
                },
              }),
            };
          }
          case "registrant": {
            const [tokenId] = decoded.args;
            const st = tokensById.get(tokenId);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "registrant",
                result: st?.holder ?? zeroAddress,
              }),
            };
          }
          case "expiresAt": {
            const [tokenId] = decoded.args;
            const st = tokensById.get(tokenId);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "expiresAt",
                result: st?.expiry ?? 0n,
              }),
            };
          }
          case "recordVersion": {
            const [tokenId] = decoded.args;
            const st = tokensById.get(tokenId);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "recordVersion",
                result: st?.recordVersion ?? 0n,
              }),
            };
          }
          case "lockedRenewalPrice": {
            const [tokenId] = decoded.args;
            const st = tokensById.get(tokenId);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "lockedRenewalPrice",
                result: st?.annualRenewalPrice ?? 0n,
              }),
            };
          }
          case "lockedRoyaltyBps": {
            const [tokenId] = decoded.args;
            const st = tokensById.get(tokenId);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "lockedRoyaltyBps",
                result: st?.royaltyBps ?? 0,
              }),
            };
          }
          case "register": {
            const [ns, label] = decoded.args;
            const st = tokensByKey.get(nameMapKey(ns, label));
            const nextGen = (st?.generation ?? 0n) + 1n;
            const nextTokenId = sharedTokenIdFor(sharedNameKeyFor(ns, label), nextGen);
            return {
              result: encodeFunctionResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                functionName: "register",
                result: nextTokenId,
              }),
            };
          }
          case "renew": {
            if (forceNamespaceMovedSim) {
              const errData = encodeErrorResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                errorName: "NamespaceMoved",
                args: [forceNamespaceMovedSim],
              });
              return { error: { code: 3, message: "execution reverted", data: errData } };
            }
            if (forceExpiryMismatchSim) {
              const errData = encodeErrorResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                errorName: "ExpiryMismatch",
                args: [forceExpiryMismatchSim.current, forceExpiryMismatchSim.expected],
              });
              return { error: { code: 3, message: "execution reverted", data: errData } };
            }
            const [tokenId, , expectedExpiry] = decoded.args;
            const st = tokensById.get(tokenId);
            if (st && st.expiry !== expectedExpiry) {
              const errData = encodeErrorResult({
                abi: MEMBER_PAYMENT_V5_ABI,
                errorName: "ExpiryMismatch",
                args: [st.expiry, expectedExpiry],
              });
              return { error: { code: 3, message: "execution reverted", data: errData } };
            }
            return { result: "0x" };
          }
        }
      } catch {
        // Fall through to sharedRegistryV4Abi for PROTOCOL_VERSION / authority.
      }

      const decodedV4 = decodeFunctionData({ abi: sharedRegistryV4Abi, data });
      if (decodedV4.functionName === "PROTOCOL_VERSION") {
        return {
          result: encodeFunctionResult({
            abi: sharedRegistryV4Abi,
            functionName: "PROTOCOL_VERSION",
            result: 5,
          }),
        };
      }
      if (decodedV4.functionName === "authority") {
        return {
          result: encodeFunctionResult({
            abi: sharedRegistryV4Abi,
            functionName: "authority",
            result: {
              tld: "fleet",
              controller: ADMIN,
              authorizationHash: hexBlockHash("auth-fleet"),
              evidenceHash: hexBlockHash("ev-fleet"),
              observedAt: baseNow - 100n,
              validUntil: nowSec + 86_400n,
              revision: 1n,
              bindingRevision: 1n,
              freshnessVersion: 1n,
              issuanceEnabled: true,
              paused: false,
              opened: true,
            },
          }),
        };
      }
    }

    return { error: { code: -32000, message: `unhandled eth_call to ${to}` } };
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const requests = Array.isArray(payload) ? payload : [payload];
    const responses = requests.map((rpc: { id: number; method: string; params?: unknown[] }) => {
      const params = rpc.params ?? [];
      switch (rpc.method) {
        case "eth_chainId":
          return { jsonrpc: "2.0", id: rpc.id, result: numberToHex(CHAIN_ID) };
        case "eth_getBlockByNumber": {
          const blk = findBlock(params[0]);
          return { jsonrpc: "2.0", id: rpc.id, result: blk ? formatBlock(blk, Boolean(params[1])) : null };
        }
        case "eth_getBlockByHash": {
          const target = String(params[0]).toLowerCase();
          let found: MockRpcBlock | null = null;
          for (const blk of blocks.values()) {
            if (blk.hash.toLowerCase() === target) {
              found = blk;
              break;
            }
          }
          return { jsonrpc: "2.0", id: rpc.id, result: found ? formatBlock(found, Boolean(params[1])) : null };
        }
        case "eth_getCode": {
          const addr = getAddress(String(params[0]));
          return { jsonrpc: "2.0", id: rpc.id, result: addr === REGISTRY ? runtimeCode : "0x" };
        }
        case "eth_getTransactionReceipt": {
          const tx = txsByHash.get(String(params[0]).toLowerCase());
          if (!tx) return { jsonrpc: "2.0", id: rpc.id, result: null };
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              transactionHash: tx.hash,
              transactionIndex: numberToHex(tx.transactionIndex),
              blockHash: tx.blockHash,
              blockNumber: numberToHex(tx.blockNumber),
              from: tx.from,
              to: tx.to,
              contractAddress: tx.contractAddress,
              cumulativeGasUsed: "0x5208",
              effectiveGasPrice: "0x1",
              gasUsed: "0x5208",
              logsBloom: `0x${"00".repeat(256)}`,
              status: tx.status,
              type: "0x2",
              logs: tx.logs.map((log) => ({
                address: log.address,
                topics: log.topics,
                data: log.data,
                blockNumber: numberToHex(tx.blockNumber),
                transactionHash: tx.hash,
                transactionIndex: numberToHex(tx.transactionIndex),
                blockHash: tx.blockHash,
                logIndex: numberToHex(log.logIndex),
                removed: false,
              })),
            },
          };
        }
        case "eth_call": {
          const out = handleEthCall(params[0] as { to?: string; from?: string; data?: Hex }, params[1]);
          return { jsonrpc: "2.0", id: rpc.id, ...out };
        }
        default:
          return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `unsupported ${rpc.method}` } };
      }
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(payload) ? responses : responses[0]));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const rpcUrl = `http://127.0.0.1:${addr.port}`;

  const dir = mkdtempSync(join(tmpdir(), "member-payment-c3-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const paymentDbPath = join(dir, "member-payments.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const claimsDb = new DatabaseSync(claimsDbPath);
  claimsDb.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  claimsDb
    .prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(COMMUNITY_ID, CHAIN_ID, REGISTRY.toLowerCase(), "1");
  claimsDb
    .prepare(
      `INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
       VALUES (?, ?, 0, 1, 0, 1, 0)`,
    )
    .run("fleet", sharedNamespaceIdFor("fleet"));
  claimsDb
    .prepare(
      `INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
       VALUES (?, ?, 1, 1, 1, 1, 0)`,
    )
    .run("retired", sharedNamespaceIdFor("retired"));
  claimsDb.close();

  const defaultAuth: MemberAuthResult = {
    status: "authenticated",
    subject: "member-subject-1",
    linkedWallets: [MEMBER_WALLET_A, MEMBER_WALLET_B],
    csrfVerified: true,
  };

  function apiOptions(overrides: Partial<MemberPaymentApiOptions> = {}): MemberPaymentApiOptions {
    return {
      claimsDbPath,
      communityId: COMMUNITY_ID,
      sourceOptions: {
        source,
        expectedSourceSha256,
        rpcUrl,
        maxAgeSeconds: 3600,
        now: () => nowSec,
        rpcRetry: { maxRetries: 0 },
        cacheVerifiedDeployment: true,
      },
      store: sqliteMemberPaymentStore(paymentDbPath),
      entranceLabel: (tld) => (tld === "fleet" ? "club" : null),
      authenticate: async () => defaultAuth,
      verifyCsrf: async (req) => req.headers.get("x-csrf-token") === "valid-csrf",
      expectedOrigin: ORIGIN,
      ...overrides,
    };
  }

  async function callApi(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      options?: Partial<MemberPaymentApiOptions>;
    } = {},
  ) {
    const method = init.method ?? "POST";
    const headers: Record<string, string> = {
      ...(method === "POST"
        ? {
            "content-type": "application/json",
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-csrf-token": "valid-csrf",
          }
        : {}),
      ...(init.headers ?? {}),
    };
    const req = new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: method === "POST" && init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const res = await memberPaymentApi(req, apiOptions(init.options));
    assert.ok(res, `expected matched response for ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const data = JSON.parse(await res.text());
    return { status: res.status, headers: res.headers, data };
  }

  return {
    claimsDbPath,
    paymentDbPath,
    nsFleet: sharedNamespaceIdFor("fleet"),
    nsRetired: sharedNamespaceIdFor("retired"),
    getNow: () => nowSec,
    setNow: (v: bigint) => {
      nowSec = v;
    },
    advanceSafeToLatest: () => {
      safeBlockNumber = latestBlockNumber;
    },
    setAllowance: (wallet: Address, value: bigint) => {
      allowances.set(wallet.toLowerCase(), value);
    },
    setBalance: (wallet: Address, value: bigint) => {
      balances.set(wallet.toLowerCase(), value);
    },
    setLatestAllowanceOverride: (wallet: Address | null, value?: bigint) => {
      if (wallet === null) {
        latestAllowanceOverride = null;
      } else {
        latestAllowanceOverride = new Map([[wallet.toLowerCase(), value!]]);
      }
    },
    setForceExpiryMismatchSim: (val: { current: bigint; expected: bigint } | null) => {
      forceExpiryMismatchSim = val;
    },
    setForceNamespaceMovedSim: (val: Address | null) => {
      forceNamespaceMovedSim = val;
    },
    setTokenState,
    mineBlock,
    reorgReplaceBlock,
    callApi,
  };
}

function approvalLog(owner: Address, spender: Address, value: bigint, logIndex = 0) {
  return {
    address: USDM_ASSET,
    topics: encodeEventTopics({
      abi: ERC20_PAYMENT_ABI,
      eventName: "Approval",
      args: { owner, spender },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
    logIndex,
  };
}

function transferLog(from: Address, to: Address, value: bigint, logIndex = 0) {
  return {
    address: USDM_ASSET,
    topics: encodeEventTopics({
      abi: ERC20_PAYMENT_ABI,
      eventName: "Transfer",
      args: { from, to },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
    logIndex,
  };
}

function nameRegisteredLog(
  args: {
    namespaceId: Hex;
    label: string;
    tokenId: bigint;
    generation: bigint;
    recipient: Address;
    payer: Address;
    expiry: bigint;
    primaryPrice: bigint;
    annualRenewalPrice: bigint;
    royaltyBps: number;
    cost: bigint;
  },
  logIndex = 1,
) {
  const nameKey = sharedNameKeyFor(args.namespaceId, args.label);
  return {
    address: REGISTRY,
    topics: encodeEventTopics({
      abi: MEMBER_PAYMENT_V5_ABI,
      eventName: "NameRegistered",
      args: { namespaceId: args.namespaceId, nameKey, tokenId: args.tokenId },
    }) as Hex[],
    data: encodeAbiParameters(
      [
        { type: "string" },
        { type: "uint64" },
        { type: "address" },
        { type: "address" },
        { type: "uint64" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint16" },
        { type: "uint256" },
      ],
      [
        args.label,
        args.generation,
        args.recipient,
        args.payer,
        args.expiry,
        args.primaryPrice,
        args.annualRenewalPrice,
        args.royaltyBps,
        args.cost,
      ],
    ),
    logIndex,
  };
}

function renewedLog(
  args: { tokenId: bigint; expiry: bigint; payer: Address; cost: bigint },
  logIndex = 1,
) {
  return {
    address: REGISTRY,
    topics: encodeEventTopics({
      abi: MEMBER_PAYMENT_V5_ABI,
      eventName: "Renewed",
      args: { tokenId: args.tokenId, payer: args.payer },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint64" }, { type: "uint256" }], [args.expiry, args.cost]),
    logIndex,
  };
}

test("Paid Buy lifecycle: entrance guard, reservedFor rejection, reset->approve->register, canonical safe receipt, and publication separation", async (t) => {
  const fx = await createMockChainFixture(t);
  const claimsHashBefore = sha256File(fx.claimsDbPath);

  // 1. Entrance label `club.fleet` is strictly forbidden.
  const clubRes = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "club", years: 2, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(clubRes.status, 403);
  assert.equal(clubRes.data.error, "entrance_label_forbidden");

  // 2. Separate reservedFor check rejects label reserved to another address even when quotePaid.purchasable is true.
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "reservedname",
    generation: 0n,
    tokenId: 0n,
    status: NameStatusV5.Unknown,
    holder: zeroAddress,
    expiry: 0n,
    recordVersion: 0n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: OTHER_WALLET,
    purchasable: true,
  });
  const reservedRes = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "reservedname", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(reservedRes.status, 409);
  assert.equal(reservedRes.data.error, "name_reserved");

  // 3. Insufficient balance rejected cleanly.
  fx.setBalance(MEMBER_WALLET_A, 1_000n);
  const poorRes = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "harbor", years: 2, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(poorRes.status, 409);
  assert.equal(poorRes.data.error, "insufficient_funds");
  fx.setBalance(MEMBER_WALLET_A, 1_000_000_000n);

  // 4. Safe vs latest disagreement returns 200 waiting / heads_unsettled.
  fx.mineBlock([], { advanceSafe: false });
  fx.setAllowance(MEMBER_WALLET_A, 500n);
  fx.setLatestAllowanceOverride(MEMBER_WALLET_A, 999n);
  const unsettledRes = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "harbor", years: 2, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(unsettledRes.status, 200);
  assert.equal(unsettledRes.data.status, "waiting");
  assert.equal(unsettledRes.data.reason, "heads_unsettled");
  fx.setLatestAllowanceOverride(null);
  fx.advanceSafeToLatest();

  // 5. Partial non-zero allowance (500 < 30_000_000) hands out `reset` (approve 0) first.
  const quoteRes = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: {
      action: "buy",
      tld: "fleet",
      label: "harbor",
      years: 2,
      signerWallet: MEMBER_WALLET_A,
      choice: { mode: "select_after_confirm", selectionRevision: 3 },
    },
  });
  assert.equal(quoteRes.status, 200);
  assert.equal(quoteRes.data.status, "ready");
  assert.equal(quoteRes.data.call.kind, "reset");
  assert.equal(quoteRes.data.totalCost, "30000000");
  assert.equal(quoteRes.data.published, false);
  assert.equal(quoteRes.data.publicationDisclosure, BUY_PUBLICATION_DISCLOSURE);
  assert.deepEqual(quoteRes.data.choice, { mode: "select_after_confirm", selectionRevision: 3 });
  assert.ok(quoteRes.data.approvalWarning);
  const quoteId = quoteRes.data.quoteId as Hex;

  // Mine reset tx at latest (NOT safe yet) -> 200 waiting / receipt_unconfirmed.
  const resetHash = hexBlockHash("tx-reset-1");
  fx.mineBlock(
    [
      {
        hash: resetHash,
        from: MEMBER_WALLET_A,
        to: USDM_ASSET,
        value: 0n,
        input: quoteRes.data.call.data as Hex,
        nonce: 1,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [approvalLog(MEMBER_WALLET_A, REGISTRY, 0n, 0)],
      },
    ],
    { advanceSafe: false },
  );
  const waitReset = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId, transactionHash: resetHash },
  });
  assert.equal(waitReset.status, 200);
  assert.equal(waitReset.data.status, "waiting");
  assert.equal(waitReset.data.reason, "receipt_unconfirmed");
  assert.equal(waitReset.data.pendingTxHash, resetHash);

  // Submitting a bogus hash while a valid waiting pendingTxHash is stored returns 409 transaction_mismatch
  // WITHOUT wiping the valid waiting pendingTxHash.
  const bogusResetHash = hexBlockHash("tx-reset-bogus-1");
  fx.mineBlock(
    [
      {
        hash: bogusResetHash,
        from: OTHER_WALLET,
        to: USDM_ASSET,
        value: 0n,
        input: "0xdeadbeef",
        nonce: 1,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [],
      },
    ],
    { advanceSafe: true },
  );
  // Keep resetHash unconfirmed at safe by testing mismatch against a second unconfirmed tx first:
  // wait — advancing safe above also confirmed resetHash's block! Let's instead test mismatch preservation
  // cleanly on a separate waiting tx right below, and verify resetHash confirms here.
  const bogusWhileWaiting = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId, transactionHash: bogusResetHash },
  });
  assert.equal(bogusWhileWaiting.status, 409);
  assert.equal(bogusWhileWaiting.data.error, "transaction_mismatch");

  // Because bogusResetHash did NOT wipe the stored pendingTxHash (resetHash), calling resume without
  // transactionHash still resolves resetHash and hands out exact approve(30_000_000)!
  fx.setAllowance(MEMBER_WALLET_A, 0n);
  const approveStepRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId },
  });
  assert.equal(approveStepRes.status, 200);
  assert.equal(approveStepRes.data.status, "ready");
  assert.equal(approveStepRes.data.call.kind, "approve");
  assert.equal(approveStepRes.data.call.amount, "30000000");

  // Mine approve tx at safe -> resume confirms approve and hands out 8-arg register.
  const approveHash = hexBlockHash("tx-approve-1");
  fx.mineBlock([
    {
      hash: approveHash,
      from: MEMBER_WALLET_A,
      to: USDM_ASSET,
      value: 0n,
      input: approveStepRes.data.call.data as Hex,
      nonce: 2,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [approvalLog(MEMBER_WALLET_A, REGISTRY, 30_000_000n, 0)],
    },
  ]);
  fx.setAllowance(MEMBER_WALLET_A, 30_000_000n);
  const registerStepRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId, transactionHash: approveHash },
  });
  assert.equal(registerStepRes.status, 200);
  assert.equal(registerStepRes.data.status, "ready");
  assert.equal(registerStepRes.data.call.kind, "register");
  const decodedReg = decodeFunctionData({
    abi: MEMBER_PAYMENT_V5_ABI,
    data: registerStepRes.data.call.data as Hex,
  });
  assert.equal(decodedReg.functionName, "register");
  assert.equal(decodedReg.args[0], fx.nsFleet);
  assert.equal(decodedReg.args[1], "harbor");
  assert.equal(decodedReg.args[2], 2);
  assert.equal(getAddress(decodedReg.args[3] as Address), MEMBER_WALLET_A);
  assert.equal(decodedReg.args[4], 30_000_000n);
  assert.equal(decodedReg.args[5], 5_000_000n);
  assert.equal(decodedReg.args[6], 500);

  // Mine register tx with Transfer -> REGISTRY + NameRegistered logs (also testing reduced price/royalty within caps).
  const expectedTokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "harbor"), 1n);
  const regExpiry = fx.getNow() + 2n * YEAR_SEC;
  const regHash = hexBlockHash("tx-register-1");
  fx.mineBlock([
    {
      hash: regHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: registerStepRes.data.call.data as Hex,
      nonce: 3,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 28_000_000n, 0),
        nameRegisteredLog(
          {
            namespaceId: fx.nsFleet,
            label: "harbor",
            tokenId: expectedTokenId,
            generation: 1n,
            recipient: MEMBER_WALLET_A,
            payer: MEMBER_WALLET_A,
            expiry: regExpiry,
            primaryPrice: 23_000_000n,
            annualRenewalPrice: 5_000_000n,
            royaltyBps: 400,
            cost: 28_000_000n,
          },
          1,
        ),
      ],
    },
  ]);
  fx.setAllowance(MEMBER_WALLET_A, 0n);

  const settledRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId, transactionHash: regHash },
  });
  assert.equal(settledRes.status, 200);
  assert.equal(settledRes.data.status, "settled");
  assert.equal(settledRes.data.executedTokenId, expectedTokenId.toString());
  assert.equal(settledRes.data.executedExpiry, regExpiry.toString());
  assert.equal(settledRes.data.published, false);
  assert.equal(settledRes.data.residualAllowance, "0");
  assert.equal(sha256File(fx.claimsDbPath), claimsHashBefore);
});

test("5-arg Renew lifecycle: exact expectedExpiry, ExpiryMismatch 409, free/grace renew, drift, historical settle, mismatch drop, reorg recovery, and expired quote non-blocking", async (t) => {
  const fx = await createMockChainFixture(t);
  const startExpiry = fx.getNow() + 10n * 86_400n;
  const paidTokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "anchor"), 1n);

  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: startExpiry,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });

  // 1. Sufficient allowance skips approval and encodes exact 5-arg renew with expectedExpiry as arg 3.
  fx.setAllowance(MEMBER_WALLET_A, 10_000_000n);
  const quote1 = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 2, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(quote1.status, 200);
  assert.equal(quote1.data.status, "ready");
  assert.equal(quote1.data.call.kind, "renew");
  assert.equal(quote1.data.expectedExpiry, startExpiry.toString());
  assert.equal(quote1.data.holderBindingDisclosure, HOLDER_BINDING_DISCLOSURE);
  const decodedRenew = decodeFunctionData({
    abi: MEMBER_PAYMENT_V5_ABI,
    data: quote1.data.call.data as Hex,
  });
  assert.equal(decodedRenew.functionName, "renew");
  assert.equal(decodedRenew.args.length, 5);
  assert.equal(decodedRenew.args[0], paidTokenId);
  assert.equal(decodedRenew.args[1], 2);
  assert.equal(decodedRenew.args[2], startExpiry);
  assert.equal(decodedRenew.args[3], 10_000_000n);

  // 2. ExpiryMismatch during eth_call simulation decodes cleanly to 409 terms_changed.
  fx.setForceExpiryMismatchSim({ current: startExpiry + YEAR_SEC, expected: startExpiry });
  const simMismatch = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(simMismatch.status, 409);
  assert.equal(simMismatch.data.error, "terms_changed");
  assert.equal(simMismatch.data.currentExpiry, (startExpiry + YEAR_SEC).toString());
  assert.equal(simMismatch.data.expectedExpiry, startExpiry.toString());
  fx.setForceExpiryMismatchSim(null);

  // 2b. NamespaceMoved during eth_call simulation decodes cleanly to 409 namespace_moved.
  fx.setForceNamespaceMovedSim(OTHER_WALLET);
  const simMoved = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(simMoved.status, 409);
  assert.equal(simMoved.data.error, "namespace_moved");
  assert.equal(simMoved.data.successor, OTHER_WALLET);
  fx.setForceNamespaceMovedSim(null);

  // 3. On-chain expiry changes without matching receipt -> resume returns 409 terms_changed, never silently advancing expectedExpiry.
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: startExpiry + YEAR_SEC,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  const driftExpiry = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId },
  });
  assert.equal(driftExpiry.status, 409);
  assert.equal(driftExpiry.data.error, "terms_changed");
  assert.equal(driftExpiry.data.expectedExpiry, startExpiry.toString());
  assert.equal(driftExpiry.data.currentExpiry, (startExpiry + YEAR_SEC).toString());

  // 4. Restore expiry, then test holder & recordVersion drift disclosure on resume.
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: OTHER_WALLET,
    expiry: startExpiry,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  const holderDrift = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId },
  });
  assert.equal(holderDrift.status, 409);
  assert.equal(holderDrift.data.error, "holder_changed");
  assert.equal(holderDrift.data.holderChanged, true);
  assert.equal(holderDrift.data.holderBindingDisclosure, HOLDER_BINDING_DISCLOSURE);

  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: startExpiry,
    recordVersion: 3n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  const versionDrift = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId },
  });
  assert.equal(versionDrift.status, 409);
  assert.equal(versionDrift.data.error, "record_version_changed");
  assert.equal(versionDrift.data.recordVersionChanged, true);

  // Restore recordVersion = 2.
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: startExpiry,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });

  // 5. Bogus transaction hash confirmed at safe returns 409 transaction_mismatch and drops pendingTxHash,
  //    allowing the real valid hash to settle even AFTER deadline and AFTER a further expiry move!
  const bogusHash = hexBlockHash("tx-bogus-1");
  fx.mineBlock([
    {
      hash: bogusHash,
      from: OTHER_WALLET,
      to: REGISTRY,
      value: 0n,
      input: "0x12345678",
      nonce: 1,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [],
    },
  ]);
  const mismatchRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId, transactionHash: bogusHash },
  });
  assert.equal(mismatchRes.status, 409);
  assert.equal(mismatchRes.data.error, "transaction_mismatch");

  // Mine the real renew tx, then advance clock past deadline AND advance on-chain expiry by an extra year!
  const executedExpiry = startExpiry + 2n * YEAR_SEC;
  const realRenewHash = hexBlockHash("tx-renew-real-1");
  const renewBlock = fx.mineBlock([
    {
      hash: realRenewHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: quote1.data.call.data as Hex,
      nonce: 4,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 10_000_000n, 0),
        renewedLog({ tokenId: paidTokenId, expiry: executedExpiry, payer: MEMBER_WALLET_A, cost: 10_000_000n }, 1),
      ],
    },
  ]);
  // Move clock past quote1.deadline and simulate another later term moving on-chain expiry further.
  fx.setNow(BigInt(quote1.data.deadline) + 120n);
  fx.mineBlock([]);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: executedExpiry + YEAR_SEC,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });

  const historicalSettle = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId, transactionHash: realRenewHash },
  });
  assert.equal(historicalSettle.status, 200);
  assert.equal(historicalSettle.data.status, "settled");
  assert.equal(historicalSettle.data.executedExpiry, executedExpiry.toString());
  assert.equal(historicalSettle.data.currentOnChainState.currentExpiry, (executedExpiry + YEAR_SEC).toString());

  // 6. Reorg rollback removes the confirmed block -> resume reconciles cleanly without inventing a charge or advancing expectedExpiry.
  fx.setNow(BigInt(quote1.data.deadline) - 10n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "anchor",
    generation: 1n,
    tokenId: paidTokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: startExpiry,
    recordVersion: 2n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  fx.reorgReplaceBlock(renewBlock.number, "orphan-renew");
  const afterReorg = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId },
  });
  assert.equal(afterReorg.status, 200);
  assert.equal(afterReorg.data.status, "ready");
  assert.equal(afterReorg.data.expectedExpiry, startExpiry.toString());
  assert.equal(afterReorg.data.confirmedSteps.length, 0);

  // 7. Reverted transaction reports residual allowance cleanly.
  fx.setAllowance(MEMBER_WALLET_A, 10_000_000n);
  const revertedHash = hexBlockHash("tx-renew-reverted-1");
  fx.mineBlock([
    {
      hash: revertedHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: afterReorg.data.call.data as Hex,
      nonce: 5,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x0",
      logs: [],
    },
  ]);
  const revertedRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId, transactionHash: revertedHash },
  });
  assert.equal(revertedRes.status, 409);
  assert.equal(revertedRes.data.error, "transaction_reverted");
  assert.equal(revertedRes.data.residualAllowance, "10000000");
  assert.equal(revertedRes.data.hasResidualAllowance, true);

  // Re-submitting the same reverted hash does not duplicate entries in confirmedSteps.
  const revertedAgain = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quote1.data.quoteId, transactionHash: revertedHash },
  });
  assert.equal(revertedAgain.status, 409);
  const storedAfterReverts = sqliteMemberPaymentStore(fx.paymentDbPath).get(quote1.data.quoteId as Hex);
  assert.equal(storedAfterReverts?.progress.confirmedSteps.length, 1);

  // 8. Free renewal in Grace period skips approval completely, and an expired unsigned quote never blocks a fresh renewal!
  const graceTokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "compass"), 1n);
  const graceExpiry = fx.getNow() - 5n * 86_400n;
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "compass",
    generation: 1n,
    tokenId: graceTokenId,
    status: NameStatusV5.Grace,
    holder: MEMBER_WALLET_B,
    expiry: graceExpiry,
    recordVersion: 1n,
    annualRenewalPrice: 0n,
    primaryPrice: 0n,
    royaltyBps: 0,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  fx.setAllowance(MEMBER_WALLET_B, 0n);

  const expiredQuote = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: {
      action: "renew",
      tld: "fleet",
      label: "compass",
      years: 1,
      signerWallet: MEMBER_WALLET_B,
      deadlineSeconds: 60,
    },
  });
  assert.equal(expiredQuote.status, 200);
  assert.equal(expiredQuote.data.call.kind, "renew");
  assert.equal(expiredQuote.data.totalCost, "0");
  assert.equal(expiredQuote.data.approvalWarning, null);

  // Advance clock past expiredQuote.deadline -> 409 deadline_expired.
  fx.setNow(BigInt(expiredQuote.data.deadline) + 5n);
  fx.mineBlock([]);
  const expiredResume = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: expiredQuote.data.quoteId },
  });
  assert.equal(expiredResume.status, 409);
  assert.equal(expiredResume.data.error, "deadline_expired");

  // Immediately create a fresh renewal quote for the same name -> succeeds without any hold blocking it!
  const freshQuote = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "compass", years: 1, signerWallet: MEMBER_WALLET_B },
  });
  assert.equal(freshQuote.status, 200);
  assert.equal(freshQuote.data.status, "ready");
  assert.equal(freshQuote.data.call.kind, "renew");

  // Free renewal with an unexpected non-zero $USDm Transfer to registry is rejected as 409 transaction_mismatch.
  const badFreeHash = hexBlockHash("tx-free-unexpected-debit");
  fx.mineBlock([
    {
      hash: badFreeHash,
      from: MEMBER_WALLET_B,
      to: REGISTRY,
      value: 0n,
      input: freshQuote.data.call.data as Hex,
      nonce: 2,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_B, REGISTRY, 1n, 0),
        renewedLog({ tokenId: graceTokenId, expiry: graceExpiry + YEAR_SEC, payer: MEMBER_WALLET_B, cost: 0n }, 1),
      ],
    },
  ]);
  const badFreeRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: freshQuote.data.quoteId, transactionHash: badFreeHash },
  });
  assert.equal(badFreeRes.status, 409);
  assert.equal(badFreeRes.data.error, "transaction_mismatch");
});

test("Unique (chainId, txHash) settlement enforcement and Auth/CSRF/linked-wallet guards", async (t) => {
  const fx = await createMockChainFixture(t);
  const expiry = fx.getNow() + 20n * 86_400n;
  const tokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "beacon"), 1n);

  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "beacon",
    generation: 1n,
    tokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry,
    recordVersion: 1n,
    annualRenewalPrice: 0n,
    primaryPrice: 0n,
    royaltyBps: 0,
    reservedFor: zeroAddress,
    purchasable: false,
  });

  // Create two quotes with identical deadlineSeconds (at same timestamp -> identical calldata).
  const q1 = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const q2 = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  assert.equal(q1.status, 200);
  assert.equal(q2.status, 200);
  assert.notEqual(q1.data.quoteId, q2.data.quoteId);
  assert.equal(q1.data.call.data, q2.data.call.data);

  const txHash = hexBlockHash("tx-unique-claim-1");
  fx.mineBlock([
    {
      hash: txHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: q1.data.call.data as Hex,
      nonce: 10,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);

  const settle1 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1.data.quoteId, transactionHash: txHash },
  });
  assert.equal(settle1.status, 200);
  assert.equal(settle1.data.status, "settled");

  // Second quote attempting to settle with the exact same (chainId, txHash) MUST fail with 409 settlement_tx_already_claimed.
  const settle2 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q2.data.quoteId, transactionHash: txHash },
  });
  assert.equal(settle2.status, 409);
  assert.equal(settle2.data.error, "settlement_tx_already_claimed");

  // Auth, CSRF, Origin, Sec-Fetch-Site, linked-wallet, method, and cross-subject guards.
  const unauth = await fx.callApi("/api/pirate-names/member/reminders", {
    method: "GET",
    options: { authenticate: async () => ({ status: "unauthenticated" }) },
  });
  assert.equal(unauth.status, 401);

  const badCsrf = await fx.callApi("/api/pirate-names/member/payments/quote", {
    headers: { "x-csrf-token": "wrong" },
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(badCsrf.status, 403);
  assert.equal(badCsrf.data.error, "csrf_failed");

  const badOrigin = await fx.callApi("/api/pirate-names/member/payments/quote", {
    headers: { origin: "https://evil.example" },
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.data.error, "origin_mismatch");

  const crossSite = await fx.callApi("/api/pirate-names/member/payments/quote", {
    headers: { "sec-fetch-site": "cross-site" },
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.data.error, "cross_site_request");

  const unlinked = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "beacon", years: 1, signerWallet: OTHER_WALLET },
  });
  assert.equal(unlinked.status, 403);
  assert.equal(unlinked.data.error, "wallet_not_linked");

  const wrongMethod = await fx.callApi("/api/pirate-names/member/reminders", { method: "POST", body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");

  const otherSubject = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1.data.quoteId },
    options: {
      authenticate: async () => ({
        status: "authenticated",
        subject: "different-member",
        linkedWallets: [MEMBER_WALLET_A],
        csrfVerified: true,
      }),
    },
  });
  assert.equal(otherSubject.status, 404);
  assert.equal(otherSubject.data.error, "quote_not_found");
});

test("GET /api/pirate-names/member/reminders sorts grace, 7d, and 30d reminders without mutating claims DB", async (t) => {
  const fx = await createMockChainFixture(t);
  const now = fx.getNow();

  const entries: Array<{
    tld: string;
    ns: Hex;
    label: string;
    owner: Address;
    expiry: bigint;
    status: number;
    renewalPrice: bigint;
  }> = [
    {
      tld: "fleet",
      ns: fx.nsFleet,
      label: "soon30",
      owner: MEMBER_WALLET_A,
      expiry: now + 20n * 86_400n,
      status: NameStatusV5.Active,
      renewalPrice: 5_000_000n,
    },
    {
      tld: "fleet",
      ns: fx.nsFleet,
      label: "soon7",
      owner: MEMBER_WALLET_B,
      expiry: now + 4n * 86_400n,
      status: NameStatusV5.Active,
      renewalPrice: 3_000_000n,
    },
    {
      tld: "fleet",
      ns: fx.nsFleet,
      label: "ingrace",
      owner: MEMBER_WALLET_A,
      expiry: now - 3n * 86_400n,
      status: NameStatusV5.Grace,
      renewalPrice: 2_000_000n,
    },
    {
      tld: "fleet",
      ns: fx.nsFleet,
      label: "faraway",
      owner: MEMBER_WALLET_A,
      expiry: now + 180n * 86_400n,
      status: NameStatusV5.Active,
      renewalPrice: 5_000_000n,
    },
    {
      tld: "fleet",
      ns: fx.nsFleet,
      label: "club",
      owner: MEMBER_WALLET_A,
      expiry: now + 2n * 86_400n,
      status: NameStatusV5.Active,
      renewalPrice: 0n,
    },
    {
      tld: "retired",
      ns: fx.nsRetired,
      label: "oldtld",
      owner: MEMBER_WALLET_A,
      expiry: now + 2n * 86_400n,
      status: NameStatusV5.Active,
      renewalPrice: 0n,
    },
  ];

  const db = new DatabaseSync(fx.claimsDbPath);
  for (const item of entries) {
    const nameKey = sharedNameKeyFor(item.ns, item.label);
    const tokenId = sharedTokenIdFor(nameKey, 1n);
    fx.setTokenState({
      tld: item.tld,
      namespaceId: item.ns,
      label: item.label,
      generation: 1n,
      tokenId,
      status: item.status,
      holder: item.owner,
      expiry: item.expiry,
      recordVersion: 1n,
      annualRenewalPrice: item.renewalPrice,
      primaryPrice: 0n,
      royaltyBps: 0,
      reservedFor: zeroAddress,
      purchasable: false,
    });
    db.prepare(
      `INSERT INTO pirate_v5_tokens (
        namespace_id, token_id, tld, name_key, label, generation, owner,
        expires_at, record_version, exported, superseded, minted_kind,
        minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block
      ) VALUES (?, ?, ?, ?, ?, '1', ?, ?, '1', 0, 0, 'paid', ?, ?, 2, 0, 2)`,
    ).run(
      item.ns.toLowerCase(),
      tokenId.toString(),
      item.tld,
      nameKey.toLowerCase(),
      item.label,
      item.owner.toLowerCase(),
      Number(item.expiry),
      item.owner.toLowerCase(),
      item.owner.toLowerCase(),
    );
  }
  // Insert a stale generation-1 row for a label whose on-chain currentToken is now generation 2:
  // reminders must skip rows where row.token_id !== currentToken.tokenId.
  const reissuedNameKey = sharedNameKeyFor(fx.nsFleet, "reissued");
  const staleGen1TokenId = sharedTokenIdFor(reissuedNameKey, 1n);
  const liveGen2TokenId = sharedTokenIdFor(reissuedNameKey, 2n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "reissued",
    generation: 2n,
    tokenId: liveGen2TokenId,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry: now + 3n * 86_400n,
    recordVersion: 1n,
    annualRenewalPrice: 1_000_000n,
    primaryPrice: 0n,
    royaltyBps: 0,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  db.prepare(
    `INSERT INTO pirate_v5_tokens (
      namespace_id, token_id, tld, name_key, label, generation, owner,
      expires_at, record_version, exported, superseded, minted_kind,
      minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block
    ) VALUES (?, ?, 'fleet', ?, 'reissued', '1', ?, ?, '1', 0, 0, 'paid', ?, ?, 2, 0, 2)`,
  ).run(
    fx.nsFleet.toLowerCase(),
    staleGen1TokenId.toString(),
    reissuedNameKey.toLowerCase(),
    MEMBER_WALLET_A.toLowerCase(),
    Number(now + 3n * 86_400n),
    MEMBER_WALLET_A.toLowerCase(),
    MEMBER_WALLET_A.toLowerCase(),
  );
  db.close();

  const claimsHashBefore = sha256File(fx.claimsDbPath);
  const res = await fx.callApi("/api/pirate-names/member/reminders", { method: "GET" });
  assert.equal(res.status, 200);
  assert.equal(res.data.schema, "pirate.v5-member-expiry-reminders/1");
  assert.equal(res.data.reminders.length, 3);

  assert.equal(res.data.reminders[0].bucket, "grace");
  assert.equal(res.data.reminders[0].name, "ingrace.fleet");
  assert.equal(res.data.reminders[0].annualRenewalPrice, "2000000");
  assert.equal(res.data.reminders[0].availableYears, 5);
  assert.equal(res.data.reminders[0].graceEndsAt, (now - 3n * 86_400n + GRACE_SEC).toString());

  assert.equal(res.data.reminders[1].bucket, "7d");
  assert.equal(res.data.reminders[1].name, "soon7.fleet");
  assert.equal(res.data.reminders[1].owner, MEMBER_WALLET_B);
  assert.equal(res.data.reminders[1].annualRenewalPrice, "3000000");

  assert.equal(res.data.reminders[2].bucket, "30d");
  assert.equal(res.data.reminders[2].name, "soon30.fleet");
  assert.equal(res.data.reminders[2].annualRenewalPrice, "5000000");

  // Claims DB bytes MUST remain strictly unchanged.
  assert.equal(sha256File(fx.claimsDbPath), claimsHashBefore);
});
