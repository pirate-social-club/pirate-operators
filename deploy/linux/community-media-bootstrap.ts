import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createCommunityMediaStorage,
  goneSchema,
  type CommunityMediaStorage,
} from "./community-media-storage.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";
import type { IpfsTransport } from "../../packages/community/ipfs.ts";

/** Files whose removal is still open in the pin journal, by address. */
function openRemovals(root: string) {
  const file = join(root, "community-pin-journal", "pin-journal.sqlite");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='video_pin_removals'").get()) return [];
    return db.prepare(`SELECT DISTINCT json_extract(f.intent_json,'$.uri') AS uri FROM video_pin_removals r
      JOIN funded_pins f ON f.operation_id=r.operation_id WHERE r.completed=0 AND f.state<>'prepared' LIMIT 100`).all().map((row) => String(row.uri));
  } finally { db.close(); }
}

const pinJournals = ["community-pin-journal/pin-journal.sqlite", "web2-configuration-pins/configuration-pins.sqlite"];

// Old placement could omit returned-tokens.json for number one. Be careful
// with existing rows only. An empty placed site can still start normally.
function ambiguousFirstGeneration(root: string) {
  if (!existsSync(join(root, "../returned/placed.json"))) return false;
  for (const path of pinJournals) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const table = path === pinJournals[0] ? "pin_credentials" : "setup_pins";
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some(col => col.name === "generation")) continue;
      if (!db.prepare(`SELECT 1 FROM ${table} WHERE generation=1 LIMIT 1`).get()) continue;
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_bucket_names'").get() ||
          !db.prepare("SELECT 1 FROM pin_bucket_names WHERE generation=1 AND bucket IS NOT NULL").get()) return true;
    } finally { db.close(); }
  }
  return false;
}

export function dbGoneThrough(root: string): number {
  let through = 0;
  for (const path of pinJournals) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_buckets_gone'").get())
        through = Math.max(through, Number(db.prepare("SELECT COALESCE(max(through), 0) AS gone FROM pin_buckets_gone").get()!.gone));
    } finally { db.close(); }
  }
  return through;
}

/** Whether this server has stored (or may have stored) any community media or
 * configuration file in its current bucket. Definite 4xx refusals never stored
 * anything, and files from a bucket that was given up do not count. */
function hasStoredFiles(root: string, vaultGoneThrough = 0, mediaOnly = false): boolean {
  const gone = Math.max(vaultGoneThrough, dbGoneThrough(root));
  for (const [rel, table] of [
    ["community-pin-journal/pin-journal.sqlite", "funded_pins"],
    ["web2-configuration-pins/configuration-pins.sqlite", "setup_pins"],
  ] as const) {
    if (mediaOnly && table === "setup_pins") continue;
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
      const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      const receipt = cols.has("provider_receipt_json") ? "provider_receipt_json" : "NULL";
      const result = cols.has("result_json") ? "result_json" : "NULL";
      let rows: Array<{ provider_receipt_json: string | null; result_json: string | null }>;
      if (table === "funded_pins") {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_credentials'").get()) {
          // A retry can be prepared and still bound, even after withdrawal.
          // Match placement by exempting only the add that was refused.
          const receiptForBinding = cols.has("result_json") && cols.has("provider_receipt_json")
            ? "CASE WHEN f.state IN ('running','uncertain') AND f.result_json IS NULL THEN f.provider_receipt_json END"
            : "NULL";
          const bindings = db.prepare(`SELECT ${receiptForBinding} AS refusal
            FROM pin_credentials c LEFT JOIN funded_pins f USING(operation_id)
            WHERE c.generation > ?`);
          for (const { refusal } of bindings.iterate(gone))
            if (typeof refusal !== "string" || pinRefusalStatus(refusal) === null) return true;
        }
        // Before any abandonment, protect legacy dispatches without a binding too.
        if (gone > 0) continue;
      }
      if (gone > 0 && table === "setup_pins") {
        if (!cols.has("generation")) continue;
        rows = db
          .prepare(
            `SELECT ${receipt} AS provider_receipt_json, ${result} AS result_json
             FROM setup_pins
             WHERE state<>'prepared' AND COALESCE(generation, 0) > ?`,
          )
          .all(gone) as Array<{ provider_receipt_json: string | null; result_json: string | null }>;
      } else {
        rows = db
          .prepare(`SELECT ${receipt} AS provider_receipt_json, ${result} AS result_json FROM ${table} WHERE state<>'prepared'`)
          .all() as Array<{ provider_receipt_json: string | null; result_json: string | null }>;
      }
      if (rows.some((r) => r.result_json !== null || pinRefusalStatus(r.provider_receipt_json) === null))
        return true;
    } finally { db.close(); }
  }
  return false;
}

/** Packaged construction of the community media credential vault for the
 * backend's wizard factory. The backend owns the key channel, the operation
 * lease and the installation identity; this module owns the directory
 * convention and the lifecycle shape so every packaged backend wires the
 * vault the same way. The symmetric key itself must already exist in the key
 * agent under the given reference — provisioning it is a bootstrap decision,
 * never something this path fabricates. */
export async function openCommunityMediaVault(input: {
  /** Private state root the installation already owns, e.g. the wizard state
   * directory. The vault lives in a dedicated child created mode 0700. */
  stateRoot: string;
  lease: OperationLease;
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  installationId: string;
  send?: IpfsTransport;
  now?: () => number;
}): Promise<CommunityMediaStorage> {
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "community-media-vault");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  return createCommunityMediaStorage({
    directory,
    lease: input.lease,
    channel: input.channel,
    keyRef: input.keyRef,
    keyGeneration: input.keyGeneration,
    installationId: input.installationId,
    openRemovals: () => openRemovals(root),
    ambiguousFirstGeneration: () => ambiguousFirstGeneration(root),
    hasStoredFiles: (goneThrough, mediaOnly) => hasStoredFiles(root, goneThrough, mediaOnly),
    // The vault is excluded from copies. Do not wait for a post or a restart
    // to carry this decision into the next copy.
    noteAbandonment(through) {
      const file = pinJournals.map(path => join(root, path)).find(path => existsSync(path));
      if (!file) return;
      const db = new DatabaseSync(file);
      try {
        db.exec("PRAGMA busy_timeout=5000");
        db.exec(goneSchema);
        db.prepare("INSERT INTO pin_buckets_gone(through,noted_at) VALUES(?,?) ON CONFLICT DO NOTHING")
          .run(through, input.now ? input.now() * 1000 : Date.now());
      } finally { db.close(); }
    },
    ...(input.send ? { send: input.send } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
}
