/** Offline staging only. An existing pinned binary is the only accepted input.
 * Never download, chmod an existing file, run a program or initialize a node. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { link, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";

export const BEE_BINARY_SHA256 = "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd";
export const BEE_PAYLOAD = "bee-2.8.5-linux-amd64";
const limit = 96 * 1024 * 1024;

async function* blocks(file: Awaited<ReturnType<typeof privateFile>>) {
  const buffer = Buffer.alloc(1024 * 1024);
  let size = 0;
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, null);
    if (!bytesRead) return;
    size += bytesRead;
    assert(size <= limit, "web2_bee_payload_size");
    yield buffer.subarray(0, bytesRead);
  }
}

export async function checkBeePayload(path: string) {
  const file = await privateFile(path, limit);
  try {
    const before = await file.stat({ bigint: true });
    const digest = createHash("sha256");
    for await (const chunk of blocks(file)) digest.update(chunk);
    assert(digest.digest("hex") === BEE_BINARY_SHA256, "web2_bee_payload_digest");
    const after = await file.stat({ bigint: true });
    assert(before.ctimeNs === after.ctimeNs && before.size === after.size &&
      after.nlink === 1n, "web2_bee_payload_changed");
    assert((after.mode & 0o7777n) === 0o400n, "web2_bee_payload_mode");
    return Number(after.size);
  } finally { await file.close(); }
}

export async function stageBeePayload(source: string, directory: string) {
  await privateDirectory(directory);
  const destination = join(directory, BEE_PAYLOAD);
  const input = await privateFile(source, limit);
  try {
    const temp = await mkdtemp(join(directory, ".bee-stage-"));
    try {
      const path = join(temp, BEE_PAYLOAD);
      const out = await open(path, constants.O_CREAT | constants.O_EXCL |
        constants.O_NOFOLLOW | constants.O_WRONLY, 0o400);
      try {
        for await (const chunk of blocks(input)) await out.writeFile(chunk);
        await out.sync();
      } finally { await out.close(); }
      await checkBeePayload(path);
      try { await link(path, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally { await rm(temp, { recursive: true, force: true }); }
  } finally { await input.close(); }
  await syncDirectory(directory);
  await checkBeePayload(destination);
  return { file: BEE_PAYLOAD, sha256: BEE_BINARY_SHA256, executable: false } as const;
}
