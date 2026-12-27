#!/bin/bash
# Review candidate. Dedicated, empty Ubuntu Server cloud image 24.04 amd64,
# serial 20261213. Requires an independent out-of-band console, private IPv4,
# deny-all ingress and enforced peer separation upstream BEFORE first boot.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT
umask 077
state=/var/lib/hns-bootstrap
data=/var/lib/hns-chain
name=hns-validator
phase=platform
id=
finish() {
  rc=$?
  if ((rc != 0)); then
    echo "HNS setup failed at $phase. Do not retry or erase data." >&2
    if [[ $id =~ ^[a-f0-9]{64}$ ]]; then
      docker update --restart=no "$id" >/dev/null || echo 'Check restart policy manually.' >&2
      docker stop -t 180 "$id" >/dev/null || echo 'Stop unconfirmed. Isolate VM.' >&2
    fi
  fi
  exit "$rc"
}
trap finish EXIT

main() {
  [[ $EUID == 0 && $(uname -m) == x86_64 && $(dpkg --print-architecture) == amd64 ]]
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 ]]
  grep -qx 'build_name: server' /etc/cloud/build.info
  grep -qx 'serial: 20261213' /etc/cloud/build.info
  [[ $(cat /proc/1/comm) == systemd ]]
  for path in "$data" "$state" /etc/systemd/system/hns-ingress.service /usr/local/sbin/hns-status /var/lib/docker /etc/docker/daemon.json \
              /usr/local/sbin/hns-filter-ready /etc/systemd/system/docker.service.d; do
    [[ ! -e $path && ! -L $path ]]
  done
  if getent passwd 62000 || getent group 62000; then exit 1; fi
  free=$(df -B1 --output=avail /var/lib | tail -1)
  (( free >= 120000000000 ))
  mkdir -m 700 "$state"
  cd "$state"
  phase=ingress
  systemctl mask --now ssh.socket ssh.service
  # No change to getty, local users, console login or provider recovery.
  phase=packages
  export DEBIAN_FRONTEND=noninteractive
  mkdir -p lists/partial
  for suite in noble noble-updates noble-security; do
    echo "deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261215T000000Z/ $suite main universe"
  done > frozen.list
  apt=(apt-get -o Dir::Etc::sourcelist="$state/frozen.list" -o Dir::Etc::sourceparts=-
       -o Dir::State::lists="$state/lists" -o APT::Update::Error-Mode=any
       -o APT::Get::AllowUnauthenticated=false -o Acquire::AllowInsecureRepositories=false
       -o DPkg::Lock::Timeout=180)
  timeout 600 "${apt[@]}" update
  timeout 900 "${apt[@]}" install -y --no-install-recommends --no-remove nftables git docker.io docker-buildx
  dpkg-query -W > packages
  phase=firewall
  cat > input.nft <<'NFT'
table inet hns_input {
  chain incoming {
    type filter hook input priority -10; policy drop;
    iifname "lo" accept
    ct state established,related accept
    udp sport 67 udp dport 68 accept
  }
  chain transit {
    type filter hook forward priority -10; policy drop;
    ct state established,related accept
    iifname "docker0" accept
  }
}
NFT
  cat > /etc/systemd/system/hns-ingress.service <<'UNIT'
[Unit]
Description=Local input filter for the dedicated validator
DefaultDependencies=no
After=local-fs.target
Before=network-pre.target docker.service shutdown.target
Wants=network-pre.target
Conflicts=shutdown.target
[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /var/lib/hns-bootstrap/input.nft
RemainAfterExit=yes
[Install]
WantedBy=sysinit.target
UNIT
  chmod 644 /etc/systemd/system/hns-ingress.service
  cat > /usr/local/sbin/hns-filter-ready <<'FILTER'
#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
systemctl is-active --quiet hns-ingress.service
nft list chain inet hns_input incoming | grep 'policy drop' >/dev/null
nft list chain inet hns_input transit | grep 'policy drop' >/dev/null
FILTER
  chmod 700 /usr/local/sbin/hns-filter-ready
  mkdir -m 755 /etc/systemd/system/docker.service.d
  cat > /etc/systemd/system/docker.service.d/50-hns-ingress.conf <<'DEPEND'
[Unit]
BindsTo=hns-ingress.service
After=hns-ingress.service
[Service]
ExecStartPre=/usr/local/sbin/hns-filter-ready
DEPEND
  chmod 644 /etc/systemd/system/docker.service.d/50-hns-ingress.conf
  systemctl daemon-reload
  systemctl enable --now hns-ingress.service
  /usr/local/sbin/hns-filter-ready
  systemctl enable --now docker.service
  systemctl is-active --quiet docker.service
  containers=$(docker ps -aq)
  [[ -z $containers ]]
  docker buildx version
  phase=source
  rev=9f013c1cb7f92edf94db69fbd69daf34adf655fb
  meta=480a4988a2e04e1e9234dc131ff0bee6f045434b
  lock=220d09da205e5e998f8ead7920f3fe951dd867ec
  export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
  git init -q source
  timeout 300 git -C source -c fetch.fsckObjects=true fetch --no-tags --depth=1 https://github.com/handshake-org/hsd.git "$rev"
  [[ $(git -C source rev-parse 'FETCH_HEAD^{commit}') == "$rev" ]]
  [[ $(git -C source rev-parse "$rev:package.json") == "$meta" ]]
  [[ $(git -C source rev-parse "$rev:package-lock.json") == "$lock" ]]
  mkdir context
  git -C source archive "$rev" -- bin lib package.json package-lock.json | tar -C context -xf -
  [[ $(git hash-object context/package.json) == "$meta" ]]
  [[ $(git hash-object context/package-lock.json) == "$lock" ]]
  chmod -R a+rX context/bin context/lib context/package*.json
  phase=build
  cat > context/Dockerfile <<'RECIPE'
# Candidate derived from 8642324670301b796202658bec51e969e4c464ab, harness/ci/pruned-hsd/Dockerfile.
FROM docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39 AS dependencies
# Slim may lack the system CA bundle. Verify the archive with the pinned
# runtime's roots before using the same bundle for apt's first requests.
RUN node -e 'const ca = require("node:tls").rootCertificates.join("\n"); \
    require("node:fs").writeFileSync("/tmp/roots.pem", ca); \
    require("node:tls").connect(443, "snapshot.debian.org", {servername: "snapshot.debian.org", ca}, function () { this.end(); });'
# Keep signed Release metadata and package hash verification on.
RUN rm -f /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list && \
    echo 'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian/20261101T000000Z/ bookworm main' > /etc/apt/sources.list && \
    apt-get -o Acquire::https::CaInfo=/tmp/roots.pem -o APT::Update::Error-Mode=any update && \
    apt-get -o Acquire::https::CaInfo=/tmp/roots.pem install --no-install-recommends -y ca-certificates libgmp10 libunbound8 && \
    rm -rf /var/lib/apt/lists/* /tmp/roots.pem

FROM dependencies AS compile
RUN apt-get update -o APT::Update::Error-Mode=any && \
    apt-get install --no-install-recommends -y g++ make python3 libgmp-dev libunbound-dev
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
RUN --network=none npm_config_nodedir=/usr/local npm rebuild --offline bcrypto bdb goosig unbound
COPY bin ./bin
COPY lib ./lib

FROM dependencies AS trial
WORKDIR /opt/trial
COPY --from=compile /src ./node_modules/hsd
USER 1000:1000
RUN --network=none node -e 'const a = require("node:assert/strict"); a.equal(require("hsd/package.json").version,"8.0.0"); a.equal(require("hsd/lib/protocol/networks").regtest.type,"regtest"); require("hsd/lib/node/fullnode"); require("node:fs").accessSync("node_modules/hsd/bin/hsd")'
ENTRYPOINT ["node"]
CMD ["--version"]
RECIPE
  sha256sum context/Dockerfile > recipe.sha256
  DOCKER_BUILDKIT=1 timeout 2700 docker build --load --platform linux/amd64 --iidfile image.id --tag hns-local:bootstrap context
  image=$(cat image.id)
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]]
  [[ $(docker image inspect --format '{{.Id}}' hns-local:bootstrap) == "$image" ]]
  [[ $(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image") == "$image linux/amd64" ]]
  phase=readback
  cat > /usr/local/sbin/hns-status <<'STATUS'
#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT
/usr/local/sbin/hns-filter-ready
systemctl is-active --quiet docker.service
df -h /var/lib/hns-chain
cd /var/lib/hns-bootstrap
id=$(cat container.id)
[[ $id =~ ^[a-f0-9]{64}$ ]]
[[ $(docker inspect -f '{{.Image}} {{.State.Running}} {{len .HostConfig.PortBindings}}' "$id") == "$(cat image.id) true 0" ]]
# Manual observation allows restart history. Setup passes the required policy.
expected=
if (( $# )); then
  [[ $# == 1 && ( $1 == no || $1 == unless-stopped ) ]]
  expected=$1
fi
check_state() {
  observed=$(docker inspect -f 'service={{.State.Status}} restarts={{.RestartCount}} policy={{.HostConfig.RestartPolicy.Name}}' "$id")
  if [[ -n $expected && $observed != "service=running restarts=0 policy=$expected" ]]; then
    printf 'Unexpected startup state (expected running, zero restarts, policy=%s): %s\n' "$expected" "$observed" >&2
    exit 1
  fi
}
check_state
printf '%s\n' "$observed"
timeout 12 docker exec -i "$id" node --input-type=module - <<'READ'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
let local = false;
for (const file of ['tcp','tcp6','udp','udp6']) {
  for (const line of readFileSync('/proc/net/' + file,'utf8').trim().split('\n').slice(1)) {
    const [,address,,state] = line.trim().split(/\s+/);
    const [ip,hex] = address.split(':');
    const port = parseInt(hex,16);
    if (file.startsWith('tcp') && state !== '0A') continue;
    assert.ok(![12039,12038,44806].includes(port));
    if (file.startsWith('tcp') || [5349,5350,12037].includes(port))
      assert.equal(ip, '0100007F');
    if (file === 'tcp' && port === 12037) local = true;
  }
}
let reply;
try {
  reply = await fetch('http://127.0.0.1:12037/', {redirect:'error', signal:AbortSignal.timeout(5000)});
} catch (error) {
  if (!local && error.cause?.code === 'ECONNREFUSED') {
    console.log('HNS_RPC_NOT_LISTENING');
    process.exitCode = 75;
  } else throw error;
}
if (reply) {
  assert.equal(reply.status, 200);
  const {version,network,chain,pool} = await reply.json();
  assert.equal(version, '8.0.0');
  assert.equal(network, 'main');
  assert.equal(chain.options.spv, false);
  assert.equal(chain.options.prune, true);
  assert.equal(pool.inbound, 0);
  assert.equal(pool.public.listen, false);
  assert.ok(Number.isSafeInteger(chain.height) && chain.height >= 0);
  assert.match(chain.tip, /^[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(chain.progress) && chain.progress >= 0 && chain.progress <= 1);
  assert.ok(Number.isSafeInteger(pool.outbound) && pool.outbound >= 0);
  assert.ok(local);
  const body = await fetch('http://127.0.0.1:12037/block/' + chain.tip,
    {redirect:'error', signal:AbortSignal.timeout(5000)});
  assert.equal(body.status, 200);
  const block = await body.json();
  assert.equal(block.hash, chain.tip);
  assert.equal(block.height, chain.height);
  assert.ok(Number.isSafeInteger(block.time) && block.time > 0);
  console.log(JSON.stringify({network,version,height:chain.height,tip:chain.tip,tipUTC:new Date(block.time*1000).toISOString(),
    progress:chain.progress,outbound:pool.outbound}));
}
READ
# Catch changes during successful requests before arming or reporting success.
if [[ -n $expected ]]; then check_state; fi
STATUS
  chmod 700 /usr/local/sbin/hns-status
  phase=create
  mkdir -m 700 "$data"
  chown 62000:62000 "$data"
  id=$(docker create --name "$name" --network bridge --pull=never --restart=no \
    --user 62000:62000 --env HOME=/chain --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --mount "type=bind,src=$data,dst=/chain" --cap-drop ALL --security-opt no-new-privileges \
    --stop-signal SIGINT --stop-timeout 180 --log-opt max-size=5m --log-opt max-file=3 \
    --entrypoint node "$image" node_modules/hsd/bin/hsd --network=main \
    --memory=false --prefix=/chain --prune=true --checkpoints=false --no-wallet=true \
    --listen=false --upnp=false --host=127.0.0.1 --http-host=127.0.0.1 --http-port=12037 \
    --ns-host=127.0.0.1 --rs-host=127.0.0.1 --cors=false --log-file=false --log-level=warning)
  [[ $id =~ ^[a-f0-9]{64}$ ]]
  echo "$id" > container.id
  phase=start
  [[ $(docker inspect -f '{{.Image}}' "$id") == "$image" ]]
  docker start "$id" >/dev/null
  phase=health
  for ((i=0; i<24; i++)); do
    sleep 5
    if sample=$(/usr/local/sbin/hns-status no); then
      break
    else
      rc=$?
      if [[ $rc != 75 || ${sample##*$'\n'} != HNS_RPC_NOT_LISTENING ]]; then
        echo "HNS readback rejected at sample $((i+1)) (exit $rc)." >&2
        exit 1
      fi
      echo "HNS RPC not listening at sample $((i+1))." >&2
    fi
  done
  (( i < 24 ))
  sleep 12
  /usr/local/sbin/hns-status no
  phase=persistence
  docker update --restart=unless-stopped "$id" >/dev/null
  [[ $(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$id") == unless-stopped ]]
  /usr/local/sbin/hns-status unless-stopped
  echo 'Local service responded. Sync and source independence still require verification.'
}
main
