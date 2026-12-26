// Stateless community coin Send with OneAtATime (SIMPLER.md rules 1 to 17).
// The server keeps NO send rows, NO send tables, NO send queue, and NO periodic loop.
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

/** Rule 9: an `until` more than ten minutes away from the server's own clock is not handed out. */
export const COIN_SEND_MAX_UNTIL_DRIFT_SECONDS = 10 * 60;

/** Rule 17: at most ten earlier Not sent presses carried on a retry chain. */
export const COIN_SEND_MAX_PRIOR_WHATS = 10;

/** Rule 15: finalized blocks at least this far behind finalized head whose logs
 * are absent on a pruned RPC fall back to "unclear" so nobody is locked out. */
export const COIN_SEND_PRUNED_FINAL_BLOCKS = 10_000n;

/** Rule 11: default short time limit (ms) for bringing earned coins on-chain before Send. */
export const COIN_SEND_DELIVERY_TIMEOUT_MS = 8_000;

const TRANSFER_TOPIC = keccak256(
  toHex("Transfer(address,address,uint256)"),
).toLowerCase();
const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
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
  block(tagOrNumber: "latest" | "finalized" | bigint): Promise<ChainBlockRef | null>;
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
   * pinned to that block's hash (with before/after hash fallback). */
  inspectWent(
    contract: Address,
    coin: Address,
    account: Address,
    line: Hex,
    what: Hex,
    blockNumber: bigint,
  ): Promise<InspectWentResult>;
}

export interface CoinSendConfig {
  readonly chainId: number;
  readonly communityId: string;
  readonly contract: Address;
  readonly coin: Address;
  readonly chain: CoinSendChain;
  /** Additional contract addresses refused as recipients (e.g. rewards, pool). */
  readonly refusedRecipients?: readonly Address[];
  readonly clock?: () => number;
  /** Override for tests simulating pruned finalized history. */
  readonly prunedFinalBlocks?: bigint;
}

export interface CoinSendPriorEntry {
  readonly what: Hex;
  readonly to: Address;
  readonly amount: number;
  readonly until: number;
}

export interface CoinSendCheckTarget {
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
      readonly before?: Hex;
      readonly until?: number;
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

export interface CoinSendCheckResponse {
  readonly chainId: number;
  readonly contract: Address;
  readonly line: Hex;
  readonly blockNumber: string;
  readonly blockHash: Hex;
  readonly blockTime: number;
  readonly lastHash: Hex;
  /** Present when checking a specific press (`input.check`). */
  readonly check?: CoinSendPressOutcome;
  /** Present when opening Send / checking head (no `input.check`). */
  readonly head?:
    | { readonly kind: "ready" }
    | { readonly kind: "none" }
    | { readonly kind: "prior_went"; readonly payment: CoinSendPaymentSnapshot }
    | { readonly kind: "unseen"; readonly payment: CoinSendPaymentSnapshot };
  /** Any `priorWhats` confirmed finalized `not_sent` at the finalized block so the page can drop them. */
  readonly finalizedNotSent?: readonly Hex[];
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

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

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
  return `0x${normalized.slice(54)}` as Hex;
}

export function coinTransferCall(
  coin: Address,
  to: Address,
  amount: number,
): Call {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new CoinSendError("amount_invalid", 400);
  }
  const coinAddr = normalizeAddress(coin, "address_invalid");
  const toAddr = normalizeAddress(to, "address_invalid");
  return {
    to: coinAddr,
    value: "0",
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [toAddr, wei(amount)],
    }),
  };
}

/** Rule 16 fingerprint: 32 bytes = first 26 bytes of keccak256(abi.encode(
 * "OneAtATime.v1", chainId, contract, account, line, before, until, nonce, calls
 * )) followed by the 6-byte `nonce` itself, so every device can recompute `what`
 * from the chain alone while two equal presses on different tabs still differ. */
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
  const full = keccak256(
    encodeAbiParameters(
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
        normalizeBytes32(input.before, "invalid_json"),
        BigInt(input.until),
        nonce,
        input.calls.map((c) => ({
          to: normalizeAddress(c.to),
          value: BigInt(c.value),
          data: c.data,
        })),
      ],
    ),
  ).toLowerCase() as Hex;
  return `${full.slice(0, 54)}${nonce.slice(2)}` as Hex;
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
}): { what: Hex; calls: Call[] } {
  onlyTest(input.chainId);
  const contract = normalizeAddress(input.contract);
  const account = normalizeAddress(input.account);
  const line = normalizeBytes32(input.line, "invalid_json");
  const before = normalizeBytes32(input.before, "invalid_json");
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

      // Prefer EIP-1898 eth_call pinned directly to block.hash.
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

    async inspectWent(contract, coin, account, line, what, blockNumber) {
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
        // Fallback: query by blockNumber and verify blockHash before & after.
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

function validatePriorWhats(
  raw: readonly CoinSendPriorEntry[] | undefined,
  refusedRecipients: ReadonlySet<string>,
): CoinSendPriorEntry[] {
  if (!raw || raw.length === 0) return [];
  if (raw.length > COIN_SEND_MAX_PRIOR_WHATS) {
    throw new CoinSendError("invalid_json", 400);
  }
  const seen = new Set<string>();
  const out: CoinSendPriorEntry[] = [];
  for (const item of raw) {
    const what = normalizeBytes32(item.what, "invalid_json");
    if (what === zeroHash) throw new CoinSendError("invalid_json", 400);
    const to = normalizeAddress(item.to);
    if (refusedRecipients.has(to)) throw new CoinSendError("address_invalid", 400);
    if (!Number.isSafeInteger(item.amount) || item.amount < 1) {
      throw new CoinSendError("amount_invalid", 400);
    }
    if (!Number.isSafeInteger(item.until) || item.until < 1) {
      throw new CoinSendError("invalid_json", 400);
    }
    if (seen.has(what)) continue;
    seen.add(what);
    out.push({ what, to, amount: item.amount, until: item.until });
  }
  return out;
}

/** Evaluates a payment observed at `atBlock > 0n` inside `head`, checking
 * finality against `fin` (pinned by `fin.hash`) and recomputing `what` from the
 * chain alone (Rules 4, 10, 12, 15, 16). */
async function inspectPaymentAtSnapshot(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly line: Hex;
  readonly chain: CoinSendChain;
  readonly wallet: Address;
  readonly what: Hex;
  readonly atBlock: bigint;
  readonly fin: ChainBlockRef | null;
  readonly prunedFinalBlocks: bigint;
  readonly expected?: { readonly to: Address; readonly amount: number };
}): Promise<CoinSendPaymentSnapshot> {
  const { chain, contract, coin, line, wallet, what, atBlock, fin } = input;

  // Determine whether `atBlock` is confirmed finalized via `look` at `fin.hash`.
  let isFinal = false;
  if (fin !== null && fin.number >= atBlock) {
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

  const inspected = await chain.inspectWent(
    contract,
    coin,
    wallet,
    line,
    what,
    atBlock,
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
        before: inspected.check.before,
        until: inspected.check.until,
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

  // Rule 15: old finalized records that a provider no longer keeps must lock
  // nobody out (`look` at the final block is enough for "Check your wallet's history"
  // with the block number).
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

/** Rule 4 + 7 + 10 + 12 + 13 + 14 + 15 + 17: stateless check of a specific press
 * or of the account's current head and any prior `Not sent` retry chain. */
export async function checkCoinSend(
  config: CoinSendConfig,
  input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly shown: Hex;
    readonly minBlock?: bigint;
    readonly check?: CoinSendCheckTarget;
    readonly priorWhats?: readonly CoinSendPriorEntry[];
  },
): Promise<CoinSendCheckResponse> {
  onlyTest(config.chainId);
  onlyTest(config.chain.chainId);
  const member = normalizeMember(input.member);
  const wallet = normalizeAddress(input.wallet);
  const contract = normalizeAddress(config.contract);
  const coin = normalizeAddress(config.coin);
  const line = coinSendLine(config.communityId);
  const shown = normalizeBytes32(input.shown, "seen_invalid");
  const refusedRecipients = buildRefusedRecipientSet(
    { contract, coin, refusedRecipients: config.refusedRecipients },
    member,
    wallet,
  );
  const priorWhats = validatePriorWhats(input.priorWhats, refusedRecipients);
  const prunedFinalBlocks =
    config.prunedFinalBlocks ?? COIN_SEND_PRUNED_FINAL_BLOCKS;

  const head = await config.chain.block("latest");
  if (!head) throw new CoinSendError("try_again", 503);
  if (input.minBlock !== undefined && head.number < input.minBlock) {
    throw new CoinSendError("try_again", 503);
  }
  const fin = await config.chain.block("finalized");

  const base = {
    chainId: config.chainId,
    contract,
    line,
    blockNumber: String(head.number),
    blockHash: head.hash,
    blockTime: head.time,
  };

  // Mode A: checking one specific press (`input.check`).
  if (input.check) {
    const what = normalizeBytes32(input.check.what, "invalid_json");
    const before = normalizeBytes32(input.check.before, "invalid_json");
    const to = normalizeAddress(input.check.to);
    if (refusedRecipients.has(to)) throw new CoinSendError("address_invalid", 400);
    const amount = input.check.amount;
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new CoinSendError("amount_invalid", 400);
    }
    const until = input.check.until;
    if (!Number.isSafeInteger(until) || until < 1) {
      throw new CoinSendError("invalid_json", 400);
    }
    // Verify the press's own Rule 16 fingerprint before consulting the chain.
    const expected = buildCoinSendCalls({
      chainId: config.chainId,
      contract,
      coin,
      account: wallet,
      line,
      before,
      until,
      nonce: extractCoinSendNonce(what),
      to,
      amount,
    });
    if (expected.what !== what) {
      throw new CoinSendError("send_fingerprint_mismatch", 400);
    }

    const look = await config.chain.lookAtBlock(
      contract,
      wallet,
      line,
      what,
      head,
    );
    if (!look) {
      return {
        ...base,
        lastHash: shown,
        check: {
          status: "checking",
          finalized: false,
          what,
          blockNumber: String(head.number),
        },
      };
    }

    if (look.at > 0n) {
      const payment = await inspectPaymentAtSnapshot({
        chainId: config.chainId,
        contract,
        coin,
        line,
        chain: config.chain,
        wallet,
        what,
        atBlock: look.at,
        fin,
        prunedFinalBlocks,
        expected: { to, amount },
      });
      return { ...base, lastHash: look.last, check: payment };
    }

    // look.at === 0n: check whether another payment already took the place (Rule 14).
    if (look.last !== before) {
      if (look.last === zeroHash) {
        if (look.time <= until) {
          return {
            ...base,
            lastHash: zeroHash,
            check: {
              status: "checking",
              finalized: false,
              what,
              blockNumber: String(head.number),
            },
          };
        }
        const finGone =
          fin !== null && fin.time > until
            ? await config.chain.lookAtBlock(contract, wallet, line, what, fin)
            : null;
        if (finGone && finGone.at > 0n) {
          const payment = await inspectPaymentAtSnapshot({
            chainId: config.chainId,
            contract,
            coin,
            line,
            chain: config.chain,
            wallet,
            what,
            atBlock: finGone.at,
            fin,
            prunedFinalBlocks,
            expected: { to, amount },
          });
          return { ...base, lastHash: finGone.last, check: payment };
        }
        return {
          ...base,
          lastHash: zeroHash,
          check: {
            status: "replaced",
            finalized: Boolean(finGone && finGone.at === 0n && finGone.time > until),
            what,
            lastHash: zeroHash,
            replacedBy: { status: "none", lastHash: zeroHash },
          },
        };
      }

      const otherPayment =
        look.lastAt > 0n
          ? await inspectPaymentAtSnapshot({
              chainId: config.chainId,
              contract,
              coin,
              line,
              chain: config.chain,
              wallet,
              what: look.last,
              atBlock: look.lastAt,
              fin,
              prunedFinalBlocks,
            })
          : ({
              status: "checking",
              finalized: false,
              what: look.last,
              blockNumber: String(head.number),
            } as const);

      if (look.time > until || otherPayment.finalized) {
        if (otherPayment.status === "sent" || otherPayment.status === "unclear") {
          return {
            ...base,
            lastHash: look.last,
            check: {
              status: "replaced",
              finalized: otherPayment.finalized,
              what,
              lastHash: look.last,
              replacedBy: otherPayment,
            },
          };
        }
        return {
          ...base,
          lastHash: look.last,
          check: {
            status: "checking",
            finalized: false,
            ...(otherPayment.waitingForFinality
              ? { waitingForFinality: true }
              : {}),
            what,
            blockNumber: String(head.number),
          },
        };
      }
      return {
        ...base,
        lastHash: look.last,
        check: {
          status: "checking",
          finalized: false,
          what,
          blockNumber: String(head.number),
        },
      };
    }

    // look.at === 0n and look.last === before.
    if (look.time <= until) {
      return {
        ...base,
        lastHash: look.last,
        check: {
          status: "checking",
          finalized: false,
          what,
          blockNumber: String(head.number),
        },
      };
    }

    // Expired (`look.time > until`): check finalized block pinned by hash before certifying final.
    if (fin !== null && fin.time > until) {
      const finLook = await config.chain.lookAtBlock(
        contract,
        wallet,
        line,
        what,
        fin,
      );
      if (finLook !== null) {
        if (finLook.at > 0n) {
          // Contradiction: finalized block actually has `what`! Never certify `not_sent`.
          const payment = await inspectPaymentAtSnapshot({
            chainId: config.chainId,
            contract,
            coin,
            line,
            chain: config.chain,
            wallet,
            what,
            atBlock: finLook.at,
            fin,
            prunedFinalBlocks,
            expected: { to, amount },
          });
          return { ...base, lastHash: finLook.last, check: payment };
        }
        if (finLook.time > until) {
          if (finLook.last !== before && finLook.last !== zeroHash && finLook.lastAt > 0n) {
            const otherFinal = await inspectPaymentAtSnapshot({
              chainId: config.chainId,
              contract,
              coin,
              line,
              chain: config.chain,
              wallet,
              what: finLook.last,
              atBlock: finLook.lastAt,
              fin,
              prunedFinalBlocks,
            });
            if (otherFinal.status === "sent" || otherFinal.status === "unclear") {
              return {
                ...base,
                lastHash: finLook.last,
                check: {
                  status: "replaced",
                  finalized: otherFinal.finalized,
                  what,
                  lastHash: finLook.last,
                  replacedBy: otherFinal,
                },
              };
            }
            return {
              ...base,
              lastHash: finLook.last,
              check: {
                status: "checking",
                finalized: false,
                ...(otherFinal.waitingForFinality
                  ? { waitingForFinality: true }
                  : {}),
                what,
                blockNumber: String(head.number),
              },
            };
          }
          if (finLook.last !== before) {
            // Split-view contradiction (`head` saw `before != 0x0`, `fin` has `0x0`): never certify `not_sent`.
            return {
              ...base,
              lastHash: look.last,
              check: {
                status: "checking",
                finalized: false,
                what,
                blockNumber: String(head.number),
              },
            };
          }
          return {
            ...base,
            lastHash: finLook.last,
            check: {
              status: "not_sent",
              finalized: true,
              what,
              lastHash: finLook.last,
            },
          };
        }
      }
    }

    return {
      ...base,
      lastHash: look.last,
      check: {
        status: "not_sent",
        finalized: false,
        what,
        lastHash: look.last,
      },
    };
  }

  // Mode B: opening Send / checking head and any prior `Not sent` retry chain.
  const finalizedNotSent: Hex[] = [];
  for (const prior of priorWhats) {
    const pLook = await config.chain.lookAtBlock(
      contract,
      wallet,
      line,
      prior.what,
      head,
    );
    if (!pLook) throw new CoinSendError("try_again", 503);
    if (pLook.at > 0n) {
      const payment = await inspectPaymentAtSnapshot({
        chainId: config.chainId,
        contract,
        coin,
        line,
        chain: config.chain,
        wallet,
        what: prior.what,
        atBlock: pLook.at,
        fin,
        prunedFinalBlocks,
        expected: { to: prior.to, amount: prior.amount },
      });
      return {
        ...base,
        lastHash: pLook.last,
        head: { kind: "prior_went", payment },
        finalizedNotSent,
      };
    }
    if (fin !== null && fin.time > prior.until) {
      const finPLook = await config.chain.lookAtBlock(
        contract,
        wallet,
        line,
        prior.what,
        fin,
      );
      if (finPLook !== null && finPLook.at > 0n) {
        const payment = await inspectPaymentAtSnapshot({
          chainId: config.chainId,
          contract,
          coin,
          line,
          chain: config.chain,
          wallet,
          what: prior.what,
          atBlock: finPLook.at,
          fin,
          prunedFinalBlocks,
          expected: { to: prior.to, amount: prior.amount },
        });
        return {
          ...base,
          lastHash: finPLook.last,
          head: { kind: "prior_went", payment },
          finalizedNotSent,
        };
      }
      if (finPLook !== null && finPLook.at === 0n && finPLook.time > prior.until) {
        finalizedNotSent.push(prior.what);
      }
    }
  }

  const headLook = await config.chain.lookAtBlock(
    contract,
    wallet,
    line,
    zeroHash,
    head,
  );
  if (!headLook) throw new CoinSendError("try_again", 503);

  if (headLook.last === shown) {
    return {
      ...base,
      lastHash: headLook.last,
      head: { kind: "ready" },
      finalizedNotSent,
    };
  }
  if (headLook.last === zeroHash) {
    return {
      ...base,
      lastHash: zeroHash,
      head: { kind: "none" },
      finalizedNotSent,
    };
  }
  const payment =
    headLook.lastAt > 0n
      ? await inspectPaymentAtSnapshot({
          chainId: config.chainId,
          contract,
          coin,
          line,
          chain: config.chain,
          wallet,
          what: headLook.last,
          atBlock: headLook.lastAt,
          fin,
          prunedFinalBlocks,
        })
      : ({
          status: "checking",
          finalized: false,
          what: headLook.last,
          blockNumber: String(head.number),
        } as const);
  return {
    ...base,
    lastHash: headLook.last,
    head: { kind: "unseen", payment },
    finalizedNotSent,
  };
}

/** Rules 2, 3, 7, 8, 9, 11, 15, 16, 17: stateless send preparation.
 * Checks all prior `Not sent` presses and chain `last` against the review's
 * frozen `shown` at one pinned block hash, brings earned coins on-chain with a
 * short time limit if needed, validates `until` against the server clock, and
 * returns the exact [take, transfer] calls without writing any send row. */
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
    readonly priorWhats?: readonly CoinSendPriorEntry[];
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
  const priorWhats = validatePriorWhats(input.priorWhats, refusedRecipients);
  const clock = config.clock ?? (() => Math.floor(Date.now() / 1000));
  const prunedFinalBlocks =
    config.prunedFinalBlocks ?? COIN_SEND_PRUNED_FINAL_BLOCKS;

  async function inspectAt(
    block: ChainBlockRef,
    fin: ChainBlockRef | null,
  ): Promise<
    | { readonly ok: true; readonly look: OneAtATimeLook }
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

    // Rule 7 & Rule 17: check EVERY earlier `Not sent` press in the same block FIRST!
    for (const prior of priorWhats) {
      const pLook = await config.chain.lookAtBlock(
        contract,
        wallet,
        line,
        prior.what,
        block,
      );
      if (!pLook) throw new CoinSendError("try_again", 503);
      if (pLook.at > 0n) {
        const payment = await inspectPaymentAtSnapshot({
          chainId: config.chainId,
          contract,
          coin,
          line,
          chain: config.chain,
          wallet,
          what: prior.what,
          atBlock: pLook.at,
          fin,
          prunedFinalBlocks,
          expected: { to: prior.to, amount: prior.amount },
        });
        return {
          ok: false,
          response: {
            kind: "prior_went",
            ...base,
            lastHash: pLook.last,
            payment,
          },
        };
      }
      if (fin !== null && fin.time > prior.until) {
        const finPLook = await config.chain.lookAtBlock(
          contract,
          wallet,
          line,
          prior.what,
          fin,
        );
        if (finPLook !== null && finPLook.at > 0n) {
          const payment = await inspectPaymentAtSnapshot({
            chainId: config.chainId,
            contract,
            coin,
            line,
            chain: config.chain,
            wallet,
            what: prior.what,
            atBlock: finPLook.at,
            fin,
            prunedFinalBlocks,
            expected: { to: prior.to, amount: prior.amount },
          });
          return {
            ok: false,
            response: {
              kind: "prior_went",
              ...base,
              lastHash: finPLook.last,
              payment,
            },
          };
        }
      }
    }

    // Rule 2: check chain `last` against the review's own `shown`.
    const headLook = await config.chain.lookAtBlock(
      contract,
      wallet,
      line,
      zeroHash,
      block,
    );
    if (!headLook) throw new CoinSendError("try_again", 503);
    if (headLook.last !== shown) {
      if (headLook.last === zeroHash) {
        return {
          ok: false,
          response: { kind: "none", ...base, lastHash: zeroHash },
        };
      }
      const payment =
        headLook.lastAt > 0n
          ? await inspectPaymentAtSnapshot({
              chainId: config.chainId,
              contract,
              coin,
              line,
              chain: config.chain,
              wallet,
              what: headLook.last,
              atBlock: headLook.lastAt,
              fin,
              prunedFinalBlocks,
            })
          : ({
              status: "checking",
              finalized: false,
              what: headLook.last,
              blockNumber: String(block.number),
            } as const);
      return {
        ok: false,
        response: {
          kind: "unseen",
          ...base,
          lastHash: headLook.last,
          payment,
        },
      };
    }

    return { ok: true, look: headLook };
  }

  const firstHead = await config.chain.block("latest");
  if (!firstHead) throw new CoinSendError("try_again", 503);
  if (input.minBlock !== undefined && firstHead.number < input.minBlock) {
    throw new CoinSendError("try_again", 503);
  }
  const fin = await config.chain.block("finalized");

  const firstCheck = await inspectAt(firstHead, fin);
  if (!firstCheck.ok) return firstCheck.response;

  // Rule 3 & Rule 11: bring earned coins on-chain if needed (with short time limit in caller).
  const delivered = bringCoins
    ? await bringCoins(member, wallet, input.amount)
    : false;

  let activeHead = firstHead;
  let activeLook = firstCheck.look;
  if (delivered) {
    const freshHead = await config.chain.block("latest");
    if (!freshHead || freshHead.number < firstHead.number) {
      throw new CoinSendError("try_again", 503);
    }
    const freshFin = await config.chain.block("finalized");
    const freshCheck = await inspectAt(freshHead, freshFin);
    if (!freshCheck.ok) return freshCheck.response;
    activeHead = freshHead;
    activeLook = freshCheck.look;
  }

  // Rule 9: refuse to hand out `until` more than ten minutes away from server clock.
  const until = activeLook.time + COIN_SEND_WINDOW_SECONDS;
  const serverNow = clock();
  if (Math.abs(until - serverNow) > COIN_SEND_MAX_UNTIL_DRIFT_SECONDS) {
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
    blockNumber: String(activeHead.number),
    blockHash: activeHead.hash,
    blockTime: activeHead.time,
    wallet,
    to,
    amount: input.amount,
    before: shown,
    what,
    until,
    nonce,
    calls,
  };
}
