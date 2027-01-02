#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(pwd -P)
proof=$(mktemp -d "${TMPDIR:?}/central-proof.XXXXXXXX")
trap 'rm -rf "$proof/node_modules" "$proof/central/stack/node_modules"' EXIT
printf 'Proof directory %s\n' "$proof"
export npm_config_logs_max=0 npm_config_update_notifier=false
cp package.json package-lock.json tsconfig.json "$proof/"
mkdir -p "$proof/central"
cp -R central/{*.ts,*.json,migrations,stack,availability,availability-route,installation-verifier,site-evidence,host-settings,publishing,grants,recognition} "$proof/central/"
mkdir -p "$proof/apps"
ln -s "$root/.git" "$proof/.git"
for dir in packages services test harness contracts schema deploy apps/community-wizard apps/creator-spike apps/web backend-production-web2.ts; do
  ln -s "$root/$dir" "$proof/$dir"
done
cp apps/managed-moderation/{package.json,package-lock.json,encrypted-state.ts,protected-data.ts} "$proof/central/stack/"
mkdir -p "$proof/apps/managed-moderation/migrations"
cp apps/managed-moderation/{encrypted-state.ts,protected-data.ts} "$proof/apps/managed-moderation/"
cp apps/managed-moderation/migrations/*.sql "$proof/apps/managed-moderation/migrations/"
ln -s ../../central/stack/node_modules "$proof/apps/managed-moderation/node_modules"
if [[ -n ${INSTALL_BOOTSTRAP:-} ]]; then
  cp -- "$INSTALL_BOOTSTRAP" "$proof/bootstrap.py"
  export INSTALL_BOOTSTRAP="$proof/bootstrap.py"
fi
cd "$proof"
# Use the root's Node 24 declarations for both packages. The stack's
# transitive @types/ws accepts any version of the Node declarations.
node --input-type=module <<'NODE'
import {readFileSync, writeFileSync} from "node:fs";
const filename = "central/stack/package-lock.json";
const lock = JSON.parse(readFileSync(filename));
const root = JSON.parse(readFileSync("package-lock.json"));
for (const name of ["@types/node", "undici-types"]) {
  const id = "node_modules/" + name;
  lock.packages[id] = { ...root.packages[id], dev: false };
}
writeFileSync(filename, JSON.stringify(lock));
NODE
for folder in . central/stack; do
  npm ci --prefix "$folder" --offline --ignore-scripts --no-fund --no-audit
done
node central/stack/prepare-deploy.ts > /dev/null
node_modules/.bin/tsc -p central --noEmit
node_modules/.bin/tsc -p central/installation-verifier --noEmit
node_modules/.bin/tsc -p central/grants --noEmit
node_modules/.bin/tsc -p central/publishing --noEmit
if [[ -n ${CENTRAL_TEST_FILES:-} ]]; then
  # shellcheck disable=SC2086
  node --preserve-symlinks --preserve-symlinks-main --test --test-concurrency=4 --test-reporter=tap $CENTRAL_TEST_FILES | tee proof.tap
else
  node --preserve-symlinks --preserve-symlinks-main --test --test-concurrency=4 --test-reporter=tap \
    central/enrollment.test.ts \
    central/worker.test.ts \
    central/installation-verifier/verifier.test.ts \
    central/installation-verifier/server-tls.test.ts \
    central/availability/*.test.ts \
    central/availability-route/*.test.ts \
    central/site-evidence/*.test.ts \
    central/host-settings/*.test.ts \
    central/publishing/*.test.ts \
    central/workerd-runtime.test.ts \
    central/shared-stack.test.ts \
    test/managed-recognition-routing.test.ts \
    test/recognition-identical-conflict.test.ts \
    test/hosted-community-enrollment.test.ts | tee proof.tap
fi
