# Fresh Linux Web2 release shipment

Choose the installed paths before the paired build. Use two separate absolute
directories, for example `/opt/pirate/releases/gen1` and
`/var/lib/pirate/state/configuration`. Neither may contain the other.
Every component of `oci.installedReleasePath` and `oci.planDirectory`, including
their parents, must use only ASCII letters, digits, underscores and hyphens.
Use single slashes with no trailing slash. A period anywhere in these paths
will fail, including in `/srv/example.club/gen1`. The restriction does not
apply to the name of the configuration file or the shipment inbox.

The build reports `web2_release_build_release_path_invalid` or
`web2_release_build_plan_directory_invalid`. If the packer reports
`shipment_pack_refused` or the receiver reports `shipment_refused`, check these
paths against the reviewed build and the host configuration. Those errors
can also indicate other failed checks. When one of the receiver's own checks
failed, its message also has a `code`, such as `image_id_mismatch`. Without a
`code` the failure was unexpected, and the message says nothing more about it. To change an installed path, rebuild
with the corrected configuration and review the new shipment.

[Set up a new host](host-setup.md) runs the receiver and every later step on this
page with one command. The packer also prints `setupSha256`, the digest of that
command's program in the release.

This handoff starts with a reviewed [paired build](../../deploy/linux/README-web2-release-build.md)
in `build-and-smoke` mode. It ends with one verified release directory and the
unsigned `bootstrapBody` for [host provisioning](../../deploy/linux/README-web2-host-provision.md).
Use a fresh Linux amd64 destination. No checkout, earlier installation, system
Node, registry, signing material or daemon access is needed by the receiver.
The upgrade preparation and installed inspection commands require prior state.

## Authority and ordering

An administrator loading an image alone cannot make the service work. The
retired installation used separate administrator image handling and a launcher
that gave selected non-root children Docker access. The direct foreground
command and the exact system unit emitted by `web2-host-provision.ts` supply
no such entitlement. The unit sets a non-root user. The verified boot selector
spawns the packaged service under the caller's identity.

A fresh private Wizard can listen before binding. Installation preparation
calls `web2-runtime-binding.ts` to authenticate the enrolled host. The local
controller runs the pinned Docker client against the selected socket for
daemon identity, resource inventory and host fingerprint checks. After
approval, `web2-local-installation.ts` records start intent and the controller
checks the existing private bridge, creates with `--pull=never` and
`--restart=no`, inspects and starts. Before listening on restart the service
revalidates the retained binding. Ordinary approved restart checks original
resource identities and starts stopped containers. A prepared plan alone
cannot authorize a start. Missing resources after a recorded intent require
reconciliation.

Control of a normal rootful Docker daemon effectively grants host root
authority, as the [Docker post-installation guidance](https://docs.docker.com/engine/install/linux-postinstall/)
explains. Require a separately reviewed host policy and actual evidence for
the intended foreground command and unattended service lifetimes only.
No blanket account membership or privilege changes belong here. Keep the
daemon socket out of the application container. Rootless Docker and a narrower
control interface remain unqualified. Check bridge ownership and lifecycle,
daemon identity, effective container configuration and restart separately.

## Prepare the shipment on the build side

Use the approved source revision and independently reviewed pins. Keep one
writer. Use canonical absolute paths, private operator-owned directories
(`0700`) and regular single-link files (`0600`). Use fresh destinations for
each attempt. Keep partial results for reconciliation.

1. Retain the builder's two original output directories and result directory.
   Review the source head, tree, raw manifest SHA-256 and actual smoke result.
   The packer relies on that manifest for normalized input equality. It
   independently hashes both archives and both raw inventories and checks
   each inventory against its own artifact record. The two raw inventories
   may have different build paths.
2. A separately authorized operator inspects the exact manifest image ID on
   the build engine. Require Linux amd64, user `1000:1000`, the release Node
   entrypoint and the two launch arguments below. Use the standard
   `docker image save "$IMAGE_ID"` output stream by full ID into an exclusively
   created private file. Retain the command result and independently pin its
   raw SHA-256. Never substitute a tag, the image ID or the release tar hash
   for this transport hash. No export or load is performed by the tools here.
3. Independently pin `deploy/linux/web2-release-shipment-cli.py`. Review a
   private pack input with this shape. All SHA-256 values are lowercase bare
   hex except Docker image IDs, which include `sha256:`.

```json
{
  "result": "/build/result",
  "primary": "/build/first",
  "paired": "/build/second",
  "imageTar": "/export/image.tar",
  "output": "/outbox/cut",
  "sourceHead": "<40 hex>",
  "sourceTree": "<40 hex>",
  "manifestSha256": "<64 hex>",
  "imageSha256": "<64 hex>",
  "receiverSha256": "<64 hex>"
}
```

```sh
node deploy/linux/web2-release-shipment.ts --config /review/pack.json
```

The default v1 output contains `release-primary.tar` once for both byte-identical
builds, `release-build-manifest.json`, `image.tar`, `bootstrap-body.json` and
`web2-release-shipment-cli.py`. The last file written is `shipment.json`, which
binds the other five names, sizes and SHA-256 values. The unsigned bootstrap
contains the file, authored source and execution maps. Build inputs, temporary
paths, graph, roles, mode map, signatures and receipts stay outside it.

For an approved Bee shipment, add `beePayload` to the pack input with the
absolute private path to the reviewed Linux amd64 Bee 2.8.5 binary. This
selects `pirate.web2-release-shipment/2`. The index also binds
`bee-2.8.5-linux-amd64`, a non-executable file at mode `0400`.
Keep the other six files at `0600`. The receiver remains a Python file
in each inbox. Obtain its exact SHA-256 and the index SHA-256 independently
for each release. A v1-only receiver cannot verify v2. Never replace the
receiver inside an already indexed shipment or use the inbox to approve
its own receiver.

Independently review the output descriptor and receiver digests against the
approved cut. The pack summary alone cannot establish provenance or validate
the saved image layout. Use the same offline verification below on the lab
output before admitting transfer. Retain the original records unchanged.

## Receive and verify before loading

Copy exactly six files for v1 or seven for v2, including `shipment.json`,
into an exclusively created private inbox. Preserve the specified modes. Recheck
the source and destination bytes against the external review. Preserve a
partial inbox and start another exclusive attempt if transfer is interrupted.
Keep the inbox under exclusive custody until final readback. In a clean shell
with the reviewed absolute inbox path and pins, stop at the first failure.

```sh
set -eu
receiver="$inbox/web2-release-shipment-cli.py"
printf '%s  %s\n' "$receiver_sha256" "$receiver" | /usr/bin/sha256sum --check -
printf '%s  %s\n' "$shipment_sha256" "$inbox/shipment.json" | /usr/bin/sha256sum --check -
/usr/bin/python3 -I -B "$receiver" verify "$inbox" "$shipment_sha256"
```

For v2 also compare `beeBinarySha256` with the reviewed binary digest.
For a fresh v2 installation, the full `bindingPolicyBody.liveClient` must
include that `binarySha256` and the verified index digest as `shipmentSha256`.
A fresh v1 import refuses a client selection. For an existing installation,
follow [successor preparation](../../deploy/linux/README-web2-upgrade-prepare.md)
after verification. The `import` and `check` actions below require generation one.

Use Python 3.11 or newer with the standard library. Verification checks the
single untagged Docker save manifest, config hash against the image ID,
platform, user and launch arrays. If present, the OCI index must select one
untagged manifest with the same config digest. The external transport pin
covers every archive byte. This inspection neither executes layers nor
establishes daemon acceptance. The current receiver expects uncompressed tar
containers up to 32 GiB each and the builder's deterministic GNU release tar.

Separately authorized administration owns the engine operation. Record the
selected daemon and pre-load inventory, confirm the intended ID is absent,
and recheck the exact export SHA-256 immediately before one standard
`docker image load --input "$inbox/image.tar"`. Read back the same daemon,
inventory delta and full ID immediately afterward. If the response is lost,
preserve the evidence and reconcile the observed delta before any further
action. Do not repeat the load or adopt unrelated images.

Use only the following projection of `docker image inspect` for the approved
ID. Store the single JSON object in a new private file outside the inbox,
review and pin its raw bytes independently. Do not retain the full environment.

```sh
docker image inspect --format '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"User":{{json .Config.User}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}}}' "$IMAGE_ID"
```

## Promote the fresh release

Use the reviewed host-provision config outside the inbox. Copy the unsigned
bootstrap object exactly into `bootstrapBody`. Review and pin the entire config
separately. Keep it private. The importer compares only the fields involved
in this handoff. Provisioning and the issuer independently validate the rest.
Account for the actual serialized sizes of the complete config, requests,
signed envelopes and local installation file within each 16 MiB reader limit.

The manifest's `installedReleasePath` is the bootstrap and graph release root.
The source root is its `source` child. The graph schema and migration paths
are `workerd.capnp` and `migration-plan.json` at that root. The separate
`planDirectory` is the binding directory and configuration state root.
Require the same installation identity throughout. The application target
must use the inspected image ID and user, with the following effective argv
in order.

1. `<installedReleasePath>/toolchain/node`
2. `<installedReleasePath>/full-launch.mjs`
3. `<planDirectory>/web2-launch.json`

Mount the entire configuration directory read-only exactly once, with both
source and target equal to `planDirectory`. The launcher reads both
`web2-launch.json` and its sibling `web2-original.json`. A single-file mount
leaves the original plan unavailable. Do not overlay the directory with
parent or child mounts. Any release mount must be the identical read-only
release root. The application has one
loopback mapping. Its host port must match the HTTPS upstream on `127.0.0.1`
and its container port must match the graph listener on `0.0.0.0` or `*`.
The separate target configuration digest still requires real engine readback.

Run as the intended non-root service reader with a private parent for the
absent release root. Exclude checkout and dependency ancestors. Repeat the
external pin checks above before each invocation.

```sh
/usr/bin/python3 -I -B "$receiver" import "$inbox" "$shipment_sha256" \
  "$provision" "$provision_sha256" "$inspect" "$inspect_sha256"
```

The receiver preflights `release/` and refuses a top-level
`release/node_modules` entry even when empty. The packaged dependencies under
`release/source/node_modules` and `release/toolchain/node_modules` remain
part of the verified tree. The receiver writes checked members into a new
private sibling staging directory. It ignores archive ownership, preserves
`0400` for the backend, `0444` for ordinary files and `0555` for directories and
executables. It verifies the full tree, then makes it durable with one checked
`syncfs(2)` instead of a sync per file. Only then does it promote with Linux
`renameat2(RENAME_NOREPLACE)`, sync the parent directory and verify the final
tree again. Any sync failure refuses the import. Linux 5.8 or newer is required,
because older kernels do not report writeback errors from `syncfs(2)`. The sync
covers the whole filesystem, so other heavy writes there can delay it. Even
an empty existing destination is refused. No code from the release runs.

If the parent directory sync fails, the complete verified release is already at
its path but no receipt is written, and a power loss could still undo the
rename. `check` compares bytes and does not repeat that sync.

Capture exit status and the JSON receipt outside the release and inbox.
A missing receipt leaves completion uncertain. Preserve the original attempt
and any staging directory. For an existing destination use the same pinned
arguments with `check` instead of `import` for read-only comparison. Matching
bytes alone cannot establish authorship, authorize adoption or recreate a
missing receipt. Reconcile with the original custody evidence before continuing.

The receipt reports `daemonChecked=false`. It binds offline inputs and the
observed action only. It cannot authenticate the inspect producer, endorse
the target, issue signatures or establish service readiness. After separate
review use the verified packaged Node and loader for the existing provision
and issuer commands. Keep sign-off for private pairing, live application
readback, unattended restart and recovery separate.
