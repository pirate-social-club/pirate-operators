#!/bin/bash
# Usage: run-offline.sh <pinned node binary> [proxy file to test]
# No network, an empty /tmp, a 1 MiB /tmp/full and a read-only /tmp/ro holding a store
# in which batch 1111... belongs to site-a. Everything outside is read-only.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
node=$(realpath "$1")
proxy=$(realpath "${2:-$here/bee-proxy.mjs}")
owned() { printf "$1%.0s" $(seq "$2"); }
store='{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{"'$(owned 1 64)'":{"site":"site-a","feedOwner":"'$(owned a 40)'","boundAtUtc":"2026-12-22T03:20:00.000Z"}}}'
# Start only when both the 10 and the 60 second IO pressure are below 15.
pressure() { local some ten sixty; read -r some ten sixty _ </proc/pressure/io; echo "${ten#avg10=} ${sixty#avg60=}"; }
read -r ten sixty < <(pressure)
while [ "${ten%.*}" -ge 15 ] || [ "${sixty%.*}" -ge 15 ]; do sleep 1; read -r ten sixty < <(pressure); done
echo "io some avg10=$ten avg60=$sixty at start, $(date -u +%FT%TZ), node $("$node" -v)"
exec 9< <(printf '%s\n' "$store")
exec bwrap --unshare-net --unshare-pid --die-with-parent --ro-bind / / --dev /dev --proc /proc \
  --tmpfs /tmp --size 1048576 --tmpfs /tmp/full --perms 0700 --tmpfs /tmp/ro \
  --perms 0600 --file 9 /tmp/ro/batch-bindings.json --remount-ro /tmp/ro \
  --ro-bind "$node" /tmp/node --ro-bind "$here" /tmp/package --ro-bind "$proxy" /tmp/proxy.mjs --ro-bind "$here/viewer-pieces.mjs" /tmp/viewer-pieces.mjs \
  --chdir /tmp --clearenv --setenv PATH /usr/bin:/bin --setenv PROXY_UNDER_TEST /tmp/proxy.mjs \
  /tmp/node --test-reporter=spec /tmp/package/test-bee-proxy-offline.mjs
