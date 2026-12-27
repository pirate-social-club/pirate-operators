// Package committed inputs only. The launch kit does not contain the repository,
// operator projects, credentials, Gradle caches, preview app or npm dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const cwd = resolve(import.meta.dirname, "../..");
const name = process.argv[2];
if (!name || process.argv.length !== 3 || !name.endsWith(".zip")) {
  console.error("Usage: node mobile/scripts/package-android-kit.ts <new-archive.zip>");
  process.exit(2);
}
const path = resolve(name);
if (existsSync(path) || existsSync(path + ".sha256")) {
  console.error("Archive or checksum already exists. Choose a fresh destination.");
  process.exit(1);
}

const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
const prefix = "pirate-android/";
const zip = execFileSync("git", ["archive", "--format=zip", "--prefix=" + prefix,
  "--add-virtual-file=" + prefix + "SOURCE_COMMIT:" + commit + "\n",
  "--add-virtual-file=" + prefix + "package.json:" + JSON.stringify({ type: "module", private: true }) + "\n",
  "--add-virtual-file=" + prefix + ".gitignore:*.p12\n*.pfx\n*.jks\n*.pkcs12\n*.keystore\n*.apk\n*.aab\n",
  commit + ":mobile", "--", "android", "README.md", "START.html", "PLAY.md", "contracts/community-app.contract.ts",
  "fixtures/wire-vectors.json", "templates/android", "scripts/AndroidArtwork.java",
  "scripts/android-recover.ts", "scripts/android-site.ts", "scripts/download.html", "scripts/android-app.ts", "scripts/android-build.ts", "scripts/android-project.ts",
  "scripts/init-community-app.ts", "scripts/png-tools.ts", "scripts/scaffold-community-app.ts",
], { cwd, maxBuffer: 32 * 1024 * 1024 });
const digest = createHash("sha256").update(zip).digest("hex");
writeFileSync(path, zip, { flag: "wx" });
writeFileSync(path + ".sha256", digest + "  " + basename(path) + "\n", { flag: "wx" });
console.log("Packed " + commit + " into " + path + " (SHA-256 " + digest + ")");
