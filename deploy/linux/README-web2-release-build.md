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
5. Verified Web2 OCI recipe and optional build-and-smoke. The tool renders the base recipe with `completeImageRecipe` against the pinned `deploy/linux/backend-pins.json` product digest (`docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39`), verifies both the candidate `backend-pins.json` and the rendered recipe match that exact pin (including `COPY --chmod=0644` for the CA bundle, `chmod 0755 /etc/ssl /etc/ssl/certs`, and `USER 1000:1000`), and replaces only the default `ENTRYPOINT` line with `ENTRYPOINT ["<installedReleasePath>/toolchain/node"]` and `CMD ["<installedReleasePath>/full-launch.mjs","<planDirectory>/web2-launch.json"]`. In `recipe-only` mode, Docker is never executed and the manifest records `executed: false`, `qualification: "UNRUN"`, and `imageId: null`. In `build-and-smoke` mode (which explicitly requires `oci.imageTag`), the runner stages a dedicated temporary OCI context containing only `Dockerfile` and the verified `release/` tree (never leases, raw logs, or builder inputs), builds with `--network=none` and `--iidfile`, inspects the resulting image ID for `User`, `Entrypoint`, and `Cmd`, checks in its history that no later step stored the release files again, and executes the non-root `1000:1000` read-only CA traversal and read smoke check.
6. Exclusive private outputs. Outputs (`release-primary.tar`, `release-paired.tar`, `Dockerfile`, and `release-build-manifest.json`) are written exclusively (`O_EXCL`, mode `0600`) inside a fresh mode-`0700` `outputs.outputDirectory`.

## Docker image store

`build-and-smoke` needs a Docker daemon with the classic image store. Before the first of the two builds, and before creating any output, the tool runs `docker info` once. `recipe-only` never contacts Docker.

With the containerd image store, `docker build` reports the digest of an OCI manifest or index. A shipment is bound to the digest of the image config, so the receiver would refuse it. The destination host may use either store. This limit applies only to the build.

| Error | Meaning |
| --- | --- |
| `web2_release_build_oci_store_unsupported` | The daemon uses the containerd store. |
| `web2_release_build_oci_store_unrecognized` | The daemon is neither `overlay2` nor the containerd store, or its answer was unreadable. |
| `web2_release_build_oci_store_check_*` | `docker info` failed. The suffix says how, for example `spawn_failed`, `exit_failed` or `timeout`. |
| `web2_release_build_oci_files_repeated` | A build step after the copy of the release stored files in the image again. The image would be larger than it needs to be. |

The first two also print a fixed `guidance` text. By default, use a build machine whose daemon passes this check:

```sh
docker info --format '{{.Driver}} {{json .DriverStatus}}'
```

It must print `overlay2` with no `driver-type` row. The tool always uses the local default daemon and ignores `DOCKER_HOST` and Docker contexts. Changing the store of an existing daemon hides the images and containers in the other store, so prefer a separate build machine. Afterwards, run the same configuration again and export with `docker image save` and the manifest's `imageId`, as described in [the shipment guide](../../docs/self-hosting/web2-release-shipment.md#prepare-the-shipment-on-the-build-side).

### Build on a containerd engine with an external classic export

If the build machine must use the containerd store, add `"classicExport": "external"` to `oci`, next to `"mode": "build-and-smoke"`. It is refused on a classic engine, on any unrecognized store and in `recipe-only` mode.

The build and smoke check then run as usual, but the digest Docker reports is for the build only. The tool writes `classic-export-required.json` in place of `release-build-manifest.json`, with `imageId: null` and `qualification: "CLASSIC_EXPORT_REQUIRED"`. Neither the packer nor the receiver accepts that record.

Next, produce a classic export of the same image by a method your operator approves. This tool does not make it. It must be an untagged `docker image save` in the format of a classic daemon, with an OCI index and uncompressed layers. A plain `docker image save` from the containerd store will usually have compressed layers and be refused. Then qualify it:

```json
{
  "schema": "pirate.linux-web2-classic-export-request/1",
  "outputDirectory": "<outputs.outputDirectory>",
  "recordSha256": "<SHA-256 of classic-export-required.json>",
  "imageTar": "<absolute path of the export, mode 0600>",
  "imageSha256": "<SHA-256 of the export>"
}
```

```sh
node deploy/linux/web2-release-build-cli.ts --qualify-classic-export /absolute/path/to/request.json
```

This never contacts Docker. It hashes every layer and compares the layers, the platform and the whole container configuration with the image that was built and tested. If they match, it writes `release-build-manifest.json` with the config digest as `imageId`, and packing continues as usual with the same `image.tar`. The packer refuses any other file, even one with the same image ID. The smoke check ran on the containerd copy. It is not repeated on the export.

| Error | Meaning |
| --- | --- |
| `web2_classic_export_record_mismatch` | `recordSha256` is not the digest of the record. |
| `web2_classic_export_layers_mismatch` | The export contains other files than the tested image. |
| `web2_classic_export_platform_mismatch` | The operating system, architecture, variant, OS version or OS features differ. |
| `web2_classic_export_config_mismatch` | A container setting differs, such as the user, command or stop timeout, or the export has a setting this tool does not know. |
| `web2_classic_export_record_invalid` | The record is incomplete or was written by an older version of this tool. Build again. |
| `web2_classic_export_already_qualified` | The manifest exists. It is never replaced. |
| `oci_tar_*` | The export is not in the required format or does not match `imageSha256`. |

## Build on GitHub

The `Release build` workflow runs [`harness/ci/build-release.sh`](../../harness/ci/build-release.sh) for one merge commit on main, if CI passed for it or for its pull request with the same files. GitHub's runners use the classic image store, so no external export is needed. It offers the six release files and the operator tools archive for 7 days, and shows the release digest on the page of the run. It has no secrets and signs nothing. Review the digest before use. [Host setup](../../docs/self-hosting/host-setup.md) and the [upgrade](../../docs/self-hosting/upgrade.md) need only the six files and that digest.

With `offer`, started from main, a last job also makes a public pre-release `release-<commit>` with the six files, the two files of the operator tools and `release-download.py`. It refuses a trial, a commit whose checks did not pass and a commit that was offered before, so it never replaces a file. It then downloads the release again without a token, and shows the three digests to give to the owner on the page of the run. The page of the release does not show them. Only people who can write to this repository can start the workflow. They can also edit a release later. The digest that the owner got by another route is what protects the server then, not the page. The repository setting for immutable releases would stop later edits too.

A rebuild of the same commit gives the same `release-primary.tar`, receiver and operator tools archive. The image records its build time, so `image.tar`, `bootstrap-body.json`, the manifest and `shipment.json` differ in every build. Take all six files from one run. The installed release path is `/srv/pirate/releases/<first 8 digits of the commit>`.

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
