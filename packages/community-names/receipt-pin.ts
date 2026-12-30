import type { Hex, PublicClient } from "viem";
import { isBlockHash } from "../community/canonical-transaction.ts";

export type ReceiptPin = { readonly number: bigint; readonly hash: Hex };

// Called after canonical receipt inclusion. A replaced head permits the ordinary
// re-inclusion checks to continue. A missing header proves no replacement.
export async function checkReceiptPin(
  client: PublicClient, safeHeight: bigint, receipt: { blockNumber: bigint; blockHash: Hex }, pin: ReceiptPin,
): Promise<"continue" | "waiting" | "mismatch"> {
  if (receipt.blockNumber > pin.number) return "continue";
  if (safeHeight < pin.number || !isBlockHash(pin.hash)) return "waiting";
  let hash = receipt.blockHash;
  if (receipt.blockNumber !== pin.number) {
    const block = await client.getBlock({ blockNumber: pin.number }).catch(() => null);
    if (block?.number !== pin.number || !isBlockHash(block.hash)) return "waiting";
    hash = block.hash;
  }
  return hash.toLowerCase() === pin.hash.toLowerCase() ? "mismatch" : "continue";
}
