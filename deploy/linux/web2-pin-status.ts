import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { privateDirectory } from "./backend-state.ts";
import type { TrustAnchor } from "./installed-records.ts";
import { readInstalledWeb2Runtime } from "./web2-installed-runtime.ts";
import { pinRefusalStatus } from "../../packages/release/pin-operations.ts";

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
  const removals =
    tables.length === 0
      ? { pending: 0, completed: 0, invalid: 0 }
      : db
          .prepare(
            `
        SELECT count(*) FILTER (WHERE completed=0) pending,
               count(*) FILTER (WHERE completed=1) completed,
               count(*) FILTER (WHERE completed NOT IN (0,1)) invalid
        FROM video_pin_removals`,
          )
          .get()!;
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
        OR (state='confirmed') != (result_json IS NOT NULL)) invalid
    FROM pins`,
    )
    .get()!;
  const badPreparedReceipts = (
    db
      .prepare(
        "SELECT provider_receipt_json FROM funded_pins WHERE state='prepared' AND provider_receipt_json IS NOT NULL",
      )
      .all() as Array<{ provider_receipt_json: string }>
  ).filter((row) => pinRefusalStatus(row.provider_receipt_json) === null).length;
  const holds = db
    .prepare(
      `
    SELECT count(*) FILTER (WHERE status='reserved') n,
           count(*) FILTER (WHERE (status='reserved') != (actual IS NULL)) invalid
    FROM spending_reservations`,
    )
    .get()!;
  assert(
    pins.invalid === 0 &&
      badPreparedReceipts === 0 &&
      removals.invalid === 0 &&
      holds.invalid === 0,
  );
  return {
    available: true,
    providerPresenceChecked: false,
    prepared: Number(pins.prepared),
    running: Number(pins.running),
    uncertain: Number(pins.uncertain),
    confirmed: Number(pins.confirmed),
    pendingRemovals: Number(removals.pending),
    completedRemovals: Number(removals.completed),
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
