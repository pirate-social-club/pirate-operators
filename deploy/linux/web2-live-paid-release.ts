/** Offline check of the records which release a paid order whose storage can no
 * longer cover a replay. The record format is owned by the application server
 * (`releaseKey` in services/community-live.ts), which writes each one once,
 * after a conclusive chain and issuer reading. Nothing here reads the chain or
 * writes a record. Any doubt leaves the paid order outstanding. */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../../packages/community/common.ts";
import { listSqliteFiles, Web2HostInspectError, withPrivateSqliteSnapshot } from "./web2-host-inspect.ts";

export interface PaidOrder { communityId: string; setupId: string; order: string; tx: string }

const SCHEMA = "pirate.live-paid-release/1";
const KEYS = ["batch", "communityId", "minimumSeconds", "observedAtMs", "order", "remainingSeconds", "schema", "setupId", "tx"];
const MAX_RECORD_BYTES = 4096;
// A 72 hour replay and a 24 hour margin. The record cannot choose its own bar.
const MINIMUM_SECONDS = 345_600;
const SNAPSHOT_ATTEMPTS = 5;

/** A busy writer can change the source during a copy. Try again briefly. The copy
 * goes to `folder`, the maintenance folder, because /tmp is often in memory. */
export async function paidLiveSnapshot<T>(
  path: string, field: string, folder: string, read: (db: DatabaseSync) => T,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withPrivateSqliteSnapshot(path, "paid_live", field, read, undefined, folder);
    } catch (error) {
      if (attempt === SNAPSHOT_ATTEMPTS || !(error instanceof Web2HostInspectError) ||
          error.code !== "unstable_sqlite_snapshot") throw error;
      await delay(200);
    }
  }
}

/** Why a state could not be read, if that is known. The database error itself can
 * quote stored values, so it is never repeated. */
export function unreadableReason(error: unknown): "full" | "busy" | undefined {
  const { code } = (error ?? {}) as { code?: unknown };
  if (code === "sqlite_snapshot_too_large" || code === "ENOSPC" || code === "EDQUOT") return "full";
  return code === "unstable_sqlite_snapshot" ? "busy" : undefined;
}

function conclusive(value: unknown, paid: PaidOrder, now: number) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const { remainingSeconds: remaining, observedAtMs: observed } = r;
  return Object.keys(r).sort().join(",") === KEYS.join(",") && r.schema === SCHEMA &&
    r.communityId === paid.communityId && r.setupId === paid.setupId && r.order === paid.order && r.tx === paid.tx &&
    typeof r.batch === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(r.batch) &&
    r.minimumSeconds === MINIMUM_SECONDS &&
    typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining < MINIMUM_SECONDS &&
    typeof observed === "number" && Number.isSafeInteger(observed) && observed > 0 && observed <= now;
}

async function released(objectsRoot: string, scope: string, files: string[], paid: PaidOrder, now: number, folder: string) {
  const key = `live/${paid.communityId}/paid-release/${hashJson(paid.order).slice(2)}.json`;
  const rows: Record<string, unknown>[] = [];
  for (const file of files) rows.push(...await paidLiveSnapshot(file, "objects", folder, db =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_mf_objects'").get()
      ? db.prepare("SELECT blob_id, size, etag FROM _mf_objects WHERE key=?").all(key).map(row => ({ ...row })) : []));
  const [row] = rows;
  if (rows.length !== 1 || typeof row!.blob_id !== "string" || !/^[0-9a-f]{1,128}$/.test(row!.blob_id) ||
      typeof row!.size !== "number" || row!.size > MAX_RECORD_BYTES) return false;
  // The installed media bucket only; another bucket's blobs live elsewhere.
  const path = join(objectsRoot, "objects-" + scope, "blobs", row!.blob_id);
  const info = await lstat(path);
  if (!info.isFile() || info.size !== row!.size) return false;
  const bytes = await readFile(path);
  if (bytes.length !== row!.size || createHash("md5").update(bytes).digest("hex") !== row!.etag) return false;
  return conclusive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), paid, now);
}

/** True only when every paid order has its own intact, conclusive record. */
export async function allPaidOrdersReleased(
  objectsRoot: string, scope: string, orders: readonly PaidOrder[], now: number, folder: string,
): Promise<boolean> {
  if (!orders.length) return true;
  try {
    const files = await listSqliteFiles(objectsRoot, "paid_live", "objects");
    for (const paid of orders) if (!await released(objectsRoot, scope, files, paid, now, folder)) return false;
    return true;
  } catch {
    return false;
  }
}

/** The paid orders of a returned community that the lost server had closed itself. */
export async function closedPaidOrders(
  database: string, objectsRoot: string, scope: string, now: number, folder: string,
): Promise<string[]> {
  const db = new DatabaseSync(database, { readOnly: true });
  let orders: PaidOrder[];
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='live_paid_orders'").get()) return [];
    orders = db.prepare(`SELECT community_id AS communityId, setup_id AS setupId, nonce AS "order", tx
      FROM live_paid_orders WHERE tx IS NOT NULL`).all().map(row => ({ ...row }) as unknown as PaidOrder);
  } finally { db.close(); }
  const closed: string[] = [];
  for (const paid of orders) if (await allPaidOrdersReleased(objectsRoot, scope, [paid], now, folder)) closed.push(paid.order);
  return closed;
}
