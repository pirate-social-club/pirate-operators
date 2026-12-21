import assert from "node:assert/strict";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { privateDirectory } from "./backend-state.ts";

const REFUSED = "community_socket_not_reclaimable";

/** This user's own socket, under this one name. A killed host may not have
 * reached its chmod, so the mode is not checked. The directory is private. */
function socketAt(file: string) {
  const info = lstatSync(file, { bigint: true });
  assert(
    info.isSocket() && info.nlink === 1n && info.uid === BigInt(process.getuid!()),
    REFUSED,
  );
  return info;
}

function connectionResult(file: string) {
  return new Promise<string>((resolve) => {
    const socket = createConnection(file);
    const settle = (result: string) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(2_000, () => settle("timeout"));
    socket.once("connect", () => settle("connected"));
    socket.once("error", (error: NodeJS.ErrnoException) => settle(error.code ?? "unknown"));
  });
}

/** Whether a running process has this path bound. One that has not called
 * listen() yet refuses connections just as a dead socket does, but only a
 * running one is in this table. A relative name could be this path too. */
function isBound(file: string) {
  return readFileSync("/proc/self/net/unix", "utf8")
    .split("\n")
    .some((row) => {
      const path = /^\S+: (?:\S+ +){6}(.+)$/.exec(row)?.[1];
      return (
        path !== undefined &&
        (path === file || (!/^[/@]/.test(path) && basename(path) === basename(file)))
      );
    });
}

/** Frees the path of a socket whose host was killed before it could close it.
 *
 * Only for the holder of the installation's foreground lease. Anything that is
 * not certainly a dead socket of this user's stays, and the start fails. */
export async function reclaimDeadSocket(file: string, assertHeld: () => Promise<void>) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  await assertHeld();
  await privateDirectory(dirname(file));
  const found = socketAt(file);
  assert.equal(await connectionResult(file), "ECONNREFUSED", REFUSED);
  await assertHeld();
  // Nothing is awaited from here on. The change time tells a new socket from
  // the old one even if the filesystem gave it the same inode.
  const current = socketAt(file);
  assert(
    current.dev === found.dev &&
      current.ino === found.ino &&
      current.ctimeNs === found.ctimeNs &&
      !isBound(file),
    REFUSED,
  );
  unlinkSync(file);
}
