# Pirate operators

Run a music community on your own server. You publish songs and videos, and visitors can listen without signing in.

## Install a community

Self-service installation is still in testing. There is no approved public install command yet. Wait before renting a server or buying a name. The current setup still needs help with registration, publishing and song recognition.

The planned starting point is a songs-only site on a domain or subdomain whose DNS you control. This path still needs a full installation test. In the current setup, the choices about activities and comments are permanent.

The plan uses one terminal. Your usual SSH login will include `-o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L localhost:8789:127.0.0.1:8789` before the destination. You’ll paste one verified block, leave that login open and follow the private link in your browser. Never enter a sudo password on the page.

- Use a fresh Ubuntu 24.04 x86-64 VPS with systemd, Python 3.11 or later, curl and CA certificates. Plan for at least 40 GB of disk. CPU and memory minimums are unmeasured.
- You need a public IPv4 address for the site, outbound HTTPS and unused TCP ports 80 and 443 open to visitors. Plan for an interactive SSH login as a regular user with sudo and port forwarding. If your provider only offers root, wait before renting. Creating a separate locked account from that login has only been tested in simulation. IPv6-only hosting is unsupported. SSH through NAT or over IPv6 still needs a real installation test. Local port 8789 must be free.
- Keep access to your [MOSS account](https://account.megaeth.com/) and its passkey. This account controls the site permanently. The current setup also needs a dedicated Filebase account with an IPFS RPC token for the bucket. An S3 key won’t work. Songs-only installations skip ElevenLabs speech setup; activities require an ElevenLabs key with Speech to Text, Forced Alignment and User read permissions.
- For your first song, prepare three MP3 files of up to 25 MB each. You need the full mix, instrumental and vocals, with permission to publish them.
- Allow for server, domain and provider charges. Shared service pricing and test token funding are unsettled. Registration uses MegaETH testnet (chain 6343). Wallet approvals are public.
- Allow time for DNS changes. In assisted tests, waiting for the network to mark a block safe took about 2 to 10 minutes. There is no measured time for a full independent install. Check a pending approval before signing or paying again.

Handshake setup still needs independent testing. Setup with only an `.eth` name has not been built. Changing a Handshake record costs HNS and can take hours. Setting an `.eth` Content record costs an Ethereum fee. Optional paid Live uses real xBZZ and xDAI on Gnosis. Keep production credentials and other real funds off this test system. Keep your original media elsewhere. Recovery after server loss is unsupported.

## For developers

### Repository layout

- `installer` — [release verification and offline installation checks](installer/README.md).
- `apps/web` — Solid community client and static/IPFS release tooling.
- `apps/community-wizard` — operator setup wizard for the Linux/Web2 journey.
- `apps/creator-spike` — isolated creator-wallet testnet spike; not a pilot dependency.
- `services` and `packages` — community runtime, publication, learning, media, reward, and protocol implementation.
- `contracts` — MegaETH application contracts and interfaces.
- `deploy` — Linux installation and ingress packaging.
- `docs` — current contracts, deferred designs, evidence, and archived lane history; start with [docs/README.md](docs/README.md).
- `harness` and `test` — local integration and acceptance harnesses.

### Local checks

Use Node.js 24.15 or a later Node.js 24 release, Foundry 1.9.0, and ffmpeg/ffprobe. The root integration tests also require a pinned Caddy 2.11.9 executable, private `TMPDIR` scratch space, and a private `PIRATE_TEST_RUN_PARENT` directory under `/run`. `.github/workflows/local.yml` contains the verified Caddy download and hash-check commands; the required executable SHA-256 is `a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf`.

Run the unsharded local check from the repository root.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix apps/web
npm ci --ignore-scripts --prefix apps/community-wizard
forge build
(
  set -eu
  runtime_dir=${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR must be set}
  case $runtime_dir in
    /run/*) ;;
    *) echo "XDG_RUNTIME_DIR must be under /run" >&2; exit 1 ;;
  esac
  if [ ! -d "$runtime_dir" ] || [ ! -O "$runtime_dir" ] || [ ! -w "$runtime_dir" ]; then
    echo "XDG_RUNTIME_DIR must be a writable user-owned directory" >&2
    exit 1
  fi
  TMPDIR="$(mktemp -d)"
  PIRATE_TEST_RUN_PARENT="$(mktemp -d "$runtime_dir/pirate-root-tests.XXXXXXXX")"
  export TMPDIR PIRATE_TEST_RUN_PARENT
  PIRATE_CADDY_BINARY=/path/to/caddy \
  PIRATE_CADDY_SHA256=a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf \
  npm run check
)
```

If `XDG_RUNTIME_DIR` is absent, provision a user-owned mode-0700 directory under `/run` and use that path in place of `$runtime_dir`. Do not use a root-owned parent for the ordinary local check.

Hosted CI does not run that unsharded command in its network namespace. It runs four root-test shards through `harness/ci/run-root-tests.mjs`. Each shard creates both private scratch directories inside the namespace. Run one shard with the same isolation as CI.

```sh
TEST_SHARD=1/4 \
PIRATE_CADDY_BINARY=/path/to/caddy \
PIRATE_CADDY_SHA256=a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf \
sudo --preserve-env=PATH,HOME,TEST_SHARD,PIRATE_CADDY_BINARY,PIRATE_CADDY_SHA256 \
  unshare --net bash -c '
    set -euo pipefail
    ip link set lo up
    TMPDIR="$(mktemp -d)"
    PIRATE_TEST_RUN_PARENT="$(mktemp -d /run/pirate-root-tests.XXXXXXXX)"
    export TMPDIR PIRATE_TEST_RUN_PARENT
    node harness/ci/run-root-tests.mjs
  '
```

Set `TEST_SHARD` to `1/4`, `2/4`, `3/4`, or `4/4`. The shard runner writes `.local/root-tests-<shard>.xml`. The image-runtime container probe and the upgrade with a real Docker daemon are separate CI jobs, not part of those root shards.

The root check runs TypeScript, root integration tests, Solidity tests, and the repeatable acceptance harness. Hosted CI additionally runs the Web, Study, Karaoke, Wizard, and Creator suites before `release-ready` can pass. A draft pull request runs only type checks and the tests near its change. Local acceptance uses real handlers, cryptography, WebSockets, SQLite persistence, and Anvil. External providers and payment services are explicit simulations. Fixture keys are public test material only.

### Technical references

- [Assisted bare-server installation](docs/BARE-SERVER-GUIDE.md) documents the existing operator workflow.
- [Documentation index](docs/README.md)
- [Web2 release plan](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md)
- [Linux Web2 first-song installation](docs/self-hosting/linux-web2-first-song.md)
- [Hosted Wizard contract](docs/web2-onboarding-linux-wizard.md)
- [Application contract inventory](docs/contracts/inventory.md)
- [First-song runtime](docs/first-song-runtime.md)
- [Owner-only MegaETH song publication](docs/megaeth-song-publication.md)

Alchemy.run owns selected managed Cloudflare resources. Infisical is the service-secret source. Use `cf` for diagnostics only where it does not change Alchemy-owned resources. Do not add Wrangler configuration.

PROVENANCE.json records copied source provenance. There is no runtime dependency on api-next or the previous React application.

## License

Pirate operators is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). Third-party code keeps its own license. Those texts are in `deploy/linux/UPSTREAM-LICENSE-MIT`, `deploy/linux/WORKERD-LICENSE` and `apps/web/src/wallet/established/LICENSE.upstream`.

The Solidity files are under the same license, although their first line says `SPDX-License-Identifier: UNLICENSED`. That line is part of what the compiler hashes into the bytecode, and setup compares the deployed contracts with those hashes, so changing it would break the check.
