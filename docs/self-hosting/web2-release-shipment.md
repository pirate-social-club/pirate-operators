# Release shipment

A release shipment is the set of files from which a server installs one release. The release builder packs it once. [Host setup](host-setup.md) checks it, loads the image and installs the release with one command. The [reference](../BARE-SERVER-REFERENCE.md#copy-and-verify-the-release) has the same steps by hand.

This page is for the person who packs a shipment, and for anyone who wants to know what the receiver checks.

The receiver is the Python program `web2-release-shipment-cli.py`, which is one of the files. It uses only the standard library and runs as an ordinary user with a private inbox. It needs no checkout, no Node, no registry and no signing key. It never contacts Docker and never runs code from the release.

## Prepare the shipment on the build side

Start from a reviewed [paired build](../../deploy/linux/README-web2-release-build.md) in `build-and-smoke` mode. The two [installed directories](../../deploy/linux/README-web2-release-build.md#choose-the-installed-directories) are fixed there. To change one, build again and pack a new shipment.

1. Keep the two output directories and the result directory of the builder. Compare the source commit, the source tree, the SHA-256 of `release-build-manifest.json` and the smoke result with the reviewed build.
2. Export the image by its full ID, which is `oci.imageId` in the manifest, with `docker image save "$IMAGE_ID"` into a new private file. Take the SHA-256 of that file. Never export by a tag, because the receiver refuses a tagged image. After an [external classic export](../../deploy/linux/README-web2-release-build.md#build-on-a-containerd-engine-with-an-external-classic-export), use exactly the file that was qualified.
3. Write the pack request. All directories must be private (`0700`) and all files `0600`, owned by you and without links. `output` must not exist yet.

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

`receiverSha256` is the digest of `deploy/linux/web2-release-shipment-cli.py` in the reviewed commit. All digests are lowercase hex without a prefix.

```sh
node deploy/linux/web2-release-shipment.ts --config /review/pack.json
```

The packer hashes both archives and both build inventories again, compares them with the manifest and writes six files: `release-primary.tar`, `image.tar`, `release-build-manifest.json`, `bootstrap-body.json`, `web2-release-shipment-cli.py` and, last, `shipment.json`. That index holds the size and SHA-256 of the other five. `bootstrap-body.json` is the unsigned release record that the host issuer signs later.

It prints `shipmentSha256`, `receiverSha256`, `imageId` and `setupSha256`, the digest of the setup program in the release. Give them to the operator by another route than the files. If anything is wrong it prints only `shipment_pack_refused`. Keep a partial `output` for comparison and pack again into a new one.

Run `verify` as below on the result before you hand it over. The digests that the packer prints do not show that the saved image is right.

### Shipment with a Bee program

This kind is only for a site whose signed policy has a `liveClient` with a `shipmentSha256`. Paid Live does not use it. Host setup and the one-command upgrade refuse it.

Add `beePayload` to the pack request, with the absolute path of the reviewed Bee 2.8.5 program for Linux amd64. The index then has the schema `pirate.web2-release-shipment/2` and names a seventh file, `bee-2.8.5-linux-amd64`, which must keep mode `0400`.

A new installation with this kind must carry the program's digest as `binarySha256` and the digest of `shipment.json` as `shipmentSha256` in `bindingPolicyBody.liveClient`. With six files the import refuses a policy that has a `liveClient`. For an installed site, follow [upgrading an already shipped Bee client](../../deploy/linux/README-web2-upgrade-prepare.md#upgrading-an-already-shipped-bee-client).

## Receive and verify before loading

Copy all files, including `shipment.json`, into a new private inbox, and nothing else. Keep the modes. `receiver_sha256` and `shipment_sha256` are the values that came by another route. Stop at the first failure.

```sh
set -eu
receiver="$inbox/web2-release-shipment-cli.py"
printf '%s  %s\n' "$receiver_sha256" "$receiver" | /usr/bin/sha256sum --check -
printf '%s  %s\n' "$shipment_sha256" "$inbox/shipment.json" | /usr/bin/sha256sum --check -
/usr/bin/python3 -I -B "$receiver" verify "$inbox" "$shipment_sha256"
```

`verify` checks every file against the index, the release archive against the bootstrap record and the build manifest, and the saved image against the image ID, platform, user and start command of the build. It prints one line of JSON. With seven files it also prints `beeBinarySha256`. Compare that with the reviewed program.

Each inbox must be checked by its own copy of the receiver. Never replace the receiver in a packed shipment.

`daemonChecked` is always `false`, because the receiver does not ask Docker anything. Whoever loads the image checks the daemon and the resulting image ID. If the reply to `docker image load` is lost, look at the images on that daemon before you do anything else.

## Import the release

The [reference](../BARE-SERVER-REFERENCE.md#import-the-release) has the command. `import` is only for a first installation, of generation 1. It compares these parts of the provisioning file with the shipment and leaves the rest to [host provisioning](../../deploy/linux/README-web2-host-provision.md).

- `bootstrapBody` is exactly the object in `bootstrap-body.json`, and the installation ID is the same everywhere.
- The release root, the schema path and the migration path are those of the build. The binding directory and the configuration root are the `planDirectory` of the build.
- The application container has the image ID, user and start command of the build.
- The whole configuration directory is mounted read-only, once, at its own path. A mount of the single file `web2-launch.json` is not enough, because the start also reads `web2-original.json` beside it.
- The runtime directory below `/run/` is mounted writable, once, at its own path. A mount of the release must be read-only and at its own path.
- The container has one published port, on `127.0.0.1`. The host port is the one in `ingress.upstream`, and the container port is the one in `graph.listenAddress`.

The parent of the release directory must be private, and the release directory must not exist, not even empty. No parent directory may contain `.git` or `node_modules`. Each JSON file can be at most 16 MiB.

The receiver writes the release into a new folder beside the destination, checks every file, makes it durable with one `syncfs` and then renames it without replacing anything. This needs Linux 5.8 or newer, because older kernels do not report a failed write there. Other heavy writes on the same filesystem can make it slower. A failed run removes its own folder. The next import removes a folder that an interrupted run left behind, if the folder still carries the receiver's marker.

Keep the JSON receipt. If it is missing, run the same command with `check` in place of `import`. It only compares the installed files and changes nothing. If the last sync failed, the complete release is already in place but there is no receipt, and a power loss could still undo the rename. `check` does not repeat that sync.

## Refusals

The receiver prints `{"error":"shipment_refused"}`. If one of its own checks failed, there is also a `code`, such as `image_id_mismatch` or `destination_exists`. Without a `code` the failure was unexpected, and the message says nothing more about it. The possible codes are the `SAFE_CODES` in the program.

Installed paths with a period are a common cause. The build then reports `web2_release_build_release_path_invalid` or `web2_release_build_plan_directory_invalid`.
