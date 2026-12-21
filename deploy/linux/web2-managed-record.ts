/** No-replacement file publication shared by stopped and attended delivery. */
import { link, lstat, open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import { canonical, insist } from "../../packages/community/common.ts";

export async function readBytes(path: string, max: number) {
  const fd = await privateFile(path, max);
  try { return await fd.readFile(); } finally { await fd.close(); }
}

async function checkBytes(path: string, bytes: Buffer) {
  const current = await readBytes(path, bytes.length);
  try { insist(bytes.equals(current), "install_destination_conflict", 409); }
  finally { current.fill(0); }
}

export async function preflightDestination(path: string, bytes: Buffer) {
  await privateDirectory(dirname(path));
  // Only a missing directory entry is vacant. Never follow a dangling alias
  // or treat an existing JSON value as equivalent to the retained bytes.
  let entry;
  try { entry = await lstat(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  insist(entry.size === bytes.length, "install_destination_conflict", 409);
  await checkBytes(path, bytes);
}

// Publish only complete files. A conflict never replaces a retained original.
export async function retain(path: string, bytes: Buffer) {
  const dir = dirname(path);
  await privateDirectory(dir);
  const tmp = join(dir, "." + randomUUID());
  const fd = await open(tmp, "wx", 0o600);
  try {
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    try { await link(tmp, path); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  } finally { await unlink(tmp); }
  await syncDirectory(dir);
  await checkBytes(path, bytes);
}

export const recordBytes = (value: unknown) => Buffer.from(canonical(value) + "\n");

export async function remember(path: string, value: unknown) {
  await retain(path, recordBytes(value));
}
