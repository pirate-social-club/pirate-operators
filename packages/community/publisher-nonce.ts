import type { Address, Hex, PublicClient } from "viem";
import { bytes32, insist } from "./common.ts";

/** Whether a safe block has the transaction with this nonce, so that what became
 * of it cannot change any more. */
export async function nonceSafe(client: PublicClient, address: Address, nonce: number) {
  return (await client.getTransactionCount({ address, blockTag: "safe" })) > nonce;
}

// Nonce ownership is permanent across grant windows. Continue reading
// earlier budget-based claims without writing new ones.
export function publisherNonce(
  db: D1DatabaseSession,
  publisher: Address,
  nonce: number,
) {
  insist(
    Number.isSafeInteger(nonce) && nonce >= 0,
    "invalid_publication_nonce",
    503,
  );
  const id = `publisher:6343:${publisher.toLowerCase()}:nonce:${nonce}`;
  // A key range, not a pattern: D1 limits a pattern to 50 bytes and this prefix
  // is longer. ";" is the character after ":".
  const from = id + ":",
    to = id + ";";
  const owners = `SELECT request_hash FROM spending_reservations
      WHERE reservation_id=? AND asset='publication_nonce'
    UNION SELECT substr(guard_id, -66) AS request_hash FROM transaction_guards
      WHERE guard_id >= ? AND guard_id < ?`;
  return {
    async owner() {
      const { results } = await db
        .prepare(owners)
        .bind(id, from, to)
        .all<{ request_hash: string }>();
      insist(results.length <= 1, "publication_nonce_conflict", 409);
      return results.length ? bytes32(results[0]!.request_hash) : undefined;
    },
    // Posts already have a durable signed operation and can inspect a race
    // winner afterwards. Dance must roll back its entire journal batch on loss.
    claim(hash: Hex, mode: "observe" | "exclusive") {
      const condition =
        mode === "exclusive"
          ? `SELECT ?, CASE WHEN EXISTS (${owners}) THEN 0 ELSE 1 END`
          : `SELECT ?,1 WHERE NOT EXISTS (${owners})`;
      return db
        .prepare(`INSERT INTO transaction_guards(guard_id,valid) ${condition}`)
        .bind(from + bytes32(hash), id, from, to);
    },
  };
}
