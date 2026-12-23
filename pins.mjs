import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
const file = "harness/managed-configuration-delivery.ts", found = [];
for (const entry of ["services/managed-publishing-worker.ts", "services/shared-recognition-worker.ts"]) {
  const r = await build({ entryPoints: [entry], bundle: true, write: false, platform: "browser", format: "esm",
    target: "es2024", external: ["node:*"], minify: true, logLevel: "silent", legalComments: "none" });
  const text = r.outputFiles[0].text;
  console.log("PIN", entry, "0x" + createHash("sha256").update(text).digest("hex"), /(\w+|\$\w*) as default/.exec(text)?.[1]);
  found.push(["0x" + createHash("sha256").update(text).digest("hex"), /(\w+|\$\w*) as default/.exec(text)?.[1]]);
}
if (process.env.PROBE_WRITE) {
  let n = 0;
  const next = readFileSync(file, "utf8").replace(/\{ digest: '0x[0-9a-f]{64}', name: '[^']+' \}/g, () => { const [d, m] = found[n++]; return `{ digest: '${d}', name: '${m}' }`; });
  if (n !== 2) throw Error("pins not found");
  writeFileSync(file, next);
}
