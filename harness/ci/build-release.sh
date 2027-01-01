#!/usr/bin/env bash
# Build the release of one commit on a clean GitHub runner. No secrets, no signing.
#   build-release.sh release COMMIT   the paired build, its image and the shipment
#   build-release.sh tools COMMIT     the operator tools archive
#   build-release.sh check COMMIT     only check that CI passed for it. Needs gh with a token
#   build-release.sh path COMMIT      only print where the release will be installed
#   build-release.sh offer COMMIT     make the files of this workflow run a public pre-release
# --trial after COMMIT skips both checks of the commit and marks every file as not for release.
# Run from a full checkout. Needs an ordinary user with sudo, Node 24.18.1 first
# on PATH, Docker with the classic image store, and for `tools` also forge.
# The fixed folders /work and /artifacts must not exist: file paths of the source
# can reach built files, so every build uses the same ones.
set -euo pipefail
umask 022
[[ ($# == 2 || ($# == 3 && $3 == --trial)) && $1 =~ ^(release|tools|check|path|offer)$ && $2 =~ ^[0-9a-f]{40}$ ]] || { echo "usage: build-release.sh release|tools|check|path|offer COMMIT [--trial]" >&2; exit 64; }
mode=$1 commit=$2 short=${2:0:8} trial=${3:-}
# `community-upgrade` accepts a release only here: at least two folders below /srv.
installed=/srv/pirate/releases/$short
[[ -z $trial ]] || installed=/srv/pirate/not-for-release/$short
if [[ $mode == path ]]; then echo "$installed"; exit; fi
digest() { sha256sum "$1" | cut -d' ' -f1; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

if [[ -n $trial ]]; then
  [[ $mode != offer ]] || { echo "refused: a trial is never offered" >&2; exit 1; }
  say "TRIAL of $commit, not for release"
else
  # Only what main itself pointed to, not a commit inside a merged branch.
  git rev-list --first-parent refs/remotes/origin/main | grep -x "$commit" >/dev/null || { echo "refused: $commit is not a first-parent commit of main" >&2; exit 1; }
fi
if [[ $mode == check ]]; then
  [[ -z $trial ]] || exit 0
  # The newest result counts, so a rerun that ended green does.
  ready() {
    local state
    state=$(gh api "repos/$GITHUB_REPOSITORY/commits/$1/check-runs?check_name=release-ready&filter=all&per_page=100" \
      --jq '[.check_runs[] | select(.app.slug == "github-actions")] | sort_by(.started_at) | last | .conclusion // "missing"')
    say "release-ready on $1: $state"
    [[ $state == success ]]
  }
  if ready "$commit"; then exit 0; fi
  # The run on main may be cancelled when the pull request already tested the same files.
  head=$(git rev-parse --verify --quiet "$commit^2") || { echo "refused: CI did not pass for $commit" >&2; exit 1; }
  if git diff --quiet "$head" "$commit" -- && ready "$head"; then exit 0; fi
  echo "refused: CI did not pass for $commit, nor for a pull request head with the same tree" >&2
  exit 1
fi
if [[ $mode == offer ]]; then
  [[ $RELEASE_DIGEST =~ ^[0-9a-f]{64}$ ]]
  tag=release-$commit program=deploy/linux/web2-upgrade-host/download.py
  # Nothing is ever replaced. An existing tag could also point to another commit.
  found=0
  git ls-remote --exit-code origin "refs/tags/$tag" >/dev/null || found=$?
  [[ $found == 2 ]] || { echo "refused: $tag exists already, or GitHub did not answer" >&2; exit 1; }
  offer=$(mktemp -d)
  gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" --name "release-$commit" --dir "$offer/release"
  say "checking the files as a server does"
  python3 -I -B "$program" "$commit" "$RELEASE_DIGEST" "$offer/release"
  jq -e --arg commit "$commit" --arg installed "$installed" \
    '.sourceHead == $commit and .oci.installedReleasePath == $installed' "$offer/release/release-build-manifest.json"
  # A selected commit can predate the VPS split.
  jq -e '.files | (.["service-interface.json"] // "" | test("^[0-9a-f]{64}$")) and
    all(keys[]; test("^source/(central/|apps/managed-moderation/|harness/(?!managed-install-host[.]ts$)|services/(hosted-community-|managed-|shared-recognition|recognition-mailbox))") | not)' \
    "$offer/release/bootstrap-body.json"
  setup=$(jq -er '.files["source/deploy/linux/web2-host-setup-cli.py"]' "$offer/release/bootstrap-body.json")
  receiver=$(jq -er '.files["web2-release-shipment-cli.py"].sha256' "$offer/release/shipment.json")
  [[ $setup =~ ^[0-9a-f]{64}$ && $receiver =~ ^[0-9a-f]{64}$ ]]
  cp "$program" "$offer/release-download.py"
  # Without the digests, because whoever can edit this text can also replace the files.
  cat >"$offer/notes.md" <<NOTES
A release for a test network, built from $commit after its checks passed.

Start at the [repository README](https://github.com/$GITHUB_REPOSITORY/blob/main/README.md), which is the only supported install entry. Use only releases approved there.
NOTES
  # gh uploads to a draft and publishes it only when every file is there.
  gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$commit" --prerelease --latest=false --title "Release $short" \
    --notes-file "$offer/notes.md" "$offer"/release/{shipment.json,release-primary.tar,image.tar,release-build-manifest.json,bootstrap-body.json,web2-release-shipment-cli.py} \
    "$offer/release-download.py"
  say "downloading it again without a token"
  env -i PATH=/usr/bin:/bin python3 -I -B "$offer/release-download.py" "$commit" "$RELEASE_DIGEST" "$offer/again"
  say "it can be downloaded"
  tee -a "$GITHUB_STEP_SUMMARY" <<SUMMARY

Offered as \`$tag\`. For independent review and publication in the repository README:

    COMMIT=$commit
    SHIPMENT_SHA256=$RELEASE_DIGEST
    DOWNLOAD_SHA256=$(digest "$offer/release-download.py")
    RECEIVER_SHA256=$receiver
    SETUP_SHA256=$setup
SUMMARY
  exit
fi
[[ $(id -u) != 0 && ! -e /work && ! -e /artifacts ]] || { echo "needs an ordinary user and no /work or /artifacts" >&2; exit 1; }
mark() { [[ -z $trial ]] || echo "A trial build of $commit. Not for release." >/artifacts/offer/NOT-FOR-RELEASE.txt; }

node=$(realpath "$(command -v node)")
[[ $(digest "$node") == f3432a45b03b2da0d270095fdd8813dc34cbea73f5fc8b18c7a384b7cf9b333a ]] || { echo "not the pinned Node 24.18.1" >&2; exit 1; }
clean=(env -i PATH="$(dirname "$node"):/usr/bin:/bin" HOME="$HOME" TMPDIR=/tmp TZ=UTC LANG=C.UTF-8 CI=1)
# No network, and no variable of the job.
offline() { sudo unshare --net -- setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups "${clean[@]}" "$@"; }

sudo install -d -m 755 -o "$(id -u)" -g "$(id -g)" /work
sudo install -d -m 700 -o "$(id -u)" -g "$(id -g)" /artifacts
git clone --quiet --no-checkout . /work
cd /work
git checkout --quiet --detach "$commit"
tree=$(git rev-parse 'HEAD^{tree}')
say "source $commit, tree $tree"

if [[ $mode == tools ]]; then
  "${clean[@]}" npm ci --ignore-scripts --no-audit --no-fund
  "${clean[@]}" npm ci --ignore-scripts --no-audit --no-fund --prefix apps/community-wizard
  # Only these three. A build of all contracts numbers their sources differently from run to run.
  forge build contracts/LearningResultsV5.sol contracts/dance/DanceVerdictsV2.sol contracts/dance/DanceCapturePolicyV2.sol
  (cd out && sha256sum LearningResultsV5.sol/LearningResultsV5.json DanceVerdictsV2.sol/DanceVerdictsV2.json DanceCapturePolicyV2.sol/DanceCapturePolicyV2.json)
  say "packing the operator tools"
  # This installs the locked packages again in its own folder, so it needs the network.
  "${clean[@]}" node harness/linux-full-target/operator-tools.ts --head "$commit" --tree "$tree" --contracts /work/out \
    --node "$node" --npm "$(dirname "$node")/../lib/node_modules/npm/bin/npm-cli.js" --output /artifacts/pack
  say "starting every packed command"
  # The test runs each command in bubblewrap, which Ubuntu 24.04 denies to ordinary users.
  command -v bwrap >/dev/null || { sudo apt-get update -qq; sudo apt-get install -y -qq bubblewrap; } >/dev/null
  sudo sysctl -q kernel.apparmor_restrict_unprivileged_userns=0
  offline OPERATOR_TOOLS_ARCHIVE=/artifacts/pack/operator-tools.tar.gz node --experimental-transform-types --test \
    --test-reporter=tap test/operator-tools-smoke.test.ts >/artifacts/smoke.tap || { tail -40 /artifacts/smoke.tap; exit 1; }
  # A skipped test also exits 0.
  grep -qx '# pass 4' /artifacts/smoke.tap
  grep -qx '# skipped 0' /artifacts/smoke.tap
  mkdir /artifacts/offer
  mv /artifacts/pack/operator-tools.json /artifacts/pack/operator-tools.tar.gz /artifacts/offer/
  mark
  cd /artifacts/offer
  sha256sum -- * | tee SHA256SUMS
  sha256sum --check --strict SHA256SUMS
  jq -e --arg commit "$commit" --arg digest "$(digest operator-tools.tar.gz)" \
    '.sourceHead == $commit and .archiveSha256 == $digest' operator-tools.json
  echo "digest=$(digest operator-tools.tar.gz)" >>"${GITHUB_OUTPUT:-/dev/null}"
  say "done"
  exit
fi

mkdir -m 700 /tmp/inputs /tmp/native /artifacts/image
version=$(jq -er .nativeWorkerd.version deploy/linux/backend-pins.json)
for package in @cloudflare/workerd-linux-64 workerd; do
  "${clean[@]}" npm pack --silent --pack-destination /tmp/native "$package@$version"
done
tar -xOf "/tmp/native/cloudflare-workerd-linux-64-$version.tgz" package/bin/workerd >/tmp/inputs/workerd
tar -xOf "/tmp/native/workerd-$version.tgz" package/workerd.capnp >/tmp/inputs/workerd.capnp
chmod 500 /tmp/inputs/workerd
workerd=$(jq -er .nativeWorkerd.sha256 deploy/linux/backend-pins.json)
schema=07f642c45a85b11b7dcae8699b50fda0a14bcab8a16dea657ec706831c69014d
printf '%s  /tmp/inputs/workerd\n%s  /tmp/inputs/workerd.capnp\n' "$workerd" "$schema" | sha256sum --check --strict -
base=$(jq -er .imageBase deploy/linux/backend-pins.json)
docker pull --quiet "$base"
for folder in . apps/web apps/community-wizard; do
  "${clean[@]}" npm ci --ignore-scripts --no-audit --no-fund --prefix "$folder"
done

umask 077
clients() {
  rm -rf /tmp/listener-bundle /tmp/member-bundle /work/apps/web/node_modules/.vite /work/apps/web/node_modules/.vite-temp /work/apps/community-wizard/node_modules/.vite-temp
  offline sh -c 'umask 077; cd apps/web && node scripts/build-listener-bundle.ts --source-commit "$1" --out-dir /tmp/listener-bundle &&
    node scripts/build-member-bundle.ts --source-commit "$1" --out-dir /tmp/member-bundle &&
    node node_modules/vite/bin/vite.js build --config vite.live.config.ts &&
    cd ../community-wizard && node node_modules/vite/bin/vite.js build' _ "$commit" >"/artifacts/clients-$1.log" 2>&1 || { tail -40 "/artifacts/clients-$1.log"; exit 1; }
  find /tmp/listener-bundle /tmp/member-bundle /work/apps/web/dist/live /work/apps/community-wizard/dist -type f -print0 | sort -z | xargs -0 sha256sum >"/artifacts/clients-$1.sha256"
}
say "building the pages twice"
clients first
clients second
cmp /artifacts/clients-first.sha256 /artifacts/clients-second.sha256
say "$(wc -l </artifacts/clients-first.sha256) page files, the same in both builds"

echo '[]' >/tmp/inputs/actors.json
jq -n '{rewards:true,ownerPublishing:true,v4:true,rewardClosure:true,media:true,dance:true,privateDance:true,
  liveSwarm:true,quicknet:true,livePaid:true,drawingSender:true}' >/tmp/inputs/migrations.json
pid=$(readlink /proc/self/ns/pid)
jq -n --arg head "$commit" --arg tree "$tree" --arg short "$short" --arg base "$base" --arg installed "$installed" --arg schema "$schema" \
  --arg pid "$pid" --arg workerd "$workerd" '{
  schema: "pirate.linux-web2-release-build/1",
  build: {sourceRoot: "/work", head: $head, tree: $tree, installationId: ("stage-" + $short), hostPidNamespace: $pid,
    backend: "/work/backend-production-web2.ts", assets: "apps/web/dist/live", wizardDist: "/work/apps/community-wizard/dist",
    workerd: "/tmp/inputs/workerd", workerdSha256: $workerd, schema: "/tmp/inputs/workerd.capnp", schemaSha256: $schema,
    migrationsFile: "/tmp/inputs/migrations.json", actorsFile: "/tmp/inputs/actors.json",
    privatePractice: {study: true, karaoke: true, dance: true}, seconds: 1200, live: true, telegram: true,
    listenerBundle: "/tmp/listener-bundle", memberBundle: "/tmp/member-bundle"},
  pairedOutputs: {primaryOutputDirectory: "/artifacts/first", pairedOutputDirectory: "/artifacts/second",
    primaryOperationId: ("release-" + $short + "-a"), pairedOperationId: ("release-" + $short + "-b")},
  oci: {imageBase: $base, uid: 1000, gid: 1000, installedReleasePath: $installed,
    planDirectory: "/var/lib/pirate-community/plans", mode: "build-and-smoke", imageTag: ("pirate-release:" + $short)},
  outputs: {outputDirectory: "/artifacts/result"}}' >/tmp/inputs/config.json
say "building the release twice, then its image"
offline node deploy/linux/web2-release-build-cli.ts --config /tmp/inputs/config.json

say "exporting the image and packing the shipment"
manifest=/artifacts/result/release-build-manifest.json
image=$(jq -er .oci.imageId "$manifest")
docker image save "$image" >/artifacts/image/image.tar
manifest_sha=$(digest "$manifest")
image_sha=$(digest /artifacts/image/image.tar)
receiver=$(digest deploy/linux/web2-release-shipment-cli.py)
jq -n --arg head "$commit" --arg tree "$tree" --arg manifest "$manifest_sha" --arg image "$image_sha" --arg receiver "$receiver" \
  '{result: "/artifacts/result", primary: "/artifacts/first", paired: "/artifacts/second", imageTar: "/artifacts/image/image.tar",
    output: "/artifacts/offer", sourceHead: $head, sourceTree: $tree, manifestSha256: $manifest, imageSha256: $image, receiverSha256: $receiver}' >/tmp/inputs/pack.json
offline node deploy/linux/web2-release-shipment.ts --config /tmp/inputs/pack.json | tee /artifacts/pack.json
release=$(jq -er .shipmentSha256 /artifacts/pack.json)
offline /usr/bin/python3 -I -B /artifacts/offer/web2-release-shipment-cli.py verify /artifacts/offer "$release"
cd /artifacts/offer
sha256sum -- *
mark
# It covers the other five files, so the download needs no further list.
echo "${trial:+NOT FOR RELEASE. }Release digest of $commit: $release" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo "digest=$release" >>"${GITHUB_OUTPUT:-/dev/null}"
say "done"
