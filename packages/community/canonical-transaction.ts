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
      isNonzeroBytes32(receipt.blockHash) &&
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
      tx.blockNumber === receipt.blockNumber &&
      sameHex(tx.blockHash, receipt.blockHash) &&
      tx.transactionIndex === receipt.transactionIndex,
    "canonical_transaction_metadata_mismatch",
  );

  return { block, transaction: tx };
}
