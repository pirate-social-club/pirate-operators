// Dedicated SQLite store for V5 falling-price auction intents and permanent final tx claims.
// Refuses claims, policy, or payment databases; uses atomic BEGIN IMMEDIATE versioned updates.
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { ReceiptPin } from "./receipt-pin.ts";

export type AuctionIntentKind = "create" | "cancel" | "buy";
export type AuctionStepKind = "createLot" | "cancelLot" | "resetAllowance" | "approveAllowance" | "buy";
export type AuctionPin = ReceiptPin;

export type ConfirmedAuctionStep = {
  readonly step: AuctionStepKind; readonly txHash: Hex; readonly blockNumber: bigint;
  readonly blockHash: Hex; readonly transactionIndex: number; readonly callTo: Address; readonly callData: Hex;
};

export type ExecutedAuctionTerms =
  | {
      readonly kind: "create"; readonly lotId: bigint; readonly lotHash: Hex; readonly namespaceId: Hex;
      readonly labelHash: Hex; readonly label: string; readonly years: number; readonly startPrice: bigint;
      readonly floorPrice: bigint; readonly startTime: bigint; readonly endTime: bigint;
      readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number; readonly operator: Address;
    }
  | { readonly kind: "cancel"; readonly lotId: bigint; readonly caller: Address; readonly expired: boolean }
  | {
      readonly kind: "buy"; readonly lotId: bigint; readonly namespaceId: Hex; readonly labelHash: Hex;
      readonly tokenId: bigint; readonly buyer: Address; readonly recipient: Address; readonly price: bigint;
      readonly years: number; readonly annualRenewalPrice: bigint; readonly royaltyBps: number; readonly published: false;
    };

export type AuctionIntentScope = {
  readonly communityId: Hex; readonly subject: string; readonly chainId: number; readonly registry: Address;
  readonly auction: Address; readonly paymentToken: Address; readonly tld: string; readonly namespaceId: Hex;
  readonly enrollmentEpoch: number; readonly signerWallet: Address;
};

export type AuctionIntentPayload =
  | {
      readonly kind: "create"; readonly label: string; readonly years: number; readonly startPrice: bigint;
      readonly floorPrice: bigint; readonly startTime: bigint; readonly endTime: bigint;
      readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number;
    }
  | { readonly kind: "cancel"; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly label: string }
  | {
      readonly kind: "buy"; readonly lotId: bigint; readonly expectedLotHash: Hex; readonly label: string;
      readonly years: number; readonly recipient: Address; readonly maxPrice: bigint; readonly maxRenewalPrice: bigint;
      readonly maxRoyaltyBps: number; readonly deadline: bigint; readonly lotStartPrice: bigint; readonly lotFloorPrice: bigint;
      readonly lotStartTime: bigint; readonly lotEndTime: bigint; readonly lotMaxRenewalPrice: bigint; readonly lotMaxRoyaltyBps: number;
    };

export type AuctionIntentProgress = {
  readonly pendingTxHashes: readonly Hex[];
  readonly claimedFinalTxHash: Hex | null;
};

export type StoredAuctionIntent = {
  readonly intentId: Hex; readonly scope: AuctionIntentScope; readonly payload: AuctionIntentPayload;
  readonly pin: AuctionPin;
  readonly latestPin?: AuctionPin; // Absent on older intents.
  readonly createdAtMs: number; readonly progress: AuctionIntentProgress; readonly version: number;
};

export type FinalTxClaim = { readonly chainId: number; readonly txHash: Hex; readonly kind: string };

export type AdvanceResult =
  | { readonly ok: true; readonly intent: StoredAuctionIntent }
  | { readonly ok: false; readonly reason: "version_conflict" | "tx_already_claimed" };

export interface FallingAuctionStore {
  get(intentId: Hex): StoredAuctionIntent | undefined;
  create(intent: Omit<StoredAuctionIntent, "progress" | "version">): StoredAuctionIntent;
  advance(current: StoredAuctionIntent, next: AuctionIntentProgress, claimTx?: FinalTxClaim): AdvanceResult;
  hasTxClaim(chainId: number, txHash: Hex): boolean;
  listClaims(intentId: Hex): Hex[];
}

export const MAX_PENDING_TX_HASHES = 8;
const ALLOWED_TABLES = new Set(["falling_auction_intents", "falling_auction_tx_claims"]);
const encode = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $bigint: String(v) } : v));
const decode = <T>(raw: string): T =>
  JSON.parse(raw, (_, v) => (v && typeof v === "object" && Object.hasOwn(v, "$bigint") ? BigInt((v as { $bigint: string }).$bigint) : v)) as T;

export function sqliteFallingAuctionStore(sqlitePath: string): FallingAuctionStore {
  const path = sqlitePath.trim();
  if (!path) throw new Error("dedicated_auction_store_required");

  function withDb<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (tables.some((t) => !ALLOWED_TABLES.has(String(t.name)))) throw new Error("dedicated_auction_store_required");
      db.exec(`
        CREATE TABLE IF NOT EXISTS falling_auction_intents (id TEXT PRIMARY KEY, immutable TEXT NOT NULL, progress TEXT NOT NULL, version INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS falling_auction_tx_claims (chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, intent_id TEXT NOT NULL, kind TEXT NOT NULL, claimed_at_ms INTEGER NOT NULL, PRIMARY KEY (chain_id, tx_hash)) STRICT;
      `);
      return fn(db);
    } finally {
      db.close();
    }
  }

  function find(db: DatabaseSync, intentId: Hex): StoredAuctionIntent | undefined {
    const row = db.prepare("SELECT immutable, progress, version FROM falling_auction_intents WHERE id = ?").get(intentId.toLowerCase()) as
      | { immutable: string; progress: string; version: number } | undefined;
    if (!row) return undefined;
    return { ...decode<Omit<StoredAuctionIntent, "progress" | "version">>(row.immutable), progress: decode<AuctionIntentProgress>(row.progress), version: Number(row.version) };
  }

  return {
    get: (intentId) => withDb((db) => find(db, intentId)),
    create: (intent) => withDb((db) => {
      const id = intent.intentId.toLowerCase() as Hex;
      const initial: AuctionIntentProgress = { pendingTxHashes: [], claimedFinalTxHash: null };
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO falling_auction_intents (id, immutable, progress, version) VALUES (?, ?, ?, 0) ON CONFLICT(id) DO NOTHING")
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
          const existing = db.prepare("SELECT intent_id FROM falling_auction_tx_claims WHERE chain_id = ? AND tx_hash = ?").get(claimTx.chainId, hash) as { intent_id: string } | undefined;
          if (existing && existing.intent_id !== id) { db.exec("ROLLBACK"); return { ok: false, reason: "tx_already_claimed" }; }
          if (!existing) {
            db.prepare("INSERT INTO falling_auction_tx_claims (chain_id, tx_hash, intent_id, kind, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(claimTx.chainId, hash, id, claimTx.kind, Date.now());
          }
        }
        const res = db.prepare("UPDATE falling_auction_intents SET progress = ?, version = version + 1 WHERE id = ? AND version = ?").run(encode(next), id, current.version);
        if (res.changes !== 1) { db.exec("ROLLBACK"); return { ok: false, reason: "version_conflict" }; }
        db.exec("COMMIT");
        return { ok: true, intent: { ...current, progress: next, version: current.version + 1 } };
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    }),
    hasTxClaim: (chainId, txHash) => withDb((db) => Boolean(db.prepare("SELECT 1 FROM falling_auction_tx_claims WHERE chain_id = ? AND tx_hash = ?").get(chainId, txHash.toLowerCase()))),
    listClaims: (intentId) => withDb((db) => (db.prepare("SELECT tx_hash FROM falling_auction_tx_claims WHERE intent_id = ? ORDER BY claimed_at_ms ASC").all(intentId.toLowerCase()) as Array<{ tx_hash: string }>).map((r) => r.tx_hash.toLowerCase() as Hex)),
  };
}
