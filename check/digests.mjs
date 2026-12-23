import { readFileSync } from "node:fs";
const { hashText } = await import(process.cwd() + "/packages/community/common.ts");
const { buildManagedWeb2WorkerBundle, MANAGED_WEB2_WORKER_ENTRIES } = await import(process.cwd() + "/harness/managed-package.ts");
const pinned = readFileSync("harness/managed-configuration-delivery.ts", "utf8");
for (const { kind, entry } of MANAGED_WEB2_WORKER_ENTRIES) {
  const text = (await buildManagedWeb2WorkerBundle(entry)).outputFiles[0].text, digest = hashText(text);
  console.log("DIGEST", kind, digest, "export", /export\s*\{\s*([\w$]+) as default/.exec(text)?.[1], pinned.includes(digest) ? "AS PINNED" : "NOT THE PINNED ONE");
}
