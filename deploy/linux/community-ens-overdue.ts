import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ensMirrorOverdue, savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { readPrivateJSON } from "./installed-records.ts";

/** Whether the page at the .eth name was not renewed for two days, for the owner's bell. By the
 * same rule as Settings in setup. A name that was never published has nothing to renew. A record
 * that cannot be read stops the renewal, so it counts as overdue. */
export async function ensRenewalOverdue(folder: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    const saved = savedEnsMirror(await readPrivateJSON(join(folder, "web2-ens-mirror-original.json")));
    return !!saved.recovery || ensMirrorOverdue(saved.published, nowSeconds);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    return lstat(join(folder, "web2-ens-mirror-initialized.json"))
      .then(() => true, (missing: NodeJS.ErrnoException) => missing.code !== "ENOENT");
  }
}
