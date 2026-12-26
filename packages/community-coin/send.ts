// Stateless community coin Send with OneAtATime (SIMPLER.md rules 1 to 17 and
// DECISION-STATELESS.md). The server keeps NO send rows, NO send tables, NO
// send queue, and NO periodic loop. Every unresolved press stays in its own
// record keyed by `what` on the device; every status and preparation evaluates
// all of them in one block-hash-pinned snapshot until the finalized chain
// answers each press for itself.
// Only the community's own coin; ETH, USDm, and Swap stay off here.
import {
  BlockNotFoundError,
  TransactionReceiptNotFoundError,
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  pad,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { CommunityError } from "../community/common.ts";
import { onlyTest, wei, whole, type Call, type Chain } from "./chain.ts";
import { oneAtATimeAbi } from "./send-abi.ts";

export const ONE_AT_A_TIME_TAG = "OneAtATime.v1" as const;
export const ONE_AT_A_TIME_TAG_BYTES32: Hex = pad(
  stringToHex(ONE_AT_A_TIME_TAG),
  { dir: "right", size: 32 },
);

/** Window from the answering block's time after which an unmined approval expires. */
export const COIN_SEND_WINDOW_SECONDS = 120;

/** Rule 9 / REVIEW 4: `until` must be strictly ahead of server clock and at most 10 minutes ahead. */
export const COIN_SEND_MAX_UNTIL_DRIFT_SECONDS = 10 * 60;

/** Rule 17 / DECISION-STATELESS #2: at most ten unresolved press records per device. */
export const COIN_SEND_MAX_PRIOR_WHATS = 10;

/** Rule 15: finalized blocks at least this far behind finalized head whose logs
 * are absent on a pruned RPC fall back to "unclear" so nobody is locked out. */
export const COIN_SEND_PRUNED_FINAL_BLOCKS = 10_000n;

/** Rule 11 / SECOND 10: single time limit (ms) around balance reads and earned-coin delivery. */
export const COIN_SEND_DELIVERY_TIMEOUT_MS = 8_000;

const TRANSFER_TOPIC = keccak256(
  toHex("Transfer(address,address,uint256)"),
).toLowerCase();
const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const BYTES6_RE = /^0x[0-9a-f]{12}$/i;
const E18 = 10n ** 18n;

export interface ChainBlockRef {
  readonly number: bigint;
  readonly hash: Hex;
  readonly time: number;
}

export interface OneAtATimeLook {
  readonly last: Hex;
  readonly lastAt: bigint;
  readonly at: bigint;
  readonly number: bigint;
  readonly time: number;
}

export interface WentTransferLog {
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
}

export interface WentTxCheck {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly blockTime: number;
  readonly before: Hex;
  readonly until: number;
  /** Every ERC-20 Transfer log emitted by the known community coin in this tx. */
  readonly coinTransfers: readonly WentTransferLog[];
  /** True iff receipt succeeded and contained the exact matching Went log. */
  readonly ok: boolean;
}

export type InspectWentResult =
  | { readonly kind: "found"; readonly check: WentTxCheck }
  | { readonly kind: "missing" }
  | { readonly kind: "pruned" };

export interface CoinSendChain {
  readonly chainId: number;
  /** Reads the latest, finalized, or numbered block header. */
  block(
    tagOrNumber: "latest" | "finalized" | bigint,
  ): Promise<ChainBlockRef | null>;
  /** Calls OneAtATime.look pinned to exact `block.hash` (or falls back to
   * `block.number` with before/after block-hash verification if the provider
   * cannot answer eth_call by blockHash). Returns null on hash mismatch. */
  lookAtBlock(
    contract: Address,
    account: Address,
    line: Hex,
    what: Hex,
    block: ChainBlockRef,
  ): Promise<OneAtATimeLook | null>;
  /** Inspects Went(account, line, what) and its receipt in `blockNumber`,
   * pinned to that block's hash (and cross-checked against `expectedBlockHash`
   * when supplied by the snapshot). */
  inspectWent(
    contract: Address,
    coin: Address,
    account: Address,
    line: Hex,
    what: Hex,
    blockNumber: bigint,
    expectedBlockHash?: Hex,
  ): Promise<InspectWentResult>;
}

export interface CoinSendConfig {
  readonly chainId: number;
  readonly communityId: string;
  readonly contract: Address;
  readonly coin: Address;
  readonly chain: CoinSendChain;
  /** Additional contract addresses refused as recipients on prepare (e.g. rewards, pool). */
  readonly refusedRecipients?: readonly Address[];
  /** Wall clock in Unix seconds (Rule 9 / REVIEW 4 `until` guard). */
  readonly clock?: () => number;
  /** Override for tests simulating pruned finalized history. */
  readonly prunedFinalBlocks?: bigint;
}

export interface CoinSendCheckTarget {
  readonly acknowledged?: boolean;
  readonly what: Hex;
  readonly before: Hex;
  readonly until: number;
  readonly to: Address;
  readonly amount: number;
}

export type CoinSendPaymentSnapshot =
  | {
      readonly status: "sent";
      readonly finalized: boolean;
      readonly what: Hex;
      readonly before: Hex;
      readonly until: number;
      readonly to: Address;
      readonly amount: number;
      readonly at: number;
      readonly txHash: Hex;
      readonly blockNumber: string;
    }
  | {
      readonly status: "unclear";
      readonly finalized: true;
      readonly what: Hex;
      readonly txHash: Hex | null;
      readonly blockNumber: string;
      readonly at: number | null;
    }
  | {
      readonly status: "checking";
      readonly finalized: false;
      readonly waitingForFinality?: boolean;
      readonly what: Hex;
      readonly blockNumber: string;
    };

export type CoinSendPressOutcome =
  | CoinSendPaymentSnapshot
  | {
      readonly status: "not_sent";
      readonly finalized: boolean;
      readonly what: Hex;
      readonly lastHash: Hex;
    }
  | {
      readonly status: "replaced";
      readonly finalized: boolean;
      readonly what: Hex;
      readonly lastHash: Hex;
      readonly replacedBy:
        | Extract<CoinSendPaymentSnapshot, { status: "sent" | "unclear" }>
        | { readonly status: "none"; readonly lastHash: Hex };
    };

export type CoinSendHeadSnapshot =
  | { readonly kind: "checking" }
  | { readonly kind: "ready" }
  | { readonly kind: "none"; readonly finalized: boolean }
  | { readonly kind: "unseen"; readonly payment: CoinSendPaymentSnapshot };

export interface CoinSendCheckResponse {
  readonly chainId: number;
  readonly contract: Address;
  readonly line: Hex;
  readonly blockNumber: string;
  readonly blockHash: Hex;
  readonly blockTime: number;
  readonly lastHash: Hex;
  /** Individual outcome for every unresolved press supplied in `presses`, keyed by lowercase `what`. */
  readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
  /** Head comparison against `shown` in the same pinned snapshot. */
  readonly head: CoinSendHeadSnapshot;
}

export type CoinSendPrepareResponse =
  | {
      readonly kind: "prepared";
      readonly chainId: number;
      readonly contract: Address;
      readonly line: Hex;
      readonly blockNumber: string;
      readonly blockHash: Hex;
      readonly blockTime: number;
      readonly wallet: Address;
      readonly to: Address;
      readonly amount: number;
      readonly before: Hex;
      readonly what: Hex;
      readonly until: number;
      readonly nonce: Hex;
      readonly calls: readonly Call[];
      readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
    }
  | {
      readonly kind: "prior_went";
      readonly chainId: number;
      readonly contract: Address;
      readonly line: Hex;
      readonly blockNumber: string;
      readonly blockHash: Hex;
      readonly blockTime: number;
      readonly lastHash: Hex;
      readonly payment: CoinSendPaymentSnapshot;
      readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
    }
  | {
      readonly kind: "unseen";
      readonly chainId: number;
      readonly contract: Address;
      readonly line: Hex;
      readonly blockNumber: string;
      readonly blockHash: Hex;
      readonly blockTime: number;
      readonly lastHash: Hex;
      readonly payment: CoinSendPaymentSnapshot;
      readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
    }
  | {
      readonly kind: "none";
      readonly chainId: number;
      readonly contract: Address;
      readonly line: Hex;
      readonly blockNumber: string;
      readonly blockHash: Hex;
      readonly blockTime: number;
      readonly lastHash: Hex;
      readonly finalized: boolean;
      readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
    };

export class CoinSendError extends CommunityError {
  readonly detail?: Record<string, unknown>;
  constructor(
    code: string,
    status: number,
    detail?: Record<string, unknown>,
  ) {
    super(code, status);
    this.detail = detail;
  }
}

export function coinSendLine(communityId: string): Hex {
  return keccak256(toHex(communityId)).toLowerCase() as Hex;
}

function normalizeMember(value: string): Address {
  if (!LOWER_ADDRESS_RE.test(value) || value === zeroAddress) {
    throw new CoinSendError("member_invalid", 400);
  }
  return value as Address;
}

/** Validates a 0x address with 40 hex digits. All-lowercase and all-uppercase
 * are accepted as-is; mixed-case must match its EIP-55 checksum. Rejects zero. */
export function normalizeCoinSendAddress(
  value: unknown,
  code = "address_invalid",
): Address {
  if (typeof value !== "string") {
    throw new CoinSendError(code, 400);
  }
  const trimmed = value.trim();
  if (!HEX_ADDRESS_RE.test(trimmed)) {
    throw new CoinSendError(code, 400);
  }
  const digits = trimmed.slice(2);
  const lower = trimmed.toLowerCase() as Address;
  if (/[a-f]/.test(digits) && /[A-F]/.test(digits)) {
    if (getAddress(lower) !== trimmed) {
      throw new CoinSendError(code, 400);
    }
  }
  if (lower === zeroAddress) throw new CoinSendError(code, 400);
  return lower;
}

function normalizeAddress(value: string, code = "address_invalid"): Address {
  return normalizeCoinSendAddress(value, code);
}

function normalizeBytes32(value: string, code: string): Hex {
  if (typeof value !== "string" || !BYTES32_RE.test(value)) {
    throw new CoinSendError(code, 400);
  }
  return value.toLowerCase() as Hex;
}

export function normalizeCoinSendNonce(value: string): Hex {
  if (typeof value !== "string" || !BYTES6_RE.test(value)) {
    throw new CoinSendError("nonce_invalid", 400);
  }
  return value.toLowerCase() as Hex;
}

/** Rule 16: the press's 6 random bytes sit in the last 6 bytes of `what`. */
export function extractCoinSendNonce(what: Hex): Hex {
  const normalized = normalizeBytes32(what, "invalid_json");
  return `0x${normalized.slice(-12)}` as Hex;
}

function buildRefusedRecipientSet(
  config: Pick<CoinSendConfig, "contract" | "coin" | "refusedRecipients">,
  member: Address,
  wallet: Address,
): Set<string> {
  const refused = new Set<string>([
    zeroAddress,
    member.toLowerCase(),
    wallet.toLowerCase(),
    config.coin.toLowerCase(),
    config.contract.toLowerCase(),
  ]);
  if (config.refusedRecipients) {
    for (const addr of config.refusedRecipients) {
      if (addr) refused.add(addr.toLowerCase());
    }
  }
  return refused;
}

export function coinTransferCall(
  coin: Address,
  to: Address,
  amount: number,
): Call {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new CoinSendError("amount_invalid", 400);
  }
  const normalizedCoin = normalizeAddress(coin);
  const normalizedTo = normalizeAddress(to);
  return {
    to: normalizedCoin,
    value: "0",
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [normalizedTo, wei(amount)],
    }),
  };
}

/** Rule 8 + Rule 16: 32-byte `what` = first 26 bytes of
 * `keccak256(abi.encode(tag, chainId, contract, account, line, before, until, nonce, calls))`
 * followed by the press's 6-byte `nonce`. */
export function coinSendWhat(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly account: Address;
  readonly line: Hex;
  readonly before: Hex;
  readonly until: number;
  readonly nonce: Hex;
  readonly calls: readonly Call[];
}): Hex {
  onlyTest(input.chainId);
  if (!Number.isSafeInteger(input.until) || input.until < 1) {
    throw new CoinSendError("invalid_json", 400);
  }
  const nonce = normalizeCoinSendNonce(input.nonce);
  const encodedCalls = input.calls.map((c) => ({
    to: normalizeAddress(c.to),
    value: BigInt(c.value),
    data: c.data,
  }));
  const encoded = encodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "uint256" },
      { type: "address" },
      { type: "address" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "bytes6" },
      {
        type: "tuple[]",
        components: [
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
    ],
    [
      ONE_AT_A_TIME_TAG_BYTES32,
      BigInt(input.chainId),
      normalizeAddress(input.contract),
      normalizeAddress(input.account),
      normalizeBytes32(input.line, "invalid_json"),
      normalizeBytes32(input.before, "seen_invalid"),
      BigInt(input.until),
      nonce,
      encodedCalls,
    ],
  );
  const fullHash = keccak256(encoded).toLowerCase();
  return `${fullHash.slice(0, 2 + 52)}${nonce.slice(2)}` as Hex;
}

export function buildCoinSendCalls(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly account: Address;
  readonly line: Hex;
  readonly before: Hex;
  readonly until: number;
  readonly nonce: Hex;
  readonly to: Address;
  readonly amount: number;
}): { readonly what: Hex; readonly calls: readonly Call[] } {
  onlyTest(input.chainId);
  const contract = normalizeAddress(input.contract);
  const account = normalizeAddress(input.account);
  const line = normalizeBytes32(input.line, "invalid_json");
  const before = normalizeBytes32(input.before, "seen_invalid");
  const nonce = normalizeCoinSendNonce(input.nonce);
  const behind = [coinTransferCall(input.coin, input.to, input.amount)];
  const what = coinSendWhat({
    chainId: input.chainId,
    contract,
    account,
    line,
    before,
    until: input.until,
    nonce,
    calls: behind,
  });
  const takeCall: Call = {
    to: contract,
    value: "0",
    data: encodeFunctionData({
      abi: oneAtATimeAbi,
      functionName: "take",
      args: [account, line, before, what, BigInt(input.until)],
    }),
  };
  return { what, calls: [takeCall, ...behind] };
}

export type VerifiedWentPayment =
  | {
      readonly kind: "matched";
      readonly what: Hex;
      readonly before: Hex;
      readonly until: number;
      readonly to: Address;
      readonly amount: number;
      readonly at: number;
      readonly txHash: Hex;
      readonly blockNumber: bigint;
      readonly blockHash: Hex;
    }
  | {
      readonly kind: "mismatched";
      readonly what: Hex;
      readonly at: number;
      readonly txHash: Hex;
      readonly blockNumber: bigint;
      readonly blockHash: Hex;
    };

/** Rule 12 + Rule 16: verifies a payment from the chain alone by extracting the
 * 6-byte nonce from `what` and recomputing the exact fingerprint from the
 * `Went` event's `(before, until)` and the single coin `Transfer` log in the
 * same receipt. */
export function verifyWentReceipt(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly account: Address;
  readonly line: Hex;
  readonly what: Hex;
  readonly check: WentTxCheck;
  readonly expectedTo?: Address;
  readonly expectedAmount?: number;
}): VerifiedWentPayment {
  const { check } = input;
  const account = input.account.toLowerCase() as Address;
  const what = input.what.toLowerCase() as Hex;
  const mismatch: VerifiedWentPayment = {
    kind: "mismatched",
    what,
    at: check.blockTime,
    txHash: check.txHash,
    blockNumber: check.blockNumber,
    blockHash: check.blockHash,
  };

  if (!check.ok || check.coinTransfers.length !== 1) return mismatch;
  const transfer = check.coinTransfers[0]!;
  const to = transfer.to.toLowerCase() as Address;
  if (
    transfer.from.toLowerCase() !== account ||
    to === zeroAddress ||
    to === account ||
    transfer.value <= 0n ||
    transfer.value % E18 !== 0n
  ) {
    return mismatch;
  }
  const amount = whole(transfer.value);
  if (!Number.isSafeInteger(amount) || amount < 1) return mismatch;
  if (input.expectedTo && to !== input.expectedTo.toLowerCase()) return mismatch;
  if (input.expectedAmount !== undefined && amount !== input.expectedAmount) {
    return mismatch;
  }
  if (!Number.isSafeInteger(check.until) || check.until < 1) return mismatch;

  try {
    const nonce = extractCoinSendNonce(what);
    const recomputed = coinSendWhat({
      chainId: input.chainId,
      contract: input.contract,
      account,
      line: input.line,
      before: check.before,
      until: check.until,
      nonce,
      calls: [coinTransferCall(input.coin, to, amount)],
    });
    if (recomputed !== what) return mismatch;
  } catch {
    return mismatch;
  }

  return {
    kind: "matched",
    what,
    before: check.before.toLowerCase() as Hex,
    until: check.until,
    to,
    amount,
    at: check.blockTime,
    txHash: check.txHash,
    blockNumber: check.blockNumber,
    blockHash: check.blockHash,
  };
}

function isUnsupportedBlockHashParam(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? `${error.message} ${"details" in error ? String((error as { details?: unknown }).details ?? "") : ""}`
      : String(error ?? "");
  return /invalid param|invalid argument|invalid block|blockhash|unmarshal|cannot unmarshal|eip-1898|method not supported/i.test(
    msg,
  );
}

function isPrunedHistoryError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? `${error.message} ${"details" in error ? String((error as { details?: unknown }).details ?? "") : ""}`
      : String(error ?? "");
  return /pruned|missing trie|historical|ancient|distance to target block|old state/i.test(
    msg,
  );
}

function isBlockNotFoundError(error: unknown): boolean {
  if (error instanceof BlockNotFoundError) return true;
  const msg =
    error instanceof Error
      ? `${error.message} ${"details" in error ? String((error as { details?: unknown }).details ?? "") : ""}`
      : String(error ?? "");
  return /header not found|block not found|unknown block/i.test(msg);
}

/** Creates a block-hash-pinned CoinSendChain backed by viem's public client on MegaETH testnet. */
export function createViemCoinSendChain(
  read: Chain["read"],
  chainId: number,
): CoinSendChain {
  onlyTest(chainId);

  async function readBlockRef(
    tagOrNumber: "latest" | "finalized" | bigint,
  ): Promise<ChainBlockRef | null> {
    onlyTest(chainId);
    try {
      const b =
        typeof tagOrNumber === "bigint"
          ? await read.getBlock({ blockNumber: tagOrNumber })
          : await read.getBlock({ blockTag: tagOrNumber });
      if (b.number === null || !b.hash) return null;
      return {
        number: b.number,
        hash: b.hash.toLowerCase() as Hex,
        time: Number(b.timestamp),
      };
    } catch {
      return null;
    }
  }

  return {
    chainId,
    block: readBlockRef,

    async lookAtBlock(contract, account, line, what, block) {
      onlyTest(chainId);
      const data = encodeFunctionData({
        abi: oneAtATimeAbi,
        functionName: "look",
        args: [account, line, what],
      });

      const requester = read as unknown as {
        request?: (args: {
          method: string;
          params: readonly unknown[];
        }) => Promise<Hex>;
      };
      if (typeof requester.request === "function") {
        try {
          const raw = await requester.request({
            method: "eth_call",
            params: [{ to: contract, data }, { blockHash: block.hash }],
          });
          const [last, lastAt, at, number, time] = decodeFunctionResult({
            abi: oneAtATimeAbi,
            functionName: "look",
            data: raw,
          });
          if (number !== block.number) return null;
          return {
            last: last.toLowerCase() as Hex,
            lastAt,
            at,
            number,
            time: Number(time),
          };
        } catch (error) {
          if (!isUnsupportedBlockHashParam(error)) {
            if (isPrunedHistoryError(error) || isBlockNotFoundError(error)) {
              return null;
            }
            throw error;
          }
          // Fall through to number + before/after block-hash check.
        }
      }

      const beforeRef = await readBlockRef(block.number);
      if (!beforeRef || beforeRef.hash !== block.hash) return null;
      const [last, lastAt, at, number, time] = await read.readContract({
        address: contract,
        abi: oneAtATimeAbi,
        functionName: "look",
        args: [account, line, what],
        blockNumber: block.number,
      });
      const afterRef = await readBlockRef(block.number);
      if (!afterRef || afterRef.hash !== block.hash || number !== block.number) {
        return null;
      }
      return {
        last: last.toLowerCase() as Hex,
        lastAt,
        at,
        number,
        time: Number(time),
      };
    },

    async inspectWent(
      contract,
      coin,
      account,
      line,
      what,
      blockNumber,
      expectedBlockHash,
    ) {
      onlyTest(chainId);
      const contractLower = contract.toLowerCase();
      const coinLower = coin.toLowerCase();
      const accountLower = account.toLowerCase();
      const lineLower = line.toLowerCase();
      const whatLower = what.toLowerCase();

      let block: Awaited<ReturnType<Chain["read"]["getBlock"]>>;
      try {
        block = await read.getBlock({ blockNumber });
      } catch (error) {
        if (isPrunedHistoryError(error)) return { kind: "pruned" };
        if (isBlockNotFoundError(error)) return { kind: "missing" };
        throw error;
      }
      if (!block.hash) return { kind: "missing" };
      const blockHashLower = block.hash.toLowerCase() as Hex;
      // Tie event block back to the snapshot hash when heights coincide (SECOND Note 1).
      if (
        expectedBlockHash &&
        blockHashLower !== expectedBlockHash.toLowerCase()
      ) {
        return { kind: "missing" };
      }

      let wentLogs: Awaited<ReturnType<Chain["read"]["getContractEvents"]>>;
      try {
        wentLogs = await read.getContractEvents({
          address: contract,
          abi: oneAtATimeAbi,
          eventName: "Went",
          args: { account, line, what },
          blockHash: blockHashLower,
        } as Parameters<Chain["read"]["getContractEvents"]>[0]);
      } catch (error) {
        if (isPrunedHistoryError(error)) return { kind: "pruned" };
        if (isBlockNotFoundError(error)) return { kind: "missing" };
        if (!isUnsupportedBlockHashParam(error)) throw error;
        const beforeRef = await readBlockRef(blockNumber);
        if (!beforeRef || beforeRef.hash !== blockHashLower) {
          return { kind: "missing" };
        }
        try {
          wentLogs = await read.getContractEvents({
            address: contract,
            abi: oneAtATimeAbi,
            eventName: "Went",
            args: { account, line, what },
            fromBlock: blockNumber,
            toBlock: blockNumber,
          });
        } catch (inner) {
          if (isPrunedHistoryError(inner)) return { kind: "pruned" };
          if (isBlockNotFoundError(inner)) return { kind: "missing" };
          throw inner;
        }
        const afterRef = await readBlockRef(blockNumber);
        if (!afterRef || afterRef.hash !== blockHashLower) {
          return { kind: "missing" };
        }
      }

      if (wentLogs.length !== 1) return { kind: "missing" };
      const wentLog = wentLogs[0]!;
      if (
        !wentLog.transactionHash ||
        wentLog.blockNumber !== blockNumber ||
        (wentLog.blockHash &&
          wentLog.blockHash.toLowerCase() !== blockHashLower)
      ) {
        return { kind: "missing" };
      }

      let receipt: Awaited<ReturnType<Chain["read"]["getTransactionReceipt"]>>;
      try {
        receipt = await read.getTransactionReceipt({
          hash: wentLog.transactionHash,
        });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) {
          return { kind: "missing" };
        }
        if (isPrunedHistoryError(error)) return { kind: "pruned" };
        if (isBlockNotFoundError(error)) return { kind: "missing" };
        throw error;
      }
      if (
        receipt.blockNumber !== blockNumber ||
        receipt.blockHash.toLowerCase() !== blockHashLower
      ) {
        return { kind: "missing" };
      }

      let ok = receipt.status === "success";
      let wentMatches = 0;
      let wentBefore: Hex = zeroHash;
      let wentUntil = 0;
      const coinTransfers: WentTransferLog[] = [];

      for (const log of receipt.logs) {
        if (log.topics.length === 0) continue;
        const addr = log.address.toLowerCase();
        if (addr === contractLower) {
          try {
            const decoded = decodeEventLog({
              abi: oneAtATimeAbi,
              data: log.data,
              topics: log.topics as [Hex, ...Hex[]],
              strict: true,
            });
            if (
              decoded.eventName === "Went" &&
              decoded.args.account.toLowerCase() === accountLower &&
              decoded.args.line.toLowerCase() === lineLower &&
              decoded.args.what.toLowerCase() === whatLower
            ) {
              wentMatches++;
              wentBefore = decoded.args.before.toLowerCase() as Hex;
              wentUntil = Number(decoded.args.until);
            }
          } catch {
            // Ignore unrelated logs if any.
          }
        }
        if (
          addr === coinLower &&
          log.topics[0]?.toLowerCase() === TRANSFER_TOPIC
        ) {
          try {
            const decoded = decodeEventLog({
              abi: erc20Abi,
              data: log.data,
              topics: log.topics as [Hex, ...Hex[]],
              strict: true,
            });
            if (decoded.eventName === "Transfer") {
              coinTransfers.push({
                from: decoded.args.from.toLowerCase() as Address,
                to: decoded.args.to.toLowerCase() as Address,
                value: decoded.args.value,
              });
            }
          } catch {
            ok = false;
          }
        }
      }

      if (wentMatches !== 1) ok = false;

      return {
        kind: "found",
        check: {
          txHash: receipt.transactionHash.toLowerCase() as Hex,
          blockNumber,
          blockHash: blockHashLower,
          blockTime: Number(block.timestamp),
          before: wentBefore,
          until: wentUntil,
          coinTransfers,
          ok,
        },
      };
    },
  };
}

/** Validates an unresolved press list for status or prepare. Does NOT apply
 * `refusedRecipients` (other than non-zero address) so historical presses
 * always remain inspectable even if pool lookup failed when they were sent
 * (DECISION-STATELESS #4 / SECOND 8). */
function validatePressList(
  raw: readonly CoinSendCheckTarget[] | undefined,
  params: {
    readonly chainId: number;
    readonly contract: Address;
    readonly coin: Address;
    readonly wallet: Address;
    readonly line: Hex;
  },
): CoinSendCheckTarget[] {
  if (!raw || raw.length === 0) return [];
  if (raw.length > COIN_SEND_MAX_PRIOR_WHATS) {
    throw new CoinSendError("invalid_json", 400);
  }
  const seen = new Set<string>();
  const out: CoinSendCheckTarget[] = [];
  for (const item of raw) {
    const what = normalizeBytes32(item.what, "invalid_json");
    if (what === zeroHash) throw new CoinSendError("invalid_json", 400);
    const before = normalizeBytes32(item.before, "invalid_json");
    const to = normalizeAddress(item.to);
    if (!Number.isSafeInteger(item.amount) || item.amount < 1) {
      throw new CoinSendError("amount_invalid", 400);
    }
    if (!Number.isSafeInteger(item.until) || item.until < 1) {
      throw new CoinSendError("invalid_json", 400);
    }
    const rebuilt = buildCoinSendCalls({
      chainId: params.chainId,
      contract: params.contract,
      coin: params.coin,
      account: params.wallet,
      line: params.line,
      before,
      until: item.until,
      nonce: extractCoinSendNonce(what),
      to,
      amount: item.amount,
    });
    if (rebuilt.what !== what) {
      throw new CoinSendError("send_fingerprint_mismatch", 400);
    }
    if (seen.has(what)) continue;
    seen.add(what);
    out.push({ what, before, until: item.until, to, amount: item.amount, acknowledged: item.acknowledged });
  }
  return out;
}

/** Evaluates a payment observed at `atBlock > 0n`, checking finality against
 * `fin` (pinned by `fin.hash`), tying `inspectWent` to `head.hash`/`fin.hash`
 * when heights coincide, and recomputing `what` from the chain alone. */
async function inspectPaymentAtSnapshot(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly line: Hex;
  readonly chain: CoinSendChain;
  readonly wallet: Address;
  readonly what: Hex;
  readonly atBlock: bigint;
  readonly head: ChainBlockRef;
  readonly fin: ChainBlockRef | null;
  readonly confirmedFinal?: boolean;
  readonly prunedFinalBlocks: bigint;
  readonly expected?: { readonly to: Address; readonly amount: number };
}): Promise<CoinSendPaymentSnapshot> {
  const { chain, contract, coin, line, wallet, what, atBlock, head, fin } =
    input;

  let isFinal = Boolean(input.confirmedFinal);
  if (!isFinal && fin !== null && fin.number >= atBlock) {
    const finLook = await chain.lookAtBlock(contract, wallet, line, what, fin);
    if (finLook !== null) {
      if (finLook.at === atBlock) {
        isFinal = true;
      } else {
        // Split-view contradiction between head and finalized block: never certify.
        return {
          status: "checking",
          finalized: false,
          what,
          blockNumber: String(atBlock),
        };
      }
    }
  }

  const expectedBlockHash: Hex | undefined =
    fin !== null && atBlock === fin.number
      ? fin.hash
      : atBlock === head.number
        ? head.hash
        : undefined;

  const inspected = await chain.inspectWent(
    contract,
    coin,
    wallet,
    line,
    what,
    atBlock,
    expectedBlockHash,
  );

  if (inspected.kind === "found") {
    const verified = verifyWentReceipt({
      chainId: input.chainId,
      contract,
      coin,
      account: wallet,
      line,
      what,
      check: inspected.check,
      ...(input.expected
        ? {
            expectedTo: input.expected.to,
            expectedAmount: input.expected.amount,
          }
        : {}),
    });
    if (verified.kind === "matched") {
      return {
        status: "sent",
        finalized: isFinal,
        what,
        before: verified.before,
        until: verified.until,
        to: verified.to,
        amount: verified.amount,
        at: verified.at,
        txHash: verified.txHash,
        blockNumber: String(atBlock),
      };
    }
    if (isFinal) {
      return {
        status: "unclear",
        finalized: true,
        what,
        txHash: verified.txHash,
        blockNumber: String(atBlock),
        at: verified.at,
      };
    }
    return {
      status: "checking",
      finalized: false,
      waitingForFinality: true,
      what,
      blockNumber: String(atBlock),
    };
  }

  const isAncientMissing =
    inspected.kind === "missing" &&
    isFinal &&
    fin !== null &&
    fin.number - atBlock >= input.prunedFinalBlocks;

  if ((inspected.kind === "pruned" || isAncientMissing) && isFinal) {
    return {
      status: "unclear",
      finalized: true,
      what,
      txHash: null,
      blockNumber: String(atBlock),
      at: null,
    };
  }

  return {
    status: "checking",
    finalized: false,
    what,
    blockNumber: String(atBlock),
  };
}

/** Evaluates one unresolved press in `(head, fin)` under the one rule:
 * - Always checks `fin` for inclusion regardless of `fin.time <= press.until` (SECOND 4).
 * - Never lets an older finalized ancestor terminate `press` inside `until` (SECOND 3 / REVIEW 2).
 * - Certifies finalized absence only when `fin.time > press.until` with `finLook.at === 0`,
 *   or when a finalized sibling `Went` consumed `press.before` (`went.before === press.before`).
 * - Reconciles zero head against `finLook.last` before certifying `none` (SECOND 4). */
async function evaluateOnePress(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly line: Hex;
  readonly chain: CoinSendChain;
  readonly wallet: Address;
  readonly press: CoinSendCheckTarget;
  readonly head: ChainBlockRef;
  readonly fin: ChainBlockRef | null;
  readonly prunedFinalBlocks: bigint;
}): Promise<CoinSendPressOutcome> {
  const { chain, contract, coin, line, wallet, press, head, fin } = input;
  const { what, before, until, to, amount } = press;

  // 1. Always check finalized chain for inclusion first, regardless of `fin.time <= until`.
  const finLook =
    fin !== null
      ? await chain.lookAtBlock(contract, wallet, line, what, fin)
      : null;

  if (finLook !== null && finLook.at > 0n) {
    return await inspectPaymentAtSnapshot({
      chainId: input.chainId,
      contract,
      coin,
      line,
      chain,
      wallet,
      what,
      atBlock: finLook.at,
      head,
      fin,
      confirmedFinal: true,
      prunedFinalBlocks: input.prunedFinalBlocks,
      expected: { to, amount },
    });
  }

  // 2. Check latest snapshot pinned to `head.hash`.
  const headLook = await chain.lookAtBlock(contract, wallet, line, what, head);
  if (!headLook) {
    return {
      status: "checking",
      finalized: false,
      what,
      blockNumber: String(head.number),
    };
  }

  if (headLook.at > 0n) {
    // Split-view guard: if `fin` is already at or past `headLook.at` and did not have `what`, stay checking.
    if (fin !== null && fin.number >= headLook.at && finLook !== null && finLook.at === 0n) {
      return {
        status: "checking",
        finalized: false,
        what,
        blockNumber: String(head.number),
      };
    }
    return await inspectPaymentAtSnapshot({
      chainId: input.chainId,
      contract,
      coin,
      line,
      chain,
      wallet,
      what,
      atBlock: headLook.at,
      head,
      fin,
      prunedFinalBlocks: input.prunedFinalBlocks,
      expected: { to, amount },
    });
  }

  // 3. Absent on both `head` and `fin`. Check whether the finalized chain proves
  //    a finalized sibling consumed `press.before` (`went.before === before`).
  if (
    fin !== null &&
    finLook !== null &&
    finLook.at === 0n &&
    finLook.last !== zeroHash &&
    finLook.last !== before &&
    finLook.lastAt > 0n
  ) {
    const finLastPayment = await inspectPaymentAtSnapshot({
      chainId: input.chainId,
      contract,
      coin,
      line,
      chain,
      wallet,
      what: finLook.last,
      atBlock: finLook.lastAt,
      head,
      fin,
      confirmedFinal: true,
      prunedFinalBlocks: input.prunedFinalBlocks,
    });
    if (
      finLastPayment.status === "sent" &&
      finLastPayment.before === before
    ) {
      return {
        status: "replaced",
        finalized: true,
        what,
        lastHash: finLook.last,
        replacedBy: finLastPayment,
      };
    }
  }

  // 4. Inside deadline without a finalized sibling consuming `before`: MUST stay checking!
  if (headLook.time <= until) {
    return {
      status: "checking",
      finalized: false,
      what,
      blockNumber: String(head.number),
    };
  }

  // 5. Past deadline (`headLook.time > until`). Finalized absence requires `finLook.time > until`.
  const finalizedPastDeadline = Boolean(
    fin !== null && finLook !== null && finLook.at === 0n && finLook.time > until,
  );

  // Check if another payment is currently at `last` (`headLook.last !== before`).
  if (headLook.last !== before) {
    if (headLook.last === zeroHash) {
      if (finalizedPastDeadline && finLook!.last !== zeroHash) {
        // Split-view contradiction: head says zero, finalized chain has a real payment.
        if (finLook!.lastAt > 0n) {
          const finPayment = await inspectPaymentAtSnapshot({
            chainId: input.chainId,
            contract,
            coin,
            line,
            chain,
            wallet,
            what: finLook!.last,
            atBlock: finLook!.lastAt,
            head,
            fin,
            confirmedFinal: true,
            prunedFinalBlocks: input.prunedFinalBlocks,
          });
          if (finPayment.status === "sent" || finPayment.status === "unclear") {
            return {
              status: "replaced",
              finalized: finPayment.finalized,
              what,
              lastHash: finLook!.last,
              replacedBy: finPayment,
            };
          }
        }
        return {
          status: "checking",
          finalized: false,
          what,
          blockNumber: String(head.number),
        };
      }
      return {
        status: "replaced",
        finalized: Boolean(finalizedPastDeadline && finLook!.last === zeroHash),
        what,
        lastHash: zeroHash,
        replacedBy: { status: "none", lastHash: zeroHash },
      };
    }

    const otherPayment =
      headLook.lastAt > 0n
        ? await inspectPaymentAtSnapshot({
            chainId: input.chainId,
            contract,
            coin,
            line,
            chain,
            wallet,
            what: headLook.last,
            atBlock: headLook.lastAt,
            head,
            fin,
            prunedFinalBlocks: input.prunedFinalBlocks,
          })
        : ({
            status: "checking",
            finalized: false,
            what: headLook.last,
            blockNumber: String(head.number),
          } as const);

    if (otherPayment.status === "sent" || otherPayment.status === "unclear") {
      const isFinalReplaced = Boolean(
        finalizedPastDeadline &&
          otherPayment.finalized &&
          finLook!.last === headLook.last,
      );
      return {
        status: "replaced",
        finalized: isFinalReplaced,
        what,
        lastHash: headLook.last,
        replacedBy: otherPayment,
      };
    }
    return {
      status: "checking",
      finalized: false,
      ...(otherPayment.waitingForFinality ? { waitingForFinality: true } : {}),
      what,
      blockNumber: String(head.number),
    };
  }

  // 6. `headLook.last === before` and `headLook.time > until`.
  if (finalizedPastDeadline && finLook!.last !== before) {
    if (finLook!.last !== zeroHash && finLook!.lastAt > 0n) {
      const otherFinal = await inspectPaymentAtSnapshot({
        chainId: input.chainId,
        contract,
        coin,
        line,
        chain,
        wallet,
        what: finLook!.last,
        atBlock: finLook!.lastAt,
        head,
        fin,
        confirmedFinal: true,
        prunedFinalBlocks: input.prunedFinalBlocks,
      });
      if (otherFinal.status === "sent" || otherFinal.status === "unclear") {
        return {
          status: "replaced",
          finalized: otherFinal.finalized,
          what,
          lastHash: finLook!.last,
          replacedBy: otherFinal,
        };
      }
      return {
        status: "checking",
        finalized: false,
        ...(otherFinal.waitingForFinality ? { waitingForFinality: true } : {}),
        what,
        blockNumber: String(head.number),
      };
    }
    // Split-view contradiction (`head` saw `before != 0x0`, `fin` has `0x0`): never certify `not_sent`.
    return {
      status: "checking",
      finalized: false,
      what,
      blockNumber: String(head.number),
    };
  }

  return {
    status: "not_sent",
    finalized: finalizedPastDeadline,
    what,
    lastHash: finalizedPastDeadline ? finLook!.last : headLook.last,
  };
}

async function evaluateHead(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly line: Hex;
  readonly chain: CoinSendChain;
  readonly wallet: Address;
  readonly shown: Hex;
  readonly head: ChainBlockRef;
  readonly fin: ChainBlockRef | null;
  readonly prunedFinalBlocks: bigint;
}): Promise<{ readonly lastHash: Hex; readonly head: CoinSendHeadSnapshot }> {
  const { chain, contract, coin, line, wallet, shown, head, fin } = input;
  const headLook = await chain.lookAtBlock(
    contract,
    wallet,
    line,
    zeroHash,
    head,
  );
  if (!headLook) return { lastHash: shown, head: { kind: "checking" } };

  if (headLook.last === zeroHash) {
    const finLook =
      fin !== null
        ? await chain.lookAtBlock(contract, wallet, line, zeroHash, fin)
        : null;
    if (finLook !== null && finLook.last !== zeroHash && finLook.lastAt > 0n) {
      // Split-view guard: head says zero, finalized chain already has a real payment.
      const payment = await inspectPaymentAtSnapshot({
        chainId: input.chainId,
        contract,
        coin,
        line,
        chain,
        wallet,
        what: finLook.last,
        atBlock: finLook.lastAt,
        head,
        fin,
        confirmedFinal: true,
        prunedFinalBlocks: input.prunedFinalBlocks,
      });
      return {
        lastHash: finLook.last,
        head: { kind: "unseen", payment },
      };
    }
    if (shown === zeroHash) return { lastHash: zeroHash, head: { kind: "ready" } };
    return {
      lastHash: zeroHash,
      head: {
        kind: "none",
        finalized: Boolean(finLook !== null && finLook.last === zeroHash),
      },
    };
  }

  if (headLook.last === shown) return { lastHash: shown, head: { kind: "ready" } };
  const payment =
    headLook.lastAt > 0n
      ? await inspectPaymentAtSnapshot({
          chainId: input.chainId,
          contract,
          coin,
          line,
          chain,
          wallet,
          what: headLook.last,
          atBlock: headLook.lastAt,
          head,
          fin,
          prunedFinalBlocks: input.prunedFinalBlocks,
        })
      : ({
          status: "checking",
          finalized: false,
          what: headLook.last,
          blockNumber: String(head.number),
        } as const);

  return {
    lastHash: headLook.last,
    head: { kind: "unseen", payment },
  };
}

/** Stateless status check under the one rule: evaluates EVERY unresolved press
 * individually in one pinned `(head, fin)` snapshot alongside the account's head. */
export async function checkCoinSend(
  config: CoinSendConfig,
  input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly shown: Hex;
    readonly minBlock?: bigint;
    readonly presses?: readonly CoinSendCheckTarget[];
  },
): Promise<CoinSendCheckResponse> {
  onlyTest(config.chainId);
  onlyTest(config.chain.chainId);
  normalizeMember(input.member);
  const wallet = normalizeAddress(input.wallet);
  const contract = normalizeAddress(config.contract);
  const coin = normalizeAddress(config.coin);
  const line = coinSendLine(config.communityId);
  const shown = normalizeBytes32(input.shown, "seen_invalid");
  const presses = validatePressList(input.presses, {
    chainId: config.chainId,
    contract,
    coin,
    wallet,
    line,
  });
  const prunedFinalBlocks =
    config.prunedFinalBlocks ?? COIN_SEND_PRUNED_FINAL_BLOCKS;

  const head = await config.chain.block("latest");
  if (!head) throw new CoinSendError("try_again", 503);
  if (input.minBlock !== undefined && head.number < input.minBlock) {
    throw new CoinSendError("try_again", 503);
  }
  const fin = await config.chain.block("finalized");

  const results: Record<Hex, CoinSendPressOutcome> = {};
  for (const press of presses) {
    results[press.what] = await evaluateOnePress({
      chainId: config.chainId,
      contract,
      coin,
      line,
      chain: config.chain,
      wallet,
      press,
      head,
      fin,
      prunedFinalBlocks,
    });
  }

  const headState = await evaluateHead({
    chainId: config.chainId,
    contract,
    coin,
    line,
    chain: config.chain,
    wallet,
    shown,
    head,
    fin,
    prunedFinalBlocks,
  });

  return {
    chainId: config.chainId,
    contract,
    line,
    blockNumber: String(head.number),
    blockHash: head.hash,
    blockTime: head.time,
    lastHash: headState.lastHash,
    results,
    head: headState.head,
  };
}

/** Stateless send preparation under the one rule:
 * Evaluates EVERY unresolved press in the same pinned `(head, fin)` snapshot
 * first (refusing to prepare if any press went or if 10 remain unresolved),
 * compares chain `last` against frozen `shown`, brings earned coins on-chain
 * inside one time limit, checks `serverNow < until <= serverNow + 600`, and
 * returns the exact `[take, transfer]` calls without storing any send row. */
export async function prepareCoinSend(
  config: CoinSendConfig,
  input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly to: Address;
    readonly amount: number;
    readonly shown: Hex;
    readonly nonce: Hex;
    readonly minBlock?: bigint;
    readonly presses?: readonly CoinSendCheckTarget[];
  },
  bringCoins?: (
    member: Address,
    wallet: Address,
    amount: number,
  ) => Promise<boolean>,
): Promise<CoinSendPrepareResponse> {
  onlyTest(config.chainId);
  onlyTest(config.chain.chainId);
  const member = normalizeMember(input.member);
  const wallet = normalizeAddress(input.wallet);
  const contract = normalizeAddress(config.contract);
  const coin = normalizeAddress(config.coin);
  const refusedRecipients = buildRefusedRecipientSet(
    { contract, coin, refusedRecipients: config.refusedRecipients },
    member,
    wallet,
  );
  const to = normalizeAddress(input.to);
  if (refusedRecipients.has(to)) throw new CoinSendError("address_invalid", 400);
  if (!Number.isSafeInteger(input.amount) || input.amount < 1) {
    throw new CoinSendError("amount_invalid", 400);
  }
  const line = coinSendLine(config.communityId);
  const shown = normalizeBytes32(input.shown, "seen_invalid");
  const nonce = normalizeCoinSendNonce(input.nonce);
  const presses = validatePressList(input.presses, {
    chainId: config.chainId,
    contract,
    coin,
    wallet,
    line,
  });
  const clock = config.clock ?? (() => Math.floor(Date.now() / 1000));
  const prunedFinalBlocks =
    config.prunedFinalBlocks ?? COIN_SEND_PRUNED_FINAL_BLOCKS;

  async function inspectAt(
    block: ChainBlockRef,
    fin: ChainBlockRef | null,
  ): Promise<
    | {
        readonly ok: true;
        readonly block: ChainBlockRef;
        readonly results: Readonly<Record<Hex, CoinSendPressOutcome>>;
      }
    | { readonly ok: false; readonly response: CoinSendPrepareResponse }
  > {
    const base = {
      chainId: config.chainId,
      contract,
      line,
      blockNumber: String(block.number),
      blockHash: block.hash,
      blockTime: block.time,
    };

    const results: Record<Hex, CoinSendPressOutcome> = {};
    let stillUnresolved = 0;
    for (const press of presses) {
      const outcome = await evaluateOnePress({
        chainId: config.chainId,
        contract,
        coin,
        line,
        chain: config.chain,
        wallet,
        press,
        head: block,
        fin,
        prunedFinalBlocks,
      });
      results[press.what] = outcome;
      if (!outcome.finalized) {
        stillUnresolved++;
      }
    }

    // Check if ANY earlier press actually landed (sent/unclear) or is waiting on bad receipt finality!
    for (const press of presses) {
      const outcome = results[press.what]!;
      if (outcome.status === "sent" || outcome.status === "unclear") {
        // An already-acknowledged unfinalized `sent` matching `shown` (e.g. clicking New send
        // from an unfinalized Sent screen) is allowed if `press.what === shown`; any OTHER
        // press that went MUST be surfaced first!
        if (outcome.status === "sent" && (press.what === shown || press.acknowledged)) {
          continue;
        }
        return {
          ok: false,
          response: {
            kind: "prior_went",
            ...base,
            lastHash: outcome.what,
            payment: outcome,
            results,
          },
        };
      }
      if (outcome.status === "checking") {
        return {
          ok: false,
          response: {
            kind: "prior_went",
            ...base,
            lastHash: outcome.what,
            payment: outcome,
            results,
          },
        };
      }
      // REVIEW note 1: if a press matching `shown` (an unfinalized `Sent` the user clicked
      // New send from!) was reorged out (`checking` / `not_sent` / `replaced`), refuse preparing!
      if (press.what === shown || press.acknowledged) {
        return {
          ok: false,
          response: {
            kind: "prior_went",
            ...base,
            lastHash:
              outcome.status === "not_sent" || outcome.status === "replaced"
                ? outcome.lastHash
                : zeroHash,
            payment: {
              status: "checking",
              finalized: false,
              what: press.what,
              blockNumber: String(block.number),
            },
            results,
          },
        };
      }
    }

    // DECISION-STATELESS #2: when ten records are full (still unresolved), refuse an 11th!
    if (stillUnresolved >= COIN_SEND_MAX_PRIOR_WHATS) {
      throw new CoinSendError("presses_full", 409, { results });
    }

    const headState = await evaluateHead({
      chainId: config.chainId,
      contract,
      coin,
      line,
      chain: config.chain,
      wallet,
      shown,
      head: block,
      fin,
      prunedFinalBlocks,
    });
    if (headState.head.kind === "checking") throw new CoinSendError("try_again", 503);
    if (headState.head.kind === "none") {
      return {
        ok: false,
        response: {
          kind: "none",
          ...base,
          lastHash: zeroHash,
          finalized: headState.head.finalized,
          results,
        },
      };
    }
    if (headState.head.kind === "unseen") {
      return {
        ok: false,
        response: {
          kind: "unseen",
          ...base,
          lastHash: headState.lastHash,
          payment: headState.head.payment,
          results,
        },
      };
    }

    return { ok: true, block, results };
  }

  const firstHead = await config.chain.block("latest");
  if (!firstHead) throw new CoinSendError("try_again", 503);
  if (input.minBlock !== undefined && firstHead.number < input.minBlock) {
    throw new CoinSendError("try_again", 503);
  }
  const firstFin = await config.chain.block("finalized");

  const firstCheck = await inspectAt(firstHead, firstFin);
  if (!firstCheck.ok) return firstCheck.response;

  // Rule 3 & Rule 11: bring earned coins on-chain if needed inside caller's single time limit.
  const delivered = bringCoins
    ? await bringCoins(member, wallet, input.amount)
    : false;

  let activeBlock = firstCheck.block;
  let activeResults = firstCheck.results;
  if (delivered) {
    const freshHead = await config.chain.block("latest");
    if (!freshHead || freshHead.number < firstHead.number) {
      throw new CoinSendError("try_again", 503);
    }
    const freshFin = await config.chain.block("finalized");
    const freshCheck = await inspectAt(freshHead, freshFin);
    if (!freshCheck.ok) return freshCheck.response;
    activeBlock = freshCheck.block;
    activeResults = freshCheck.results;
  }

  // Rule 9 / REVIEW 4 / DECISION-STATELESS #7: refuse any `until` not strictly
  // ahead of the server's own clock OR more than ten minutes ahead.
  const until = activeBlock.time + COIN_SEND_WINDOW_SECONDS;
  const serverNow = clock();
  if (
    until <= serverNow ||
    until - serverNow > COIN_SEND_MAX_UNTIL_DRIFT_SECONDS
  ) {
    throw new CoinSendError("try_again", 503);
  }

  const { what, calls } = buildCoinSendCalls({
    chainId: config.chainId,
    contract,
    coin,
    account: wallet,
    line,
    before: shown,
    until,
    nonce,
    to,
    amount: input.amount,
  });
  if (what === zeroHash) {
    throw new CoinSendError("try_again", 503);
  }

  return {
    kind: "prepared",
    chainId: config.chainId,
    contract,
    line,
    blockNumber: String(activeBlock.number),
    blockHash: activeBlock.hash,
    blockTime: activeBlock.time,
    wallet,
    to,
    amount: input.amount,
    before: shown,
    what,
    until,
    nonce,
    calls,
    results: activeResults,
  };
}
