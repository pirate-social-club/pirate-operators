// Independently owned V5 source & safe-block bytecode verifier.
// Provenance: adapted from pirate-social-club/pirate-registry feat/shared-names-v5-20261228
// (contract src/ approved at 0fda099b731dda51c98dba9dbf46e4e52a7b737c, finalized PR #5 at
// 617c63a12b7d20cb345aae0497c8a9a101868547, tree 8834420c5cc3d516e769457cac94847bb1f33c59,
// packages/resolver/src/{evm,shared-v5-source}.ts) pinned against v4-registry-artifact.json;
// no workspace link back to pirate-registry.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  bytesToHex,
  createPublicClient,
  custom,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  hexToBytes,
  http,
  HttpRequestError,
  keccak256,
  ResponseBodyTooLargeError,
  RpcRequestError,
  stringToHex,
  TimeoutError,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
} from "../community/canonical-transaction.ts";
import { requireNonzeroAddress, requireNonzeroBytes32, requireV4, V4RegistryError } from "./v4-codec.ts";

export interface OwnedV4Artifact {
  schema: "pirate.shared-registry-v5-owned-artifact/1";
  provenance: { repository: string; commit: string; mergeCommit?: string; tree?: string; note: string };
  protocolVersion: 5;
  build: {
    sourceSha256: string;
    abiSha256: string;
    initCodeSha256: string;
    runtimeTemplateSha256: string;
    initCodeBytes: number;
    constructorArgsBytes: number;
    completeInitCodeBytes: number;
    runtimeBytes: number;
  };
  immutables: {
    paymentTokenOffsets: readonly number[];
    domainSeparatorOffset: number;
    chainIdOffset: number;
    verifyingContractOffset: number;
    hashedNameOffset: number;
    hashedVersionOffset: number;
  };
  sizes: {
    runtimeBytes: number;
    megaEthMaxRuntimeBytes: number;
    runtimeMarginBytes: number;
    creationCodeBytes: number;
    constructorArgsBytes: number;
    completeInitCodeBytes: number;
    megaEthMaxInitCodeBytes: number;
    initCodeMarginBytes: number;
    ethereumEip170Bytes: number;
    exceedsEthereumEip170: boolean;
    deltaVsEthereumEip170Bytes: number;
  };
  initCode: Hex;
  abi: Abi;
}

const rawArtifact = JSON.parse(
  readFileSync(new URL("./v4-registry-artifact.json", import.meta.url), "utf8"),
) as OwnedV4Artifact;

export const v4RegistryArtifact: Readonly<OwnedV4Artifact> = Object.freeze(rawArtifact);
export const sharedRegistryV4Build = Object.freeze({ ...rawArtifact.build });
export const sharedRegistryV4Immutables = Object.freeze({
  ...rawArtifact.immutables,
  paymentTokenOffsets: Object.freeze([...rawArtifact.immutables.paymentTokenOffsets]),
});
export const sharedRegistryV4Sizes = Object.freeze({ ...rawArtifact.sizes });
export const sharedRegistryV4Abi: Abi = rawArtifact.abi;
export const sharedRegistryV4InitCode: Hex = rawArtifact.initCode;

export type V4ChainId = 31337 | 6343 | 4326;
export type BlockTag = "safe" | "finalized";
export type PinnedReadBlockTag = BlockTag | "latest";

export interface PinnedBlock {
  tag: PinnedReadBlockTag;
  number: bigint;
  hash: Hex;
  parentHash?: Hex;
  timestamp: bigint;
}

export interface SharedRegistrySourceV4 {
  schema: "pirate.shared-registry-source/5";
  protocolVersion: 5;
  sourceCommit: string;
  sourceSha256: string;
  abiSha256: string;
  chainId: V4ChainId;
  registry: Address;
  runtimeCodeHash: Hex;
  deployment: { blockNumber: string; blockHash: Hex; transactionHash: Hex };
  constructor: { admin: Address; paymentToken: Address; treasury: Address; checkers: Address[]; threshold: number };
}

export interface V4RpcRetryOptions {
  maxRetries?: number;
  attemptTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  maxTotalMs?: number;
}

export const DEFAULT_V4_RPC_RETRY: Readonly<Required<V4RpcRetryOptions>> = Object.freeze({
  maxRetries: 2,
  attemptTimeoutMs: 4_000,
  initialBackoffMs: 150,
  maxBackoffMs: 600,
  maxTotalMs: 10_000,
});

export interface SharedV4SourceOptions {
  source: unknown;
  expectedSourceSha256: string;
  rpcUrl: string;
  maxAgeSeconds: number;
  abi?: Abi;
  initCode?: Hex;
  now?: () => bigint;
  rpcRetry?: V4RpcRetryOptions;
  /** Opt-in process-level cache for immutable deployment verification (code, creation tx, deployment block).
   * Off by default so existing callers and canonical-transaction tests always run full deployment checks. */
  cacheVerifiedDeployment?: boolean;
}

const sha256Hex = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const RETRYABLE_V4_READ_METHODS = new Set<string>([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

const NON_RETRYABLE_JSON_RPC_CODES = new Set<number>([
  -32700, // Parse error
  -32600, // Invalid request
  -32601, // Method not found
  -32602, // Invalid params (e.g. EIP-1898 unsupported)
  -32004, // Method not supported
]);

function walkErrorChain(error: unknown): unknown[] {
  const seen = new Set<unknown>();
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = typeof current === "object" && "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

export function isTransientRpcReadError(error: unknown): boolean {
  if (error instanceof V4RegistryError) return false;
  const chain = walkErrorChain(error);
  for (const item of chain) {
    if (item instanceof ResponseBodyTooLargeError) return false;
    if (item instanceof Error && item.name === "AbortError") return false;
    const errCode =
      typeof item === "object" && item !== null && "code" in item
        ? (item as { code?: unknown }).code
        : undefined;
    if (errCode === "ERR_INVALID_URL" || errCode === "ABORT_ERR") return false;
    if (typeof errCode === "number" && NON_RETRYABLE_JSON_RPC_CODES.has(errCode)) return false;
  }
  for (const item of chain) {
    if (item instanceof TimeoutError) return true;
    if (item instanceof HttpRequestError) {
      if (typeof item.status === "number") {
        return item.status === 408 || item.status === 429 || (item.status >= 500 && item.status <= 599);
      }
      return true;
    }
    if (item instanceof RpcRequestError) {
      if (typeof item.status === "number") {
        return item.status === 408 || item.status === 429 || (item.status >= 500 && item.status <= 599);
      }
      return false;
    }
  }
  return false;
}

function normalizeRpcRetryOptions(options?: V4RpcRetryOptions): Required<V4RpcRetryOptions> {
  const maxRetries = options?.maxRetries ?? DEFAULT_V4_RPC_RETRY.maxRetries;
  const attemptTimeoutMs = options?.attemptTimeoutMs ?? DEFAULT_V4_RPC_RETRY.attemptTimeoutMs;
  const initialBackoffMs = options?.initialBackoffMs ?? DEFAULT_V4_RPC_RETRY.initialBackoffMs;
  const maxBackoffMs = options?.maxBackoffMs ?? DEFAULT_V4_RPC_RETRY.maxBackoffMs;
  const maxTotalMs = options?.maxTotalMs ?? DEFAULT_V4_RPC_RETRY.maxTotalMs;
  requireV4(
    Number.isSafeInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 5,
    "source_invalid",
    "invalid V4 RPC maxRetries",
  );
  requireV4(
    Number.isSafeInteger(attemptTimeoutMs) && attemptTimeoutMs >= 10 && attemptTimeoutMs <= 15_000,
    "source_invalid",
    "invalid V4 RPC attemptTimeoutMs",
  );
  requireV4(
    Number.isSafeInteger(initialBackoffMs) && initialBackoffMs >= 0 && initialBackoffMs <= 5_000,
    "source_invalid",
    "invalid V4 RPC initialBackoffMs",
  );
  requireV4(
    Number.isSafeInteger(maxBackoffMs) && maxBackoffMs >= initialBackoffMs && maxBackoffMs <= 5_000,
    "source_invalid",
    "invalid V4 RPC maxBackoffMs",
  );
  requireV4(
    Number.isSafeInteger(maxTotalMs) && maxTotalMs >= attemptTimeoutMs && maxTotalMs <= 20_000,
    "source_invalid",
    "invalid V4 RPC maxTotalMs",
  );
  return { maxRetries, attemptTimeoutMs, initialBackoffMs, maxBackoffMs, maxTotalMs };
}

function createBoundedReadTransport(rpcUrl: string, policy: Required<V4RpcRetryOptions>) {
  return custom(
    {
      async request({ method, params }) {
        const deadline = Date.now() + policy.maxTotalMs;
        const canRetryMethod = RETRYABLE_V4_READ_METHODS.has(method);
        let attempt = 0;
        let lastError: unknown;
        while (true) {
          const remainingBeforeAttempt = deadline - Date.now();
          if (attempt > 0 && remainingBeforeAttempt < 10) {
            throw lastError;
          }
          const timeout = Math.min(policy.attemptTimeoutMs, Math.max(10, remainingBeforeAttempt));
          const inner = http(rpcUrl, { retryCount: 0, timeout })({ retryCount: 0, timeout });
          try {
            return await inner.request({ method, params } as never);
          } catch (error) {
            lastError = error;
            if (!canRetryMethod || attempt >= policy.maxRetries || !isTransientRpcReadError(error)) {
              throw error;
            }
            const backoffMs = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** attempt);
            const remainingAfterFailure = deadline - Date.now();
            if (remainingAfterFailure - backoffMs < 10) {
              throw error;
            }
            attempt += 1;
            if (backoffMs > 0) {
              await sleep(backoffMs);
            }
          }
        }
      },
    },
    { retryCount: 0 },
  );
}

function isEip1898UnsupportedError(error: unknown): boolean {
  if (isTransientRpcReadError(error)) return false;
  for (const item of walkErrorChain(error)) {
    if (item instanceof HttpRequestError || item instanceof TimeoutError) continue;
    const code =
      typeof item === "object" && item !== null && "code" in item
        ? (item as { code?: unknown }).code
        : undefined;
    if (code === -32602) return true;
    const details =
      typeof item === "object" &&
      item !== null &&
      "details" in item &&
      typeof (item as { details?: unknown }).details === "string"
        ? (item as { details: string }).details
        : undefined;
    if (details && /requireCanonical|invalid (params|argument)/i.test(details)) {
      return true;
    }
  }
  return false;
}

/** Resolves a block tag once and pins every read to that canonical block hash (EIP-1898). */
export class PinnedV4Reader {
  readonly client: PublicClient;
  readonly block: PinnedBlock;
  readonly rpcUrl: string;

  private constructor(client: PublicClient, block: PinnedBlock, rpcUrl: string) {
    this.client = client;
    this.block = block;
    this.rpcUrl = rpcUrl;
  }

  static async open(
    rpcUrl: string,
    tag: PinnedReadBlockTag,
    expectedChainId: bigint,
    rpcRetry?: V4RpcRetryOptions,
  ): Promise<PinnedV4Reader> {
    const policy = normalizeRpcRetryOptions(rpcRetry);
    const client = createPublicClient({ transport: createBoundedReadTransport(rpcUrl, policy), cacheTime: 0 });
    let chainId: number;
    let raw: { number: Hex; hash: Hex; parentHash?: Hex; timestamp: Hex } | null;
    try {
      [chainId, raw] = await Promise.all([
        client.getChainId(),
        client.request({ method: "eth_getBlockByNumber", params: [tag, false] } as never) as Promise<typeof raw>,
      ]);
    } catch (error) {
      throw new V4RegistryError("rpc_error", `${rpcUrl}: ${(error as Error).message}`);
    }
    requireV4(
      BigInt(chainId) === expectedChainId,
      "chain_mismatch",
      `RPC reports chain ${chainId}, source names ${expectedChainId}`,
    );
    requireV4(raw !== null, "rpc_error", `${rpcUrl} returned no ${tag} block`);
    const block: PinnedBlock = {
      tag,
      number: BigInt(raw.number),
      hash: raw.hash,
      ...(typeof raw.parentHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.parentHash)
        ? { parentHash: raw.parentHash.toLowerCase() as Hex }
        : {}),
      timestamp: BigInt(raw.timestamp),
    };
    return new PinnedV4Reader(client, block, rpcUrl);
  }

  private get blockIdentifier() {
    return { blockHash: this.block.hash, requireCanonical: true };
  }

  private async request<T>(method: string, params: unknown[]): Promise<T> {
    try {
      return (await this.client.request({ method, params } as never)) as T;
    } catch (error) {
      const message = (error as Error).message;
      if (isEip1898UnsupportedError(error)) {
        throw new V4RegistryError("rpc_unsupported", `${this.rpcUrl} rejected EIP-1898 block hash read: ${message}`);
      }
      throw new V4RegistryError("rpc_error", `${method} at block ${this.block.hash}: ${message}`);
    }
  }

  getCode(address: Address): Promise<Hex> {
    return this.request<Hex>("eth_getCode", [address, this.blockIdentifier]);
  }

  async read<const TAbi extends Abi>(address: Address, abi: TAbi, functionName: string, args: readonly unknown[] = []) {
    const data = encodeFunctionData({ abi, functionName, args } as never);
    const result = await this.request<Hex>("eth_call", [{ to: address, data }, this.blockIdentifier]);
    return decodeFunctionResult({ abi, functionName, data: result } as never) as unknown;
  }

  /** Re-verify that this pinned block hash is still canonical at `this.block.number`. */
  async verifyCanonical(): Promise<void> {
    const raw = (await this.request<{ hash: Hex } | null>("eth_getBlockByNumber", [
      `0x${this.block.number.toString(16)}`,
      false,
    ])) as { hash: Hex } | null;
    requireV4(
      raw !== null && raw.hash.toLowerCase() === this.block.hash.toLowerCase(),
      "reorg_detected",
      `pinned ${this.block.tag} block ${this.block.number} (${this.block.hash}) is no longer canonical`,
    );
  }
}

function exactObjectFields(value: unknown, expected: readonly string[]): Record<string, unknown> {
  requireV4(value !== null && typeof value === "object" && !Array.isArray(value), "source_invalid", "expected object");
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  requireV4(
    keys.length === expected.length && expected.every((key) => Object.hasOwn(row, key)),
    "source_invalid",
    "unexpected or missing V4 source field",
  );
  return row;
}

export function parseSharedRegistrySourceV4(value: unknown): SharedRegistrySourceV4 {
  const row = exactObjectFields(value, [
    "schema", "protocolVersion", "sourceCommit", "sourceSha256", "abiSha256",
    "chainId", "registry", "runtimeCodeHash", "deployment", "constructor",
  ]);
  const { sourceSha256, abiSha256 } = sharedRegistryV4Build;
  requireV4(
    row.schema === "pirate.shared-registry-source/5" &&
      row.protocolVersion === 5 &&
      typeof row.sourceCommit === "string" &&
      /^[0-9a-f]{40}$/.test(row.sourceCommit) &&
      row.sourceSha256 === sourceSha256 &&
      row.abiSha256 === abiSha256,
    "source_invalid",
    "unselected V5 release",
  );
  requireV4(
    row.chainId === 31337 || row.chainId === 6343 || row.chainId === 4326,
    "chain_not_allowed",
    "unsupported V4 chain",
  );
  const deployment = exactObjectFields(row.deployment, ["blockNumber", "blockHash", "transactionHash"]);
  const blockNumber = deployment.blockNumber;
  requireV4(
    typeof blockNumber === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(blockNumber) &&
      BigInt(blockNumber) <= 0xffffffffffffffffn,
    "source_invalid",
    "invalid deployment block",
  );
  const ctor = exactObjectFields(row.constructor, ["admin", "paymentToken", "treasury", "checkers", "threshold"]);
  requireV4(
    Array.isArray(ctor.checkers) && ctor.checkers.length > 0 && ctor.checkers.length <= 32,
    "source_invalid",
    "invalid V5 initial checkers",
  );
  const checkers = ctor.checkers.map((entry) => requireNonzeroAddress(entry, "source_invalid"));
  requireV4(new Set(checkers).size === checkers.length, "source_invalid", "duplicate V5 initial checker");
  requireV4(
    typeof ctor.threshold === "number" &&
      Number.isSafeInteger(ctor.threshold) &&
      ctor.threshold >= 1 &&
      ctor.threshold <= checkers.length,
    "source_invalid",
    "invalid V5 checker threshold",
  );
  requireNonzeroBytes32(row.runtimeCodeHash, "source_invalid");
  requireNonzeroBytes32(deployment.blockHash, "source_invalid");
  requireNonzeroBytes32(deployment.transactionHash, "source_invalid");
  return {
    schema: "pirate.shared-registry-source/5",
    protocolVersion: 5,
    sourceCommit: row.sourceCommit,
    sourceSha256,
    abiSha256,
    chainId: row.chainId,
    registry: requireNonzeroAddress(row.registry, "source_invalid"),
    runtimeCodeHash: row.runtimeCodeHash,
    deployment: {
      blockNumber,
      blockHash: deployment.blockHash,
      transactionHash: deployment.transactionHash,
    },
    constructor: {
      admin: requireNonzeroAddress(ctor.admin, "source_invalid"),
      paymentToken: requireNonzeroAddress(ctor.paymentToken, "source_invalid"),
      treasury: requireNonzeroAddress(ctor.treasury, "source_invalid"),
      checkers,
      threshold: ctor.threshold,
    },
  };
}

export function sharedSourceSha256V4(value: unknown): string {
  return sha256Hex(JSON.stringify(parseSharedRegistrySourceV4(value)));
}

function verifyRuntimeBytecode(code: Hex, source: SharedRegistrySourceV4): void {
  requireV4(
    typeof code === "string" &&
      code.length === 2 + 2 * sharedRegistryV4Build.runtimeBytes &&
      /^0x[0-9a-fA-F]+$/.test(code) &&
      keccak256(code) === source.runtimeCodeHash,
    "code_mismatch",
    "V4 deployed runtime differs",
  );
  const data = hexToBytes(code);
  const addressWord = (addr: Address) => encodeAbiParameters([{ type: "address" }], [addr]);
  const chainWord = encodeAbiParameters([{ type: "uint256" }], [BigInt(source.chainId)]);
  const nameHash = keccak256(stringToHex("Community Names"));
  const versionHash = keccak256(stringToHex("5"));
  const domainHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [
        keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
        nameHash,
        versionHash,
        BigInt(source.chainId),
        source.registry,
      ],
    ),
  );
  const maskWord = (offset: number, expected: Hex) => {
    requireV4(
      bytesToHex(data.subarray(offset, offset + 32)) === expected.toLowerCase(),
      "code_mismatch",
      "V4 immutable value differs from deployment",
    );
    data.fill(0, offset, offset + 32);
  };
  for (const offset of sharedRegistryV4Immutables.paymentTokenOffsets) {
    maskWord(offset, addressWord(source.constructor.paymentToken));
  }
  maskWord(sharedRegistryV4Immutables.verifyingContractOffset, addressWord(source.registry));
  maskWord(sharedRegistryV4Immutables.chainIdOffset, chainWord);
  maskWord(sharedRegistryV4Immutables.domainSeparatorOffset, domainHash);
  maskWord(sharedRegistryV4Immutables.hashedNameOffset, nameHash);
  maskWord(sharedRegistryV4Immutables.hashedVersionOffset, versionHash);
  requireV4(
    sha256Hex(data) === sharedRegistryV4Build.runtimeTemplateSha256,
    "code_mismatch",
    "runtime differs outside V4 immutables",
  );
}

// Process-level cache of verified immutable V4 contract deployments so bytecode,
// creation tx, and deployment block verification run once per process instead of on every read.
// Keyed unambiguously by JSON tuple of (rpcUrl, chainId, registry, selectionSha256,
// deployment.blockHash, deployment.transactionHash, runtimeTemplateSha256).
const MAX_VERIFIED_V4_DEPLOYMENTS = 128;
const verifiedV4Deployments = new Set<string>();

export function clearVerifiedV4DeploymentCache(): void {
  verifiedV4Deployments.clear();
}

export async function verifySharedSourceV4(options: SharedV4SourceOptions) {
  const source = parseSharedRegistrySourceV4(options.source);
  Object.freeze(source.deployment);
  Object.freeze(source.constructor.checkers);
  Object.freeze(source.constructor);
  Object.freeze(source);
  const selectionSha256 = sha256Hex(JSON.stringify(source));
  requireV4(selectionSha256 === options.expectedSourceSha256, "source_mismatch", "selected V4 profile differs");
  const abi = options.abi ? structuredClone(options.abi) : sharedRegistryV4Abi;
  if (options.abi) {
    requireV4(sha256Hex(JSON.stringify(abi)) === source.abiSha256, "abi_mismatch", "compiled V4 ABI differs");
  }
  const initCode = options.initCode ?? sharedRegistryV4InitCode;
  if (options.initCode) {
    requireV4(
      typeof initCode === "string" &&
        initCode.length === 2 + 2 * sharedRegistryV4Build.initCodeBytes &&
        /^0x[0-9a-f]+$/.test(initCode) &&
        sha256Hex(hexToBytes(initCode)) === sharedRegistryV4Build.initCodeSha256,
      "source_mismatch",
      "compiled V4 creation code differs",
    );
  }
  const maxAge = options.maxAgeSeconds;
  requireV4(Number.isSafeInteger(maxAge) && maxAge > 0 && maxAge <= 5400, "source_invalid", "invalid V4 safe-block age");
  const now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const reader = await PinnedV4Reader.open(options.rpcUrl, "safe", BigInt(source.chainId), options.rpcRetry);
  Object.freeze(reader.block);
  requireNonzeroBytes32(reader.block.hash, "source_unconfirmed");
  let last = reader.block.timestamp;
  const checkTime = () => {
    const current = now();
    requireV4(typeof current === "bigint" && current >= last, "clock_skew", "clock precedes V4 safe block");
    requireV4(current - reader.block.timestamp <= BigInt(maxAge), "stale_state", "V4 safe block expired");
    last = current;
    return current;
  };
  checkTime();
  const blockNumber = BigInt(source.deployment.blockNumber);
  requireV4(blockNumber <= reader.block.number, "source_unconfirmed", "V4 deployment newer than safe block");
  const { registry, deployment } = source;
  const useDeploymentCache = options.cacheVerifiedDeployment === true;
  const deploymentCacheKey = JSON.stringify([
    options.rpcUrl,
    source.chainId,
    registry,
    selectionSha256,
    deployment.blockHash,
    deployment.transactionHash,
    sharedRegistryV4Build.runtimeTemplateSha256,
  ]);

  if (!useDeploymentCache || !verifiedV4Deployments.has(deploymentCacheKey)) {
    const calldata = encodeDeployData({
      abi,
      bytecode: initCode,
      args: [
        source.constructor.admin,
        source.constructor.paymentToken,
        source.constructor.treasury,
        source.constructor.checkers,
        source.constructor.threshold,
      ],
    });
    const [code, version, token, receipt] = await Promise.all([
      reader.getCode(registry),
      reader.read(registry, abi, "PROTOCOL_VERSION"),
      reader.read(registry, abi, "paymentToken"),
      reader.client.getTransactionReceipt({ hash: deployment.transactionHash }),
    ]);
    checkTime();
    verifyRuntimeBytecode(code, source);
    requireV4(
      version === 5 && typeof token === "string" && getAddress(token) === source.constructor.paymentToken,
      "source_mismatch",
      "V5 protocol version or renewal token differs",
    );
    let block: Awaited<ReturnType<typeof canonicalReceiptTransaction>>["block"];
    let tx: Awaited<ReturnType<typeof canonicalReceiptTransaction>>["transaction"];
    try {
      ({ block, transaction: tx } = await canonicalReceiptTransaction(reader.client, {
        hash: deployment.transactionHash,
        receipt,
        head: reader.block.number,
      }));
    } catch (error) {
      if (error instanceof CanonicalTransactionError) {
        throw new V4RegistryError("deployment_mismatch", "V4 deployment transaction or receipt differs");
      }
      throw error;
    }
    requireV4(
      block.number === blockNumber &&
        block.hash === deployment.blockHash &&
        tx.hash === deployment.transactionHash &&
        tx.blockHash === block.hash &&
        tx.blockNumber === blockNumber &&
        tx.to === null &&
        tx.value === 0n &&
        tx.input === calldata &&
        typeof tx.from === "string" &&
        Number.isSafeInteger(tx.nonce) &&
        tx.nonce >= 0 &&
        getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) }) === registry &&
        receipt.status === "success" &&
        receipt.transactionHash === deployment.transactionHash &&
        receipt.blockNumber === blockNumber &&
        receipt.blockHash === block.hash &&
        typeof receipt.contractAddress === "string" &&
        getAddress(receipt.contractAddress) === registry,
      "deployment_mismatch",
      "V4 deployment transaction or receipt differs",
    );
    const [creation, currentCode] = await Promise.all([
      reader.client.getBlock({ blockNumber }),
      reader.getCode(registry),
    ]);
    requireV4(
      creation.number === blockNumber && creation.hash === deployment.blockHash,
      "source_unconfirmed",
      "V4 deployment block is not canonical",
    );
    requireV4(keccak256(currentCode) === source.runtimeCodeHash, "code_mismatch", "V4 code changed");
    if (useDeploymentCache) {
      if (verifiedV4Deployments.size >= MAX_VERIFIED_V4_DEPLOYMENTS) {
        const oldest = verifiedV4Deployments.values().next().value;
        if (oldest !== undefined) verifiedV4Deployments.delete(oldest);
      }
      verifiedV4Deployments.add(deploymentCacheKey);
    }
  }

  const finish = async () => {
    checkTime();
    const [safe, confirmed] = await Promise.all([
      reader.client.getBlock({ blockNumber: reader.block.number }),
      reader.client.getBlock({ blockTag: "safe" }),
    ]);
    requireV4(
      safe.number === reader.block.number &&
        safe.hash === reader.block.hash &&
        safe.timestamp === reader.block.timestamp &&
        confirmed.number !== null &&
        confirmed.hash !== null &&
        confirmed.number >= safe.number &&
        confirmed.timestamp >= safe.timestamp &&
        (confirmed.number !== safe.number || (confirmed.hash === safe.hash && confirmed.timestamp === safe.timestamp)),
      "source_unconfirmed",
      "V4 source block is no longer canonical",
    );
    checkTime();
  };
  return {
    source,
    abi,
    reader,
    selectionSha256,
    checkTime,
    finish,
    preparationSource: Object.freeze({
      schema: "pirate.shared-registry-v5-preparation/1" as const,
      protocolVersion: 5 as const,
      chainId: source.chainId,
      registry,
      sourceCommit: source.sourceCommit,
      sourceSha256: source.sourceSha256,
      abiSha256: source.abiSha256,
      runtimeCodeHash: source.runtimeCodeHash,
    }),
  };
}

const ERC20_DECIMALS_ABI = [
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
] as const;

/** Read and validate ERC-20 `decimals()` at a pinned canonical block (0..18). */
export async function readVerifiedPaymentTokenDecimals(
  reader: PinnedV4Reader,
  tokenAddress: Address,
): Promise<number> {
  const raw = (await reader.read(getAddress(tokenAddress), ERC20_DECIMALS_ABI, "decimals")) as number | bigint;
  const decimals = Number(raw);
  requireV4(
    Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 18,
    "invalid_payment_token_decimals",
    "payment token decimals must be an integer between 0 and 18",
  );
  return decimals;
}
