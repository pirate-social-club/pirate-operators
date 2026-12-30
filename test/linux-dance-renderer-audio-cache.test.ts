import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "../packages/community-media/validation.ts";
import { createHostVerifiedAudioCache } from "../deploy/linux/community-dance-renderer-ffmpeg.ts";

async function tempDir(t: TestContext): Promise<string> {
  const base = await realpath(process.env.TMPDIR ?? tmpdir());
  const dir = await mkdtemp(join(base, "dance-audio-cache-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function sample(tag: number, size: number) {
  const bytes = new Uint8Array(size).fill(tag);
  return { bytes, key: await sha256(bytes) };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("timed out waiting for disk cache state");
}

test("disk audio cache evicts oldest unused entries by byte and count limits", async (t) => {
  const dir = await tempDir(t);
  const a = await sample(1, 1000);
  const b = await sample(2, 1000);
  const c = await sample(3, 1000);

  const cache = createHostVerifiedAudioCache({
    directory: dir,
    maxMemoryEntries: 0,
    maxMemoryBytes: 0,
    maxDiskEntries: 10,
    maxDiskBytes: 2200,
  });

  await cache.write(a.key, a.bytes);
  await cache.write(b.key, b.bytes);
  // Touch `a` via read so `b` becomes the oldest unused entry.
  assert.deepEqual(await cache.read(a.key), a.bytes);
  await cache.write(c.key, c.bytes);

  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, [`${a.key}.audio`, `${c.key}.audio`].sort());
  assert.equal(await cache.read(b.key), null);
});

test("disk audio cache never evicts an entry in use and reapplies bound on last release", async (t) => {
  const dir = await tempDir(t);
  const a = await sample(10, 1000);
  const b = await sample(11, 1000);

  const cache = createHostVerifiedAudioCache({
    directory: dir,
    maxMemoryEntries: 0,
    maxMemoryBytes: 0,
    maxDiskEntries: 1,
    maxDiskBytes: 10_000,
  });

  await cache.write(a.key, a.bytes);
  const unpinA1 = cache.pin!(a.key);
  const unpinA2 = cache.pin!(a.key);
  const unpinB = cache.pin!(b.key);
  try {
    // Writing `b` exceeds maxDiskEntries=1, but both `a` and `b` are held so both stay on disk.
    await cache.write(b.key, b.bytes);
    assert.deepEqual((await readdir(dir)).sort(), [`${a.key}.audio`, `${b.key}.audio`].sort());
    // Releasing one of two holders keeps `a` protected.
    unpinA1();
    await delay(30);
    assert.deepEqual((await readdir(dir)).sort(), [`${a.key}.audio`, `${b.key}.audio`].sort());
    // After the last release of `a`, the bound is reapplied automatically without another write.
    unpinA2();
    await waitFor(async () => (await readdir(dir)).length === 1);
    assert.deepEqual(await readdir(dir), [`${b.key}.audio`]);
  } finally {
    unpinA1();
    unpinA2();
    unpinB();
  }
});

test("disk audio cache counts and prunes pre-existing files at startup in the background", async (t) => {
  const dir = await tempDir(t);
  const oldest = await sample(21, 1000);
  const middle = await sample(22, 1000);
  const newest = await sample(23, 1000);

  const oldestPath = join(dir, `${oldest.key}.audio`);
  const middlePath = join(dir, `${middle.key}.audio`);
  const newestPath = join(dir, `${newest.key}.audio`);
  const staleTmp = join(dir, ".tmp-deadbeef-0123456789abcdef");

  await writeFile(oldestPath, oldest.bytes, { mode: 0o600 });
  await writeFile(middlePath, middle.bytes, { mode: 0o600 });
  await writeFile(newestPath, newest.bytes, { mode: 0o600 });
  await writeFile(staleTmp, new Uint8Array(500), { mode: 0o600 });
  await utimes(oldestPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  await utimes(middlePath, new Date(1_700_000_010_000), new Date(1_700_000_010_000));
  await utimes(newestPath, new Date(1_700_000_020_000), new Date(1_700_000_020_000));

  // No read/write call is issued: startup background scan must prune on its own.
  createHostVerifiedAudioCache({
    directory: dir,
    maxMemoryEntries: 0,
    maxMemoryBytes: 0,
    maxDiskEntries: 10,
    maxDiskBytes: 2200,
  });

  await waitFor(async () => {
    const names = await readdir(dir);
    return names.length === 2 && !names.some((n) => n.startsWith(".tmp-"));
  });
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, [`${middle.key}.audio`, `${newest.key}.audio`].sort());

  let total = 0;
  for (const name of files) total += (await stat(join(dir, name))).size;
  assert(total <= 2200, `expected <= 2200 bytes on disk, got ${total}`);
});

test("failed write removes its temporary file", async (t) => {
  const dir = await tempDir(t);
  const a = await sample(31, 1000);
  // Plant a non-empty directory at the target path so rename() fails with EISDIR/ENOTEMPTY.
  const blocker = join(dir, `${a.key}.audio`);
  await mkdir(blocker, { mode: 0o700 });
  await writeFile(join(blocker, "keep"), "x", { mode: 0o600 });

  const cache = createHostVerifiedAudioCache({
    directory: dir,
    maxMemoryEntries: 0,
    maxMemoryBytes: 0,
  });
  await assert.rejects(() => cache.write(a.key, a.bytes));
  const leftoverTmp = (await readdir(dir)).filter((n) => n.startsWith(".tmp-"));
  assert.deepEqual(leftoverTmp, []);
});
