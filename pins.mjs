import { createHash } from "node:crypto";
import { build } from "esbuild";
for (const entry of ["services/managed-publishing-worker.ts", "services/shared-recognition-worker.ts"]) {
  const r = await build({ entryPoints: [entry], bundle: true, write: false, platform: "browser", format: "esm",
    target: "es2024", external: ["node:*"], minify: true, logLevel: "silent", legalComments: "none" });
  const text = r.outputFiles[0].text;
  console.log("PIN", entry, "0x" + createHash("sha256").update(text).digest("hex"), /(\w+|\$\w*) as default/.exec(text)?.[1]);
}
