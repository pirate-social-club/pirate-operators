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
  createWalletClient,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeDeployData,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  getContractAddress,
  hexToBytes,
  http,
  keccak256,
  numberToHex,
  stringToHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  BUY_PUBLICATION_DISCLOSURE,
  ERC20_PAYMENT_ABI,
  HOLDER_BINDING_DISCLOSURE,
  MEMBER_PAYMENT_V5_ABI,
  decodeSimulationFailure,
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
  const receiptBlockHashOverrides = new Map<string, Hex>();
  let dropSafeAfter: number | null = null;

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
      if (decoded.functionName === "decimals") {
        return { result: encodeFunctionResult({ abi: ERC20_PAYMENT_ABI, functionName: "decimals", result: 6 }) };
      }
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
            const [ns, label] = decoded.args as readonly [Hex, string];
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
            const [ns, label] = decoded.args as readonly [Hex, string];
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
            const [ns, label, yrs] = decoded.args as readonly [Hex, string, number];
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
            const [tokenId] = decoded.args as readonly [bigint];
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
            const [tokenId] = decoded.args as readonly [bigint];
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
            const [tokenId] = decoded.args as readonly [bigint];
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
            const [tokenId] = decoded.args as readonly [bigint];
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
            const [tokenId] = decoded.args as readonly [bigint];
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
            const [ns, label] = decoded.args as readonly [Hex, string];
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
            const [tokenId, , expectedExpiry] = decoded.args as readonly [bigint, number, bigint];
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
          if (params[0] === "safe" && dropSafeAfter !== null) {
            if (dropSafeAfter <= 0) return { jsonrpc: "2.0", id: rpc.id, result: null };
            dropSafeAfter--;
          }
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
          const overrideBlockHash = receiptBlockHashOverrides.get(tx.hash.toLowerCase()) ?? tx.blockHash;
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              transactionHash: tx.hash,
              transactionIndex: numberToHex(tx.transactionIndex),
              blockHash: overrideBlockHash,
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
    setSafeBlockNumber: (n: bigint) => {
      safeBlockNumber = n;
    },
    getSafeBlockNumber: () => safeBlockNumber,
    source,
    expectedSourceSha256,
    rpcUrl,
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
    setReceiptBlockHashOverride: (txHash: Hex, blockHash: Hex | null) => {
      if (blockHash === null) receiptBlockHashOverrides.delete(txHash.toLowerCase());
      else receiptBlockHashOverrides.set(txHash.toLowerCase(), blockHash);
    },
    setDropSafeAfter: (count: number | null) => {
      dropSafeAfter = count;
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

  // Mine an unrelated bogus tx at safe BEFORE resetHash, then mine resetHash above safe (unconfirmed).
  const bogusResetHash = hexBlockHash("tx-reset-bogus-1");
  fx.mineBlock([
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
  ]);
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

  // Submitting bogusResetHash (confirmed at safe as a mismatch) while resetHash is still waiting above safe
  // returns 409 transaction_mismatch WITHOUT wiping the valid waiting resetHash.
  const bogusWhileWaiting = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId, transactionHash: bogusResetHash },
  });
  assert.equal(bogusWhileWaiting.status, 409);
  assert.equal(bogusWhileWaiting.data.error, "transaction_mismatch");

  // Advance safe and update allowance to 0 -> calling resume without transactionHash still resolves the
  // preserved resetHash and hands out exact approve(30_000_000)!
  fx.advanceSafeToLatest();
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
  assert.ok(decodedReg.args);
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
  assert.ok(decodedRenew.args);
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

  // 6. Reorg rollback removes the confirmed block -> permanent claim stays intact, resume returns waiting (NEVER settled!),
  //    and re-including the same tx as reverted on the new fork returns 409 transaction_reverted!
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
  assert.equal(afterReorg.data.status, "waiting");
  assert.equal(afterReorg.data.reason, "receipt_unconfirmed");
  assert.equal(afterReorg.data.claimedPaymentTxHash, realRenewHash);

  // 7. Reverted transaction on an unclaimed quote reports residual allowance cleanly and deduplicates confirmedSteps.
  fx.setAllowance(MEMBER_WALLET_A, 10_000_000n);
  const quoteRev = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 2, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(quoteRev.status, 200);
  const revertedHash = hexBlockHash("tx-renew-reverted-1");
  fx.mineBlock([
    {
      hash: revertedHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: quoteRev.data.call.data as Hex,
      nonce: 5,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x0",
      logs: [],
    },
  ]);
  const revertedRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quoteRev.data.quoteId, transactionHash: revertedHash },
  });
  assert.equal(revertedRes.status, 409);
  assert.equal(revertedRes.data.error, "transaction_reverted");
  assert.equal(revertedRes.data.residualAllowance, "10000000");
  assert.equal(revertedRes.data.hasResidualAllowance, true);

  // Re-submitting the same reverted hash does not duplicate entries in confirmedSteps.
  const revertedAgain = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: quoteRev.data.quoteId, transactionHash: revertedHash },
  });
  assert.equal(revertedAgain.status, 409);
  const storedAfterReverts = sqliteMemberPaymentStore(fx.paymentDbPath).get(quoteRev.data.quoteId as Hex);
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

test("Live Anvil V5: paid buy, rollback replays in both orders, empty-DB restart ExpiryMismatch, free/grace/expired renew, export ordering, and reminders", { timeout: 180_000 }, async (t) => {
  clearVerifiedV4DeploymentCache();
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());

  const dir = mkdtempSync(join(tmpdir(), "member-payment-c3-anvil-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  let paymentDbPath = join(dir, "member-payments.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mockUsdc = JSON.parse(
    readFileSync(new URL("../fixtures/hns-v4-mock-usdc.json", import.meta.url), "utf8"),
  ) as { abi: Abi };

  const chain = defineChain({
    id: 31337,
    name: "pirate-v5-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [stack.rpcUrl] } },
  });
  const walletFor = (account: typeof stack.accounts.memberA) =>
    createWalletClient({ chain, account, transport: http(stack.rpcUrl) });
  const adminWallet = walletFor(stack.accounts.admin);
  const memberAWallet = walletFor(stack.accounts.memberA);
  const memberBWallet = walletFor(stack.accounts.memberB);
  const memberA = getAddress(stack.accounts.memberA.address);
  const memberB = getAddress(stack.accounts.memberB.address);
  const payee = getAddress(stack.accounts.payeeB.address);
  const treasury = getAddress(stack.accounts.treasury.address);

  const { namespaceId: nsFleet } = await stack.admitTld({
    tld: "fleet",
    communityId: COMMUNITY_ID,
    authTag: "c3-fleet",
    scopeTag: "c3-fleet",
    payeeAddress: payee,
    royaltyBps: 500,
    salesEnabled: true,
    authorityLifetimeSeconds: 30n * 86_400n,
    reservedLabels: ["club"],
    premiumLabels: [
      { label: "harbor", price: 25_000_000n, renewalPrice: 5_000_000n },
      { label: "anchor", price: 10_000_000n, renewalPrice: 5_000_000n },
      { label: "freegrace", price: 1_000_000n, renewalPrice: 0n },
      { label: "expafter", price: 1_000_000n, renewalPrice: 2_000_000n },
      { label: "expbefore", price: 1_000_000n, renewalPrice: 2_000_000n },
      { label: "remgrace", price: 1_000_000n, renewalPrice: 2_000_000n },
      { label: "rem7d", price: 1_000_000n, renewalPrice: 3_000_000n },
      { label: "rem30d", price: 1_000_000n, renewalPrice: 4_000_000n },
      { label: "remfar", price: 1_000_000n, renewalPrice: 5_000_000n },
    ],
  });

  // Initialize local read-only claims SQLite DB bound to this Anvil deployment.
  const initClaimsDb = new DatabaseSync(claimsDbPath);
  initClaimsDb.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  initClaimsDb
    .prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(COMMUNITY_ID, 31337, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  initClaimsDb
    .prepare(
      `INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
       VALUES ('fleet', ?, 0, 1, 0, 1, 0)`,
    )
    .run(nsFleet);
  initClaimsDb.close();

  // Mint $USDm to memberA and memberB.
  for (const recipient of [memberA, memberB]) {
    const h = await adminWallet.writeContract({
      address: stack.paymentToken,
      abi: mockUsdc.abi,
      functionName: "mint",
      args: [recipient, 500_000_000n],
    });
    const r = await stack.publicClient.waitForTransactionReceipt({ hash: h });
    assert.equal(r.status, "success");
  }
  await stack.settle();

  const readUsdmBalance = (acct: Address) =>
    stack.publicClient.readContract({
      address: stack.paymentToken,
      abi: ERC20_PAYMENT_ABI,
      functionName: "balanceOf",
      args: [acct],
    }) as Promise<bigint>;
  const readOwed = (acct: Address) =>
    stack.publicClient.readContract({
      address: stack.registry,
      abi: sharedRegistryV4Abi,
      functionName: "owedBalance",
      args: [acct],
    }) as Promise<bigint>;
  const totalRevenue = async () => (await readOwed(payee)) + (await readOwed(treasury));
  const readExpiry = (tokenId: bigint) =>
    stack.publicClient.readContract({
      address: stack.registry,
      abi: MEMBER_PAYMENT_V5_ABI,
      functionName: "expiresAt",
      args: [tokenId],
    }) as Promise<bigint>;

  async function callLiveApi(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      subject?: string;
      linkedWallets?: readonly Address[];
      storePath?: string;
    } = {},
  ) {
    const method = init.method ?? "POST";
    const req = new Request(`${ORIGIN}${path}`, {
      method,
      headers:
        method === "POST"
          ? {
              "content-type": "application/json",
              origin: ORIGIN,
              "sec-fetch-site": "same-origin",
              "x-csrf-token": "live-csrf",
            }
          : {},
      body: method === "POST" && init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const res = await memberPaymentApi(req, {
      claimsDbPath,
      communityId: COMMUNITY_ID,
      sourceOptions: { ...(await stack.sourceOptions()), cacheVerifiedDeployment: true },
      store: sqliteMemberPaymentStore(init.storePath ?? paymentDbPath),
      entranceLabel: (tld) => (tld === "fleet" ? "club" : null),
      authenticate: async () => ({
        status: "authenticated",
        subject: init.subject ?? "live-member-1",
        linkedWallets: init.linkedWallets ?? [memberA, memberB],
        csrfVerified: true,
      }),
      verifyCsrf: async (r) => r.headers.get("x-csrf-token") === "live-csrf",
      expectedOrigin: ORIGIN,
    });
    assert.ok(res);
    return { status: res.status, data: JSON.parse(await res.text()) };
  }

  async function sendUnsignedCall(
    signer: ReturnType<typeof walletFor>,
    call: { to: Address; data: Hex },
    expectSuccess = true,
  ) {
    const hash = await signer.sendTransaction({
      to: call.to,
      data: call.data,
      value: 0n,
      gas: 1_500_000n,
    });
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
    if (expectSuccess) assert.equal(receipt.status, "success", `tx ${hash} reverted unexpectedly`);
    return { hash, receipt };
  }

  // 1. Live Paid Buy (`register`): partial allowance -> reset -> approve -> register -> canonical safe settlement.
  const claimsHashStart = sha256File(claimsDbPath);
  const partialApproveHash = await memberAWallet.writeContract({
    address: stack.paymentToken,
    abi: ERC20_PAYMENT_ABI,
    functionName: "approve",
    args: [stack.registry, 1_000n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: partialApproveHash });
  await stack.settle();

  const buyBalBefore = await readUsdmBalance(memberA);
  const buyRevBefore = await totalRevenue();
  const buyQuote = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: {
      action: "buy",
      tld: "fleet",
      label: "harbor",
      years: 2,
      signerWallet: memberA,
      choice: { mode: "select_after_confirm", selectionRevision: 1 },
    },
  });
  assert.equal(buyQuote.status, 200);
  assert.equal(buyQuote.data.status, "ready");
  assert.equal(buyQuote.data.call.kind, "reset");
  assert.equal(buyQuote.data.totalCost, "30000000");
  assert.equal(buyQuote.data.published, false);

  const resetTx = await sendUnsignedCall(memberAWallet, buyQuote.data.call);
  await stack.settle();
  const buyStep2 = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: buyQuote.data.quoteId, transactionHash: resetTx.hash },
  });
  assert.equal(buyStep2.status, 200);
  assert.equal(buyStep2.data.call.kind, "approve");
  assert.equal(buyStep2.data.call.amount, "30000000");

  const approveTx = await sendUnsignedCall(memberAWallet, buyStep2.data.call);
  await stack.settle();
  const buyStep3 = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: buyQuote.data.quoteId, transactionHash: approveTx.hash },
  });
  assert.equal(buyStep3.status, 200);
  assert.equal(buyStep3.data.call.kind, "register");

  const registerTx = await sendUnsignedCall(memberAWallet, buyStep3.data.call);
  await stack.settle();
  const buySettled = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: buyQuote.data.quoteId, transactionHash: registerTx.hash },
  });
  assert.equal(buySettled.status, 200);
  assert.equal(buySettled.data.status, "settled");
  assert.equal(buySettled.data.published, false);
  assert.equal(buyBalBefore - (await readUsdmBalance(memberA)), 30_000_000n);
  assert.equal((await totalRevenue()) - buyRevBefore, 30_000_000n);
  assert.equal(sha256File(claimsDbPath), claimsHashStart);

  // 2. Live 5-arg Renew rollback replays in BOTH mining orders + empty-SQLite-DB restart replay.
  // Gift `anchor.fleet` (annualRenewalPrice = 5_000_000) to memberA.
  await stack.writeReg(0, "gift", [nsFleet, "anchor", memberA]);
  await stack.settle();
  const anchorTokenId = sharedTokenIdFor(sharedNameKeyFor(nsFleet, "anchor"), 1n);
  const anchorE0 = await readExpiry(anchorTokenId);

  // Create two distinct 1-year quotes qA (deadlineSeconds=600) and qB (deadlineSeconds=900) from the exact same E0.
  const qA = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberA, deadlineSeconds: 600 },
  });
  const qB = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberA, deadlineSeconds: 900 },
  });
  assert.equal(qA.status, 200);
  assert.equal(qB.status, 200);
  assert.equal(qA.data.call.kind, "approve");
  assert.equal(qB.data.call.kind, "approve");
  assert.equal(qA.data.expectedExpiry, anchorE0.toString());
  assert.equal(qB.data.expectedExpiry, anchorE0.toString());

  // Snapshot before any approval/renewal so we can replay both mining orders cleanly.
  let snapBaseline = await stack.testClient.snapshot();

  // Helper to obtain the renew calldata for a quote after approving.
  const approveA = qA.data.call as { to: Address; data: Hex };
  const approveB = qB.data.call as { to: Address; data: Hex };

  // Extract renew calldata for both qA and qB on a temporary branch, then revert to snapBaseline.
  const tempApprove = await sendUnsignedCall(memberAWallet, approveA);
  await stack.settle();
  const qAReady = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qA.data.quoteId, transactionHash: tempApprove.hash },
  });
  const qBReady = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qB.data.quoteId },
  });
  assert.equal(qAReady.data.call.kind, "renew");
  assert.equal(qBReady.data.call.kind, "renew");
  const renewCallA = qAReady.data.call as { to: Address; data: Hex };
  const renewCallB = qBReady.data.call as { to: Address; data: Hex };

  // Replay Order 1 (A then B) and Order 2 (B then A) with repeated approve+renew pairs.
  for (const [firstName, firstApprove, firstRenew, secondApprove, secondRenew] of [
    ["A-then-B", approveA, renewCallA, approveB, renewCallB],
    ["B-then-A", approveB, renewCallB, approveA, renewCallA],
  ] as const) {
    await stack.testClient.revert({ id: snapBaseline });
    snapBaseline = await stack.testClient.snapshot();
    const bal0 = await readUsdmBalance(memberA);
    const rev0 = await totalRevenue();

    await sendUnsignedCall(memberAWallet, firstApprove);
    await sendUnsignedCall(memberAWallet, firstRenew);
    assert.equal(await readExpiry(anchorTokenId), anchorE0 + YEAR_SEC, `${firstName}: first renew extends once`);

    // Second approve succeeds, but second renew MUST revert on-chain with ExpiryMismatch(anchorE0 + YEAR, anchorE0)!
    await sendUnsignedCall(memberAWallet, secondApprove);
    const simErr = await stack.publicClient
      .call({ account: memberA, to: secondRenew.to, data: secondRenew.data })
      .then(() => null, (err: unknown) => err);
    assert.ok(simErr, `${firstName}: second renew must revert`);
    const secondAttempt = await sendUnsignedCall(memberAWallet, secondRenew, false);
    assert.equal(secondAttempt.receipt.status, "reverted", `${firstName}: second renew tx must revert`);

    assert.equal(await readExpiry(anchorTokenId), anchorE0 + YEAR_SEC, `${firstName}: strictly 1 extension`);
    assert.equal(bal0 - (await readUsdmBalance(memberA)), 5_000_000n, `${firstName}: strictly 1 USDm debit`);
    assert.equal((await totalRevenue()) - rev0, 5_000_000n, `${firstName}: strictly 1 revenue credit`);
  }

  // Case B: Sufficient existing allowance + empty-SQLite-DB restart replay + genuine second renewal.
  await stack.testClient.revert({ id: snapBaseline });
  const bigApproveHash = await memberAWallet.writeContract({
    address: stack.paymentToken,
    abi: ERC20_PAYMENT_ABI,
    functionName: "approve",
    args: [stack.registry, 100_000_000n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: bigApproveHash });
  await stack.settle();

  const balBeforeEmptyDb = await readUsdmBalance(memberA);
  const revBeforeEmptyDb = await totalRevenue();
  const emptyDb1 = join(dir, "empty-restart-1.sqlite");
  const qFirst = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberA },
    storePath: emptyDb1,
  });
  assert.equal(qFirst.status, 200);
  assert.equal(qFirst.data.call.kind, "renew");
  await sendUnsignedCall(memberAWallet, qFirst.data.call);
  await stack.settle();

  // Simulate server restart with a brand-new empty SQLite payment DB; replaying qFirst's signed calldata
  // STILL reverts on-chain with ExpiryMismatch!
  const emptyDb2 = join(dir, "empty-restart-2.sqlite");
  const replayAfterWipe = await sendUnsignedCall(memberAWallet, qFirst.data.call, false);
  assert.equal(replayAfterWipe.receipt.status, "reverted");
  assert.equal(await readExpiry(anchorTokenId), anchorE0 + YEAR_SEC);
  assert.equal(balBeforeEmptyDb - (await readUsdmBalance(memberA)), 5_000_000n);
  assert.equal((await totalRevenue()) - revBeforeEmptyDb, 5_000_000n);

  // Verify the exact ExpiryMismatch custom error from real V5 via eth_call using our error decoder.
  try {
    await stack.publicClient.call({ account: memberA, to: qFirst.data.call.to, data: qFirst.data.call.data });
    assert.fail("expected ExpiryMismatch revert");
  } catch (err) {
    const decoded = decodeSimulationFailure(err);
    assert.deepEqual(decoded, {
      kind: "expiry_mismatch",
      currentExpiry: anchorE0 + YEAR_SEC,
      expectedExpiry: anchorE0,
    });
  }

  // Genuinely new reviewed renewal on the fresh empty DB succeeds (extends to E0 + 2 * YEAR).
  const qGenuineSecond = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "anchor", years: 1, signerWallet: memberA },
    storePath: emptyDb2,
  });
  assert.equal(qGenuineSecond.status, 200);
  assert.equal(qGenuineSecond.data.expectedExpiry, (anchorE0 + YEAR_SEC).toString());
  const txSecond = await sendUnsignedCall(memberAWallet, qGenuineSecond.data.call);
  await stack.settle();
  const settledSecond = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qGenuineSecond.data.quoteId, transactionHash: txSecond.hash },
    storePath: emptyDb2,
  });
  assert.equal(settledSecond.status, 200);
  assert.equal(settledSecond.data.status, "settled");
  assert.equal(await readExpiry(anchorTokenId), anchorE0 + 2n * YEAR_SEC);

  // 3. Export ordering (`renew` before `export` preserves extended date; `export` before `renew` leaves token ineligible).
  await stack.writeReg(0, "gift", [nsFleet, "expafter", memberA]);
  await stack.writeReg(0, "gift", [nsFleet, "expbefore", memberA]);
  await stack.settle();
  const expAfterTokenId = sharedTokenIdFor(sharedNameKeyFor(nsFleet, "expafter"), 1n);
  const expBeforeTokenId = sharedTokenIdFor(sharedNameKeyFor(nsFleet, "expbefore"), 1n);
  const expAfterE0 = await readExpiry(expAfterTokenId);

  // Install minimal 19-byte EVM successor contract that stores onExported arg 5 (`expiry` at 0xa4) in slot 0
  // and returns `onExported.selector`.
  const mockSuccessorAddr: Address = getAddress("0x000000000000000000000000000000000000beef");
  await stack.testClient.setCode({
    address: mockSuccessorAddr,
    bytecode: "0x60a4355f555f3560e01c60e01b5f5260205ff3",
  });
  await stack.writeReg(0, "proposeSuccessor", [nsFleet, mockSuccessorAddr]);
  const timelockDelay = (await stack.publicClient.readContract({
    address: stack.registry,
    abi: sharedRegistryV4Abi,
    functionName: "TIMELOCK_DELAY",
  })) as bigint;
  await stack.testClient.increaseTime({ seconds: Number(timelockDelay) + 10 });
  await stack.settle();
  await stack.writeReg(0, "activateSuccessor", [nsFleet]);
  await stack.settle();

  // Renew `expafter` FIRST, then export -> successor receives extended expiry (expAfterE0 + YEAR).
  const qExpAfter = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "expafter", years: 1, signerWallet: memberA },
    storePath: emptyDb2,
  });
  assert.equal(qExpAfter.status, 200);
  await sendUnsignedCall(memberAWallet, qExpAfter.data.call);
  await stack.settle();
  const exportAfterHash = await memberAWallet.writeContract({
    address: stack.registry,
    abi: sharedRegistryV4Abi,
    functionName: "exportToken",
    args: [expAfterTokenId],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: exportAfterHash });
  await stack.settle();
  const exportedExpirySlot = await stack.publicClient.getStorageAt({
    address: mockSuccessorAddr,
    slot: `0x${"00".repeat(32)}`,
  });
  assert.equal(BigInt(exportedExpirySlot ?? "0x0"), expAfterE0 + YEAR_SEC);

  // Export `expbefore` FIRST -> C3 renew quote rejects with 409 not_renewable (Exported = 5).
  const exportBeforeHash = await memberAWallet.writeContract({
    address: stack.registry,
    abi: sharedRegistryV4Abi,
    functionName: "exportToken",
    args: [expBeforeTokenId],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: exportBeforeHash });
  await stack.settle();
  const qExpBefore = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "expbefore", years: 1, signerWallet: memberA },
    storePath: emptyDb2,
  });
  assert.equal(qExpBefore.status, 409);
  assert.equal(qExpBefore.data.error, "not_renewable");
  assert.equal(qExpBefore.data.statusCode, NameStatusV5.Exported);

  // 4. Free renewal in Grace period + expired unsigned quote non-blocking + live reminders (grace / 7d / 30d).
  // Admit a fresh TLD `cove` (no active successor) to gift `freegrace` + reminder names with staggered expiries.
  const { namespaceId: nsCove } = await stack.admitTld({
    tld: "cove",
    communityId: COMMUNITY_ID,
    authTag: "c3-cove",
    scopeTag: "c3-cove",
    payeeAddress: payee,
    salesEnabled: true,
    authorityLifetimeSeconds: 30n * 86_400n,
    reservedLabels: ["club"],
    premiumLabels: [
      { label: "freegrace", price: 1_000_000n, renewalPrice: 0n },
      { label: "remgrace", price: 1_000_000n, renewalPrice: 2_000_000n },
      { label: "rem7d", price: 1_000_000n, renewalPrice: 3_000_000n },
      { label: "rem30d", price: 1_000_000n, renewalPrice: 4_000_000n },
      { label: "remfar", price: 1_000_000n, renewalPrice: 0n },
    ],
  });

  // Gift `freegrace`, `remgrace`, and `remfar` at T0 (renew `remfar` +1y so it stays >30d out).
  await stack.writeReg(0, "gift", [nsCove, "freegrace", memberB]);
  await stack.writeReg(0, "gift", [nsCove, "remgrace", memberA]);
  await stack.writeReg(0, "gift", [nsCove, "remfar", memberA]);
  await stack.settle();
  const freeGraceTokenId = sharedTokenIdFor(sharedNameKeyFor(nsCove, "freegrace"), 1n);
  const remFarTokenId = sharedTokenIdFor(sharedNameKeyFor(nsCove, "remfar"), 1n);
  const remFarE0 = await readExpiry(remFarTokenId);
  const remFarRenewHash = await memberAWallet.writeContract({
    address: stack.registry,
    abi: MEMBER_PAYMENT_V5_ABI,
    functionName: "renew",
    args: [remFarTokenId, 1, remFarE0, 0n, (await stack.currentNow()) + 600n],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: remFarRenewHash });
  await stack.settle();

  // Create an unsigned renewal quote for `freegrace` with deadlineSeconds=60 and let it expire.
  const expiredUnsigned = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "cove", label: "freegrace", years: 1, signerWallet: memberB, deadlineSeconds: 60 },
    storePath: emptyDb2,
  });
  // `cove` is not yet in claimsDb; insert `cove` first!
  assert.equal(expiredUnsigned.status, 404);

  const addCoveDb = new DatabaseSync(claimsDbPath);
  addCoveDb
    .prepare(
      `INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
       VALUES ('cove', ?, 1, 1, 0, 1, 0)`,
    )
    .run(nsCove);
  addCoveDb.close();

  const expiredFreeQuote = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "cove", label: "freegrace", years: 1, signerWallet: memberB, deadlineSeconds: 60 },
    storePath: emptyDb2,
  });
  assert.equal(expiredFreeQuote.status, 200);
  assert.equal(expiredFreeQuote.data.totalCost, "0");
  assert.equal(expiredFreeQuote.data.call.kind, "renew");

  // Advance 10 days (within 30d authority) -> gift rem7d; advance 15 more days (25d < 30d) -> gift rem30d.
  await stack.testClient.increaseTime({ seconds: 10 * 86_400 });
  await stack.settle();
  // Confirm expiredFreeQuote returns 409 deadline_expired now.
  const expiredFreeResume = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: expiredFreeQuote.data.quoteId },
    storePath: emptyDb2,
  });
  assert.equal(expiredFreeResume.status, 409);
  assert.equal(expiredFreeResume.data.error, "deadline_expired");

  await stack.writeReg(0, "gift", [nsCove, "rem7d", memberB]);
  await stack.testClient.increaseTime({ seconds: 15 * 86_400 });
  await stack.settle();
  await stack.writeReg(0, "gift", [nsCove, "rem30d", memberA]);
  await stack.settle();

  // Warp forward 345 days (total ~370 days since T0):
  // - `freegrace` & `remgrace` are ~5 days past expiry (Grace!)
  // - `rem7d` has ~5 days remaining (`7d`)
  // - `rem30d` has ~20 days remaining (`30d`)
  // - `remfar` has ~360 days remaining (excluded!)
  await stack.testClient.increaseTime({ seconds: 345 * 86_400 });
  await stack.settle();

  // Fresh free renewal in Grace period succeeds on-chain even though expiredFreeQuote expired earlier!
  const graceRenewQuote = await callLiveApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "cove", label: "freegrace", years: 1, signerWallet: memberB },
    storePath: emptyDb2,
  });
  assert.equal(graceRenewQuote.status, 200);
  assert.equal(graceRenewQuote.data.totalCost, "0");
  assert.equal(graceRenewQuote.data.call.kind, "renew");
  const graceTx = await sendUnsignedCall(memberBWallet, graceRenewQuote.data.call);
  await stack.settle();
  const graceSettled = await callLiveApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: graceRenewQuote.data.quoteId, transactionHash: graceTx.hash },
    storePath: emptyDb2,
  });
  assert.equal(graceSettled.status, 200);
  assert.equal(graceSettled.data.status, "settled");
  const [, , freeGraceStatusAfter] = (await stack.publicClient.readContract({
    address: stack.registry,
    abi: MEMBER_PAYMENT_V5_ABI,
    functionName: "currentToken",
    args: [nsCove, "freegrace"],
  })) as readonly [bigint, bigint, number];
  assert.equal(Number(freeGraceStatusAfter), NameStatusV5.Active);
  assert.ok((await readExpiry(freeGraceTokenId)) > (await stack.currentNow()));

  // Populate pirate_v5_tokens for the 4 reminder names and verify live Anvil reminders + unchanged DB bytes.
  const remDb = new DatabaseSync(claimsDbPath);
  for (const [label, owner] of [
    ["remgrace", memberA],
    ["rem7d", memberB],
    ["rem30d", memberA],
    ["remfar", memberA],
  ] as const) {
    const nk = sharedNameKeyFor(nsCove, label);
    const tid = sharedTokenIdFor(nk, 1n);
    const exp = await readExpiry(tid);
    remDb
      .prepare(
        `INSERT INTO pirate_v5_tokens (
          namespace_id, token_id, tld, name_key, label, generation, owner,
          expires_at, record_version, exported, superseded, minted_kind,
          minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block
        ) VALUES (?, ?, 'cove', ?, ?, '1', ?, ?, '1', 0, 0, 'gift', ?, ?, 2, 0, 2)`,
      )
      .run(nsCove.toLowerCase(), tid.toString(), nk.toLowerCase(), label, owner.toLowerCase(), Number(exp), owner.toLowerCase(), owner.toLowerCase());
  }
  remDb.close();

  const claimsHashBeforeRem = sha256File(claimsDbPath);
  const liveReminders = await callLiveApi("/api/pirate-names/member/reminders", {
    method: "GET",
    storePath: emptyDb2,
  });
  assert.equal(liveReminders.status, 200);
  assert.equal(liveReminders.data.reminders.length, 3);
  assert.equal(liveReminders.data.reminders[0].bucket, "grace");
  assert.equal(liveReminders.data.reminders[0].name, "remgrace.cove");
  assert.equal(liveReminders.data.reminders[0].annualRenewalPrice, "2000000");
  assert.equal(liveReminders.data.reminders[1].bucket, "7d");
  assert.equal(liveReminders.data.reminders[1].name, "rem7d.cove");
  assert.equal(liveReminders.data.reminders[1].annualRenewalPrice, "3000000");
  assert.equal(liveReminders.data.reminders[2].bucket, "30d");
  assert.equal(liveReminders.data.reminders[2].name, "rem30d.cove");
  assert.equal(liveReminders.data.reminders[2].annualRenewalPrice, "4000000");
  assert.equal(sha256File(claimsDbPath), claimsHashBeforeRem);
});

test("Round 1 review regressions: lagging safe pin preservation, multi-pending hash retention, community scope isolation, executedTerms on reduced Buy, and fail-closed CSRF", async (t) => {
  const fx = await createMockChainFixture(t);
  const expiry = fx.getNow() + 20n * 86_400n;
  const tokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "lagging"), 1n);

  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "lagging",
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

  // Finding 1: Lagging safe head below quote A's settlement block must NOT drop proof or release settlement claim.
  const qA = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "lagging", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const qB = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "lagging", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  assert.equal(qA.status, 200);
  assert.equal(qB.status, 200);

  const settleTxHash = hexBlockHash("tx-lagging-safe-settle-1");
  const settleBlock = fx.mineBlock([
    {
      hash: settleTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qA.data.call.data as Hex,
      nonce: 20,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);
  const settledA = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qA.data.quoteId, transactionHash: settleTxHash },
  });
  assert.equal(settledA.status, 200);
  assert.equal(settledA.data.status, "settled");
  assert.equal(settledA.data.executedTerms.cost, "0");
  assert.equal(settledA.data.executedTerms.expiry, (expiry + YEAR_SEC).toString());

  // Lag safe head below settleBlock.number -> fresh verification returns 200 waiting / receipt_unconfirmed, keeping claim intact!
  fx.setSafeBlockNumber(settleBlock.number - 1n);
  const laggingRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qA.data.quoteId },
  });
  assert.equal(laggingRes.status, 200);
  assert.equal(laggingRes.data.status, "waiting");
  assert.equal(laggingRes.data.reason, "receipt_unconfirmed");

  // Once safe catches up, quote B still gets 409 settlement_tx_already_claimed and quote A remains settled.
  fx.advanceSafeToLatest();
  const claimStolen = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qB.data.quoteId, transactionHash: settleTxHash },
  });
  assert.equal(claimStolen.status, 409);
  assert.equal(claimStolen.data.error, "settlement_tx_already_claimed");
  const stillSettledA = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qA.data.quoteId },
  });
  assert.equal(stillSettledA.status, 200);
  assert.equal(stillSettledA.data.status, "settled");

  // Finding 2: Unconfirmed bogus/unrelated hash submitted while real renewal hash is waiting above safe
  // must NOT overwrite the real waiting hash; once safe catches up, resume settles the real renewal automatically.
  const tokenMulti = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "multipend"), 1n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "multipend",
    generation: 1n,
    tokenId: tokenMulti,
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
  const qMulti = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "multipend", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qMulti.status, 200);
  const realHash = hexBlockHash("tx-multipend-real");
  const unrelatedApprovalHash = hexBlockHash("tx-multipend-unrelated-approval");
  fx.mineBlock(
    [
      {
        hash: realHash,
        from: MEMBER_WALLET_A,
        to: REGISTRY,
        value: 0n,
        input: qMulti.data.call.data as Hex,
        nonce: 21,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [renewedLog({ tokenId: tokenMulti, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
      },
      {
        hash: unrelatedApprovalHash,
        from: MEMBER_WALLET_A,
        to: USDM_ASSET,
        value: 0n,
        input: "0x095ea7b3",
        nonce: 22,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [],
      },
    ],
    { advanceSafe: false },
  );
  const wait1 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qMulti.data.quoteId, transactionHash: realHash },
  });
  assert.equal(wait1.status, 200);
  assert.equal(wait1.data.status, "waiting");
  const wait2 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qMulti.data.quoteId, transactionHash: unrelatedApprovalHash },
  });
  assert.equal(wait2.status, 200);
  assert.equal(wait2.data.status, "waiting");
  assert.equal(wait2.data.pendingTxHashes.length, 2);

  // Advance safe and call resume WITHOUT resubmitting realHash -> drops unrelatedApprovalHash and settles realHash!
  fx.advanceSafeToLatest();
  const autoSettled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qMulti.data.quoteId },
  });
  assert.equal(autoSettled.status, 200);
  assert.equal(autoSettled.data.status, "settled");
  assert.equal(autoSettled.data.executedTerms.expiry, (expiry + YEAR_SEC).toString());

  // Finding 3: Second community with its own scope-matched claims DB reusing the same payment store DB
  // must receive 404 quote_not_found for the first community's quoteId.
  const otherCommunityId: Hex = `0x${"ef".repeat(32)}`;
  const otherDir = mkdtempSync(join(tmpdir(), "member-payment-c3-other-comm-"));
  const otherClaimsDbPath = join(otherDir, "claims.sqlite");
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));
  const otherDb = new DatabaseSync(otherClaimsDbPath);
  otherDb.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  otherDb
    .prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
    .run(otherCommunityId, CHAIN_ID, REGISTRY.toLowerCase(), "1");
  otherDb
    .prepare(
      `INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
       VALUES ('fleet', ?, 0, 1, 0, 1, 0)`,
    )
    .run(fx.nsFleet);
  otherDb.close();

  const crossCommunityResume = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qA.data.quoteId },
    options: { communityId: otherCommunityId, claimsDbPath: otherClaimsDbPath },
  });
  assert.equal(crossCommunityResume.status, 404);
  assert.equal(crossCommunityResume.data.error, "quote_not_found");

  // Finding 4: Buy signed at 25_000_000 / 5_000_000 renewal, settled after price reduction to 12_000_000 / 2_000_000
  // reports actual executedTerms on BOTH initial settlement and subsequent settled reads alongside residual allowance.
  fx.setAllowance(MEMBER_WALLET_A, 25_000_000n);
  const qBuyReduce = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "reducedbuy", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qBuyReduce.status, 200);
  assert.equal(qBuyReduce.data.call.kind, "register");
  assert.equal(qBuyReduce.data.totalCost, "25000000");
  assert.equal(qBuyReduce.data.annualRenewalPrice, "5000000");

  const reducedTokenId = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "reducedbuy"), 1n);
  const reducedExpiry = fx.getNow() + YEAR_SEC;
  const reducedTxHash = hexBlockHash("tx-reduced-buy-1");
  fx.mineBlock([
    {
      hash: reducedTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qBuyReduce.data.call.data as Hex,
      nonce: 23,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 12_000_000n, 0),
        nameRegisteredLog(
          {
            namespaceId: fx.nsFleet,
            label: "reducedbuy",
            tokenId: reducedTokenId,
            generation: 1n,
            recipient: MEMBER_WALLET_A,
            payer: MEMBER_WALLET_A,
            expiry: reducedExpiry,
            primaryPrice: 12_000_000n,
            annualRenewalPrice: 2_000_000n,
            royaltyBps: 300,
            cost: 12_000_000n,
          },
          1,
        ),
      ],
    },
  ]);
  fx.setAllowance(MEMBER_WALLET_A, 13_000_000n);

  const settledBuyInitial = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qBuyReduce.data.quoteId, transactionHash: reducedTxHash },
  });
  const settledBuyFollowup = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qBuyReduce.data.quoteId },
  });
  for (const res of [settledBuyInitial, settledBuyFollowup]) {
    assert.equal(res.status, 200);
    assert.equal(res.data.status, "settled");
    assert.equal(res.data.totalCost, "25000000");
    assert.equal(res.data.annualRenewalPrice, "5000000");
    assert.equal(res.data.executedTerms.cost, "12000000");
    assert.equal(res.data.executedTerms.primaryPrice, "12000000");
    assert.equal(res.data.executedTerms.annualRenewalPrice, "2000000");
    assert.equal(res.data.executedTerms.royaltyBps, 300);
    assert.equal(res.data.residualAllowance, "13000000");
  }

  // Finding 5: Fail-closed CSRF on POST when neither verifyCsrf nor auth.csrfVerified === true is provided.
  const failClosedCsrf = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "lagging", years: 1, signerWallet: MEMBER_WALLET_A },
    options: {
      verifyCsrf: undefined,
      authenticate: async () => ({
        status: "authenticated",
        subject: "member-subject-1",
        linkedWallets: [MEMBER_WALLET_A],
      }),
    },
  });
  assert.equal(failClosedCsrf.status, 403);
  assert.equal(failClosedCsrf.data.error, "csrf_failed");
});

test("Deletion-first invariants: permanent final claim fresh re-verification, fork revert/cheaper Buy, placeholder hash, approval reorg, claim-conflict waiting retention, and 9th-hash overflow", async (t) => {
  const fx = await createMockChainFixture(t);
  const expiry = fx.getNow() + 20n * 86_400n;

  // 1 & 2. Replaced block where claimed payment hash disappears (waiting), returns on new canonical block (settled)
  //        with permanent claim kept intact, and then re-included as reverted on a new fork (409 transaction_reverted).
  const tok1 = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "forkrenew"), 1n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "forkrenew",
    generation: 1n,
    tokenId: tok1,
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
  const q1a = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "forkrenew", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const q1b = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "forkrenew", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const forkTxHash = hexBlockHash("tx-fork-renew-1");
  const blk1 = fx.mineBlock([
    {
      hash: forkTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: q1a.data.call.data as Hex,
      nonce: 30,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId: tok1, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);
  const s1 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1a.data.quoteId, transactionHash: forkTxHash },
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.data.status, "settled");

  // Disappear on replaced block -> 200 waiting / receipt_unconfirmed (NEVER settled, claim stays permanent, no stale confirmedSteps).
  fx.reorgReplaceBlock(blk1.number, "disappear-1");
  const w1 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1a.data.quoteId },
  });
  assert.equal(w1.status, 200);
  assert.equal(w1.data.status, "waiting");
  assert.equal(w1.data.reason, "receipt_unconfirmed");
  assert.deepEqual(w1.data.confirmedSteps, []);

  // Return on a new canonical block -> 200 settled, and q1b still gets 409 settlement_tx_already_claimed!
  const blk2 = fx.mineBlock([
    {
      hash: forkTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: q1a.data.call.data as Hex,
      nonce: 30,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId: tok1, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);
  const s2 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1a.data.quoteId },
  });
  assert.equal(s2.status, 200);
  assert.equal(s2.data.status, "settled");
  const stealB = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1b.data.quoteId, transactionHash: forkTxHash },
  });
  assert.equal(stealB.status, 409);
  assert.equal(stealB.data.error, "settlement_tx_already_claimed");

  // 4. All-ones unclosed placeholder block hash (`0xfff...fff`) returns 200 waiting and preserves claim.
  fx.setReceiptBlockHashOverride(forkTxHash, `0x${"f".repeat(64)}`);
  const unclosedRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1a.data.quoteId },
  });
  assert.equal(unclosedRes.status, 200);
  assert.equal(unclosedRes.data.status, "waiting");
  assert.equal(unclosedRes.data.reason, "receipt_unconfirmed");
  fx.setReceiptBlockHashOverride(forkTxHash, null);

  // 2. Same claimed tx re-included on a new fork as reverted -> returns 409 transaction_reverted (NOT settled!).
  fx.reorgReplaceBlock(blk2.number, "revert-fork");
  fx.mineBlock([
    {
      hash: forkTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: q1a.data.call.data as Hex,
      nonce: 30,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x0",
      logs: [],
    },
  ]);
  const revOnFork = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: q1a.data.quoteId },
  });
  assert.equal(revOnFork.status, 409);
  assert.equal(revOnFork.data.error, "transaction_reverted");

  // 3. Same claimed Buy hash re-included on a new fork at a cheaper executed cost/expiry -> fresh read returns updated executedTerms!
  fx.setAllowance(MEMBER_WALLET_A, 25_000_000n);
  const qBuyFork = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "buy", tld: "fleet", label: "forkbuy", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qBuyFork.status, 200);
  const buyTok = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "forkbuy"), 1n);
  const buyTxHash = hexBlockHash("tx-fork-buy-1");
  const buyExp1 = fx.getNow() + YEAR_SEC;
  const buyExp2 = buyExp1 + 120n;
  const buyBlk1 = fx.mineBlock([
    {
      hash: buyTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qBuyFork.data.call.data as Hex,
      nonce: 31,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 25_000_000n, 0),
        nameRegisteredLog({
          namespaceId: fx.nsFleet, label: "forkbuy", tokenId: buyTok, generation: 1n,
          recipient: MEMBER_WALLET_A, payer: MEMBER_WALLET_A, expiry: buyExp1,
          primaryPrice: 25_000_000n, annualRenewalPrice: 5_000_000n, royaltyBps: 500, cost: 25_000_000n,
        }, 1),
      ],
    },
  ]);
  const buySettle1 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qBuyFork.data.quoteId, transactionHash: buyTxHash },
  });
  assert.equal(buySettle1.status, 200);
  assert.equal(buySettle1.data.executedTerms.cost, "25000000");
  assert.equal(buySettle1.data.executedTerms.expiry, buyExp1.toString());

  // Reorg & re-include same Buy tx at cheaper cost (10_000_000) and later expiry -> fresh read reflects new executedTerms & fresh confirmedSteps!
  fx.reorgReplaceBlock(buyBlk1.number, "cheaper-buy-fork");
  const buyBlk2 = fx.mineBlock([
    {
      hash: buyTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qBuyFork.data.call.data as Hex,
      nonce: 31,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 10_000_000n, 0),
        nameRegisteredLog({
          namespaceId: fx.nsFleet, label: "forkbuy", tokenId: buyTok, generation: 1n,
          recipient: MEMBER_WALLET_A, payer: MEMBER_WALLET_A, expiry: buyExp2,
          primaryPrice: 10_000_000n, annualRenewalPrice: 2_000_000n, royaltyBps: 200, cost: 10_000_000n,
        }, 1),
      ],
    },
  ]);
  const buySettle2 = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qBuyFork.data.quoteId },
  });
  assert.equal(buySettle2.status, 200);
  assert.equal(buySettle2.data.status, "settled");
  assert.equal(buySettle2.data.executedTerms.cost, "10000000");
  assert.equal(buySettle2.data.executedTerms.annualRenewalPrice, "2000000");
  assert.equal(buySettle2.data.executedTerms.expiry, buyExp2.toString());
  assert.equal(buySettle2.data.confirmedSteps.length, 1);
  assert.equal(buySettle2.data.confirmedSteps[0].blockHash, buyBlk2.hash);
  assert.equal(buySettle2.data.confirmedSteps[0].executedCost, "10000000");

  // 5. Approval block replaced/reorged while renewal payment hash is waiting -> no approval proof/claim stored;
  //    renewal payment hash is preserved and settles cleanly when included on the new fork!
  const tokAppReorg = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "appreorg"), 1n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "appreorg",
    generation: 1n,
    tokenId: tokAppReorg,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry,
    recordVersion: 1n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  fx.setAllowance(MEMBER_WALLET_A, 0n);
  const qApp = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "appreorg", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qApp.status, 200);
  assert.equal(qApp.data.call.kind, "approve");

  const appHash = hexBlockHash("tx-app-reorg-approve");
  const appBlk = fx.mineBlock([
    {
      hash: appHash,
      from: MEMBER_WALLET_A,
      to: USDM_ASSET,
      value: 0n,
      input: qApp.data.call.data as Hex,
      nonce: 32,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [approvalLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0)],
    },
  ]);
  fx.setAllowance(MEMBER_WALLET_A, 5_000_000n);
  const qAppRenewStep = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qApp.data.quoteId, transactionHash: appHash },
  });
  assert.equal(qAppRenewStep.status, 200);
  assert.equal(qAppRenewStep.data.call.kind, "renew");
  // Verify NO approval proof was stored in confirmedSteps!
  assert.equal(qAppRenewStep.data.confirmedSteps.length, 0);

  const renewWaitHash = hexBlockHash("tx-app-reorg-renew");
  const waitRenew = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qApp.data.quoteId, transactionHash: renewWaitHash },
  });
  assert.equal(waitRenew.status, 200);
  assert.equal(waitRenew.data.status, "waiting");

  // Reorg away the old approval block and mine renewWaitHash on the new fork -> settles cleanly without resubmission!
  fx.reorgReplaceBlock(appBlk.number, "app-reorg-fork");
  fx.mineBlock([
    {
      hash: renewWaitHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qAppRenewStep.data.call.data as Hex,
      nonce: 33,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
        renewedLog({ tokenId: tokAppReorg, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
      ],
    },
  ]);
  const appReorgSettled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qApp.data.quoteId },
  });
  assert.equal(appReorgSettled.status, 200);
  assert.equal(appReorgSettled.data.status, "settled");

  // 6. Claim conflict on an older stored final hash preserves a newly submitted waiting final hash on the same request.
  const tokConflict = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "claimkeep"), 1n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "claimkeep",
    generation: 1n,
    tokenId: tokConflict,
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
  const qC1 = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "claimkeep", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const qC2 = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "claimkeep", years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
  });
  const sharedHash = hexBlockHash("tx-claim-keep-shared");
  const newWaitingHash = hexBlockHash("tx-claim-keep-waiting");
  // Store sharedHash as waiting on qC2 first, then settle qC1 with sharedHash.
  const qC2Wait = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qC2.data.quoteId, transactionHash: sharedHash },
  });
  assert.equal(qC2Wait.status, 200);
  assert.equal(qC2Wait.data.status, "waiting");

  fx.mineBlock([
    {
      hash: sharedHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qC1.data.call.data as Hex,
      nonce: 34,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId: tokConflict, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);
  const qC1Settled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qC1.data.quoteId, transactionHash: sharedHash },
  });
  assert.equal(qC1Settled.status, 200);
  assert.equal(qC1Settled.data.status, "settled");

  // Resume qC2 with newWaitingHash (unconfirmed): older sharedHash hits claim conflict -> 409 settlement_tx_already_claimed,
  // while newWaitingHash is PRESERVED in qC2's pendingTxHashes!
  const qC2Conflict = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qC2.data.quoteId, transactionHash: newWaitingHash },
  });
  assert.equal(qC2Conflict.status, 409);
  assert.equal(qC2Conflict.data.error, "settlement_tx_already_claimed");
  const storedC2 = sqliteMemberPaymentStore(fx.paymentDbPath).get(qC2.data.quoteId as Hex);
  assert.deepEqual(storedC2?.progress.pendingTxHashes, [newWaitingHash]);

  // 7. Submitting a 9th distinct unconfirmed final hash returns 409 too_many_pending_transactions
  //    without evicting the 1st accepted waiting hash (which still settles when safe).
  const qOverflow = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "claimkeep", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  const firstHash = hexBlockHash("tx-overflow-1");
  for (let i = 1; i <= 8; i++) {
    const h = i === 1 ? firstHash : hexBlockHash(`tx-overflow-${i}`);
    const w = await fx.callApi("/api/pirate-names/member/payments/resume", {
      body: { quoteId: qOverflow.data.quoteId, transactionHash: h },
    });
    assert.equal(w.status, 200);
    assert.equal(w.data.status, "waiting");
  }
  const ninthHash = hexBlockHash("tx-overflow-9");
  const overflowRes = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qOverflow.data.quoteId, transactionHash: ninthHash },
  });
  assert.equal(overflowRes.status, 409);
  assert.equal(overflowRes.data.error, "too_many_pending_transactions");

  // Mine the 1st accepted waiting hash and resume without transactionHash -> settles cleanly (not evicted!).
  fx.mineBlock([
    {
      hash: firstHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qOverflow.data.call.data as Hex,
      nonce: 35,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [renewedLog({ tokenId: tokConflict, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 0n }, 0)],
    },
  ]);
  const firstSettled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qOverflow.data.quoteId },
  });
  assert.equal(firstSettled.status, 200);
  assert.equal(firstSettled.data.status, "settled");
});

test("Round 3 order-of-operations regressions: finalize() strictly before SQLite writes and real renew settling while handedOutStep is approve", async (t) => {
  const fx = await createMockChainFixture(t);
  const expiry = fx.getNow() + 20n * 86_400n;
  const tok = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "orderops"), 1n);

  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "orderops",
    generation: 1n,
    tokenId: tok,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry,
    recordVersion: 1n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });

  // 1. Disappearing safe tag before revert write leaves pendingTxHashes intact (zero SQLite writes if finalize() fails).
  fx.setAllowance(MEMBER_WALLET_A, 5_000_000n);
  const qRevFail = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "orderops", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qRevFail.status, 200);
  const revTxHash = hexBlockHash("tx-orderops-rev-1");
  // Store revTxHash as waiting first.
  const wRev = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qRevFail.data.quoteId, transactionHash: revTxHash },
  });
  assert.equal(wRev.status, 200);
  assert.equal(wRev.data.status, "waiting");

  // Mine revTxHash as reverted, then make safe disappear on v.finish() (after initial open).
  fx.mineBlock([
    {
      hash: revTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qRevFail.data.call.data as Hex,
      nonce: 40,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x0",
      logs: [],
    },
  ]);
  fx.setDropSafeAfter(1);
  const failFinalizeRev = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qRevFail.data.quoteId },
  });
  fx.setDropSafeAfter(null);
  assert.equal(failFinalizeRev.status, 503);
  const storedAfterRevFail = sqliteMemberPaymentStore(fx.paymentDbPath).get(qRevFail.data.quoteId as Hex);
  assert.equal(storedAfterRevFail?.progress.status, "open");
  assert.deepEqual(storedAfterRevFail?.progress.pendingTxHashes, [revTxHash]);
  assert.equal(storedAfterRevFail?.progress.confirmedSteps.length, 0);

  // 2. Zero SQLite writes when finalize() fails on a confirmed settlement; subsequent retry settles cleanly.
  const qSettleFail = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "orderops", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  const okTxHash = hexBlockHash("tx-orderops-settle-1");
  fx.mineBlock([
    {
      hash: okTxHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: qSettleFail.data.call.data as Hex,
      nonce: 41,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
        renewedLog({ tokenId: tok, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
      ],
    },
  ]);
  fx.setDropSafeAfter(1);
  const failFinalizeSettle = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qSettleFail.data.quoteId, transactionHash: okTxHash },
  });
  fx.setDropSafeAfter(null);
  assert.equal(failFinalizeSettle.status, 503);
  const storedAfterSettleFail = sqliteMemberPaymentStore(fx.paymentDbPath).get(qSettleFail.data.quoteId as Hex);
  assert.equal(storedAfterSettleFail?.progress.claimedPaymentTxHash, null);
  assert.equal(storedAfterSettleFail?.progress.status, "open");

  // Retry once safe is healthy -> settles cleanly!
  const retrySettled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qSettleFail.data.quoteId, transactionHash: okTxHash },
  });
  assert.equal(retrySettled.status, 200);
  assert.equal(retrySettled.data.status, "settled");

  // 3. Real renewal hash settles cleanly even while handedOutStep is `approve` (e.g. after approval reorg/refresh).
  const tokApp = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, "appfallthrough"), 1n);
  fx.setTokenState({
    tld: "fleet",
    namespaceId: fx.nsFleet,
    label: "appfallthrough",
    generation: 1n,
    tokenId: tokApp,
    status: NameStatusV5.Active,
    holder: MEMBER_WALLET_A,
    expiry,
    recordVersion: 1n,
    annualRenewalPrice: 5_000_000n,
    primaryPrice: 25_000_000n,
    royaltyBps: 500,
    reservedFor: zeroAddress,
    purchasable: false,
  });
  fx.setAllowance(MEMBER_WALLET_A, 5_000_000n);
  const qFall = await fx.callApi("/api/pirate-names/member/payments/quote", {
    body: { action: "renew", tld: "fleet", label: "appfallthrough", years: 1, signerWallet: MEMBER_WALLET_A },
  });
  assert.equal(qFall.data.call.kind, "renew");
  const renewCalldata = qFall.data.call.data as Hex;

  // Simulate allowance dropping to 0 (approval reorg) and a resume handing out `approve` again.
  fx.setAllowance(MEMBER_WALLET_A, 0n);
  const refreshApprove = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qFall.data.quoteId },
  });
  assert.equal(refreshApprove.status, 200);
  assert.equal(refreshApprove.data.call.kind, "approve");

  // Now the real renew tx lands at safe; submitting it while handedOutStep is `approve` falls through to Case 3 and settles!
  const fallRenewHash = hexBlockHash("tx-orderops-fallthrough-renew");
  fx.mineBlock([
    {
      hash: fallRenewHash,
      from: MEMBER_WALLET_A,
      to: REGISTRY,
      value: 0n,
      input: renewCalldata,
      nonce: 42,
      chainId: CHAIN_ID,
      contractAddress: null,
      status: "0x1",
      logs: [
        transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
        renewedLog({ tokenId: tokApp, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
      ],
    },
  ]);
  const fallSettled = await fx.callApi("/api/pirate-names/member/payments/resume", {
    body: { quoteId: qFall.data.quoteId, transactionHash: fallRenewHash },
  });
  assert.equal(fallSettled.status, 200);
  assert.equal(fallSettled.data.status, "settled");
});

test("Round 4 regression: same-nonce replacement B settles after claimed A reorgs out (pre-queued and post-reorg submitted) while neither A nor B can settle a second quote", async (t) => {
  const fx = await createMockChainFixture(t);
  const expiry = fx.getNow() + 20n * 86_400n;

  for (const mode of ["pre-queued", "post-reorg"] as const) {
    const label = mode === "pre-queued" ? "replpre" : "replpost";
    const tok = sharedTokenIdFor(sharedNameKeyFor(fx.nsFleet, label), 1n);
    fx.setTokenState({
      tld: "fleet",
      namespaceId: fx.nsFleet,
      label,
      generation: 1n,
      tokenId: tok,
      status: NameStatusV5.Active,
      holder: MEMBER_WALLET_A,
      expiry,
      recordVersion: 1n,
      annualRenewalPrice: 5_000_000n,
      primaryPrice: 25_000_000n,
      royaltyBps: 500,
      reservedFor: zeroAddress,
      purchasable: false,
    });
    fx.setAllowance(MEMBER_WALLET_A, 5_000_000n);

    const q1 = await fx.callApi("/api/pirate-names/member/payments/quote", {
      body: { action: "renew", tld: "fleet", label, years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
    });
    const q2 = await fx.callApi("/api/pirate-names/member/payments/quote", {
      body: { action: "renew", tld: "fleet", label, years: 1, signerWallet: MEMBER_WALLET_A, deadlineSeconds: 600 },
    });
    assert.equal(q1.status, 200);
    assert.equal(q2.status, 200);

    const hashA = hexBlockHash(`tx-repl-${mode}-A`);
    const hashB = hexBlockHash(`tx-repl-${mode}-B`);

    if (mode === "pre-queued") {
      // Queue both A and B while unconfirmed before A settles.
      const wA = await fx.callApi("/api/pirate-names/member/payments/resume", {
        body: { quoteId: q1.data.quoteId, transactionHash: hashA },
      });
      const wB = await fx.callApi("/api/pirate-names/member/payments/resume", {
        body: { quoteId: q1.data.quoteId, transactionHash: hashB },
      });
      assert.equal(wA.status, 200);
      assert.equal(wB.status, 200);
      assert.equal(wB.data.pendingTxHashes.length, 2);
    }

    // Include A at safe -> q1 settles on A (keeping B in pendingTxHashes in pre-queued mode!).
    const blkA = fx.mineBlock([
      {
        hash: hashA,
        from: MEMBER_WALLET_A,
        to: REGISTRY,
        value: 0n,
        input: q1.data.call.data as Hex,
        nonce: 50,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [
          transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
          renewedLog({ tokenId: tok, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
        ],
      },
    ]);
    const settledA = await fx.callApi("/api/pirate-names/member/payments/resume", {
      body: { quoteId: q1.data.quoteId, ...(mode === "post-reorg" ? { transactionHash: hashA } : {}) },
    });
    assert.equal(settledA.status, 200);
    assert.equal(settledA.data.status, "settled");
    assert.equal(settledA.data.claimedPaymentTxHash, hashA);

    // Replace A's block and include same-nonce replacement B on the new canonical fork!
    fx.reorgReplaceBlock(blkA.number, `reorg-${mode}`);
    const blkB = fx.mineBlock([
      {
        hash: hashB,
        from: MEMBER_WALLET_A,
        to: REGISTRY,
        value: 0n,
        input: q1.data.call.data as Hex,
        nonce: 50,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [
          transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
          renewedLog({ tokenId: tok, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
        ],
      },
    ]);

    // Resume q1: in pre-queued mode no txHash is needed; in post-reorg mode submit hashB.
    const settledB = await fx.callApi("/api/pirate-names/member/payments/resume", {
      body: { quoteId: q1.data.quoteId, ...(mode === "post-reorg" ? { transactionHash: hashB } : {}) },
    });
    assert.equal(settledB.status, 200);
    assert.equal(settledB.data.status, "settled");
    assert.equal(settledB.data.claimedPaymentTxHash, hashB);
    assert.equal(settledB.data.confirmedSteps[0].blockHash, blkB.hash);

    // Neither B nor A can settle a different quote q2!
    const stealB = await fx.callApi("/api/pirate-names/member/payments/resume", {
      body: { quoteId: q2.data.quoteId, transactionHash: hashB },
    });
    assert.equal(stealB.status, 409);
    assert.equal(stealB.data.error, "settlement_tx_already_claimed");

    // Re-include A artificially on a test block to verify A's permanent claim is STILL reserved for q1!
    fx.mineBlock([
      {
        hash: hashA,
        from: MEMBER_WALLET_A,
        to: REGISTRY,
        value: 0n,
        input: q2.data.call.data as Hex,
        nonce: 51,
        chainId: CHAIN_ID,
        contractAddress: null,
        status: "0x1",
        logs: [
          transferLog(MEMBER_WALLET_A, REGISTRY, 5_000_000n, 0),
          renewedLog({ tokenId: tok, expiry: expiry + YEAR_SEC, payer: MEMBER_WALLET_A, cost: 5_000_000n }, 1),
        ],
      },
    ]);
    const stealA = await fx.callApi("/api/pirate-names/member/payments/resume", {
      body: { quoteId: q2.data.quoteId, transactionHash: hashA },
    });
    assert.equal(stealA.status, 409);
    assert.equal(stealA.data.error, "settlement_tx_already_claimed");
  }
});
