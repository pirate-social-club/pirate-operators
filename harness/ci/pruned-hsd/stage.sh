#!/usr/bin/env bash
# Run only in the separate hosted test step. No registry push or live node.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]]
[[ ${RUNNER_OS:-} == Linux && ${RUNNER_ARCH:-} == X64 && ${LANE:-} == pruned-name-reader-20261227 ]]
[[ ${TESTS:-} == test/hns-pruned-name-reader.test.ts && ${MACHINE:-} == 1/1 && ${REPEAT:-} == 1 ]]
: "${GITHUB_ENV:?}" "${RUNNER_TEMP:?}"
recipe="$(cd "$(dirname "$0")" && pwd)/Dockerfile"
temp="$(mktemp -d "$RUNNER_TEMP/hsd-regtest.XXXXXXXX")"
trap 'rm -rf -- "$temp"' EXIT
source_dir="$temp/source"
context="$temp/context"
revision=9f013c1cb7f92edf94db69fbd69daf34adf655fb
mkdir "$context"
git init --quiet "$source_dir"
git -C "$source_dir" -c fetch.fsckObjects=true fetch --quiet --no-tags --depth=1 https://github.com/handshake-org/hsd.git "$revision"
[[ $(git -C "$source_dir" rev-parse 'FETCH_HEAD^{commit}') == "$revision" ]]
[[ $(git -C "$source_dir" rev-parse "$revision:package.json") == 480a4988a2e04e1e9234dc131ff0bee6f045434b ]]
[[ $(git -C "$source_dir" rev-parse "$revision:package-lock.json") == 220d09da205e5e998f8ead7920f3fe951dd867ec ]]
git -C "$source_dir" archive "$revision" -- bin lib package.json package-lock.json | tar -C "$context" -xf -
[[ $(git hash-object "$context/package-lock.json") == 220d09da205e5e998f8ead7920f3fe951dd867ec ]]
# The private staging umask must not hide module files from the trial user.
chmod -R a+rX "$context/bin" "$context/lib" "$context"/package*.json
cp "$recipe" "$context/Dockerfile"
tag=pirate-hsd-regtest:pruned-reader
docker build --load --platform linux/amd64 --tag "$tag" "$context"
image="$(docker image inspect --format '{{.Id}}' "$tag")"
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ $(docker image inspect --format '{{.Id}}' "$image") == "$image" ]]
printf 'PIRATE_HSD_REGTEST_IMAGE=%s\n' "$image" >> "$GITHUB_ENV"
printf 'HSD source %s\nLocal image %s\n' "$revision" "$image"
