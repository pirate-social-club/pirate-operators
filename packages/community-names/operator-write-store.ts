import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import type { Intent } from "./operator-write-intent.ts";
import type { Binding, Pin, State } from "./operator-write-state.ts";

export type WritePlan = {
  planId: Hex;
  scope: Binding;
  intent: Intent;
  baseline: State;
  pin: Pin;
};
export type SettingsHistory = Pin & {
  prefix: string;
  remainingSellers: Hex[];
  unexpected: boolean;
  // Receipts already checked beyond the last complete range.
  range?: Pin & { expected: string[] };
  // Next transaction and accumulators within one unbatched block.
  partial?: { block: string; next: number; position: number; bloom: bigint; expected: string[] };
};
export type SettingsProof = {
  attempt: {
    planId: Hex;
    stepIndex: number;
    transactionHash: Hex;
    transactionIndex: number;
    blockNumber: bigint;
    blockHash: Hex;
    status: "success" | "reverted";
  };
  target: Pin & { parentHash: Hex };
  witness?: Pin & { parentHash: Hex };
  cursor: Pin & { parentHash?: Hex };
  history?: SettingsHistory;
};
export type Progress = {
  pending: Hex | null;
  // Only valid for pending at confirmed.length. Cleared with that step.
  pendingNonce?: bigint;
  pendingProof?: SettingsProof;
  confirmedHistory?: SettingsHistory;
  confirmed: (Pin & { hashTx: Hex; transactionIndex: number })[];
  conflict?: string;
  missingHash?: boolean;
};
export type StoredPlan = WritePlan & Progress & { version: number };

/** Synchronous host operations. Only the mutable progress column may advance,
 * and only from the exact version the handler has verified. */
export interface WritePlans {
  get(id: Hex): StoredPlan | undefined;
  create(plan: WritePlan): StoredPlan;
  advance(current: StoredPlan, next: Progress): boolean;
}

function encode(value: unknown) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? { $integer: String(v) } : v);
}

function decode(value: string) {
  return JSON.parse(value, (_, v) => v && typeof v === "object" && Object.hasOwn(v, "$integer")
    ? BigInt(v.$integer) : v);
}

/** A dedicated local database. Never install tables into a claims or policy store. */
export function sqliteWritePlans(path: string): WritePlans {
  function use<T>(run: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name <> 'operator_write_plan'").get()) {
        throw new Error("dedicated_write_store_required");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS operator_write_plan (
        id TEXT PRIMARY KEY, immutable TEXT NOT NULL, progress TEXT NOT NULL, version INTEGER NOT NULL
      ) STRICT`);
      return run(db);
    } finally {
      db.close();
    }
  }
  function find(db: DatabaseSync, id: Hex): StoredPlan | undefined {
    const row = db.prepare("SELECT * FROM operator_write_plan WHERE id=?").get(id);
    if (!row) return undefined;
    return { ...decode(String(row.immutable)), ...decode(String(row.progress)), version: Number(row.version) };
  }
  return {
    get: id => use(db => find(db, id)),
    create: plan => use(db => {
      db.prepare("INSERT INTO operator_write_plan VALUES (?, ?, ?, 0) ON CONFLICT(id) DO NOTHING")
        .run(plan.planId, encode(plan), encode({ pending: null, confirmed: [] }));
      return find(db, plan.planId)!;
    }),
    advance: (current, { pending, pendingNonce, pendingProof, confirmedHistory, confirmed, conflict, missingHash }) => use(db =>
      db.prepare("UPDATE operator_write_plan SET progress=?, version=version+1 WHERE id=? AND version=?")
        .run(encode({ pending, pendingNonce, pendingProof, confirmedHistory, confirmed, conflict, missingHash }),
          current.planId, current.version).changes === 1),
  };
}
