import type {
  GetBlockReturnType,
  Hex,
  PublicClient,
  Transaction,
} from "viem";
import { CommunityError } from "./common.ts";

export type CanonicalTransactionErrorCode =
  | "canonical_transaction_hash_invalid"
  | "canonical_transaction_receipt_mismatch"
  | "canonical_transaction_future_block"
  | "canonical_transaction_block_mismatch"
  | "canonical_transaction_missing"
  | "canonical_transaction_duplicate"
  | "canonical_transaction_slot_mismatch"
  | "canonical_transaction_metadata_mismatch";

export class CanonicalTransactionError extends CommunityError {
  override readonly code: CanonicalTransactionErrorCode;
  constructor(code: CanonicalTransactionErrorCode, status = 503) {
    super(code, status);
    this.code = code;
  }
}

export interface CanonicalReceiptReference {
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionIndex: number;
}

export interface CanonicalTransactionMatch {
  block: GetBlockReturnType<undefined, true>;
  transaction: Transaction;
}

function isNonzeroBytes32(value: unknown): value is Hex {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(value) &&
    !/^0x0+$/i.test(value)
  );
}

function sameHex(a: unknown, b: Hex): boolean {
  return isNonzeroBytes32(a) && a.toLowerCase() === b.toLowerCase();
}

/**
 * A node can answer before a block is closed, and its cache can keep that
 * answer for many minutes: no block hash yet, or a placeholder with all bits
 * set. Neither names a block.
 */
const UNCLOSED_BLOCK_HASH = `0x${"f".repeat(64)}`;

/** A hash that can name a block. A receipt or block without one is not ready:
 * wait and look again. */
export function isBlockHash(value: unknown): value is Hex {
  return isNonzeroBytes32(value) && value.toLowerCase() !== UNCLOSED_BLOCK_HASH;
}

/** A receipt answered before its block was closed. Where a caller tells a wait
 * from a refusal, this is a wait. */
export function isEarlyReceipt(receipt: {
  blockHash?: unknown;
  logs: readonly { blockHash?: unknown }[];
}): boolean {
  return [receipt, ...receipt.logs].some(({ blockHash }) =>
    blockHash === null || (isNonzeroBytes32(blockHash) && !isBlockHash(blockHash)));
}

interface StatedPlace {
  blockHash?: unknown;
  blockNumber?: unknown;
  transactionIndex?: unknown;
}

/**
 * Whether a transaction's own place agrees with its receipt. A transaction
 * that does not name its block yet leaves the place to the receipt. Anything
 * it does say must match. This is not proof of inclusion: the block with the
 * receipt's hash must still carry the transaction at the receipt's index.
 * Both sides must come from the same reader, raw or decoded.
 */
export function agreesWithReceipt(tx: StatedPlace, receipt: StatedPlace): boolean {
  if (!isBlockHash(receipt.blockHash)) return false;
  const unsaid = tx.blockHash === null ||
    (isNonzeroBytes32(tx.blockHash) && !isBlockHash(tx.blockHash));
  const same = (stated: unknown, actual: unknown) =>
    actual !== null && actual !== undefined &&
    (stated === actual || (unsaid && stated === null));
  return (unsaid || sameHex(tx.blockHash, receipt.blockHash)) &&
    same(tx.blockNumber, receipt.blockNumber) &&
    same(tx.transactionIndex, receipt.transactionIndex);
}

function isBlockNumber(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n;
}

function isTransactionIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requireCanonical(
  condition: unknown,
  code: CanonicalTransactionErrorCode,
): asserts condition {
  if (!condition) throw new CanonicalTransactionError(code, 503);
}

/**
 * Resolve the canonical transaction for an observed receipt exclusively from
 * the full block at receipt.blockNumber (never eth_getTransactionByHash or
 * index RPC fallbacks).
 */
export async function canonicalReceiptTransaction(
  client: PublicClient,
  input: {
    hash: Hex;
    receipt: CanonicalReceiptReference;
    head: bigint;
  },
): Promise<CanonicalTransactionMatch> {
  const { hash, receipt, head } = input;
  requireCanonical(
    isNonzeroBytes32(hash),
    "canonical_transaction_hash_invalid",
  );
  requireCanonical(
    receipt !== null &&
      typeof receipt === "object" &&
      sameHex(receipt.transactionHash, hash) &&
      isBlockNumber(receipt.blockNumber) &&
      isBlockHash(receipt.blockHash) &&
      isTransactionIndex(receipt.transactionIndex),
    "canonical_transaction_receipt_mismatch",
  );
  requireCanonical(
    isBlockNumber(head) && receipt.blockNumber <= head,
    "canonical_transaction_future_block",
  );

  const block = await client.getBlock({
    blockNumber: receipt.blockNumber,
    includeTransactions: true,
  });

  requireCanonical(
    block !== null &&
      typeof block === "object" &&
      block.number === receipt.blockNumber &&
      sameHex(block.hash, receipt.blockHash) &&
      Array.isArray(block.transactions),
    "canonical_transaction_block_mismatch",
  );

  const transactions = block.transactions as readonly unknown[];
  const matches: Array<{ index: number; entry: unknown }> = [];
  for (let i = 0; i < transactions.length; i++) {
    const entry = transactions[i];
    if (typeof entry === "string") {
      if (sameHex(entry, hash)) matches.push({ index: i, entry });
    } else if (entry !== null && typeof entry === "object") {
      const candidateHash = (entry as { hash?: unknown }).hash;
      if (sameHex(candidateHash, hash)) matches.push({ index: i, entry });
    }
  }

  if (matches.length === 0) {
    throw new CanonicalTransactionError("canonical_transaction_missing", 503);
  }
  if (matches.length > 1) {
    throw new CanonicalTransactionError("canonical_transaction_duplicate", 503);
  }

  const matched = matches[0]!;
  const slotted =
    receipt.transactionIndex < transactions.length
      ? transactions[receipt.transactionIndex]
      : undefined;
  requireCanonical(
    matched.index === receipt.transactionIndex &&
      slotted === matched.entry &&
      slotted !== null &&
      typeof slotted === "object" &&
      !Array.isArray(slotted),
    "canonical_transaction_slot_mismatch",
  );

  const tx = slotted as Transaction;
  requireCanonical(
    sameHex(tx.hash, hash) &&
      agreesWithReceipt(tx, receipt),
    "canonical_transaction_metadata_mismatch",
  );

  // The slot above proves the place, so callers never see the placeholder.
  const { blockHash, blockNumber, transactionIndex } = receipt;
  return {
    block,
    transaction: { ...tx, blockHash, blockNumber, transactionIndex } as Transaction,
  };
}
