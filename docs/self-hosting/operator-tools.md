# Operator tools without a source checkout

The server release does not contain the commands that run on the operator's machine. A second archive, `operator-tools.tar.gz`, holds them for Linux x86-64. It carries the commands, every module and package they load, the compiled contracts and the official Node 24.18.1. Its folders match the repository, so each command in the other guides works as written from the top of the unpacked folder.

## Use the archive

Get the archive from the release builder with `operator-tools.json`. By another route, get the SHA-256 of the archive. If the release is public, both files are beside it at `https://github.com/pirate-social-club/pirate-operators/releases/download/release-<commit>/`, and `curl -fLO -C - <address>` downloads one and continues after a broken line. Never take the SHA-256 from that page. Compare `sourceHead` and `sourceTree` with the same fields in `release-build-manifest.json`. They replace `git rev-parse` and `git status`, because there is no repository to ask.

```sh
sha256sum operator-tools.tar.gz
tar -xzf operator-tools.tar.gz
cd operator-tools
sha256sum -c --quiet --strict SHA256SUMS
export PATH="$PWD/bin:$PATH"
node harness/launch-digest.ts record --file "$FILE" --sha256 "$SHA256"
```

Unpack it once, to a path that you will keep. The registration package records that path and the digest of the installed deployment packages, and closing registration needs both unchanged. Do not run `npm` in the folder, move it or edit it.

The machine also needs `/usr/bin/flock`, `jq`, `curl` and `python3`, and a signed-in `infisical` command. It needs no Git, Foundry, npm or Node.

The archive does not hold `operator-signing-helper-cli.ts`. The operator of a signing site packages, deploys and checks that site from a source checkout, as [its own page](operator-signing-helper-cli.md) describes, and gives you the site's origin and `closureSha256`. The command needs a retained dependency tree in that person's home folder and the `alchemy` program, and the archive has neither.

`managed-install-cli.ts --action prebundle` runs from the archive without a network. It produces the same Worker file as the source that the archive was packed from. For a site with a Handshake main address, use [`--action prebundle-collector`](managed-worker-prebundle.md#release-builder) instead.

[Setup with one start](launch-setup.md) and [the publishing handoff](launch-break.md) run from the same operator folder. They also need the system SSH client and the administrator’s previously verified host key.

## Pack the archive

Do this once per release, in the clean checkout that built it. Install the root packages there, because the packer itself uses them, and compile the contracts with `forge build`. `OUTPUT` must not exist, and its parent must be a private folder outside the checkout.

`NODE` is the `node` binary of the official Node 24.18.1 for Linux x86-64, and `NPM` is an `npm-cli.js`. Both are absolute paths.

```sh
node harness/linux-full-target/operator-tools.ts --head "$HEAD" --tree "$TREE" \
  --contracts "$PWD/out" --node "$NODE" --npm "$NPM" --output "$OUTPUT"
```

The command refuses changed or untracked source, and compiled contracts that do not match the Solidity source. It refuses a Node binary whose SHA-256 is not the one in the source, and it never packs the Node that runs it.

The packages in the archive come from `npm ci`, which the command runs with the pinned Node and both committed lock files in a new folder inside `OUTPUT`. It runs no install scripts and reads no npm settings of yours. Nothing is packed from the checkout's own `node_modules`. The install downloads from the npm registry into an empty cache, and npm compares each package with the integrity hash in the lock.

The command leaves the archive, its record and the unpacked copy in `OUTPUT`. It changes nothing in the server release or its manifest.

## Test the archive

This test starts every packaged command from a newly unpacked archive, with an empty home folder and no network, checkout or other Node. It needs `/usr/bin/bwrap`. Without the variable the test is skipped.

```sh
OPERATOR_TOOLS_ARCHIVE="$OUTPUT/operator-tools.tar.gz" node --test test/operator-tools-smoke.test.ts
```
