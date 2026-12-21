/** Offline check of the records which release a paid order whose storage can no
 * longer cover a replay. The record format is owned by the application server
 * (`releaseKey` in services/community-live.ts), which writes each one once,
 * after a conclusive chain and issuer reading. Nothing here reads the chain or
 * writes a record. Any doubt leaves the paid order outstanding. */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { hashJson } from "../../packages/community/common.ts";
import { listSqliteFiles, withPrivateSqliteSnapshot } from "./web2-host-inspect.ts";

export interface PaidOrder { communityId: string; setupId: string; order: string; tx: string }

const SCHEMA = "pirate.live-paid-release/1";
const KEYS = ["batch", "communityId", "minimumSeconds", "observedAtMs", "order", "remainingSeconds", "schema", "setupId", "tx"];
const MAX_RECORD_BYTES = 4096;

function conclusive(value: unknown, paid: PaidOrder, now: number) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const { minimumSeconds: minimum, remainingSeconds: remaining, observedAtMs: observed } = r;
  return Object.keys(r).sort().join(",") === KEYS.join(",") && r.schema === SCHEMA &&
    r.communityId === paid.communityId && r.setupId === paid.setupId && r.order === paid.order && r.tx === paid.tx &&
    typeof r.batch === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(r.batch) &&
    typeof minimum === "number" && Number.isSafeInteger(minimum) &&
    typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining < minimum &&
    typeof observed === "number" && Number.isSafeInteger(observed) && observed > 0 && observed <= now;
}

async function released(objectsRoot: string, scope: string, files: string[], paid: PaidOrder, now: number) {
  const key = `live/${paid.communityId}/paid-release/${hashJson(paid.order).slice(2)}.json`;
  const rows: Record<string, unknown>[] = [];
  for (const file of files) rows.push(...await withPrivateSqliteSnapshot(file, "paid_release", "objects", db =>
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
  objectsRoot: string, scope: string, orders: readonly PaidOrder[], now: number,
): Promise<boolean> {
  if (!orders.length) return true;
  try {
    const files = await listSqliteFiles(objectsRoot, "paid_release", "objects");
    for (const paid of orders) if (!await released(objectsRoot, scope, files, paid, now)) return false;
    return true;
  } catch {
    return false;
  }
}
