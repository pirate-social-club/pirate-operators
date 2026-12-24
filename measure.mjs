// Probe only: time per gigabyte of the inventory, and very many files in one folder.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { collectObjectStorageInventory } from "./deploy/linux/web2-append-only-backup.ts";
const time = async (label, root) => {
  const at = performance.now();
  try {
    const rows = await collectObjectStorageInventory(root);
    console.log(label, rows.length, "files", ((performance.now() - at) / 1000).toFixed(2), "s");
  } catch (error) { console.log(label, "FAILED", String(error)); }
};
const media = join(mkdtempSync(join(process.cwd(), "measure-")), "o");
mkdirSync(join(media, "blobs"), { recursive: true });
for (let i = 0; i < 512; i++) writeFileSync(join(media, "blobs", "m" + i), randomBytes(4 * 1024 ** 2));
execFileSync("sudo", ["sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches"]);
await time("2 GiB, not in memory:", media);
await time("2 GiB, in memory:", media);
for (const count of [60_000, 110_000, 130_000, 200_000]) {
  const many = join(mkdtempSync(join(process.cwd(), "measure-")), "o");
  mkdirSync(join(many, "blobs"), { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(many, "blobs", "s" + i), "x");
  await time("small files:", many);
}
