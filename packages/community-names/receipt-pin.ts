import type { Hex, PublicClient } from "viem";
import { isBlockHash } from "../community/canonical-transaction.ts";

export type ReceiptPin = { readonly number: bigint; readonly hash: Hex; readonly parentHash?: Hex };

const same = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();

// The receipt has already been matched to its canonical block. A new tip alone
// does not prove that the fork replaced the block containing the transaction.
export async function checkReceiptPin(
  client: PublicClient, safeHeight: bigint, receipt: { blockNumber: bigint; blockHash: Hex },
  pin: ReceiptPin, creationSafe?: ReceiptPin,
): Promise<"continue" | "waiting" | "mismatch"> {
  if (creationSafe && receipt.blockNumber === creationSafe.number) {
    if (!isBlockHash(creationSafe.hash)) return "waiting";
    if (same(receipt.blockHash, creationSafe.hash)) return "mismatch";
  }
  if (receipt.blockNumber > pin.number) return "continue";
  if (safeHeight < pin.number || !isBlockHash(pin.hash)) return "waiting";
  if (receipt.blockNumber === pin.number) return same(receipt.blockHash, pin.hash) ? "mismatch" : "continue";

  const block = await client.getBlock({ blockNumber: pin.number }).catch(() => null);
  if (block?.number !== pin.number || !isBlockHash(block.hash)) return "waiting";
  if (same(block.hash, pin.hash)) return "mismatch";
  // A single safe pin retains the original auction check for older receipts.
  if (!creationSafe || receipt.blockNumber === creationSafe.number) return "continue";
  if (isBlockHash(pin.parentHash)) {
    if (receipt.blockNumber === pin.number - 1n) return same(receipt.blockHash, pin.parentHash) ? "mismatch" : "continue";
    if (isBlockHash(block.parentHash) && same(block.parentHash, pin.parentHash)) return "mismatch";
  }

  // A replaced ancestor proves all its descendants changed. If the fork point
  // could be on either side of the receipt, leave the transaction unassigned.
  if (receipt.blockNumber < creationSafe.number || !isBlockHash(creationSafe.hash)) return "waiting";
  const safe = await client.getBlock({ blockNumber: creationSafe.number }).catch(() => null);
  if (safe?.number !== creationSafe.number || !isBlockHash(safe.hash)) return "waiting";
  return same(safe.hash, creationSafe.hash) ? "waiting" : "continue";
}
