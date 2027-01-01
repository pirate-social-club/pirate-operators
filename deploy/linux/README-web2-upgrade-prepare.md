# Offline Linux Web2 Upgrade Candidate Preparation and Reproducible Build Verification

This document describes `deploy/linux/web2-upgrade-prepare.ts` and its CLI entrypoint `deploy/linux/web2-upgrade-prepare-cli.ts`. The tool prepares and verifies a Linux Web2 upgrade candidate completely offline before stopping any running container or mutating installation state.

## Wizard Telegram approval

For a Wizard-managed Telegram target, put the current bot identity in `candidate.expectedTelegram` before approval. Use the string `botId` and integer `generation` from the independently verified connected bot. For a disconnected bot, use `disconnected` set to true and its integer `generation`. Only a new installation has generation zero. Derive the signed parameters digest with the same object under `expectedTelegram`. Omit that property for targets without Wizard Telegram. The unsigned operation and plan also bind the selection. Verify the generated operation is unchanged during handoff to the upgrade CLI. Preserve the effective Telegram API origin during upgrades.

## Purpose and Trust Model

The preparation tool validates an existing installation, verifies an external independent release approval, compares two independently produced candidate build bundles for reproducibility without extracting archives to disk, validates schema migration and policy continuity, checks signing admission lineage, and writes private review and execution artifacts into a fresh exclusive output directory.

All inputs are supplied through private mode-`0600` JSON files inside mode-`0700` directories. No secrets or raw key material are accepted on the command line, printed to stdout or stderr, or written into diff reports or summaries. The external release approval trust anchor must be stored outside the candidate build paths and must be cryptographically independent from the host installation trust anchor.

## A shipped release under its digest

An upgrade that changes only the version needs no approval for this server and no second build. Replace `approval`, `primaryBuild` and `pairedBuild` with `release`:

```json
"release": {
  "directory": "/private/folder/with/the/shipped/files",
  "shipmentSha256": "<the release digest that you were given>",
  "restartDeadlineAt": 1767225600000
}
```

The digest is that of `shipment.json`, as for a setup, and covers every file. CI has built the release twice and compared both builds before it shipped. The derived release must equal the shipped one. `candidate` may then hold only the release folder, the image, the containers, the window, `signingAdmissionPaths`, `expectedTelegram` and `readback`. Every other change still needs an approval. The issuer takes `--shipment <digest>` in place of `--approval-key`, and the page configuration takes `shipmentSha256` in place of `expectedTrustPublicKeySha256`. The owner's page shows the version and that digest, to compare with the release page.

## Input Verification Order

Before emitting any artifact, `prepareWeb2UpgradeCandidate` enforces the following checks in order.

1. Existing installation boot and backend configuration. The tool calls `resolveWeb2ServiceBootCommand` on `serviceConfigurationFile` (`web2-local-installation.json`) to verify the signed installed bootstrap release, its on-disk file tree, and `web2-runtime-profile.json`. It then reads the sibling `service-secrets/backend.json`, verifies its exact 17-key or 18-key schema, confirms `chainId === 6343`, and screens for forbidden embedded secrets.
2. Predecessor state and lineage. The tool refuses preparation if `web2-upgrade-journal.json` or `web2-restore-journal.json` exists or if an in-progress upgrade, renewal, or activation restart is detected via `assertNoInProgressWeb2Upgrade` and `assertNoInProgressRenewalOrActivationRestart`. It verifies `web2-original.json`, `web2-launch.json`, and `priorPolicy.currentAdmissionFile`. Because the predecessor admission is historical installation lineage rather than live authority, an expired signed predecessor (`now >= priorAdmission.expiresAt`) can still prepare a successor upgrade as long as its signature, exact keys, installation and draft bindings, exact prior generation, `issuedAt <= now`, `issuedAt < expiresAt`, and non-revocation of the original plan all hold; its digest is bound into `planDigest`. Never-bound predecessors with missing `currentAdmissionFile` are rejected. External release approval, successor policy windows, and restart deadlines remain strictly live gates. When `priorPolicy.generation` exceeds `originalPlan.generation`, the tool requires verified multi-generation lineage through `readVerifiedCompletedWeb2Upgrade` (`web2-upgrade.json`, `web2-original-native.json`, and `web2-upgrade-completed.json`). The required controller signer address is captured solely from authenticated `web2-original.json`.
3. External release approval. The tool verifies `SignedRecord<Web2ApprovedReleaseRecord>` (`pirate.web2-approved-release/1`) against the independent external `approval.trustFile` and optional public-key SHA-256 pin. It checks `issuedAt <= now < restartDeadlineAt`, confirms `candidate.issuedAt < restartDeadlineAt <= candidate.expiresAt` so no restart deadline falls outside the successor admission window, and validates scope (`installationId`, `origin`, `communityId`, `allowedPriorSourceHeads`, generation bounds), `imageId`, `installedReleaseRoot`, `requiredControllerSigner`, `targetDigest`, and `parametersDigest` (which binds `issuedAt`, `expiresAt`, `restartDeadlineAt`, mirrors, private practice, extra state roots, and `serviceSpeech` independently of the runtime clock).
4. Paired reproducible build verification without extraction. Both `primaryBuild` and `pairedBuild` must reference distinct canonical paths for `archiveFile`, `buildInputsFile`, `builtArtifactsFile`, and `builtArtifacts.output`. For each build, the tool verifies that the raw `build-inputs.json` SHA-256 equals `built-artifacts.json` `inventorySha256`, normalizes `build-inputs.json` by stripping per-build absolute path prefixes so independent build directories compare cleanly, and stream-inspects the tar or tar.gz archive in memory without extracting any files to disk.
5. Tar and gzip archive verification. The streaming archive inspector bounds decompressed tar bytes, validates POSIX USTAR/PAX headers and checksums, requires end-of-archive zero blocks, rejects dangling PAX or GNU longname headers, rejects symlinks, hardlinks, path traversal, unsafe directory paths on `typeflag 5`, duplicate paths, and any writable or special permission bits. It enforces the `release-tree-modes.ts` contract (`0400` for `source/backend.ts`, `0555` for directories and executables, `0444` for all other regular files). Because compressed tar.gz wrappers can vary in container metadata while carrying identical release content, reproducibility comparison compares the unpacked file pathset, unpacked file SHA-256 digests, unpacked POSIX modes (`fileModesDigest`), `sourceHashes` (verified bidirectionally against archive `source/` entries excluding `node_modules`), execution pins, and normalized build inputs, while also recording both raw archive SHA-256 digests in the review diff.
6. Separate lockfile binding. Because `build-local-installation.ts` includes only the root `package-lock.json` inside `source/`, the tool binds root `source/package-lock.json` from the archive and separately hashes and binds private mode-`0600` copies of `apps/web/package-lock.json` and `apps/community-wizard/package-lock.json` (in mode-`0700` directories) from both build bundles against `approval.lockfiles`.
7. Successor derivation, policy continuity, and migrations. The tool calls `deriveWeb2SuccessorInputs` and checks installation identity, state roots, durable mounts, container topology, roles, ports, user, packaged argv, reserved bindings, mirrors, feature continuity, and legacy 17-key `serviceSpeech` requirements. It cross-checks `buildInputs.migrations` and `web2Schema` overlays against the archive's `migration-plan.json`, runs `validateAppendOnlyMigrationTransition`, and executes `validateWeb2SchemaPlan` (for same-schema) or `verifyAppendOnlySchemaEquivalence` (for approved append-only profiles).
8. Checks that the update repeats after the stop. The tool reads the operator key and the drawing key and compares each with its declared address, checks the installed launch record and the managed inputs, and refuses a speech key reference that another service already uses. On a site with comments it also requires a release that carries them. These use the update's own functions and mostly its own codes, which [the upgrade guide](README-web2-upgrade.md) lists.
9. Signing admission lineage. When `signingAdmissionsFile` is supplied, the tool enforces that `full-release`, `application-release`, `host-admission`, and `install-plan` use `nextGeneration` (`priorPolicy.generation + 1`) with matching successor digests, while `publishing-activation` and `private-practice-activation` remain pinned to `originalPlan.generation` and `web2-original.json`.

## Outputs and Signing Workflow

The tool creates `outputs.outputDirectory` exclusively (mode `0700`, refusing if the directory already exists so prior plans are never overwritten or mixed) and writes four mode-`0600` JSON files:

1. `review-diff.json` (`pirate.linux-web2-upgrade-review-diff/1`) — Reviewable diff of source head/tree, generations, file change counts, lockfile digests, container changes, migration transition, reproducible build verification, signing admission lineage, and approval metadata.
2. `signing-request.json` (`pirate.linux-web2-upgrade-signing-request/1`) — Exact unsigned `successorBootstrapBody`, unsigned `successorPolicyBody`, `unsignedControllerCommitment`, `controllerCommitmentTypedData`, `requiredSigners`, `expectedSigningAdmissions`, and `planDigest`.
3. `operation-config.json` (`pirate.linux-web2-upgrade-operation/1`) — Actual `Web2UpgradeOperationConfiguration` matching `deploy/linux/web2-upgrade-cli.ts`. Any missing optional signature (`successorBootstrap`, `successorPolicy`, `controllerApproval`) is omitted rather than fabricated. When unsigned, the file is still valid for read-only `web2-upgrade-cli.ts --action status` and is refused by `--action upgrade` until external signatures are supplied and re-prepared into a fresh output directory.
4. `plan-summary.json` (`pirate.linux-web2-upgrade-prepare-summary/1`) — Compact summary recording `planDigest`, `allSignaturesSupplied`, `missingSignatures`, `controllerSignatureVerification`, `reproducibleBuild`, and `outputPaths`.

The immutable `planDigest` includes the canonical digest of the unsigned operation configuration (`controlDirectory`, `trust`, `priorPolicy`, `keyAgent`, `keyAuthenticationFile`, `rpcTransportUrl`, `policy`, `serviceConfigurationFile`, `serviceSpeech`, `readback`), so `planDigest` remains unchanged before and after signatures are added while detecting any change to execution parameters.

## CLI Usage

Run the CLI with a single private configuration path:

```sh
node deploy/linux/web2-upgrade-prepare-cli.ts --config /absolute/path/to/prepare-config.json
```

The CLI always uses wall-clock `Date.now()`, prints only the minimal summary (without filesystem paths or secrets) to stdout, and caps stderr diagnostics to safe reason codes.

### Example Configuration (Redacted)

Store this JSON in a mode-`0600` file inside a mode-`0700` directory. Omit `signedInputs` on the first pass, then add `signedInputs` and a new `outputs.outputDirectory` on the second pass once the host issuer and controller sign the outputs from `signing-request.json`.

```json
{
  "schema": "pirate.linux-web2-upgrade-prepare/1",
  "serviceConfigurationFile": "/var/lib/pirate/service/web2-local-installation.json",
  "approval": {
    "recordFile": "/etc/pirate-approvals/approved-release.json",
    "trustFile": "/etc/pirate-approvals/approval-trust.json",
    "expectedTrustPublicKeySha256": "<64-hex-spki-sha256>"
  },
  "primaryBuild": {
    "buildInputsFile": "/var/lib/pirate-builds/build-a/build-inputs.json",
    "builtArtifactsFile": "/var/lib/pirate-builds/build-a/built-artifacts.json",
    "archiveFile": "/var/lib/pirate-builds/build-a/release.tar.gz",
    "lockfiles": {
      "web": "/var/lib/pirate-builds/build-a/apps-web-package-lock.json",
      "communityWizard": "/var/lib/pirate-builds/build-a/apps-community-wizard-package-lock.json"
    }
  },
  "pairedBuild": {
    "buildInputsFile": "/var/lib/pirate-builds/build-b/build-inputs.json",
    "builtArtifactsFile": "/var/lib/pirate-builds/build-b/built-artifacts.json",
    "archiveFile": "/var/lib/pirate-builds/build-b/release.tar.gz",
    "lockfiles": {
      "web": "/var/lib/pirate-builds/build-b/apps-web-package-lock.json",
      "communityWizard": "/var/lib/pirate-builds/build-b/apps-community-wizard-package-lock.json"
    }
  },
  "candidate": {
    "installedReleaseRoot": "/opt/pirate/releases/gen-next",
    "imageId": "sha256:<64-hex-image-digest>",
    "successorContainers": [
      {
        "key": "application",
        "name": "pirate-web2-gen-next",
        "configurationDigest": "<64-hex-config-digest>"
      }
    ],
    "issuedAt": 1800000000000,
    "expiresAt": 1800007200000,
    "signingAdmissionPaths": {
      "bootstrapFile": "/var/lib/pirate/staged/signed-bootstrap.json",
      "bindingPolicyFile": "/var/lib/pirate/staged/signed-policy.json"
    }
  },
  "signingAdmissionsFile": "/var/lib/pirate/staged/signing-admissions.json",
  "outputs": {
    "outputDirectory": "/var/lib/pirate/upgrade-plans/run-001"
  }
}
```

### Computing External Approval Digests and Second-Pass Signing

The external release approver computes three binding digests from the actual candidate fields before signing `pirate.web2-approved-release/1`:

1. `fileModesDigest` is `canonicalDigest(fileModes)` where `fileModes` maps each archive-relative file path to its 4-digit octal mode string (`0400` for `source/backend.ts`, `0555` for executables, `0444` for all other files).
2. `targetDigest` is `web2TargetDigest(derivedTarget, publicIngressFrom(priorPolicy.ingress), priorPolicy.nativeRuntimeDirectory)` for the exact successor container specs, `imageId`, and `installedReleaseRoot`.
3. Compute `parametersDigest` with `canonicalDigest({ ...(expectedTelegram ? { expectedTelegram } : {}), ...(maintenanceTransition ? { maintenanceTransition } : {}), ...(dockerBinaryTransition ? { dockerBinaryTransition } : {}), ...(live ? { live } : {}), ...(telegram ? { telegram } : {}), issuedAt, expiresAt, restartDeadlineAt, mirrors, privatePractice, extraStateRoots, serviceSpeech })`. Omit absent Telegram, maintenance, Docker and Live selections. `telegram` is the opt-in described below, and `expectedTelegram` is the expected bot. Normalize the other optional fields to `null` and use the normalized service speech selection.

### Enabling Live on an installed community

For the first opt-in, supply `candidate.live` with schema
`pirate.web2-live-policy/1`, `enabled` set to true, `hostWallet`,
`swarmNodeUrl`, `swarmGatewayUrl`, `postageBatchId`, `feedKeyFile`
and optionally `nodeAuthTokenFile`. Use private file paths. Keep the
credentials out of the configuration. The release must include the
Live migrations. The scheduler must run at 60 seconds, either already
installed or approved in the same upgrade as described below.

Pin `approval.expectedTrustPublicKeySha256`. Pass the same selection to
`deriveWeb2SuccessorInputs`. Check that `target.livePolicyDigest` and
the opt-in digest in `review-diff.json` both equal `canonicalDigest(live)`.
The approval parameters include the full selection. The controller
signs the target digest. Compare the signed policy to the previous
policy. The only additional allowed origin is the HTTPS node origin.
The preparer derives it and rejects `candidate.extraAllowedOrigins`.

Preparation does not read the feed key, buy postage or check the node.
Verify custody, node readiness and postage separately before cutover.
The runner checks the private files before stopping the application.
On subsequent upgrades omit `candidate.live` to keep the signed selection.
This option cannot rotate an existing Live policy or enable a staged Bee client.
An installation with paid Live leaves it out and inherits its selection; see
[Upgrading an installation with paid Live](README-web2-upgrade.md#upgrading-an-installation-with-paid-live).

### Adding Telegram to an installed community

An upgrade never adds Telegram by itself. To add it to an installation without
it, supply `candidate.telegram` with `mode` set to `wizard-managed`. In the
same configuration set `candidate.expectedTelegram` to `disconnected` set to
true and `generation` 0.

The folder is not a choice. It is always `<state>/data/telegram`, where
`<state>` is `target.stateRoot` of the installed policy, as on a new site. You
may name it in `stateRoot`, but any other value is refused. The serving
container must have `<state>/data` itself as a writable mount, with no other
mount above or below it on that path. Setup makes that mount. The folder must
be on a disk that survives a restart, and not under `/run`.

Pin `approval.expectedTrustPublicKeySha256`. Pass the same selection to
`deriveWeb2SuccessorInputs`. The approval parameters include both objects. The
target digest does not change, so compare `addedTelegram` in `review-diff.json`
with the approved selection.

Preparation checks the folder, and the runner checks it again and creates it
before it stops the application. `<state>/data` must be a private folder of the
service account. An existing Telegram folder is accepted only if it is private
and is empty or holds only this community's own Telegram storage, for example
after a rollback. Anything else stops the upgrade with
`web2_telegram_state_root_foreign`.

The owner connects the bot in the Wizard after the upgrade. The administrator
opens it with `sudo community-open`. On later upgrades
omit `candidate.telegram`, because an enabled bot is inherited and this option
refuses to replace it.

### Shortening the installed scheduler interval

By default an upgrade keeps the current maintenance interval. For a running
300-second scheduler, set `candidate.maintenanceIntervalSeconds` to `60` for
one upgrade only. Pin the independent approval key with
`approval.expectedTrustPublicKeySha256`. The change does not enable Live.

Pass the selection to `deriveWeb2SuccessorInputs` and read
`maintenanceTransition` from `successorPolicyBody.target`. The approval
binds that whole object through both digests above. The controller signs
the target digest. In both passes check the installation, adjacent
generations, scheduler directory and `priorPolicyBodyDigest` against the
verified predecessor policy body. The existing scope, name, retry delay
and lease must match. Confirm that the transition in `review-diff.json`
matches the signing request and that the plan digest stays unchanged.
Omit the selection on later upgrades. They inherit the new interval.

Review the [restore limitation](README-web2-upgrade.md#scheduler-recovery)
before approving this step.

### Changing the Docker client

The signed target accepts one exact `/usr/bin/docker`. To take a Docker
update, put the SHA-256 of the new file in `candidate.dockerSha256` for one
upgrade. Read it from the reviewed package, without installing it:

```sh
dpkg-deb --fsys-tarfile <package>.deb | tar -xO ./usr/bin/docker | sha256sum
```

Omit the field to keep the installed client. A different digest adds
`target.dockerBinaryTransition`, which names the predecessor policy, the two
adjacent generations, the exact release artifact, the path and both digests.
Pin `approval.expectedTrustPublicKeySha256`. The approval binds the
transition through both digests above, and the controller signs the target
digest. Check in `review-diff.json` that `successorSha256` is the reviewed
value. No other target field outside the ordinary successor can change with
it. Later upgrades keep the new client and omit the field.

Follow [the installation order](README-web2-upgrade.md#changing-the-docker-client)
when you run the upgrade.

### Upgrading an already shipped Bee client

Read the verified predecessor policy first. A v1 shipment or a descriptor without
a signed shipment pin cannot enroll a client through upgrade. Keep the ordinary
upgrade path for those installations. A pinned client needs both its retained
v2 inventory and a distinct successor v2 inventory. Follow the
[shipment verification procedure](../../docs/self-hosting/web2-release-shipment.md#receive-and-verify-before-loading)
using each complete inbox's own independently pinned receiver. The three retained
files alone are sufficient for the predecessor check during preparation.

The predecessor and successor shipments are different releases. Obtain both
build bundles of the successor from the release reviewer, including each
build's original `build-inputs.json`, `built-artifacts.json`, web and Wizard
lockfiles and the two distinct archive paths. Use the original byte-identical
`release-primary.tar` and `release-paired.tar` for the two `archiveFile` entries
instead of the compressed examples above. The v2 index binds the raw tar digest.
The shipment transports only the primary tar. Keep all additional inputs outside
the inbox. Use independently authenticated, restaging-capable successor tools
for both preparation passes, issuance and execution.

For an installation with a signed `liveClient.shipmentSha256`, retain the predecessor inventory for rollback. Have the independent approver verify a new v2 shipment against both byte-identical release archives and the exact successor bootstrap. Include the new lowercase SHA-256 of `shipment.json` as the top-level `beeShipmentSha256` in the signed release approval. Omit this field for all other installations. The approval cannot add, remove or change a client or replace its binary.

Before preparing, use the independently pinned shipment receiver's `verify` action on the complete new inbox. The fresh importer is generation-one only. Stage an exact private copy of `shipment.json` and `bootstrap-body.json` (0600) and `bee-2.8.5-linux-amd64` (0400) in a new 0700 sibling of the successor release root named `bee-shipment-<beeShipmentSha256>`. Use the installation account, regular single-link files and no replacement of existing paths. On retry, verify existing bytes and modes. Preparation checks both inventories. Confirm the request preserves every client field except the approved shipment digest. Execution checks the new inventory again. This does not start Bee, replace the original provision descriptor or grant Live access.

### Review and issue the successor records

Omit `signedInputs` on the first pass. Have the reviewer pin the plan digest, the SHA-256 of the complete signing-request.json bytes, the independent release approval SPKI SHA-256 and both output paths. Keep these pins outside the writable preparation directory. Confirm the issuer and service are idle and exclude concurrent writers.

Run the successor command from the independently authenticated extracted release. The generation 1 provisioning command cannot issue a successor.

```sh
"$tools/toolchain/node" --import "$tools/toolchain/node_modules/tsx/dist/loader.mjs" \
  "$tools/source/deploy/linux/web2-host-successor-issuer.ts" \
  --issuer-dir "$issuer_dir" --prepare "$first_prepare_file" \
  --plan "$reviewed_plan_digest" --request "$reviewed_request_sha256" \
  --approval-key "$reviewed_approval_spki_sha256"
```

The issuer repeats preparation, verifies the request and writes the two signed successor records. On interruption preserve both paths. Retry with the identical inputs and pins. Investigate any conflicting or incomplete record before continuing.

Sign `controllerCommitmentTypedData` with the required controller signer. In a second configuration supply the issuer outputs and controller approval as `signedInputs.successorBootstrapFile`, `signedInputs.successorPolicyFile` and `signedInputs.controllerApprovalFile`. Use a new private `outputs.outputDirectory`. Repeat preparation and require the original `planDigest`, the same SHA-256 of the complete signing-request.json bytes and `allSignaturesSupplied` set to true. Compare both signed input paths with the reviewed destinations. The plan digest alone does not cover the signing paths. Independently verify the final operation and retain its raw SHA-256 for execution.

## Limitations

Offline preparation does not contact chain RPC, Docker, the managed key agent, or remote storage, and it does not open or read raw operator private keys. It never claims offline verification of controller signatures (including ERC-1271 contract-wallet signatures); `controllerApproval` format and commitment fields are verified offline without a 65-byte restriction, while cryptographic controller signature verification, live operator signer key verification, managed key agent checks, Docker state-writer exclusion, and live readback remain owned by `web2-upgrade-cli.ts` during execution. Because preparation runs offline ahead of maintenance, wall-clock validity windows (`issuedAt`, `expiresAt`, and `restartDeadlineAt`) must be checked again before executing the upgrade later.
