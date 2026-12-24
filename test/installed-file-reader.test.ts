/** The release files are read and hashed in threads. Ways this could go wrong,
 * written before the code:
 * - a reading is taken for that of another file, so a changed file passes;
 * - a changed file in the last piece, or in a piece of another thread, is missed;
 * - a file larger than the buffer is hashed only in part;
 * - a file that is missing, writable or behind a link is not told apart;
 * - after a refusal or a stop the process is kept alive by a thread. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readInstalledFiles, type InstalledFileReading } from "../deploy/linux/installed-file-reader.ts";

async function tree(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "file-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "real"));
  const paths: string[] = [], hashes: string[] = [];
  for (let n = 0; n < 700; n++) {
    // Empty, small, exactly one buffer, and more than two buffers.
    const bytes = randomBytes(n === 0 ? 0 : n === 350 ? 1024 ** 2 : n === 699 ? 2 * 1024 ** 2 + 17 : 20 + n);
    const path = join(root, "real", String(n));
    await writeFile(path, bytes, { mode: 0o444 });
    paths.push(path);
    hashes.push(createHash("sha256").update(bytes).digest("hex"));
  }
  return { root, paths, hashes };
}
const all = async (paths: string[]) => {
  const seen: InstalledFileReading[] = [];
  await readInstalledFiles(paths, (index, reading) => { assert(!seen[index]); seen[index] = reading; });
  return seen;
};

test("every file has its own reading, whichever thread read it", { timeout: 60_000 }, async (t) => {
  const { root, paths, hashes } = await tree(t);
  const before = await all(paths);
  assert.deepEqual(before.map((x) => x.sha256), hashes);
  assert(before.every((x, n) => x.regular && !x.writable && x.realPath === paths[n]));

  await chmod(paths[1]!, 0o644);
  await chmod(paths[698]!, 0o644);
  await writeFile(paths[698]!, "changed");
  await chmod(paths[698]!, 0o444);
  await symlink("real", join(root, "link"));
  const linked = [...paths, join(root, "link", "5"), join(root, "link")];
  const after = await all(linked);
  const changed = paths.flatMap((_, n) => after[n]!.sha256 === before[n]!.sha256 ? [] : [n]);
  const moved = paths.flatMap((_, n) => after[n]!.state === before[n]!.state ? [] : [n]);
  assert.deepEqual([changed, moved], [[698], [1, 698]]);
  assert.deepEqual(after.flatMap((x, n) => x.writable && x.regular ? [n] : []), [1]);
  assert.equal(after[700]!.realPath, paths[5]);
  assert.deepEqual([after[701]!.regular, after[701]!.sha256], [false, ""]);
});

test("a missing file, a refusal and a stop end the reading and leave no thread", { timeout: 60_000 }, async (t) => {
  const { root, paths } = await tree(t);
  await assert.rejects(readInstalledFiles([...paths, join(root, "gone")], () => {}), { code: "ENOENT" });
  const refusal = new Error("refused_by_the_caller");
  await assert.rejects(readInstalledFiles(paths, (index) => { if (index === 699) throw refusal; }), refusal);
  const stop = new AbortController(), reason = new Error("stopped");
  await assert.rejects(readInstalledFiles(paths, () => stop.abort(reason), stop.signal), reason);

  // A process that is only held by a reader would not end by itself.
  const module = pathToFileURL(join(import.meta.dirname, "../deploy/linux/installed-file-reader.ts")).href;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    `import { readInstalledFiles } from ${JSON.stringify(module)};
     const paths = ${JSON.stringify(paths)}, stop = new AbortController();
     await readInstalledFiles(paths, () => { throw Error("no"); }).catch(() => {});
     await readInstalledFiles(paths, () => stop.abort(), stop.signal).catch(() => {});
     console.log("ended");`], { timeout: 20_000 });
  assert.equal(stdout, "ended\n");
});
