# Pirate operators

This is the software for running an independent Pirate community on a server of your own. The owner publishes songs. Members sign in with a [MOSS account](https://account.megaeth.com/), post videos and follow the feed. Study, Karaoke, Dance, Live, Rewards and a Telegram bot are optional. The owner chooses them before setup, and only the bot can be added later.

One Linux server runs the site. The community's identity and its posts are recorded on MegaETH testnet, chain `6343`, and its songs and videos are stored on IPFS through the owner's Filebase account. Hosted Cloudflare Workers register a community, check its songs and publish its posts.

## State

Version 1 runs on a test network. Use test keys and test tokens with it. Two features cost real money, which a person pays from their own wallet: paid Live spends xBZZ and xDAI on Gnosis, and an `.eth` name needs an Ethereum transaction.

A setup needs a release, a signing site and a registrar from people who run them, and there is no public contact for outside teams yet. The guide says [what you receive and from whom](docs/BARE-SERVER-GUIDE.md#what-you-receive-and-from-whom), and [what has not been shown](docs/BARE-SERVER-GUIDE.md#what-has-not-been-shown).

## Run a community

| To do this | Read |
| --- | --- |
| Set up a site on an empty server | [From a bare server to a working community site](docs/BARE-SERVER-GUIDE.md) |
| Upgrade a site, or go back | [Upgrade your community](docs/self-hosting/upgrade.md) |
| Keep an encrypted copy, because a lost server takes its accounts, records and keys with it | [Keep a copy away from the server](docs/self-hosting/community-copy.md) |
| Put that copy on a new server | [Bring a community back](docs/self-hosting/community-return.md) |

The [documentation index](docs/README.md) lists everything else.

## Community addresses

Every community has a web hostname. People sign in and post there. It can have two more names, which the owner enters during setup:

- a Handshake name of two labels, such as `club.example-name`, which redirects to the hostname;
- an ENS name, such as `your-name.eth`, which opens a page for listening.

An upgrade can add a missing name. No upgrade changes or removes one. All addresses share one identity on the chain, the same posts and the same rules for being found, so a new name never makes a new community.

An operator must also be able to start with only a Handshake name or only an ENS name, without a web hostname. That is a requirement and is unfinished: it is not settled how the site proves its origin at sign-in without a hostname.

## What is in this repository

| Folder | Content |
| --- | --- |
| `apps/web` | The community site in SolidJS, its Storybook, and the page that an ENS name opens |
| `apps/community-wizard` | The setup pages that the owner opens on a new server |
| `apps/managed-moderation` | The Cloudflare stack of the hosted Workers |
| `services` | The server side of the site and of the hosted Workers |
| `packages` | The parts that they share, such as publishing, recognition, Study, Karaoke, Dance, media and rewards |
| `contracts` | The Solidity contracts for MegaETH |
| `deploy/linux` | Installation, upgrade and operation of the server |
| `deploy/bee-writer` | The storage writer for Live |
| `harness` | Operator commands, release building, helpers for CI and local stand-ins for outside services |
| `test`, `fixtures`, `schema` | The root tests and their data |
| `docs` | Guides, specifications and accepted limits |

## Develop

You need Node.js 24, Foundry 1.9.0, `ffmpeg`, `ffprobe` and `openssl`. [AGENTS.md](AGENTS.md) has the rules for changes, tests and merges, for people too.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix apps/web
npm ci --ignore-scripts --prefix apps/community-wizard
forge build
npm run build --prefix apps/community-wizard
```

```sh
npm run typecheck                       # the root; apps/web has its own
node --test test/<name>.test.ts         # one root test
npm run demo:live                       # the site on this computer, with stand-ins; prints how to open it
npm run storybook --prefix apps/web     # its screens, one by one
```

Tests run the real handlers, cryptography, WebSockets and databases with a local chain. Outside providers and payment services are stand-ins and say so. Keys in `fixtures` and `test` are public and must never hold funds.

### Every root check on one computer

`npm run check` runs the type check, all root tests, the Solidity tests and the acceptance run. The root tests alone take about three hours, so let GitHub run them, unless you need them here. Two of them need Docker and are skipped without it.

Some tests start a real HTTPS server and need Caddy 2.11.9 with a fixed digest. `harness/ci/install-caddy.sh` downloads and checks it. It wants a folder as `RUNNER_TEMP` and a file as `GITHUB_ENV`, and writes the two Caddy variables below to that file. The tests also need two private folders, one of them under `/run`, where `XDG_RUNTIME_DIR` normally is.

```sh
export TMPDIR="$(mktemp -d)"
export PIRATE_TEST_RUN_PARENT="$(mktemp -d "$XDG_RUNTIME_DIR/pirate-root-tests.XXXXXXXX")"
export PIRATE_CADDY_BINARY=/path/to/caddy
export PIRATE_CADDY_SHA256=a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf
npm run check
```

### On GitHub

A draft pull request onto `main` runs the type checks and the root tests near its change. Once it is ready for review, everything runs: the root tests in 14 parts without network access, a fresh setup as an ordinary user, an upgrade with a real Docker daemon, the Solidity tests and the acceptance run, and the suites Web, Study, Karaoke and Wizard. A change to the server image also runs a check of its certificates. `release-ready` is green only when all of it is.

Four long browser journeys are in no suite: `paired-wizard`, `paired-hns`, `paired-ens` and `mounted-listen`. Run one with `node --test test/lab/<name>.ts`. They need Chromium from Playwright and the variables above.

To run chosen tests on a branch, see [Run named tests on a branch](docs/draft-runs.md). The workflow `release-build.yml` [builds a release](deploy/linux/README-web2-release-build.md#build-on-github) from a commit on `main`.

## Sources and license

Some files began as copies from earlier applications. [Where copied source comes from](docs/source-provenance.md) lists them. Nothing here imports or calls those applications.

No license has been added to this repository. The wallet pages in `apps/web/src/wallet/established` came with the AGPL, which is kept beside them in `LICENSE.upstream`.
