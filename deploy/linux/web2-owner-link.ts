/** Root's request for a fresh link to the owner's page, `community-open`. Root
 * makes the code and keeps it. Only its SHA-256 comes here, in a file that no
 * other account can make, change or move, so that file is the proof that root
 * asks. The service never learns the code before the owner uses it. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { rawDigest } from "./backend-state.ts";

/** web2-upgrade-host/open.py writes `<installation>/request.json` below it. */
export const OWNER_LINK_DIRECTORY = "/run/pirate-web2-open";
export const OWNER_LINK_SCHEMA = "pirate.web2-owner-link/1";
const LIMIT = 512, REFUSED = "web2_owner_link_request_refused";

const rootOnly = (info: { uid: number; mode: number }) => info.uid === 0 && (info.mode & 0o022) === 0;

export async function readOwnerLinkRequest(installationId: string): Promise<string> {
  assert(/^[a-z0-9][a-z0-9-]{0,99}$/.test(installationId), REFUSED);
  const folder = join(OWNER_LINK_DIRECTORY, installationId);
  // Another account could move one of root's own files into a folder it can write.
  for (const path of ["/run", OWNER_LINK_DIRECTORY, folder]) {
    const info = await lstat(path);
    assert(info.isDirectory() && rootOnly(info), REFUSED);
  }
  assert.equal(await realpath(folder), folder, REFUSED);
  const file = await open(join(folder, "request.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    assert(info.isFile() && rootOnly(info) && info.nlink === 1 && info.size <= LIMIT, REFUSED);
    const value = JSON.parse(await file.readFile("utf8")) as Record<string, unknown>;
    assert(value.schema === OWNER_LINK_SCHEMA && value.installationId === installationId &&
      typeof value.codeSha256 === "string" && rawDigest(value.codeSha256) && Object.keys(value).length === 3, REFUSED);
    return value.codeSha256;
  } finally {
    await file.close();
  }
}
