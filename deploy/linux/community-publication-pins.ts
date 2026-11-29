import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openSqliteD1, type SqliteD1 } from "./d1-sqlite.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import {
  fundedPin,
  type PinGrant,
  type PinStatus,
} from "../../packages/release/pin-operations.ts";
import type { PinIntent, IpfsTransport } from "../../packages/community/ipfs.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import { insist } from "../../packages/community/common.ts";

/** VPS-local pin execution for community-owned publication. The component
 * accepts authorized pin work — an immutable operation identity, the grant
 * scope it spends against, the exact content intent and the approved bytes —
 * and executes it through the shared funded-pin journal with the credential
 * resolved from the community media vault. The operation is journaled before
 * any provider submission; a lost provider reply leaves the operation
 * uncertain and reconciliation resumes that same operation by its expected
 * root, never a second non-idempotent add. Confirmation requires both the
 * retained pin and independent public retrieval of the exact bytes.
 *
 * The token plaintext exists only inside the vault's useToken callback scope.
 * Nothing here writes it to the journal, a log or an evidence record, and the
 * journal file itself is harmless to retain: it holds operation state,
 * content digests and provider receipts, never secrets. */
export interface CommunityPinExecutorInputs {
  /** Private state root the installation owns; the journal database lives in
   * a dedicated child created mode 0700. */
  stateRoot: string;
  vault: CommunityMediaStorage;
  lease: OperationLease;
  installationId: string;
  send?: IpfsTransport;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS funded_pins (
  operation_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  grant_hash TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','running','uncertain','confirmed')),
  provider_receipt_json TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spending_budgets (
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  asset TEXT NOT NULL,
  ceiling TEXT NOT NULL,
  reserved TEXT NOT NULL DEFAULT '0',
  spent TEXT NOT NULL DEFAULT '0',
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS spending_reservations (
  reservation_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  asset TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  amount TEXT NOT NULL,
  actual TEXT,
  status TEXT NOT NULL CHECK(status IN ('reserved','settled')),
  PRIMARY KEY(reservation_id,scope,period,asset),
  FOREIGN KEY(scope,period,asset) REFERENCES spending_budgets(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS transaction_guards (
  guard_id TEXT PRIMARY KEY,
  valid INTEGER NOT NULL CHECK(valid=1)
);
`;

export interface CommunityPinJournalView {
  operationId: string;
  state: "prepared" | "running" | "uncertain" | "confirmed";
  grantHash: string;
  requestHash: string;
  intent: unknown;
  result: unknown;
  providerReceipt: unknown;
}

export interface CommunityPinExecutor {
  /** Execute or reconcile one immutable pin operation. Execute mode journals
   * and submits; reconcile mode never submits and reports absent for an
   * unknown operation. Both modes confirm through the same retention and
   * independent retrieval proof. */
  pin(
    operationId: string,
    grant: PinGrant,
    intent: PinIntent,
    bytes: Uint8Array,
    mode: "execute" | "reconcile",
  ): Promise<PinStatus>;
  /** Non-secret journal observation for evidence and service readback. */
  journal(operationId: string): Promise<CommunityPinJournalView | null>;
  close(): Promise<void>;
}

export async function openCommunityPinExecutor(
  input: CommunityPinExecutorInputs,
): Promise<CommunityPinExecutor> {
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "community-pin-journal");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  const file = join(directory, "pin-journal.sqlite");
  const db = openSqliteD1(file);
  try {
    for (const statement of SCHEMA.split(";")
      .map((part) => part.trim())
      .filter(Boolean))
      await db.exec(statement);
  } catch (error) {
    db.close();
    throw error;
  }
  const send = input.send ?? ((request: Request) => fetch(request));
  let closed = false;
  const executor: CommunityPinExecutor = {
    async pin(operationId, grant, intent, bytes, mode) {
      input.lease.assertHeld();
      assert(!closed, "community_pin_executor_closed");
      assert(bytes.length > 0, "community_pin_bytes_required");
      // The vault resolves the active credential generation into this call
      // scope only. A rotated or revoked credential changes what the provider
      // accepts; reconciliation then honestly reports uncertain rather than
      // confirming against the wrong generation.
      return input.vault.useToken((token) =>
        fundedPin(
          db as unknown as D1Database,
          operationId,
          grant,
          intent,
          bytes,
          token,
          send,
          mode,
        ),
      );
    },
    async journal(operationId) {
      input.lease.assertHeld();
      const row = await db
        .prepare("SELECT * FROM funded_pins WHERE operation_id=?")
        .bind(operationId)
        .first<Record<string, unknown>>();
      if (!row) return null;
      return {
        operationId,
        state: row.state as CommunityPinJournalView["state"],
        grantHash: String(row.grant_hash),
        requestHash: String(row.request_hash),
        intent: row.intent_json ? JSON.parse(String(row.intent_json)) : null,
        result: row.result_json ? JSON.parse(String(row.result_json)) : null,
        providerReceipt: row.provider_receipt_json
          ? JSON.parse(String(row.provider_receipt_json))
          : null,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return executor;
}
