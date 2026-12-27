import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { unverifiedBucket, videoHold } from "./community-video-pins.ts";
import { privateDirectory } from "./backend-state.ts";
import type { TrustAnchor } from "./installed-records.ts";
import { readInstalledWeb2Runtime } from "./web2-installed-runtime.ts";

type Reason =
  | "service_configuration_absent"
  | "journal_absent"
  | "journal_not_quiescent"
  | "journal_unavailable";

export type PinJournalStatus = { providerPresenceChecked: false } & (
  | { available: false; reason: Reason }
  | {
      available: true;
      prepared: number;
      running: number;
      uncertain: number;
      confirmed: number;
      protectedRemovals?: number;
      unverifiedBucketRemovals?: number;
      pendingRemovals: number;
      completedRemovals: number;
      reservedHolds: number;
    }
);

function unavailable(reason: Reason): PinJournalStatus {
  return { available: false, providerPresenceChecked: false, reason };
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function hasSidecars(file: string) {
  return (
    (await exists(file + "-wal")) ||
    (await exists(file + "-shm")) ||
    (await exists(file + "-journal"))
  );
}

/** Count each tombstone once. A published hold overrides even a copied
 * completion. Other doubt entries also cover ordinary unfinished uploads. */
export function removalCounts(db: DatabaseSync, hasRemovals: boolean) {
  if (!hasRemovals) return { pendingRemovals: 0, completedRemovals: 0 };
  const doubt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_returned_doubt'").get();
  const marked = doubt ? "EXISTS (SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id=? || r.operation_id)" : "0";
  const row = db.prepare(`
    WITH withdrawals AS (SELECT completed, ${marked} AS held, ${marked} AS unverified FROM video_pin_removals r)
    SELECT count(*) FILTER (WHERE held) protected,
           count(*) FILTER (WHERE NOT held AND completed=0) pending,
           count(*) FILTER (WHERE NOT held AND completed=0 AND unverified) missingBucket,
           count(*) FILTER (WHERE NOT held AND completed=1) completed,
           count(*) FILTER (WHERE completed NOT IN (0,1)) invalid
    FROM withdrawals`).get(...(doubt ? [videoHold.purchase, unverifiedBucket] : []))!;
  assert(row.invalid === 0);
  return {
    pendingRemovals: Number(row.pending), completedRemovals: Number(row.completed),
    ...(row.missingBucket ? { unverifiedBucketRemovals: Number(row.missingBucket) } : {}),
    ...(row.protected ? { protectedRemovals: Number(row.protected) } : {}),
  };
}

function counts(db: DatabaseSync, installationId: string): PinJournalStatus {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
  assert.equal(
    db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check,
    "ok",
  );
  assert.equal(
    db.prepare("SELECT installation_id FROM pin_installation WHERE id=1").get()
      ?.installation_id,
    installationId,
  );

  // Older Song-only journals predate both video removal tables. A partial
  // schema cannot distinguish a completed removal from an active purchase.
  const tables = db
    .prepare(
      `
    SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('video_pin_removals','video_pin_removal_attempts')`,
    )
    .all();
  assert(tables.length === 0 || tables.length === 2);
  const removals = removalCounts(db, tables.length !== 0);
  // Completed removals leave the original purchase row intact. Validate
  // every row, but exclude completed removals from the four active counts.
  const removed =
    tables.length === 0
      ? "0"
      : "EXISTS (SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id AND r.completed=1)";
  const pins = db
    .prepare(
      `
    WITH pins AS (SELECT f.*, ${removed} AS removed FROM funded_pins f)
    SELECT
      count(*) FILTER (WHERE NOT removed AND state='prepared') prepared,
      count(*) FILTER (WHERE NOT removed AND state='running') running,
      count(*) FILTER (WHERE NOT removed AND state='uncertain') uncertain,
      count(*) FILTER (WHERE NOT removed AND state='confirmed') confirmed,
      count(*) FILTER (WHERE state NOT IN ('prepared','running','uncertain','confirmed')
        OR (state='confirmed') != (result_json IS NOT NULL)
        OR (state='prepared' AND provider_receipt_json IS NOT NULL)) invalid
    FROM pins`,
    )
    .get()!;
  const holds = db
    .prepare(
      `
    SELECT count(*) FILTER (WHERE status='reserved') n,
           count(*) FILTER (WHERE (status='reserved') != (actual IS NULL)) invalid
    FROM spending_reservations`,
    )
    .get()!;
  assert(pins.invalid === 0 && holds.invalid === 0);
  return {
    available: true,
    providerPresenceChecked: false,
    prepared: Number(pins.prepared),
    running: Number(pins.running),
    uncertain: Number(pins.uncertain),
    confirmed: Number(pins.confirmed),
    ...removals,
    reservedHolds: Number(holds.n),
  };
}

/** For a stopped installation only. Never open a live journal through the executor. */
export async function inspectPinJournal(
  serviceConfigurationFile: string | undefined,
  installationId: string,
  trust: TrustAnchor,
): Promise<PinJournalStatus> {
  if (!serviceConfigurationFile)
    return unavailable("service_configuration_absent");
  try {
    const runtime = await readInstalledWeb2Runtime(
      serviceConfigurationFile,
      installationId,
      trust,
    );
    await privateDirectory(runtime.wizardDirectory);
    const dir = join(runtime.wizardDirectory, "community-pin-journal");
    if (!(await exists(dir))) return unavailable("journal_absent");
    await privateDirectory(dir);
    const file = join(dir, "pin-journal.sqlite");
    const before = await lstat(file, { bigint: true });
    assert(
      before.isFile() &&
        before.nlink === 1n &&
        before.uid === BigInt(process.getuid!()),
    );
    // A read-only SQLite connection can create WAL sidecars. Immutable mode
    // avoids that, but ignores outstanding WAL frames. Refuse those snapshots.
    if (await hasSidecars(file)) return unavailable("journal_not_quiescent");
    const db = new DatabaseSync(
      pathToFileURL(file).href + "?mode=ro&immutable=1",
      { readOnly: true },
    );
    let result: PinJournalStatus;
    try {
      result = counts(db, installationId);
    } finally {
      db.close();
    }
    const after = await lstat(file, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs ||
      (await hasSidecars(file))
    )
      return unavailable("journal_not_quiescent");
    return result;
  } catch {
    // Paths and provider data must stay local even if records are malformed.
    return unavailable("journal_unavailable");
  }
}
