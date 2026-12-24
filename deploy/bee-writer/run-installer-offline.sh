#!/bin/bash
# Usage: run-installer-offline.sh <node> <caddy> <bee> [unittest arguments]
# The three programs must have the digests that install-writer.py pins.
# No network, root of its own namespace only (with low ports, for Caddy, and its own firewall), an empty /tmp, everything else read-only.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
node=$(realpath "$1") caddy=$(realpath "$2") bee=$(realpath "$3")
shift 3
echo "started $(date -u +%FT%TZ), $(python3 --version), node $("$node" -v)"
exec bwrap --unshare-all --uid 0 --gid 0 --cap-add CAP_NET_BIND_SERVICE --cap-add CAP_NET_ADMIN --die-with-parent --ro-bind / / --dev /dev --proc /proc \
  --size 671088640 --tmpfs /tmp --ro-bind "$here" /tmp/package --ro-bind "$here/../linux/web2-host-setup" /tmp/linux/web2-host-setup \
  --ro-bind "$node" /tmp/tools/node --ro-bind "$caddy" /tmp/tools/caddy --ro-bind "$bee" /tmp/tools/bee \
  --ro-bind "$here/bee-proxy.mjs" /tmp/tools/bee-proxy.mjs --ro-bind "$here/viewer-pieces.mjs" /tmp/tools/viewer-pieces.mjs \
  --chdir /tmp --clearenv --setenv PATH /usr/sbin:/usr/bin:/sbin:/bin --setenv HOME /tmp \
  /usr/bin/python3 -B /tmp/package/test_install_writer.py "$@"
