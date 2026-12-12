#!/usr/bin/env bash
# Rebuild the vendored UI source using the ordered patch list in PROVENANCE.json.
# Usage: scripts/vendor-solid-ui.sh <pirate-web-solid checkout> <commit> [original-kobalte.tgz]
set -euo pipefail
source_repo=${1:?pirate-web-solid checkout}
commit=${2:?commit}
here=$(cd "$(dirname "$0")/.." && pwd)
vendor="$here/vendor"
full=$(git -C "$source_repo" rev-parse "$commit^{commit}")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "$source_repo" archive "$full" packages/solid-ui | tar -x -C "$work"
mv "$work/packages/solid-ui" "$work/package"

# Patch only the immutable upstream source. Kobalte is rebuilt separately below.
node --input-type=commonjs - "$here" "$full" "$work/package" <<'JS'
const { readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const [root, commit, folder] = process.argv.slice(2);
const [kit, kobalte] = require(root + "/vendor/PROVENANCE.json").packages;
if (kit.source.commit !== commit) throw new Error("Source commit disagrees with provenance");
for (const {path, sha512} of kit.patches) {
  const input = readFileSync(root + "/" + path);
  if ("sha512-" + createHash("sha512").update(input).digest("base64") !== sha512)
    throw new Error("Patch digest mismatch for " + path);
  execFileSync("patch", ["--batch", "--forward", "--fuzz=0", "--no-backup-if-mismatch", "-p1"], {cwd: folder, input});
}
// Keep avatar tests on the same role-based fixture as the catalog.
const avatarTest = folder + "/src/components/data-display/avatar/avatar.test.tsx";
const tests = readFileSync(avatarTest, "utf8");
const fixture = tests.match(/<Avatar fallback="([^"]+)" \/>/)?.[1];
if (!fixture) throw new Error("Missing avatar fixture");
writeFileSync(avatarTest, tests.replaceAll(fixture, "journey demonstrator"));
const file = folder + "/package.json";
const manifest = JSON.parse(readFileSync(file, "utf8"));
if (manifest.name !== kit.name || "version" in manifest || !manifest.dependencies["@kobalte/core"].startsWith("file:"))
  throw new Error("Unexpected upstream manifest");
const { dependencies } = require(root + "/package.json");
delete manifest.dependencies["@kobalte/core"];
for (const name of ["solid-js", "@solidjs/web"])
  manifest.peerDependencies[name] = dependencies[name];
manifest.peerDependencies["@kobalte/core"] = kobalte.version;
const version = kit.version;
if (kit.tarball !== "pirate-web-solid-ui-" + version + ".tgz") throw new Error("Kit version mismatch");
writeFileSync(file, JSON.stringify({name:manifest.name, version, ...manifest}, null, 2) + "\n");
JS

# Verify both archives before replacing either committed file.
package_dir() {
  local index=$1 folder=$2 name actual expected
  name=$(node -p 'require(process.argv[1]).packages[process.argv[2]].tarball' "$vendor/PROVENANCE.json" "$index")
  expected=$(node -p 'require(process.argv[1]).packages[process.argv[2]].sha512' "$vendor/PROVENANCE.json" "$index")
  tar --sort=name --mtime='1985-10-26 08:15:00Z' --owner=0 --group=0 --numeric-owner \
    -C "$folder" -cf - package | gzip -n -9 > "$work/$name"
  actual="sha512-$(openssl dgst -sha512 -binary "$work/$name" | base64 -w0)"
  printf '%s %s\n' "$name" "$actual"
  if [[ "$actual" != "$expected" ]]; then
    echo "Unexpected digest for $name" >&2
    exit 1
  fi
  archives+=("$work/$name")
}
archives=()
package_dir 0 "$work"

# A cached original npm archive may be supplied for an offline rebuild.
version=$(node -p 'require(process.argv[1]).packages[1].version' "$vendor/PROVENANCE.json")
input=${3:-}
if [[ -z "$input" ]]; then
  file=$(npm pack --ignore-scripts --silent --pack-destination "$work" "@kobalte/core@$version")
  input="$work/$file"
fi
mkdir "$work/kobalte"
node "$here/scripts/vendor-kobalte.mjs" "$input" "$work/kobalte"
package_dir 1 "$work/kobalte"
cp -- "${archives[@]}" "$vendor/"
