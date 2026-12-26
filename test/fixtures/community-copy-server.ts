/** Stands in for the server behind SSH: the real copy of an installation's folders, without root. */
import { copyRelease } from "./community-copy-plan.ts";
import { join } from "node:path";
import { readPublicKey } from "../../deploy/linux/community-copy-format.ts";
import { CopyRefused, writeCommunityCopy } from "../../deploy/linux/community-copy.ts";

const [folder, site, key, free] = process.argv.slice(2) as [string, string, string, string?];
const at = (path: string) => join(folder, path);
try {
  const done = await writeCommunityCopy({ site, publicKey: readPublicKey(key), out: process.stdout,
    ...copyRelease, state: at("state"), keys: at("keys"), setup: at("setup"), steps: Buffer.from("{\"choices\":1}"),
    policy: { keys: [at("keys/custom/signing.key")], tokens: [at("state/inputs/drawing.hex")] },
    ...(free ? { readSpace: async () => ({ device: 1, free: Number(free) }) } : {}) });
  process.stderr.write(JSON.stringify({ status: "copied", ...done }) + "\n");
} catch (error) {
  process.stderr.write(JSON.stringify({ error: (error as Error).message, ...(error instanceof CopyRefused ? error.detail : {}) }) + "\n");
  process.exitCode = 1;
}
