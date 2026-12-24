#!/usr/bin/env bash
set -euo pipefail
case $1 in
  comparing) echo Y | sudo tee /sys/module/overlay/parameters/redirect_dir;;
  touching) echo N | sudo tee /sys/module/overlay/parameters/redirect_dir;;
esac
if [[ $1 == containerd ]]; then f='{"features":{"containerd-snapshotter":true}}'; else f='{"storage-driver":"overlay2","features":{"containerd-snapshotter":false}}'; fi
echo "$f" | sudo tee /etc/docker/daemon.json; sudo systemctl restart docker
uname -r; docker info --format 'STORE {{.Driver}} {{json .DriverStatus}} {{.ServerVersion}}'
base=$(sed -n 's/.*imageBase": *"\([^"]*\)".*/\1/p' deploy/linux/backend-pins.json); docker pull -q "$base"
w=$(mktemp -d); r=$w/release; mkdir -p "$r/toolchain" "$r/source/deep/er"
cp /etc/ssl/certs/ca-certificates.crt "$r/toolchain/"
for n in $(seq 1000); do head -c 20000 /dev/urandom >"$r/source/deep/$n"; done
echo b >"$r/source/backend.ts"; cp /bin/ls "$r/toolchain/node"
find "$r" -type f -exec touch -d @0 {} +
chmod -R a-w,a+rX "$r"; find "$r" -type f -exec chmod 444 {} +; chmod 400 "$r/source/backend.ts"; chmod 555 "$r/toolchain/node"; find "$r" -type d -exec chmod 555 {} +
p=/srv/pirate/releases/abcd1234
recipe() { printf 'FROM %s\nCOPY --chmod=0644 release/toolchain/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt\nRUN mkdir -p /etc/ssl/certs && chmod 0755 /etc/ssl /etc/ssl/certs\nCOPY --chown=1000:1000 release/ %s/\n%sUSER 1000:1000\n' "$base" $p "$1"; }
recipe "RUN chmod -R a-w $p"$'\n' >$w/old; recipe "" >$w/none; recipe "RUN chmod a-w $p"$'\n' >$w/top
for k in old none top; do
  docker build -q --no-cache --network=none -t t:$k -f $w/$k $w >/dev/null
  c=$(docker create t:$k true); docker export $c >$w/$k.tar; docker rm $c >/dev/null
  python3 - $w/$k.tar >$w/$k.list <<'P'
import sys,tarfile,hashlib
for m in sorted(tarfile.open(sys.argv[1]),key=lambda m:m.name):
    print(m.name,m.type,oct(m.mode),m.uid,m.gid,int(m.mtime) if m.isfile() else "-",m.size,m.linkname)
P
  mkdir $w/x$k; sudo tar -xf $w/$k.tar -C $w/x$k srv etc/ssl; (cd $w/x$k; sudo find . -type f -print0 | sort -z | sudo xargs -0 sha256sum) >$w/$k.sha
  echo "== $1 $k: size $(docker image inspect -f '{{.Size}}' t:$k), saved $(docker save t:$k | wc -c)"
  docker history --no-trunc --human=false --format '{{.Size}} {{.CreatedBy}}' t:$k | head -6 | cut -c1-150
done
for k in none top; do echo "== $1 old against $k"; diff $w/old.list $w/$k.list && echo same list; cmp $w/old.sha $w/$k.sha && echo same bytes; done
