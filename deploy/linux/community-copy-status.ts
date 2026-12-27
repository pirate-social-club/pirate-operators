/** When the pulling computer last confirmed a complete backup. The service account
 * writes a private file under `state/control`, and both the site's host socket and Settings read it. */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BackupCopy } from "../../packages/community-media/room.ts";
import { createJSON, privateDirectory, rawDigest, syncDirectory } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";

export const LAST_COMPLETE_COPY = "control/last-complete-copy.json";
/** Two days with a small margin so an every-second-day copy does not ring each time. */
export const COPY_OVERDUE_MS = 50 * 3_600_000;
/** A recorded time further ahead than this is not believed. */
export const COPY_FUTURE_MS = 3_600_000;
const RECORD_SCHEMA = "pirate.community-copy-record/1";
const MAX_RECORD_BYTES = 4096;

interface CopyRecord {
  schema: typeof RECORD_SCHEMA;
  at: number;
  createdAt: string;
}

const isRecord = (value: unknown): value is CopyRecord => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.schema !== RECORD_SCHEMA) return false;
  if (typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at <= 0) return false;
  if (typeof row.createdAt !== "string") return false;
  try {
    return new Date(row.createdAt).toISOString() === row.createdAt;
  } catch {
    return false;
  }
};

const PENDING = "pending-copy";

/** Both commands run under the setup lock. Only one offer needs space, even
 * when an old tool never replies. The digest covers the header and all frames. */
export async function offerCopyReceipt(state: string, site: string, copy: { createdAt: string; sha256: string }) {
  const folder = join(await realpath(state), "control");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await privateDirectory(folder);
  await rm(join(folder, PENDING + ".json"), { force: true });
  await createJSON(folder, PENDING, { site, createdAt: copy.createdAt, sha256: copy.sha256 });
}

export async function confirmCopyReceipt(state: string, site: string, sha256: string) {
  const folder = join(await realpath(state), "control");
  await privateDirectory(folder);
  const path = join(folder, PENDING + ".json");
  const pending = await readPrivateJSON<{ site: string; createdAt: string; sha256: string }>(path, MAX_RECORD_BYTES);
  if (!rawDigest(sha256) || pending.site !== site || pending.sha256 !== sha256 ||
      typeof pending.createdAt !== "string" || !(Date.parse(pending.createdAt) > 0) ||
      new Date(pending.createdAt).toISOString() !== pending.createdAt)
    throw new Error("copy_receipt_mismatch");
  await rm(path);
  await recordCompleteCopy(state, pending.createdAt);
  return { status: "confirmed", sha256 };
}

/** Atomically records the start time of the confirmed copy. */
export async function recordCompleteCopy(state: string, createdAt: string, now = Date.now()) {
  const parsed = Date.parse(createdAt);
  const at = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : now;
  const root = await realpath(state);
  const folder = join(root, "control");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await privateDirectory(folder);
  const target = join(root, LAST_COMPLETE_COPY);
  const temporary = join(folder, `.last-complete-copy.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const body = JSON.stringify({ schema: RECORD_SCHEMA, at, createdAt: new Date(at).toISOString() }) + "\n";
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(body, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    await syncDirectory(folder);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** When installation finished (`plans/web2-original.json`), falling back to the
 * init receipt only if it is absent. Updates rewrite `plans/web2-upgrade-completed.json`
 * and never reset the 50-hour window. Null if not set up yet, undefined if unreadable. */
async function setupTimeMs(root: string): Promise<number | null | undefined> {
  for (const relative of ["plans/web2-original.json", "data/readiness/web2-initialize-receipt.json"]) {
    try {
      const info = await lstat(join(root, relative));
      return info.isFile() ? info.mtimeMs : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
  }
  return null;
}

/** Never throws: Settings and the host socket still answer when the record cannot be read. */
export async function readBackupCopy(state: string, now = Date.now()): Promise<BackupCopy> {
  let root: string;
  try {
    root = await realpath(state);
  } catch {
    return { overdue: true, unreadable: true };
  }
  const target = join(root, LAST_COMPLETE_COPY);
  let exists = false;
  try {
    await lstat(target);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { overdue: true, unreadable: true };
  }
  if (exists) {
    try {
      const raw = await readPrivateJSON<unknown>(target, MAX_RECORD_BYTES);
      if (!isRecord(raw) || raw.at > now + COPY_FUTURE_MS) return { overdue: true, unreadable: true };
      return { at: raw.at, overdue: now - raw.at >= COPY_OVERDUE_MS };
    } catch {
      return { overdue: true, unreadable: true };
    }
  }
  const installedAt = await setupTimeMs(root);
  if (installedAt === undefined) return { overdue: true, unreadable: true };
  if (installedAt === null) return { overdue: false };
  return { overdue: now - installedAt >= COPY_OVERDUE_MS };
}

/** Whether the last complete copy is older than two days, none confirmed two days after setup,
 * or the record cannot be read. */
export async function backupCopyOverdue(state: string, now = Date.now()) {
  return (await readBackupCopy(state, now)).overdue;
}
