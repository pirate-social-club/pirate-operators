import assert from "node:assert/strict";
import {mkdtemp,chmod} from "node:fs/promises";
import {join} from "node:path";
import {privateDirectory,syncDirectory} from "./backend-state.ts";

export function requireBootParentPath(parent:string) {
  assert(parent.startsWith("/run/") && !parent.split("/").includes(".."),"private_run_parent_required");
}
export async function requireBootParent(parent:string) {
  requireBootParentPath(parent);
  await privateDirectory(parent);
}
/** Scratch is private and fresh on EVERY boot. Persistent roots, installation
 * IDs, leases, pending operations and journals are never created/replaced here. */
export async function createBootDirectory(parent:string) {
  await requireBootParent(parent);
  const path=await mkdtemp(join(parent,"boot-"));await chmod(path,0o700);
  await privateDirectory(path);await syncDirectory(parent);return path;
}
