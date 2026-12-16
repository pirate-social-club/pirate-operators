# Offline Paired Web2 Release Build and OCI Recipe Verification

This document describes `deploy/linux/web2-release-build.ts` and `deploy/linux/web2-release-build-cli.ts`. The tool runs two fresh serial Linux Web2 builds (`profile: "web2-first-song/1"`), verifies reproducibility across normalized build inputs, on-disk release bytes, exact file permissions, lockfiles, and deterministic GNU tar archive bytes, and renders and verifies the Web2 OCI launch recipe.

## Choose the installed directories

Use two distinct, non-nested absolute paths for `oci.installedReleasePath` and
`oci.planDirectory`. Each path component must match `[A-Za-z0-9_-]+`. Use one
slash between components and no trailing slash. Check the parents too.
For example, `/opt/releases/v1.2` fails while `/opt/releases/v1-2` is valid.
This check runs even in `recipe-only` mode. An invalid path produces
`web2_release_build_release_path_invalid` or
`web2_release_build_plan_directory_invalid`. The configuration filename
itself can contain a period.

## Verification Pipeline

1. Private configuration. The CLI reads a single mode-`0600` JSON file inside a mode-`0700` directory via `--config <absolute-path>`. No secrets are accepted in argv, printed to stdout/stderr, or written into the manifest.
2. Lockfile stability. Before build 1, between build 1 and build 2, and after build 2, the tool hashes `package-lock.json`, `apps/web/package-lock.json`, and `apps/community-wizard/package-lock.json` under `sourceRoot` and refuses any drift. It also binds the root lockfile hash to `source/package-lock.json` inside each built release tree.
3. Paired fresh builds. The tool invokes `buildLocalInstallationCandidate` serially into two distinct non-overlapping fresh output directories with distinct operation IDs. For each build, it checks that raw `build-inputs.json` SHA-256 equals `built-artifacts.json` `inventorySha256`, normalizes only actual per-build path fields (preserving repo-relative `actorModules.source`), walks the on-disk `release/` tree without following symlinks, enforces `release-tree-modes.ts` (`0400` for `source/backend.ts`, `0555` for directories and executables including `toolchain/node` and `workerd`, `0444` for all other files including `toolchain/ca-certificates.crt`, never writable), and compares every file digest, mode, `sourceHashes`, `execution`, and normalized inventory across both builds.
4. Deterministic tar archives. Using pinned `/usr/bin/tar` with a sanitized environment and no shell (`--format=gnu --sort=name --owner=0 --group=0 --numeric-owner --mtime=UTC 1970-01-01 --preserve-permissions`), the tool archives both `release/` trees independently and requires identical raw archive SHA-256 bytes.
5. Verified Web2 OCI recipe and optional build-and-smoke. The tool renders the base recipe with `completeImageRecipe` against the pinned `deploy/linux/backend-pins.json` product digest (`docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39`), verifies both the candidate `backend-pins.json` and the rendered recipe match that exact pin (including `COPY --chmod=0644` for the CA bundle, `chmod 0755 /etc/ssl /etc/ssl/certs`, and `USER 1000:1000`), and replaces only the default `ENTRYPOINT` line with `ENTRYPOINT ["<installedReleasePath>/toolchain/node"]` and `CMD ["<installedReleasePath>/full-launch.mjs","<planDirectory>/web2-launch.json"]`. In `recipe-only` mode, Docker is never executed and the manifest records `executed: false`, `qualification: "UNRUN"`, and `imageId: null`. In `build-and-smoke` mode (which explicitly requires `oci.imageTag`), the runner stages a dedicated temporary OCI context containing only `Dockerfile` and the verified `release/` tree (never leases, raw logs, or builder inputs), builds with `--network=none` and `--iidfile`, inspects the resulting image ID for `User`, `Entrypoint`, and `Cmd`, and executes the non-root `1000:1000` read-only CA traversal and read smoke check.
6. Exclusive private outputs. Outputs (`release-primary.tar`, `release-paired.tar`, `Dockerfile`, and `release-build-manifest.json`) are written exclusively (`O_EXCL`, mode `0600`) inside a fresh mode-`0700` `outputs.outputDirectory`.

## CLI Usage

```sh
node deploy/linux/web2-release-build-cli.ts --config /absolute/path/to/release-build-config.json
```

### Example Configuration (Redacted)

```json
{
  "schema": "pirate.linux-web2-release-build/1",
  "build": {
    "sourceRoot": "/var/lib/pirate/checkout",
    "head": "<40-hex-commit-sha>",
    "tree": "<40-hex-tree-sha>",
    "installationId": "inst-web2-1",
    "hostPidNamespace": "pid:[4026531836]",
    "backend": "/var/lib/pirate/prereqs/backend.ts",
    "assets": "apps/web/dist",
    "wizardDist": "/var/lib/pirate/prereqs/wizard-dist",
    "workerd": "/var/lib/pirate/prereqs/workerd",
    "workerdSha256": "<64-hex-sha256>",
    "schema": "/var/lib/pirate/prereqs/workerd.capnp",
    "schemaSha256": "<64-hex-sha256>",
    "migrationsFile": "/var/lib/pirate/prereqs/migrations.json",
    "actorsFile": "/var/lib/pirate/prereqs/actors.json",
    "seconds": 600
  },
  "pairedOutputs": {
    "primaryOutputDirectory": "/var/lib/pirate/builds/run-a",
    "pairedOutputDirectory": "/var/lib/pirate/builds/run-b",
    "primaryOperationId": "web2-build-20261215-a",
    "pairedOperationId": "web2-build-20261215-b"
  },
  "oci": {
    "imageBase": "docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39",
    "uid": 1000,
    "gid": 1000,
    "installedReleasePath": "/opt/pirate/releases/gen2",
    "planDirectory": "/var/lib/pirate/state/configuration",
    "mode": "recipe-only"
  },
  "outputs": {
    "outputDirectory": "/var/lib/pirate/release-manifests/run-001"
  }
}
```

## Limitations

In `recipe-only` mode, no OCI build or container smoke test is executed; `qualification` remains `UNRUN` until an operator runs `build-and-smoke` or builds and verifies the image separately. Neither mode signs release approvals, host policies, or controller commitments; external approval and upgrade preparation remain separate steps.
