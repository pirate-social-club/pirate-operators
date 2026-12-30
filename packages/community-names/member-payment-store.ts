// Dedicated SQLite store for Small C3 member Buy and 5-argument Renew intents.
// One durable record per accepted intent with atomic versioned updates and a
// permanent unique `(chain_id, tx_hash)` claim table for final register/renew
// transactions only. Approval submissions live in progress JSON, never in
// the settlement table or the final transaction queue.
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import type {
  ConfirmedPaymentStepProof,
  MemberPaymentIntentRecord,
  UnsignedPaymentStep,
} from "./member-payment-evidence.ts";

export type MemberPaymentStatus = "open" | "settled" | "reverted" | "expired" | "conflict";
export const MAX_PENDING_TX_HASHES = 8;

// Keep even handouts with no submissions. New writes bind hashes only
// after receipt verification. Older rows can also contain unclassified
// submissions in the group current at arrival.
export interface ApprovalAttempt {
  readonly step: UnsignedPaymentStep;
  readonly hashes: readonly Hex[];
  readonly pins: Pick<MemberPaymentIntentRecord, "pinnedBlockNumber" | "pinnedBlockHash" | "latestPin">;
}

export interface MemberPaymentProgress {
  readonly approvalAttempts?: readonly ApprovalAttempt[];
  readonly unclassifiedTxHashes?: readonly Hex[];
  readonly handedOutStep: UnsignedPaymentStep | null;
  readonly claimedPaymentTxHash: Hex | null;
  readonly pendingTxHashes: readonly Hex[];
  readonly confirmedSteps: readonly ConfirmedPaymentStepProof[];
  readonly status: MemberPaymentStatus;
  readonly conflictReason: string | null;
}

export interface StoredMemberPaymentIntent {
  readonly intent: MemberPaymentIntentRecord;
  readonly progress: MemberPaymentProgress;
  readonly version: number;
}

export type AdvanceResult =
  | { ok: true; record: StoredMemberPaymentIntent }
  | { ok: false; reason: "version_conflict" | "settlement_tx_already_claimed" };

export interface MemberPaymentStore {
  get(quoteId: Hex): StoredMemberPaymentIntent | undefined;
  create(intent: MemberPaymentIntentRecord, initialProgress: MemberPaymentProgress): StoredMemberPaymentIntent;
  advance(
    current: StoredMemberPaymentIntent,
    next: MemberPaymentProgress,
    options?: { claimTx?: { chainId: number; txHash: Hex; stepKind: "register" | "renew" } },
  ): AdvanceResult;
}

const ALLOWED_TABLES = new Set(["member_payment_intent", "member_payment_settlement_claim"]);

function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => (typeof item === "bigint" ? { $integer: item.toString() } : item));
}

function decodeJson<T>(raw: string): T {
  return JSON.parse(raw, (_, item) =>
    item && typeof item === "object" && Object.hasOwn(item, "$integer")
      ? BigInt((item as { $integer: string }).$integer)
      : item,
  ) as T;
}

function normalizeProgress(raw: MemberPaymentProgress & { pendingTxHash?: Hex | null }): MemberPaymentProgress {
  const list = Array.isArray(raw.pendingTxHashes)
    ? raw.pendingTxHashes
    : raw.pendingTxHash
      ? [raw.pendingTxHash]
      : [];
  const seen = new Set<string>();
  const deduped: Hex[] = [];
  for (const h of list) {
    const key = h.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(key as Hex);
    }
  }
  // Before there was an unclassified queue, a late token hash could be
  // saved as a pending debit. Recheck both kinds on the next resume.
  const pending = deduped.slice(0, MAX_PENDING_TX_HASHES);
  const reclassify = raw.unclassifiedTxHashes === undefined && raw.approvalAttempts?.length && !raw.claimedPaymentTxHash;
  return {
    handedOutStep: raw.handedOutStep,
    approvalAttempts: raw.approvalAttempts ?? [],
    unclassifiedTxHashes: reclassify ? pending : raw.unclassifiedTxHashes ?? [],
    claimedPaymentTxHash: raw.claimedPaymentTxHash ? (raw.claimedPaymentTxHash.toLowerCase() as Hex) : null,
    pendingTxHashes: reclassify ? [] : pending,
    confirmedSteps: raw.confirmedSteps ?? [],
    status: raw.status,
    conflictReason: raw.conflictReason ?? null,
  };
}

/** Dedicated local SQLite store. Refuses to install tables into a claims or policy database. */
export function sqliteMemberPaymentStore(path: string): MemberPaymentStore {
  function use<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 1000;");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const row of tables) {
        if (!ALLOWED_TABLES.has(String(row.name))) throw new Error("dedicated_payment_store_required");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS member_payment_intent (
          id TEXT PRIMARY KEY, immutable TEXT NOT NULL, progress TEXT NOT NULL, version INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS member_payment_settlement_claim (
          chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, quote_id TEXT NOT NULL, step_kind TEXT NOT NULL,
          PRIMARY KEY (chain_id, tx_hash)
        ) STRICT;
      `);
      return run(db);
    } finally {
      db.close();
    }
  }

  function find(db: DatabaseSync, quoteId: Hex): StoredMemberPaymentIntent | undefined {
    const row = db.prepare("SELECT immutable, progress, version FROM member_payment_intent WHERE id = ?")
      .get(quoteId.toLowerCase()) as { immutable: string; progress: string; version: number } | undefined;
    if (!row) return undefined;
    return {
      intent: decodeJson<MemberPaymentIntentRecord>(row.immutable),
      progress: normalizeProgress(decodeJson<MemberPaymentProgress>(row.progress)),
      version: Number(row.version),
    };
  }

  return {
    get: (quoteId) => use((db) => find(db, quoteId)),

    create: (intent, initialProgress) =>
      use((db) => {
        const key = intent.quoteId.toLowerCase() as Hex;
        db.prepare("INSERT INTO member_payment_intent (id, immutable, progress, version) VALUES (?, ?, ?, 0) ON CONFLICT(id) DO NOTHING")
          .run(key, encodeJson(intent), encodeJson(normalizeProgress(initialProgress)));
        return find(db, key)!;
      }),

    advance: (current, next, options) =>
      use((db) => {
        const key = current.intent.quoteId.toLowerCase() as Hex;
        db.exec("BEGIN IMMEDIATE;");
        try {
          if (options?.claimTx) {
            const claimHash = options.claimTx.txHash.toLowerCase();
            const existing = db.prepare("SELECT quote_id FROM member_payment_settlement_claim WHERE chain_id = ? AND tx_hash = ?")
              .get(options.claimTx.chainId, claimHash) as { quote_id: string } | undefined;
            if (existing && existing.quote_id !== key) {
              db.exec("ROLLBACK;");
              return { ok: false, reason: "settlement_tx_already_claimed" };
            }
            if (!existing) {
              db.prepare("INSERT INTO member_payment_settlement_claim (chain_id, tx_hash, quote_id, step_kind) VALUES (?, ?, ?, ?)")
                .run(options.claimTx.chainId, claimHash, key, options.claimTx.stepKind);
            }
          }
          const updated = db.prepare("UPDATE member_payment_intent SET progress = ?, version = version + 1 WHERE id = ? AND version = ?")
            .run(encodeJson(normalizeProgress(next)), key, current.version);
          if (updated.changes !== 1) {
            db.exec("ROLLBACK;");
            return { ok: false, reason: "version_conflict" };
          }
          db.exec("COMMIT;");
          return { ok: true, record: find(db, key)! };
        } catch (error) {
          try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
          throw error;
        }
      }),
  };
}
