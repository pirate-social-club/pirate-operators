#!/usr/bin/env bash
# Called only by the hosted branch trial, with an empty inherited environment.
set -euo pipefail
umask 022
[[ $EUID != 0 && $# == 4 && $1 == /* && ! -e $1 && $2 =~ ^[0-9a-f]{40}$ ]]
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == x86_64 ]]
recipe=$(realpath "$(dirname "$0")")
work=$(mktemp -d /tmp/hsd-ubuntu.XXXXXXXX)
readonly output=$1 recipe work
cleanup() {
  if [[ -d $work/disposable ]]; then
    sudo -u nobody rm -rf -- "$work/disposable/"{compile,home,chain}
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
cd "$work"
chmod 755 .
export HOME=$work/home GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
mkdir -m 700 "$HOME" "$HOME/.gnupg"
mkdir bundle node headers src
printf '%s\n' "$2" "$3" "$4" > run-id

# Authenticate the detached release list with the supplied signing fingerprint.
signer=DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7
dist=node-v24.18.1-linux-x64.tar.xz
headers=node-v24.18.1-headers.tar.xz
download() {
  curl -qfsS --proto '=https' --max-time 180 -o "$2" "$1"
}
download https://raw.githubusercontent.com/nodejs/release-keys/HEAD/gpg/pubring.kbx "$work/release.kbx"
for file in SHASUMS256.txt SHASUMS256.txt.sig "$dist" "$headers"; do
  download "https://nodejs.org/dist/v24.18.1/$file" "$file"
done
gpg --batch --no-options --no-default-keyring --keyring "$work/release.kbx" \
  --no-auto-key-retrieve --status-fd=1 --verify SHASUMS256.txt.sig SHASUMS256.txt \
  > status 2> "$HOME/verify.log"
awk -v key="$signer" '
  $2 == "VALIDSIG" {count++; if ($3 != key) bad=1}
  $2 ~ /^(EXPKEYSIG|EXPSIG|REVKEYSIG|BADSIG|ERRSIG|KEYREVOKED|KEYEXPIRED|SIGEXPIRED)$/ {bad=1}
  END {exit (count != 1 || bad)}
' status
printf '%s  %s\n' \
  d6c664df3f3f61458e8c277585571328522d705166723a7c7823a9253a4d15a0 "$dist" \
  38d44792ec2bee82aca52dbe166979a146f5e75e09ee35e0c0b017b8e2db7c48 "$headers" > expected
awk -v a="$dist" -v b="$headers" '$2 == a || $2 == b' SHASUMS256.txt | sort | cmp - <(sort expected)
sha256sum -c expected
tar -xJf "$dist" -C node --strip-components=1
tar -xJf "$headers" -C headers --strip-components=1
export PATH="$work/node/bin:$PATH"
printf '%s\n' "$signer" > signer
sha256sum "$dist" "$headers" SHASUMS256.txt SHASUMS256.txt.sig release.kbx > sources

rev=9f013c1cb7f92edf94db69fbd69daf34adf655fb
git init -q source
timeout 240 git -C source -c fetch.fsckObjects=true fetch -q --depth=1 --no-tags \
  https://github.com/handshake-org/hsd.git "$rev"
[[ $(git -C source rev-parse 'FETCH_HEAD^{commit}') == "$rev" ]]
[[ $(git -C source rev-parse "$rev:package.json") == 480a4988a2e04e1e9234dc131ff0bee6f045434b ]]
[[ $(git -C source rev-parse "$rev:package-lock.json") == 220d09da205e5e998f8ead7920f3fe951dd867ec ]]
git -C source archive "$rev" -- bin/hsd lib LICENSE package.json package-lock.json | tar -C src -xf -
for file in package.json package-lock.json; do
  [[ $(git hash-object "src/$file") == "$(git -C source rev-parse "$rev:$file")" ]]
done
git -C source rev-parse "$rev" "$rev:package.json" "$rev:package-lock.json" > revision
node "$recipe/inventory.mjs" inputs
npm --version > npm-version
(cd src && npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --no-update-notifier)

# Signed Noble indexes and unpacked development files only. No host package changes.
mkdir -p lists/partial libs
printf 'deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu %s main universe\n' \
  noble noble-updates noble-security > ubuntu.list
printf 'Dir::Etc::Parts "-"; Dir::Etc::Main "-";\n' > apt.conf
apt=(env APT_CONFIG="$work/apt.conf" apt-get -o Dir::Etc::sourcelist="$work/ubuntu.list"
  -o Dir::Etc::sourceparts=- -o Dir::State::lists="$work/lists" -o Dir::Cache="$work"
  -o APT::Update::Error-Mode=any)
"${apt[@]}" update
"${apt[@]}" download libgmp-dev libgmp10 libunbound-dev libunbound8
for deb in *.deb; do
  dpkg-deb -x "$deb" libs
  sha256sum "$deb" >> sources
done
dpkg-query -W gcc g++ make python3 libc6 libstdc++6 > tools
lib=$work/libs/usr/lib/x86_64-linux-gnu

# A fresh namespace per phase. Only setup runs as root. Kill all descendants
# when PID 1 exits. The build user cannot write the inputs, recipe or bundle.
mkdir disposable
sudo chown nobody:nogroup disposable
offline() {
  sudo /usr/bin/unshare --net --pid --fork --kill-child --mount-proc \
    /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/bin /bin/bash -euc '
      ip link set lo up
      exec setpriv --reuid=nobody --regid=nogroup --clear-groups --no-new-privs \
        --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
        env -i HOME="$PWD/disposable/home" TMPDIR="$PWD/disposable/home" \
          PATH="$PWD/node/bin:/usr/bin:/bin" LC_ALL=C TZ=UTC LD_LIBRARY_PATH="$1" \
          /bin/bash -euo pipefail -c "$2"
    ' isolate "$lib" "$1"
}
offline '
  mkdir "$HOME"
  cp -R src disposable/compile
  export CPATH="$PWD/libs/usr/include:$PWD/libs/usr/include/x86_64-linux-gnu"
  export LIBRARY_PATH="$LD_LIBRARY_PATH"
  export CFLAGS="-march=x86-64 -mtune=generic" CXXFLAGS="-march=x86-64 -mtune=generic"
  for native in bcrypto bdb goosig unbound; do
    node node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild \
      --nodedir="$PWD/headers" --directory="disposable/compile/node_modules/$native"
  done
'
node "$recipe/inventory.mjs" pack
archive=hsd-ubuntu-24.04-x64.tar.gz
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=ustar \
  -C payload -cf - opt | gzip -n > "bundle/$archive"
(cd bundle && sha256sum "$archive" inventory.json > SHA256SUMS)
mkdir extracted
tar -xzf "bundle/$archive" -C extracted
diff -qr --no-dereference payload extracted
cp "$recipe/smoke.mjs" .
offline '
  mkdir disposable/chain
  export HOME="$PWD/disposable/chain" TMPDIR="$PWD/disposable/chain"
  export LD_BIND_NOW=1 NODE_BACKEND=native PATH=/usr/bin:/bin
  exec timeout -k 5 90 extracted/opt/node/bin/node --no-global-search-paths smoke.mjs
'
(cd bundle && sha256sum --strict -c SHA256SUMS && cat SHA256SUMS)
mv -T bundle "$output"
