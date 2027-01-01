# Pirate operators

Pirate operators is the standalone, pre-launch implementation of independently operated Pirate communities. It contains the Solid community client, Linux/Web2 installation path, Worker services, MegaETH testnet contracts, publication pipeline, and local acceptance harness.

An operator must be able to start a community with a Web2 domain, a Handshake TLD alone, or an ENS (.eth) name alone. The HNS and ENS paths must work without the operator supplying a Web2 domain. The first operator release can qualify either HNS-only or ENS-only setup and add the other after its installed checks pass. The interactive origin and its proof for these paths are open design decisions. See the [community address requirements and delivery plan](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md#community-address-requirements).

The Linux release installs a community on its own server, and the owner finishes it in a web Wizard. On test servers with ordinary domains it has been installed, upgraded and brought back from a copy, songs and a video were posted, and a test prize was drawn, claimed and paid. Not proven yet on a real server: a community whose main address is a Handshake name, and publishing the `.eth` page of any community. Spaces remain deferred.

This is testnet software, and nothing here is qualified for production. Do not use real funds, production credentials or mainnet chain IDs. There are three exceptions, which a person pays from their own wallet: the storage of a paid Live on Gnosis, the Ethereum fee for an `.eth` name, and the HNS fee for a change of a Handshake name. A [copy](docs/self-hosting/community-copy.md) kept away from the server can [bring a community back](docs/self-hosting/community-return.md) after the server is lost, but not what is newer than the copy. So do not post anything here that exists nowhere else.

## Repository layout

- `apps/web` — Solid community client and static/IPFS release tooling.
- `apps/community-wizard` — operator setup wizard for the Linux/Web2 journey.
- `apps/creator-spike` — isolated creator-wallet testnet spike; not a pilot dependency.
- `services` and `packages` — community runtime, publication, learning, media, reward, and protocol implementation.
- `contracts` — MegaETH application contracts and interfaces.
- `deploy` — Linux installation and ingress packaging.
- `docs` — current contracts, deferred designs, evidence, and archived lane history; start with [docs/README.md](docs/README.md).
- `harness` and `test` — local integration and acceptance harnesses.

## Development

Use Node.js 24.15 or a later Node.js 24 release, Foundry 1.9.0, and ffmpeg/ffprobe. The root integration tests also require a pinned Caddy 2.11.9 executable, private `TMPDIR` scratch space, and a private `PIRATE_TEST_RUN_PARENT` directory under `/run`. `.github/workflows/local.yml` contains the verified Caddy download and hash-check commands; the required executable SHA-256 is `a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf`.

From the repository root, the unsharded local check is:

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

Hosted CI does not run that unsharded command in its network namespace. It runs four root-test shards through `harness/ci/run-root-tests.mjs`; each shard creates both private scratch directories inside the namespace. The CI-shaped command for one shard is:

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

The root check runs TypeScript, root integration tests, Solidity tests, and the repeatable acceptance harness. Hosted CI additionally runs the Web, Study, Karaoke, Wizard, and Creator suites before `release-ready` can pass; a draft pull request runs only type checks and the tests near its change. Local acceptance uses real handlers, cryptography, WebSockets, SQLite persistence, and Anvil; external providers and payment services are explicit simulations. Fixture keys are public test material only.

## Current documentation

- [From a bare server to a working community site](docs/BARE-SERVER-GUIDE.md): start here to set up a site. You also need a [MOSS account](https://account.megaeth.com/) as the owner’s wallet.
- [Documentation index](docs/README.md)
- [Web2 release plan](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md)
- [Linux Web2 first-song installation](docs/self-hosting/linux-web2-first-song.md)
- [Hosted Wizard contract](docs/web2-onboarding-linux-wizard.md)
- [Application contract inventory](docs/contracts/inventory.md)
- [First-song runtime](docs/first-song-runtime.md)
- [Owner-only MegaETH song publication](docs/megaeth-song-publication.md)

Alchemy.run owns selected managed Cloudflare resources; Infisical is the service-secret source. Use `cf` for diagnostics only where it does not change Alchemy-owned resources. Do not add Wrangler configuration.

PROVENANCE.json records copied source provenance. There is no runtime dependency on api-next or the previous React application.

## License

Pirate operators is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). Third-party code keeps its own license. Those texts are in `deploy/linux/UPSTREAM-LICENSE-MIT`, `deploy/linux/WORKERD-LICENSE` and `apps/web/src/wallet/established/LICENSE.upstream`.

The Solidity files are under the same license, although their first line says `SPDX-License-Identifier: UNLICENSED`. That line is part of what the compiler hashes into the bytecode, and setup compares the deployed contracts with those hashes, so changing it would break the check.
