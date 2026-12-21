# Operator tools without a source checkout

The server release does not contain the commands that run on the operator's machine. A second archive, `operator-tools.tar.gz`, holds them for Linux x86-64. It carries the commands, every module and package they load, the compiled contracts and Node. Its folders match the repository, so each command in the other guides works as written from the top of the unpacked folder.

## Use the archive

Get the archive from the release builder with `operator-tools.json`. By another route, get the SHA-256 of the archive. Compare `sourceHead` and `sourceTree` with the same fields in `release-build-manifest.json`. They replace `git rev-parse` and `git status`, because there is no repository to ask.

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

`managed-install-cli.ts --action prebundle` runs from the archive without a network. It produces the same Worker file as the source that the archive was packed from.

## Pack the archive

Do this once per release, in the clean checkout that built it, with the same Node. Install the locked packages at the root and in `apps/community-wizard`, and compile the contracts with `forge build`. `OUTPUT` must not exist, and its parent must be a private folder outside the checkout.

```sh
node harness/linux-full-target/operator-tools.ts --head "$HEAD" --tree "$TREE" \
  --contracts "$PWD/out" --output "$OUTPUT"
```

The command refuses changed or untracked source, and compiled contracts that do not match the Solidity source. It leaves the archive, its record and the unpacked copy in `OUTPUT`. It changes nothing in the server release or its manifest.
