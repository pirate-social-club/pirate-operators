/** When the last complete backup copy left this server. No new service: a complete copy
 * writes a private file under `state/control`, and both the site's host socket and Settings read it. */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BackupCopy } from "../../packages/community-media/room.ts";
import { privateDirectory, syncDirectory } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";

export const LAST_COMPLETE_COPY = "control/last-complete-copy.json";
/** Two days with a small margin so an every-second-day copy does not ring each time. */
export const COPY_OVERDUE_MS = 50 * 3_600_000;
/** A recorded time further ahead than this is not believed. */
export const COPY_FUTURE_MS = 3_600_000;
const RECORD_SCHEMA = "pirate.community-copy-record/1";
const MAX_RECORD_BYTES = 4096;
const SIGNER_ADDRESS = /^0x[0-9a-f]{40}$/;

interface CopyRecord {
  schema: typeof RECORD_SCHEMA;
  at: number;
  createdAt: string;
  /** Public signer addresses of live community coins included in this complete copy. */
  coinSigners?: string[];
}

const isRecord = (value: unknown): value is CopyRecord => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.schema !== RECORD_SCHEMA) return false;
  if (typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at <= 0) return false;
  if (typeof row.createdAt !== "string") return false;
  if (row.coinSigners !== undefined) {
    if (!Array.isArray(row.coinSigners) || !row.coinSigners.every(item => typeof item === "string" && SIGNER_ADDRESS.test(item)))
      return false;
  }
  try {
    return new Date(row.createdAt).toISOString() === row.createdAt;
  } catch {
    return false;
  }
};

/** Atomically notes that a complete copy left this server. */
export async function recordCompleteCopy(state: string, createdAt: string, now = Date.now(), coinSigners?: readonly string[]) {
  const parsed = Date.parse(createdAt);
  const at = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : now;
  const root = await realpath(state);
  const folder = join(root, "control");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await privateDirectory(folder);
  const target = join(root, LAST_COMPLETE_COPY);
  const temporary = join(folder, `.last-complete-copy.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const normalizedSigners = coinSigners?.length
    ? [...new Set(coinSigners.map(address => address.toLowerCase()).filter(address => SIGNER_ADDRESS.test(address)))].sort()
    : undefined;
  const payload: CopyRecord = {
    schema: RECORD_SCHEMA,
    at,
    createdAt: new Date(at).toISOString(),
    ...(normalizedSigners?.length ? { coinSigners: normalizedSigners } : {}),
  };
  const body = JSON.stringify(payload) + "\n";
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

/** When setup or the last upgrade finished: the newer of `plans/web2-original.json`
 * and `plans/web2-upgrade-completed.json`, falling back to the init receipt when neither
 * exists. Null if not set up yet, undefined if unreadable. */
async function setupTimeMs(root: string): Promise<number | null | undefined> {
  const times: number[] = [];
  for (const relative of ["plans/web2-original.json", "plans/web2-upgrade-completed.json"]) {
    try {
      const info = await lstat(join(root, relative));
      if (!info.isFile()) return undefined;
      times.push(info.mtimeMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
  }
  if (times.length) return Math.max(...times);
  try {
    const info = await lstat(join(root, "data/readiness/web2-initialize-receipt.json"));
    return info.isFile() ? info.mtimeMs : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** Whether this state folder came from a return. Without a verified copy marker
 * on a returned server, copy age is unknown and the missing-copy notice is never held back. */
async function isReturnedServer(root: string): Promise<boolean | undefined> {
  for (const relative of ["returned/placed.json", "plans/web2-return.json"]) {
    try {
      const info = await lstat(join(root, relative));
      if (info.isFile()) return true;
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
  }
  return false;
}

/** Public signer addresses of any live coin on disk. Empty when no coin folder
 * or no live coin exists; undefined if the coin state cannot be read. */
export async function liveCoinSignersOnDisk(root: string): Promise<string[] | undefined> {
  const coinRoot = join(root, "wizard/community-coin");
  try {
    const info = await lstat(coinRoot);
    if (!info.isDirectory()) return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  const signers: string[] = [];
  for (const net of ["test", "main"] as const) {
    const dbPath = join(coinRoot, net, "coin.sqlite");
    try {
      const info = await lstat(dbPath);
      if (!info.isFile()) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return undefined;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });
      const hasAttempts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attempts'").get() !== undefined;
      if (!hasAttempts) continue;
      const live = db.prepare("SELECT 1 FROM attempts WHERE json_extract(data, '$.state') = 'live' LIMIT 1").get() !== undefined;
      if (!live) continue;
      const row = db.prepare("SELECT signer_address FROM meta WHERE one = 1").get() as { signer_address?: unknown } | undefined;
      if (typeof row?.signer_address !== "string" || !SIGNER_ADDRESS.test(row.signer_address.toLowerCase())) return undefined;
      signers.push(row.signer_address.toLowerCase());
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }
  return signers.sort();
}

/** Never throws: Settings and the host socket still answer when the record cannot be read. */
export async function readBackupCopy(state: string, now = Date.now()): Promise<BackupCopy> {
  let root: string;
  try {
    root = await realpath(state);
  } catch {
    return { overdue: true, unreadable: true };
  }
  const liveSigners = await liveCoinSignersOnDisk(root);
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
      if (!isRecord(raw) || raw.at > now + COPY_FUTURE_MS || liveSigners === undefined) return { overdue: true, unreadable: true };
      const coinMissing = liveSigners.some(address => !raw.coinSigners?.includes(address));
      return {
        at: raw.at,
        overdue: now - raw.at >= COPY_OVERDUE_MS || coinMissing,
        ...(coinMissing ? { coinMissing: true as const } : {}),
      };
    } catch {
      return { overdue: true, unreadable: true };
    }
  }
  if (liveSigners === undefined) return { overdue: true, unreadable: true };
  // Once a coin goes live, demand a complete backup copy right away so its key cannot be lost.
  if (liveSigners.length > 0) return { overdue: true, coinMissing: true };
  // On a returned server with no verified copy marker (for example from an older sender),
  // copy age is unknown: do not hold back the ordinary missing-copy notice for 50 hours.
  const returned = await isReturnedServer(root);
  if (returned === undefined) return { overdue: true, unreadable: true };
  if (returned) return { overdue: true };
  const installedAt = await setupTimeMs(root);
  if (installedAt === undefined) return { overdue: true, unreadable: true };
  if (installedAt === null) return { overdue: false };
  return { overdue: now - installedAt >= COPY_OVERDUE_MS };
}

/** Whether the last complete copy is older than two days, none left two days after setup,
 * lacks a live coin, or the record cannot be read. */
export async function backupCopyOverdue(state: string, now = Date.now()) {
  return (await readBackupCopy(state, now)).overdue;
}

/** Host socket summary: distinguishes a live coin missing from the latest copy from an aged backup. */
export async function backupCopyHostStatus(state: string, now = Date.now()): Promise<{ overdue: boolean; coinMissing: boolean }> {
  const status = await readBackupCopy(state, now);
  return { overdue: status.overdue, coinMissing: status.coinMissing === true };
}

/** Whether a complete backup copy already includes the live coin with `signerAddress`. */
export async function isLiveCoinSignerCopied(state: string, signerAddress: string, now = Date.now()): Promise<boolean> {
  const normalized = signerAddress.toLowerCase();
  if (!SIGNER_ADDRESS.test(normalized)) return false;
  try {
    const root = await realpath(state);
    const raw = await readPrivateJSON<unknown>(join(root, LAST_COMPLETE_COPY), MAX_RECORD_BYTES);
    if (!isRecord(raw) || raw.at > now + COPY_FUTURE_MS) return false;
    return raw.coinSigners?.includes(normalized) === true;
  } catch {
    return false;
  }
}
