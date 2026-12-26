// Deterministic single-file bundle builder for the Stage 2 mobile auth browser bridge
// (/mobile/auth.js). Bundles apps/web/src/mobile/auth-entry.ts with @megaeth-labs/wallet-sdk
// and emits services/mobile-auth-bridge.generated.ts for direct same-origin Worker serving.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(scriptDir, "..");
const repoRoot = resolve(webRoot, "..", "..");
const entryPath = join(webRoot, "src", "mobile", "auth-entry.ts");
const targetPath = join(repoRoot, "services", "mobile-auth-bridge.generated.ts");

const outDir = mkdtempSync(join(tmpdir(), "pirate-mobile-auth-bundle-"));
try {
  await build({
    configFile: false,
    root: webRoot,
    logLevel: "error",
    build: {
      outDir,
      emptyOutDir: true,
      target: "es2022",
      minify: "esbuild",
      sourcemap: false,
      lib: {
        entry: entryPath,
        formats: ["iife"],
        name: "PirateMobileAuth",
        fileName: () => "auth.js",
      },
    },
  });

  const bundledJs = readFileSync(join(outDir, "auth.js"), "utf8");
  const digest = createHash("sha256").update(bundledJs, "utf8").digest("hex");
  const header = [
    "// GENERATED FILE - DO NOT EDIT DIRECTLY.",
    "// Built from apps/web/src/mobile/auth-entry.ts with @megaeth-labs/wallet-sdk via:",
    "//   node apps/web/scripts/build-mobile-auth.ts",
    "",
    `export const MOBILE_AUTH_BRIDGE_SHA256 = ${JSON.stringify(digest)} as const;`,
    `export const MOBILE_AUTH_BRIDGE_JS = ${JSON.stringify(bundledJs)};`,
    "",
  ].join("\n");
  writeFileSync(targetPath, header, "utf8");
  console.log(JSON.stringify({ targetPath, bytes: Buffer.byteLength(bundledJs), sha256: digest }, null, 2));
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
