/** The reads and refusals of privateDirectory, privateFile and readPrivateBytes,
 * on this thread. Each of those small calls otherwise waits for a worker
 * thread, which takes far longer than the read while the processors are busy.
 * These never repair a file with an unfinished name. They refuse it. */
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";

const mine = (info: Stats) => info.uid === process.getuid!() && !(info.mode & 0o077);

export function privateDirectoryNow(path: string) {
  assert.equal(realpathSync(path), path, "backend_path_not_canonical");
  const info = lstatSync(path);
  assert(info.isDirectory() && mine(info), "backend_private_directory_required");
}

/** Opens as privateFile does and closes on every way out. `shared` is for a
 * file that others may read, such as a certificate. */
export function withFileNow<T>(path: string, maxBytes: number, read: (file: number, info: Stats) => T, shared = false): T {
  const allowed = (info: Stats) => info.isFile() && info.nlink === 1 && (shared || mine(info));
  assert.equal(realpathSync(path), path, "backend_file_not_canonical");
  const before = lstatSync(path);
  assert(allowed(before), "backend_private_file_required");
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = fstatSync(file);
    assert(allowed(actual) && actual.dev === before.dev && actual.ino === before.ino && actual.size <= maxBytes, "backend_file_changed");
    return read(file, actual);
  } finally { closeSync(file); }
}

export function readFileNow(path: string, maxBytes = 2 ** 20, shared = false): Buffer {
  return withFileNow(path, maxBytes, file => {
    const a = fstatSync(file, { bigint: true }), bytes = readFileSync(file), b = fstatSync(file, { bigint: true });
    assert(a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs, "record_changed");
    return bytes;
  }, shared);
}
