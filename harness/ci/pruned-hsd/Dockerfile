# Disposable regtest only. Build from the narrow context assembled by stage.sh.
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
