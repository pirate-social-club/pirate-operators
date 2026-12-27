/** Stands in for the server behind SSH: the real copy of an installation's folders, without root. */
import { copyRelease } from "./community-copy-plan.ts";
import { readFile } from "node:fs/promises";
import { policyFiles } from "../../deploy/linux/community-copy-files.ts";
import { web2HostIssuerPublic } from "../../deploy/linux/web2-host-issuer.ts";
import { verifyRecord } from "../../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { join } from "node:path";
import { readPublicKey } from "../../deploy/linux/community-copy-format.ts";
import { CopyRefused, writeCommunityCopy } from "../../deploy/linux/community-copy.ts";

const [folder, site, key, free] = process.argv.slice(2) as [string, string, string, string?];
const at = (path: string) => join(folder, path);
async function wizardSite() {
  const { trust } = web2HostIssuerPublic(JSON.parse(await readFile(at("keys/issuer/issuer-public.json"), "utf8")));
  const { bindingPolicy, wizard } = JSON.parse(await readFile(at("state/service/service-secrets/backend.json"), "utf8"));
  const policy = verifyRecord<Web2RuntimeBindingPolicy>(bindingPolicy, trust);
  return { policy: policyFiles(policy), about: { installationId: policy.installationId, origin: policy.origin, wizardPolicy: wizard.policy } };
}
try {
  const done = await writeCommunityCopy({ site, publicKey: readPublicKey(key), out: process.stdout,
    ...copyRelease, state: at("state"), keys: at("keys"), setup: at("setup"), steps: Buffer.from("{\"choices\":1}"),
    policy: { keys: [at("keys/custom/signing.key")], tokens: [at("state/inputs/drawing.hex")] },
    ...(process.argv[6] === "wizard" ? await wizardSite() : {}),
    ...(free ? { readSpace: async () => ({ device: 1, free: Number(free) }) } : {}) });
  process.stderr.write(JSON.stringify({ status: "copied", ...done }) + "\n");
} catch (error) {
  process.stderr.write(JSON.stringify({ error: (error as Error).message, ...(error instanceof CopyRefused ? error.detail : {}) }) + "\n");
  process.exitCode = 1;
}
