/** Stands in for the server behind SSH: the real copy of a state folder, without root. */
import { readPublicKey } from "../../deploy/linux/community-copy-format.ts";
import { CopyRefused, writeCommunityCopy } from "../../deploy/linux/community-copy.ts";

const [state, keys, site, key, free] = process.argv.slice(2) as [string, string, string, string, string?];
try {
  const done = await writeCommunityCopy({ site, publicKey: readPublicKey(key), out: process.stdout, state, folders: { keys },
    ...(free ? { readSpace: async () => ({ device: 1, free: Number(free) }) } : {}) });
  process.stderr.write(JSON.stringify({ status: "copied", ...done }) + "\n");
} catch (error) {
  process.stderr.write(JSON.stringify({ error: (error as Error).message, ...(error instanceof CopyRefused ? error.detail : {}) }) + "\n");
  process.exitCode = 1;
}
