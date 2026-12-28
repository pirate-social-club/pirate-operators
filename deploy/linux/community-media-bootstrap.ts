import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createCommunityMediaStorage,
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
    const kept = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='kept_storage'").get()
      ? `UNION SELECT uri FROM kept_storage k WHERE role<>'purchase' OR NOT EXISTS
        (SELECT 1 FROM kept_storage a WHERE a.operation_id=k.operation_id AND a.role<>'purchase')` : "";
    // A return makes these records before this server buys its first file. Only that
    // may lack funded_pins: an open removal or a rest of a purchase journal still fails.
    const unbought = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='funded_pins'").get() &&
      db.prepare(`SELECT 1 FROM pin_returned_files WHERE operation_id='!'
        AND NOT EXISTS(SELECT 1 FROM video_pin_removals WHERE completed IS NOT 1)
        AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('pin_credentials','pin_installation'))`).get();
    const none = unbought ? "WITH funded_pins(operation_id,intent_json,state) AS (SELECT NULL,NULL,NULL WHERE 0)" : "";
    return db.prepare(`${none} SELECT DISTINCT json_extract(f.intent_json,'$.uri') AS uri FROM video_pin_removals r
      JOIN funded_pins f ON f.operation_id=r.operation_id WHERE r.completed=0 AND f.state<>'prepared'
      ${kept} LIMIT 100`).all()
      .map(row => String(row.uri));
  } finally { db.close(); }
}

function dbGoneThrough(root: string): number {
  const file = join(root, "community-pin-journal", "pin-journal.sqlite");
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_buckets_gone'").get()) return 0;
    return Number(db.prepare("SELECT COALESCE(max(through), 0) AS gone FROM pin_buckets_gone").get()!.gone ?? 0);
  } finally { db.close(); }
}

/** Whether this server has stored (or may have stored) any community media or
 * configuration file in its current bucket. Definite 4xx refusals never stored
 * anything, and files from a bucket that was given up do not count. */
function hasStoredFiles(root: string, vaultGoneThrough = 0): boolean {
  const gone = Math.max(vaultGoneThrough, dbGoneThrough(root));
  for (const [rel, table] of [
    ["community-pin-journal/pin-journal.sqlite", "funded_pins"],
    ["web2-configuration-pins/configuration-pins.sqlite", "setup_pins"],
  ] as const) {
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
      const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      const receipt = cols.has("provider_receipt_json") ? "provider_receipt_json" : "NULL";
      const result = cols.has("result_json") ? "result_json" : "NULL";
      let rows: Array<{ provider_receipt_json: string | null; result_json: string | null }>;
      if (gone > 0 && table === "funded_pins") {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_credentials'").get()) continue;
        rows = db
          .prepare(
            `SELECT f.${receipt} AS provider_receipt_json, f.${result} AS result_json
             FROM funded_pins f
             LEFT JOIN pin_credentials c ON c.operation_id = f.operation_id
             WHERE f.state<>'prepared' AND COALESCE(c.generation, 0) > ?`,
          )
          .all(gone) as Array<{ provider_receipt_json: string | null; result_json: string | null }>;
      } else if (gone > 0 && table === "setup_pins") {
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
    hasStoredFiles: (goneThrough) => hasStoredFiles(root, goneThrough),
    ...(input.send ? { send: input.send } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
}
