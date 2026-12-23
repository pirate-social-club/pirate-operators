/** Root's request for a fresh link to the owner's page, `community-open`. Root
 * makes the code and keeps it. Only its SHA-256 comes here, in a file that no
 * other account can make, change or move, so that file is the proof that root
 * asks. The service never learns the code before the owner uses it.
 *
 * All of it is synchronous. The caller takes the answer in the same step, so an
 * older request can never be taken after a newer one. */
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { rawDigest } from "./backend-state.ts";

/** web2-upgrade-host/open.py writes `<installation>/request.json` below it. */
export const OWNER_LINK_DIRECTORY = "/run/pirate-web2-open";
export const OWNER_LINK_SCHEMA = "pirate.web2-owner-link/1";
/** community-open waits 30 seconds and then removes its request. One that is
 * older was left by a run that was killed. */
const LONGEST_REQUEST_MS = 60_000;
const LIMIT = 512, REFUSED = "web2_owner_link_request_refused";

const rootOnly = (info: { uid: number; mode: number }) => info.uid === 0 && (info.mode & 0o022) === 0;

export function readOwnerLinkRequest(installationId: string): string {
  assert(/^[a-z0-9][a-z0-9-]{0,99}$/.test(installationId), REFUSED);
  const folder = join(OWNER_LINK_DIRECTORY, installationId);
  // Another account could move one of root's own files into a folder it can write.
  for (const path of ["/run", OWNER_LINK_DIRECTORY, folder]) {
    const info = lstatSync(path);
    assert(info.isDirectory() && rootOnly(info), REFUSED);
  }
  assert.equal(realpathSync(folder), folder, REFUSED);
  const file = openSync(join(folder, "request.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    // Root's group may be the service's. Nobody else may read the request.
    assert(info.isFile() && rootOnly(info) && (info.mode & 0o007) === 0 && info.nlink === 1 && info.size <= LIMIT &&
      Math.abs(Date.now() - info.mtimeMs) < LONGEST_REQUEST_MS, REFUSED);
    const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    assert(value.schema === OWNER_LINK_SCHEMA && value.installationId === installationId &&
      typeof value.codeSha256 === "string" && rawDigest(value.codeSha256) && Object.keys(value).length === 3, REFUSED);
    return value.codeSha256;
  } finally {
    closeSync(file);
  }
}
