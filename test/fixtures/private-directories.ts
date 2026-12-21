import { chmod, readdir } from "node:fs/promises";
import { join } from "node:path";

/** web2-launch.ts starts the writer under umask 0077. Miniflare in a test uses
 * the caller's umask, so give its directories the modes an installation has. */
export async function privateDirectories(root: string) {
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true }))
    if (entry.isDirectory()) await privateDirectories(join(root, entry.name));
}
