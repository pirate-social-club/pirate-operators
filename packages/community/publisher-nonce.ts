import type { Address, Hex } from "viem";
import { bytes32, insist } from "./common.ts";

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
  const pattern = id + ":*";
  const owners = `SELECT request_hash FROM spending_reservations
      WHERE reservation_id=? AND asset='publication_nonce'
    UNION SELECT substr(guard_id, -66) AS request_hash FROM transaction_guards
      WHERE guard_id GLOB ?`;
  return {
    async owner() {
      const { results } = await db
        .prepare(owners)
        .bind(id, pattern)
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
        .bind(id + ":" + bytes32(hash), id, pattern);
    },
  };
}
