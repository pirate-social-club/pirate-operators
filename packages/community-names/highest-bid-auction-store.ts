// Dedicated SQLite store for V5 highest-bid auction intents and permanent final tx claims.
// Refuses claims, policy, or payment databases; uses atomic BEGIN IMMEDIATE versioned updates.
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { ReceiptPin } from "./receipt-pin.ts";

export type HighestBidIntentKind = "create" | "cancel" | "bid" | "settle" | "refundExpired" | "claimRefund";
export type HighestBidStepKind =
  | "createLot" | "cancelLot" | "resetAllowance" | "approveAllowance" | "bid"
  | "settle" | "settleTo" | "refundExpired" | "refundExpiredTo" | "claimRefund";
export type HighestBidPin = ReceiptPin;

export type ConfirmedHighestBidStep = {
  readonly step: HighestBidStepKind; readonly txHash: Hex; readonly blockNumber: bigint;
  readonly blockHash: Hex; readonly transactionIndex: number; readonly callTo: Address; readonly callData: Hex;
};

export type ExecutedHighestBidTerms =
  | { readonly kind: "create"; readonly lotId: bigint; readonly lotHash: Hex; readonly namespaceId: Hex; readonly labelHash: Hex; readonly label: string; readonly years: number; readonly startPrice: bigint; readonly startTime: bigint; readonly originalEndTime: bigint; readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number; readonly operator: Address }
  | { readonly kind: "cancel"; readonly lotId: bigint; readonly caller: Address; readonly expired: boolean }
  | { readonly kind: "bid"; readonly lotId: bigint; readonly bidder: Address; readonly recipient: Address; readonly amount: bigint; readonly endTime: bigint; readonly settleDeadline: bigint; readonly refundedBidder: Address | null; readonly refundedAmount: bigint; readonly refundMode: "none" | "paid" | "credited" }
  | { readonly kind: "settle"; readonly lotId: bigint; readonly namespaceId: Hex; readonly labelHash: Hex; readonly tokenId: bigint; readonly recipient: Address; readonly price: bigint; readonly years: number; readonly annualRenewalPrice: bigint; readonly royaltyBps: number; readonly published: false }
  | { readonly kind: "refundExpired"; readonly lotId: bigint; readonly bidder: Address; readonly bidAmount: bigint; readonly claimedTo: Address | null; readonly claimedAmount: bigint; readonly refundMode: "claimed" | "paid" | "credited" }
  | { readonly kind: "claimRefund"; readonly bidder: Address; readonly to: Address; readonly amount: bigint };

export type HighestBidIntentScope = {
  readonly communityId: Hex; readonly subject: string; readonly chainId: number; readonly registry: Address;
  readonly auction: Address; readonly paymentToken: Address; readonly tld: string | null;
  readonly namespaceId: Hex | null; readonly enrollmentEpoch: number | null; readonly signerWallet: Address;
};

export type BidObservation = {
  readonly bidCount: bigint; readonly highestBid: bigint; readonly highestBidder: Address;
  readonly highestRecipient: Address; readonly endTime: bigint;
};

export type HighestBidIntentPayload =
  | { readonly kind: "create"; readonly label: string; readonly years: number; readonly startPrice: bigint; readonly startTime: bigint; readonly endTime: bigint; readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number }
  | { readonly kind: "cancel"; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly label: string }
  | { readonly kind: "bid"; readonly observed?: BidObservation; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly label: string; readonly years: number; readonly recipient: Address; readonly amount: bigint; readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number; readonly deadline: bigint; readonly lotMaxRenewalPrice: bigint; readonly lotMaxRoyaltyBps: number; readonly lotHardEndTime: bigint }
  | { readonly kind: "settle"; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly namespaceId: Hex; readonly label: string; readonly years: number; readonly mode: "settle" | "settleTo"; readonly recipient: Address; readonly expectedBid: bigint; readonly winnerMaxRenewalPrice: bigint; readonly winnerMaxRoyaltyBps: number }
  | { readonly kind: "refundExpired"; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly mode: "refundExpired" | "refundExpiredTo"; readonly to: Address | null; readonly expectedBidder: Address; readonly expectedBid: bigint; readonly expectedPending: bigint }
  | { readonly kind: "claimRefund"; readonly to: Address; readonly expectedAmount: bigint };

export type HighestBidIntentProgress = { readonly pendingTxHashes: readonly Hex[]; readonly claimedFinalTxHash: Hex | null };
export type StoredHighestBidIntent = {
  readonly intentId: Hex; readonly scope: HighestBidIntentScope; readonly payload: HighestBidIntentPayload;
  readonly pin: HighestBidPin; // Latest preview block, including on legacy rows.
  readonly creationSafe?: HighestBidPin;
  readonly creationParent?: HighestBidPin; // Independently checked by height on new creations.
  readonly createdAtMs: number; readonly progress: HighestBidIntentProgress; readonly version: number;
};
export type FinalHighestBidTxClaim = { readonly chainId: number; readonly txHash: Hex; readonly kind: string };
export type HighestBidAdvanceResult =
  | { readonly ok: true; readonly intent: StoredHighestBidIntent }
  | { readonly ok: false; readonly reason: "version_conflict" | "tx_already_claimed" };

export interface HighestBidAuctionStore {
  get(intentId: Hex): StoredHighestBidIntent | undefined;
  create(intent: Omit<StoredHighestBidIntent, "progress" | "version">): StoredHighestBidIntent;
  advance(current: StoredHighestBidIntent, next: HighestBidIntentProgress, claimTx?: FinalHighestBidTxClaim): HighestBidAdvanceResult;
  hasTxClaim(chainId: number, txHash: Hex): boolean;
  listClaims(intentId: Hex): Hex[];
}

export const MAX_PENDING_TX_HASHES = 8;
const ALLOWED_TABLES = new Set(["highest_bid_auction_intents", "highest_bid_auction_tx_claims"]);
const encode = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $bigint: String(v) } : v));
const decode = <T>(raw: string): T =>
  JSON.parse(raw, (_, v) => (v && typeof v === "object" && Object.hasOwn(v, "$bigint") ? BigInt((v as { $bigint: string }).$bigint) : v)) as T;

export function sqliteHighestBidAuctionStore(sqlitePath: string): HighestBidAuctionStore {
  const path = sqlitePath.trim();
  if (!path) throw new Error("dedicated_auction_store_required");
  function withDb<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (tables.some((t) => !ALLOWED_TABLES.has(String(t.name)))) throw new Error("dedicated_auction_store_required");
      db.exec(`
        CREATE TABLE IF NOT EXISTS highest_bid_auction_intents (id TEXT PRIMARY KEY, immutable TEXT NOT NULL, progress TEXT NOT NULL, version INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS highest_bid_auction_tx_claims (chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, intent_id TEXT NOT NULL, kind TEXT NOT NULL, claimed_at_ms INTEGER NOT NULL, PRIMARY KEY (chain_id, tx_hash)) STRICT;
      `);
      return fn(db);
    } finally { db.close(); }
  }
  function find(db: DatabaseSync, intentId: Hex): StoredHighestBidIntent | undefined {
    const row = db.prepare("SELECT immutable, progress, version FROM highest_bid_auction_intents WHERE id = ?").get(intentId.toLowerCase()) as
      | { immutable: string; progress: string; version: number } | undefined;
    if (!row) return undefined;
    return { ...decode<Omit<StoredHighestBidIntent, "progress" | "version">>(row.immutable), progress: decode<HighestBidIntentProgress>(row.progress), version: Number(row.version) };
  }
  return {
    get: (intentId) => withDb((db) => find(db, intentId)),
    create: (intent) => withDb((db) => {
      const id = intent.intentId.toLowerCase() as Hex;
      const initial: HighestBidIntentProgress = { pendingTxHashes: [], claimedFinalTxHash: null };
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO highest_bid_auction_intents (id, immutable, progress, version) VALUES (?, ?, ?, 0) ON CONFLICT(id) DO NOTHING")
          .run(id, encode({ ...intent, intentId: id }), encode(initial));
        const stored = find(db, id)!;
        db.exec("COMMIT");
        return stored;
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    }),
    advance: (current, next, claimTx) => withDb((db) => {
      const id = current.intentId.toLowerCase() as Hex;
      db.exec("BEGIN IMMEDIATE");
      try {
        if (claimTx) {
          const hash = claimTx.txHash.toLowerCase();
          const existing = db.prepare("SELECT intent_id FROM highest_bid_auction_tx_claims WHERE chain_id = ? AND tx_hash = ?").get(claimTx.chainId, hash) as { intent_id: string } | undefined;
          if (existing && existing.intent_id !== id) { db.exec("ROLLBACK"); return { ok: false, reason: "tx_already_claimed" }; }
          if (!existing) {
            db.prepare("INSERT INTO highest_bid_auction_tx_claims (chain_id, tx_hash, intent_id, kind, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(claimTx.chainId, hash, id, claimTx.kind, Date.now());
          }
        }
        const res = db.prepare("UPDATE highest_bid_auction_intents SET progress = ?, version = version + 1 WHERE id = ? AND version = ?").run(encode(next), id, current.version);
        if (res.changes !== 1) { db.exec("ROLLBACK"); return { ok: false, reason: "version_conflict" }; }
        db.exec("COMMIT");
        return { ok: true, intent: { ...current, progress: next, version: current.version + 1 } };
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    }),
    hasTxClaim: (chainId, txHash) => withDb((db) => Boolean(db.prepare("SELECT 1 FROM highest_bid_auction_tx_claims WHERE chain_id = ? AND tx_hash = ?").get(chainId, txHash.toLowerCase()))),
    listClaims: (intentId) => withDb((db) => (db.prepare("SELECT tx_hash FROM highest_bid_auction_tx_claims WHERE intent_id = ? ORDER BY claimed_at_ms ASC").all(intentId.toLowerCase()) as Array<{ tx_hash: string }>).map((r) => r.tx_hash.toLowerCase() as Hex)),
  };
}
