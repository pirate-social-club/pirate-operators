# Prepare the managed Workers once per release

The release builder can bundle the publishing and recognition Workers before
a community is selected. This saves the operator from running the compiler for
each community. The installation still checks the reviewed application digests,
authenticates the registration and recognition records, embeds the community's
configuration and binds the result to the local deployment dependencies.

## Release builder

Use the reviewed checkout, Node and locked dependencies from the
[managed install guide](managed-install.md). Set `WORKERS` to a new absolute
path ending in `.json` in a private directory outside the checkout. The file
name should use letters, digits and hyphens. Run this from the repository root.

```sh
node harness/managed-install-cli.ts --action prebundle --workers "$WORKERS"
```

This file is for sites with an ordinary web address. A site with a Handshake
main address needs a second file with its own digest. Make it with another
`WORKERS` path. Each kind of site refuses the file of the other with
`install_prebundle_entry_changed`.

```sh
node harness/managed-install-cli.ts --action prebundle-collector --workers "$WORKERS"
```

The output reports the file name and its SHA-256 digest. Include that digest
in the reviewed release manifest. The file holds the original application
code and hashes of the release sources. It contains no installation record,
provider credential, deployment approval or signing material. Rebuild on
release changes. The command refuses to overwrite an existing file.

## Installation operator

The `package` command below is for an ordinary web address. With a Handshake
main address, [the publishing handoff](launch-break.md) makes the package and
takes the second file as `workers` in its plan.

Use the same release and a private copy of its Worker file. Use a canonical
absolute path with a directory owned by the operator at mode 0700 and a
regular file at mode 0600. Set `WORKERS_SHA256` from the trusted release
manifest, independently of the received file. Set `PACKAGE_INPUT` to the
usual private package request for this installation.

```sh
node harness/managed-install-cli.ts --action package --config "$PACKAGE_INPUT" \
  --workers "$WORKERS" --workers-sha256 "$WORKERS_SHA256"
```

If you omit both Worker flags, the installer builds from source. A supplied
file that fails verification stops setup. Check the release and its digest
before proceeding. Keep each community's package, journal and signed records
separate. Never reuse a configured Worker or a prior approval.

Continue with the normal installation commitment and plan. Preflight,
creation and readback can reuse the parsed dependency graph for a single
loaded package. Each phase still checks the file set, file contents and
resolution of every package, including absent optional dependencies.

Cloud operations retain separate grants. Creation uses the bootstrap role.
After an uncertain create, recover by inspecting the original resources.
Initialization needs verified deployment evidence. Sealing additionally
requires the input signer. Attachment records the approved selection before
a separate health check confirms the live installation. The Worker file
cannot authorize any of these operations.
