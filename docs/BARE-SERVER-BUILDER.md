# Builder notes for the bare server guide

This file is for the `release_builder` and for people who maintain the product. An operator who installs a site does not need it. The operator’s steps are in [From a bare server to a working community site](BARE-SERVER-GUIDE.md), and the formats and repairs in the [reference](BARE-SERVER-REFERENCE.md).

Text under a heading that ends in “for the earlier release” was written for `586a9e81` and is kept unchanged in meaning. Everything else is for `0647af563dd4e337c753479025033e070cea4c1a`.

## What the builder hands over

| Item | Goes to | Sent by another route |
| --- | --- | --- |
| The six release files | Administrator, operator | `shipmentSha256`, `receiverSha256` and `setupSha256` |
| `operator-tools.tar.gz` and `operator-tools.json` | Operator | The archive’s SHA-256 |
| The Worker file | Operator | Its SHA-256, as `WORKERS_SHA256` |
| Only for an ENS mirror set up [by hand](self-hosting/host-setup.md#ens-mirror-from-the-first-day), `site.car` and `receipt.json` | Operator | The `rootCid` and `carSha256` of the receipt. Build them from the release commit with [the archive command](self-hosting/host-setup.md#build-and-check-the-archive) and the operator’s hostname and community ID. Keep them outside the shipment folder |
| The settings the release was built with | Owner, operator | None. Say which of Study, Karaoke, Dance, Live, paid Live and Rewards it holds |

`setupSha256` is the SHA-256 of `deploy/linux/web2-host-setup-cli.py`. That program checks its own parts.

## What the release commit contains

Build from `e5454a19c41fd0e71038403be0e03e968a166fd1` or a later commit that contains it. The guide relies on these parts. A release from `586a9e81` or from `fcafa935` alone does not have them.

| Commit | What it adds |
| --- | --- |
| `1b117148` | Registration from any machine with the committed package lock |
| `cb4ecd7b` | The host setup program with the detached attended service and its private output file |
| `1ae064d7`, `3d28f3fd` | The packer for the operator tools, and the evidence and journal commands in it |
| `173c30cf`, `9c534f86`, `e304c2eb`, `0647af56` | The contract record, a reviewed registrar revision, `launch-journal-values.ts` and `launch-evidence-capture.ts`. The capture saves only the digest of the access key and the fields that are checked |
| `2e37d503` | Takeover of a dead lease and dead sockets by the service and the key agent, `RuntimeDirectory=` and start after Docker in the permanent unit, renewal of unused pairing codes, and the faster import |
| `dadd10f3` | The recognition actions in `managed-machine.ts`, other Infisical sites and environments, `--login-project`, and the token permission page |
| `bedeea01` | What staging has exercised and what is still unqualified |
| `e5454a19` | The larger publishing limits that the guide shows. An earlier release refuses them with `invalid_integer` |

The import needs Linux 5.8 or newer. Ubuntu 24.04 has that. If the import reports a failed sync, no receipt is written, so do not treat the release as installed.

A server that was provisioned before `2e37d503` keeps its original unit without the new lines. [`deploy/linux/README-web2-host-provision.md`](../deploy/linux/README-web2-host-provision.md#native-runtime-directory-and-start-order) has the drop-in for it.

The host setup program has isolated tests with a stand-in for the machine, and has completed several sites on a test server.

## Pack the operator tools

Do this once per release, in the clean checkout that built it. The packages in the archive come from the two committed lock files, at the root and in `apps/community-wizard`, through a plain `npm ci`. The first line below installs only what the packer itself needs. It downloads from the registry. Do not use `--offline`, a cache made by hand or an existing `node_modules` folder, because the lock files are what the reviewer has checked.

The Node in the archive must be the official `24.18.1` for Linux x86-64, SHA-256 `f3432a45b03b2da0d270095fdd8813dc34cbea73f5fc8b18c7a384b7cf9b333a`. `HEAD` and `TREE` are the commit and tree of the release, and `OUTPUT` is a new path in a private folder outside the checkout. `NODE` is the absolute path of that Node binary and `NPM` that of an `npm-cli.js`.

```sh
npm ci
forge build
node harness/linux-full-target/operator-tools.ts --head "$HEAD" --tree "$TREE" \
  --contracts "$PWD/out" --node "$NODE" --npm "$NPM" --output "$OUTPUT"
```

`--node` and `--npm` come with a packing change that is not in `0647af56` yet. That change is `optools-fix.patch`, made for `9c534f86`. It runs `npm ci --ignore-scripts` for both lock files in a new folder with an empty cache, packs only from there, refuses any other Node, and leaves `operator-signing-helper-cli.ts` out. The packer in `0647af56` packs the Node that runs it and the packages of the checkout, and still includes that command. Do not send out an archive from it.

The archive holds the 26 commands listed in [the guide](BARE-SERVER-GUIDE.md#the-26-operator-commands). `operator-signing-helper-cli.ts` stays in the source checkout. The operator of the signing site runs it there, because it needs the `alchemy` program. Its `package` action also needs a retained dependency folder at a fixed path in one workstation’s home, and a checkout does not replace that. On any other machine it needs a source change first. Its page starts the command with `--import tsx`. Leave that out, because plain Node starts it and `tsx` is not a root package.

The release build, [`harness/ci/build-release.sh`](../harness/ci/build-release.sh), packs the archive and runs the start test itself. When you pack by hand, run the test yourself. It is separate from the packing, and it is the only part that runs without a network. It needs `/usr/bin/bwrap`. It unpacks the finished archive into an empty folder and starts each of the 26 commands with an empty home folder. Send its table, `COMMAND-SMOKE.md`, with the archive, and make sure that it names the same SHA-256. Without a passed test for that archive, do not tell an operator that the commands work without a checkout.

```sh
OPERATOR_TOOLS_ARCHIVE="$OUTPUT/operator-tools.tar.gz" node --test test/operator-tools-smoke.test.ts
```

The test build of 22 December 2026 passed for the 21 commands of that time. It came from `9c534f86d04192654be553d504ccb68c79753bc8` with the packing change, had 45,657 files and the list, and was 231,844,119 bytes. Download, install, pack, unpack and test took 7:37 together on a shared workstation. Its record has zeros in place of the commit, and it was deleted, so never expect its digests in a release. Pack and test again from the release commit.

The archive is not signed, so send its digest by another route.

## Build the release

The build reads a private migration selection file, named by `migrationsFile`. The first six values are always `true` for this kind of site. This example selects everything.

```json
{
  "rewards": true,
  "ownerPublishing": true,
  "v4": true,
  "rewardClosure": true,
  "media": true,
  "dance": true,
  "privateDance": true,
  "liveSwarm": true,
  "livePaid": true,
  "quicknet": true,
  "drawingSender": true
}
```

Leave out the lines you do not need. Do not set them to `false`.

A site from a build that leaves out any of these lines may never be able to take a public release, because nothing can be added before an installed migration. Keep every line if the site is to follow the public releases.

| Line | Keep it when |
| --- | --- |
| `privateDance` | The site has Dance. |
| `liveSwarm` | The site has Live, with either way to pay for storage. |
| `livePaid` | Storage is paid per stream. It also needs `liveSwarm`. |
| `quicknet` | The site has Rewards. |
| `drawingSender` | The site has Rewards. It adds `0032_drawing_sender.sql` and needs `quicknet`. |

`studyGraderV5` is always included for this kind of site. You may state it as `true`, but it changes nothing.

Build with Node 24.18.1 on x86-64 Linux from a clean checkout of the reviewed commit. Install the locked dependencies at the root, in `apps/web` and in `apps/community-wizard`. Then build the two browser apps.

```sh
(cd apps/web && npm run build:live)
(cd apps/community-wizard && npm run build)
```

`BUILD_CONFIG` is a private file, mode `0600`, in a directory with mode `0700`. This one selects Live and all three activities. The example in [`deploy/linux/README-web2-release-build.md`](../deploy/linux/README-web2-release-build.md) selects neither.

`listenerBundle` is the page that opens under an ENS name. Build it first from the same clean commit, into a new folder outside the checkout. The example leaves it out. Setup then refuses `ensName` with `host_setup_ens_page_not_in_release`.

The field goes next to `wizardDist` and names the folder below. The same release can serve a new server and upgrade an installed site. Three limits apply to the upgrade:

- Use the upgrade tools that accept a delivery of kind `pirate.web2-upgrade-delivery/2`. The older tools know only `/1`. They refuse a `/2` delivery with `delivery_kind_unsupported`, and a release with the page that was packed as `/1` with `build_inputs_mismatch`.
- Set the field in every later release too. Once a site has an ENS name, the preparation refuses a planned upgrade to a release without the page, with `web2_prepare_listener_removed`, because the server could no longer renew it.
- Such an upgrade has passed in automated tests only. No complete upgrade of a running site with the page is on record yet.

```sh
cd "$CHECKOUT/apps/web" && npm run build:listener-bundle -- --source-commit "$HEAD" --out-dir "$LISTENER_BUNDLE"
```

```json
{
  "schema": "pirate.linux-web2-release-build/1",
  "build": {
    "sourceRoot": "<checkout>",
    "head": "<commit, 40 hex>",
    "tree": "<tree, 40 hex>",
    "installationId": "<name for this build>",
    "hostPidNamespace": "<output of readlink /proc/self/ns/pid>",
    "backend": "<checkout>/backend-production-web2.ts",
    "assets": "apps/web/dist/live",
    "wizardDist": "<checkout>/apps/community-wizard/dist",
    "workerd": "<reviewed workerd binary>",
    "workerdSha256": "<64 hex>",
    "schema": "<matching workerd.capnp>",
    "schemaSha256": "<64 hex>",
    "migrationsFile": "<the file above>",
    "actorsFile": "<file containing []>",
    "privatePractice": { "study": true, "karaoke": true, "dance": true },
    "live": true,
    "seconds": 1200
  },
  "pairedOutputs": {
    "primaryOutputDirectory": "<new path>/first",
    "pairedOutputDirectory": "<new path>/second",
    "primaryOperationId": "<build>-a",
    "pairedOperationId": "<build>-b"
  },
  "oci": {
    "imageBase": "docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39",
    "uid": 1000,
    "gid": 1000,
    "installedReleasePath": "/srv/<site>/releases/g1",
    "planDirectory": "/var/lib/<site>/plans",
    "mode": "build-and-smoke",
    "imageTag": "<local name>:<build>"
  },
  "outputs": { "outputDirectory": "<new path>/result" }
}
```

Leave out `live` if the site has no Live, and leave out any activity it does not have. `installedReleasePath`, `planDirectory` and user `1000` are fixed in the image, so the server must use exactly those. `installedReleasePath` becomes `<release>` in the host files. `planDirectory` must be the `plans` directory of the state root, so the example makes the state root `/var/lib/<site>`. See [the path rules](BARE-SERVER-REFERENCE.md#path-and-port-rules). Both paths may contain only letters, digits, underscores, hyphens and single slashes. A period is refused. The service account must have user and group ID `1000`.

Then run the build, which builds the release twice and compares the results.

```sh
node deploy/linux/web2-release-build-cli.ts --config "$BUILD_CONFIG"
```

### Errors that only a build shows

| Error | Cause |
| --- | --- |
| `web2_release_build_oci_store_unsupported` | The build machine's Docker uses the containerd image store. Nothing was built. See [Docker image store](../deploy/linux/README-web2-release-build.md#docker-image-store). |
| `web2_live_migrations_required` | `live` is set without `liveSwarm`. |
| `explicit_live_paid_schema_required` | `livePaid` is set without `live` and `liveSwarm`. |
| `explicit_drawing_sender_schema_required` | `drawingSender` is set without `quicknet`. |
| `web2_private_dance_migrations_required` | Dance is selected without `privateDance`. |

The errors that a finished release can show are in the [reference](BARE-SERVER-REFERENCE.md#errors-when-a-selected-feature-is-missing).

## Pack the shipment

In the recorded run the two builds and the packing took 12:39 together, on the builder’s own machine.

To make the shipment, save the image by the full `imageId` in the new `release-build-manifest.json`, then pack it. Neither command contacts a registry.

```sh
umask 077
docker image save "$IMAGE_ID" > "$EXPORT_DIR/image.tar"
sha256sum "$EXPORT_DIR/image.tar"
node deploy/linux/web2-release-shipment.ts --config "$PACK_CONFIG"
```

`PACK_CONFIG` has exactly these fields. `output` must not exist yet, and the others come from the build above.

```json
{
  "result": "<outputDirectory>",
  "primary": "<primaryOutputDirectory>",
  "paired": "<pairedOutputDirectory>",
  "imageTar": "<EXPORT_DIR>/image.tar",
  "output": "<new directory for the shipment>",
  "sourceHead": "<commit>",
  "sourceTree": "<tree>",
  "manifestSha256": "<SHA-256 of release-build-manifest.json>",
  "imageSha256": "<SHA-256 of image.tar>",
  "receiverSha256": "<SHA-256 of deploy/linux/web2-release-shipment-cli.py>"
}
```

It prints `shipmentSha256`, `receiverSha256` and `imageId`. Publish those three separately from the files. [`docs/self-hosting/web2-release-shipment.md`](self-hosting/web2-release-shipment.md) has the full rules.

### Shipments and handoffs of another kind

If all you have is a source checkout, stop here.

The single-session handoff needs a binding policy of generation 1 with `publisherCustody`. The operator checks this before anything is signed. An installation without it must use the stopped-host method in [`docs/self-hosting/managed-install.md`](self-hosting/managed-install.md). Choose the method before the key agent starts and never switch afterwards.

## Prepare the Worker file once per release

The release builder does this once for the reviewed commit, before any community is selected. See [`docs/self-hosting/managed-worker-prebundle.md`](self-hosting/managed-worker-prebundle.md). It bundles the publishing and recognition Workers so that the operator does not compile them for each community. Run it from the root of the reviewed checkout with Node 24.18.1 and the locked root and Wizard dependencies. Set `WORKERS` to a new absolute path ending in `.json`, in a private `0700` directory outside the checkout. Use letters, digits and hyphens in the file name.

```sh
node harness/managed-install-cli.ts --action prebundle --workers "$WORKERS"
```

The command prints the file name and its `sha256`, which has no `0x`. Put that digest in the reviewed release manifest. An existing file is never replaced. The file holds application code and source hashes only. It contains no community record, credential or approval, and it cannot authorize a deployment. Build a new one for every release.

This work follows [approval 2](BARE-SERVER-GUIDE.md#step-8-approve-the-installation). The owner’s tab, the tunnel, the attended service and the key agent all stay up. The cloud steps belong on the operator machine. They require the managed service accounts, a signed publishing registration, signed recognition settings, an exclusive catalog and the stock launchers named below, which read the credentials from Infisical. They cannot be completed from a fresh VPS alone.

An operator with the operator tools can run the same command, because it works offline. Its time was not recorded.

## Upgrade a site

### Upgrade a site with paid Live

An installation with paid Live can move to a later release only while it keeps the same Live settings. [`deploy/linux/README-web2-upgrade.md`](../deploy/linux/README-web2-upgrade.md) has the full rules.

- The successor keeps the same paid owner, host wallet, writer and gateway addresses, both Gnosis endpoints in the same order and the same key and token paths. `graph.allowedOrigins` must be identical, so an upgrade that needs a new origin cannot include paid Live.
- The maintenance interval stays `60`. The release applies the same ledger through `0031_live_paid_orders.sql`, plus `0032_drawing_sender.sql` when the site has managed drawings.
- Leave `candidate.live` out of the preparation file. The successor inherits the settings and commits them in `target.livePolicyDigest`.
- To look at them, the upgrade copies each database to a private folder in the maintenance directory. Leave room there for the largest one with its write-ahead log, and 16 MiB more.
- Wait out anything in progress. The upgrade refuses with `web2_live_paid_capture_active` during a broadcast, `web2_live_paid_replay_unsettled` while a replay is being closed or files are still being stored, `web2_live_paid_quote_open` while a quote is open, at most ten minutes, and `web2_live_paid_purchase_outstanding` until a bought order is used or released. The server releases it when the host opens Live again, from about four days after the payment; waiting alone does not.
- An upgrade whose new version never passed its check can go back with `--action restore-backup`, only to the backup that this upgrade made. The site stays closed until then, so no order can be newer. After a completed upgrade, recovery is forward only and that action refuses with `web2_restore_paid_live_forward_only`. Before the successor has started, `--action rollback` restarts the installed release.

## Notes moved from the operator steps

These lines are for rehearsal tools and for readers of the older documents. The guide or the reference now says what an operator has to do in each case.

Use the direct browser Wizard as described there. Do not use the desktop launch tool in [`docs/self-hosting/wizard-operator-launch.md`](self-hosting/wizard-operator-launch.md) for this installation. It always stops the service and pairs again before approval 3, so it cannot use the single-session delivery below.

The page nominates the owner of the publishing permission by itself, and it uses the controller address. This matters only to a rehearsal tool that calls the Wizard’s `publishing-prepare` action directly. It must send exactly `{ "ownerWallet": "<controller address>", "rolesReviewed": true }`. `ownerWallet` is the controller, not the ordinary account whose key signs for that controller. The first value is saved. A later correction is refused with `web2_original_owner_nomination_changed`, so compare it with the controller in the registration before sending.

Each call in the batch has exactly the fields `address`, `data` and `value`. A tool that looks for `to` finds nothing, so make sure it reads `address`. Both values must be `"0"`.

The hosted signing window handles the controller’s nonce itself. A rehearsal that signs the batch for a staging controller contract (`harness/staging-controller.ts`) must read `nonce()` from the chain just before signing. A controller that has been used before is not at `0`. This reads it and sends nothing.

```sh
curl --fail --silent --show-error -H 'content-type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"$CONNECTED_ACCOUNT\",\"data\":\"0xaffed0e0\"},\"latest\"]}" \
  https://carrot.megaeth.com/rpc
```

### Hand over to the permanent service

The administrator [stops the attended session](BARE-SERVER-REFERENCE.md#stop-the-attended-session), confirms it released control, then starts the permanent service. The permanent unit is started by systemd and belongs to no terminal. The operator [funds the publisher](BARE-SERVER-GUIDE.md#step-6-review-sign-and-open-the-setup-page) and confirms the balance. The temporary setup page can disappear before the public site is ready.

[Start the permanent site](BARE-SERVER-GUIDE.md#hand-over-to-the-permanent-service) has the start command. Afterwards, [keep evidence of the run](BARE-SERVER-REFERENCE.md#keep-evidence-of-the-run).

An operator may have a script that does both parts, such as `post-site-check.sh read` and `post-site-check.sh outside` from the rehearsal. It is not part of the release. Record the UTC time of the first outside answer separately.

Do this after the permanent site is up, a song is published and Karaoke works. Run the [payout account check](BARE-SERVER-REFERENCE.md#check-the-payout-account) again before every drawing.

The winner claims the prize in their wallet page and passes the Very palm check. An unclaimed prize expires 30 days after the singing cutoff. An accepted claim does not expire.

- If a pairing code expires or is refused, check the existing tab first, then have the administrator run [the pairing check](BARE-SERVER-REFERENCE.md#check-the-code-and-the-pairing) on the server. Only if it shows that nobody has ever paired, [get a fresh code](BARE-SERVER-REFERENCE.md#get-a-fresh-code-before-pairing). Otherwise ask the operator.
- If the page is titled “Setup stopped” and says your progress is saved, it is no longer checking. Wait, then choose “Try again”.
- If the service stops at start with `web2_service_home_mismatch`, `HOME` differs from the signed value. Correct the unit’s setting. Do not change the policy.
- Until the packet is staged, the page shows “Waiting for publishing” and has nothing to approve. It changes to “Turn on publishing” by itself.

- If songs stay pending for more than an hour, see [Clear a stalled song check](BARE-SERVER-REFERENCE.md#clear-a-stalled-song-check).

## Gaps today

| Gap | State in this release |
| --- | --- |
| Retained dependency folder | Closed for registration by the committed lock. Not yet used against a live account. The signing site’s command still needs it |
| Registrar revision fixed at `9` | Closed. Another revision is accepted when the request names it and the reviewer approves it |
| Registration commands not qualified live | Partly closed. One staging installation completed `plan`, `create`, `arm-service`, `observe` and `disarm` with an earlier release and the retained folder. The committed lock, `observe-inclusion` and every refusal have no live record |
| No published contract record | Closed by `shared-contracts-6343.v1.json`, checked live by two readers |
| No fresh pairing code | Closed. The service adds a new code to its private file until the first pairing |
| Recovery after a crash or power loss | A guest test covered the permanent units, socket checks and lease takeover with stand-in services. Recovery on the installed server and power loss with unwritten data remain untested. Ask the reviewer to check files left by an interrupted attended session |
| Publisher gas | Open. The operator sends it by hand |
| Service key creation | Open. Four keys were created and read back once on staging. The provider refused a duplicate name in a test on 24 December 2026. Two creates of one name at the same moment were not tried |
| Recognition signer | Open. One staging installation used it, with a key file on an ordinary disk. The command stays labelled rehearsal-only, and the custody command has no live record |
| Launchers tied to one Infisical setup | Closed. `launch-managed-login.ts` now takes `--login-project`, but it accepts only an installation ID that begins with `pirate-`, and the setup program makes the ID from the hostname |
| No Cloudflare permission list | Written, not tried live |
| Catalog exclusivity | Open. ACRCloud cannot show all outside writers, so a person signs for it. Use one project for each site |
| Journal values | Closed. The capture command has not met a real reply |

The notes below are the older versions, kept for the record.

### Product gaps for the earlier release

These are current limits of the product at `586a9e81` and `6a4597d1`, not steps you missed. The first one stops an installation by anyone outside the project’s own workstation.

| Gap | What it means today |
| --- | --- |
| Retained dependency folder | Only one existing workstation can create, open or close a registration service. [Details](BARE-SERVER-GUIDE.md#step-1-prepare-the-operator-machine) |
| Registrar revision fixed at `9` | An ordinary registration service works only with the project’s shared registrar at that revision. [Details](BARE-SERVER-REFERENCE.md#values-for-the-enrollment-policy) |
| Registration commands not yet qualified live | Their own pages say so, and those pages name the wrong Cloudflare login. [Details](BARE-SERVER-GUIDE.md#registration-service) |
| No published contract record | The shared addresses and hashes must come from the operator or a rehearsal record. [Details](BARE-SERVER-GUIDE.md#step-2-community-key-and-contracts) |
| No fresh pairing code for a detached session | An expired code needs a clean stop and a new start. [Details](BARE-SERVER-REFERENCE.md#get-a-fresh-code-before-pairing) |
| Publisher gas | Nothing sends it. The operator does it by hand. [Details](BARE-SERVER-GUIDE.md#step-6-review-sign-and-open-the-setup-page) |
| Service key creation not yet qualified | Its own page forbids real use until a recorded probe passes. [Details](BARE-SERVER-GUIDE.md#four-service-keys) |
| Recognition signer is rehearsal-only | There is no other signing command. [Details](BARE-SERVER-GUIDE.md#sign-the-registration) |
| Launchers tied to one setup | One has a fixed Infisical project, all need `app.infisical.com` and `staging`, and none runs the song recovery actions. [Details](BARE-SERVER-GUIDE.md#deploy-once) |
| No Cloudflare permission list | The list here was worked out from the source. [Details](BARE-SERVER-GUIDE.md#cloudflare-tokens) |
| Catalog exclusivity | Nothing can prove it. A person signs for it. [Details](BARE-SERVER-GUIDE.md#recognition-catalog) |
| Undefined journal values | The product checks only their form. [Details](BARE-SERVER-GUIDE.md#journal-values-and-catalog-evidence) |

### What was checked for the earlier release

The commands that set up Docker, Caddy, the account and the directories are not part of the release and have not been run on a server. The account checks, the shared values file, the pairing check, the short restart, the contract and registrar readings, the clean environment function and the cookie transfer are new in this version and have not been run on a server or against the chain either. The dependency check calls the product’s own function. The commands for certificates, keys, measurements and image inspection are not part of the release either. Their calculations were tried only on a workstation, with throwaway values and without Docker. The single-session delivery and the Worker file have automated tests in the repository. Migrating existing data and disaster recovery have yet to be demonstrated. [What has not been shown](BARE-SERVER-GUIDE.md#what-has-not-been-shown) lists the rest.

The detached attended session, the drawing key check, the stop check and the evidence commands were written after the rehearsal below. They have not been run on a server in this form. That release has no recovery after a power cut or a crash of the whole server.

#### Timing of one rehearsal

One installation of `586a9e81` was timed on 21 December 2026, from the start of the server work to the running permanent site. The server already hosted other sites. Scripts did the operator’s work and signed the approvals with a test account, so a person may be slower.

| Part | Elapsed | Active | Waiting |
| --- | ---: | ---: | ---: |
| Prepare the server | 0:27:15 | 0:08:34 | 0:18:42 |
| Open the Wizard | 0:00:27 | 0:00:27 | 0:00:00 |
| Name the community and connect providers | 0:04:16 | 0:04:11 | 0:00:05 |
| Approve the installation | 0:21:07 | 0:12:15 | 0:08:52 |
| Deliver publishing and activation | 0:21:08 | 0:14:07 | 0:07:01 |
| Start the permanent site | 0:13:00 | 0:13:00 | 0:00:00 |
| Whole run | 1:29:12 | 0:52:34 | 0:34:40 |
| Whole run without the outage | 1:16:09 | 0:39:31 | 0:34:40 |

The outage was the unclean exit described [above](BARE-SERVER-REFERENCE.md#after-an-unclean-exit). It lasted 0:13:03, from 22:19:43 to 22:32:46 UTC, and covers the last 0:00:54 of the publishing row and the first 0:12:09 of the last section. The remaining 0:01:59 of the run fell between sections. Rows are rounded.

Of the waiting, 0:15:53 was the product waiting for a safe block: 0:08:52 for the registration and 0:07:01 for the activation. Once the leftovers were cleared, the permanent service took 0:48 from its start command to the first public answer.

## Appendix: use a server that already hosts a site

Everything above assumes an empty server. A server with an older site is a reused host, and any timing taken on it must say so.

1. Take a read-only inventory first: services, containers, ports, mounts, free space, DNS records and cloud writers. Resolve anything you cannot identify before you change it.
2. Keep every old installation, key, database, storage stamp and unpaid prize. Parking a site stops it and deletes nothing.
3. Give the new site its own installation ID, issuer, keys, paths, unit names, network, ports and DNS record. Add a new unproxied A record and leave the existing records alone.
4. Create the new issuer and keys while the old site is still running. Stop the old site only for the shared parts: ports 80 and 443, the recognition catalog and the storage proxy.
5. Before parking, check promised replays and open drawings. Parking ends public playback early. Record the time and tell the people affected.
6. Park in this order: web service, application container, then key agent. Wait for a clean exit and a released lease at each step. Never force one. Disable the old units so that they cannot take the ports back. The commands are below.
7. A stopped server does not stop its cloud Worker. Block the old recognition writer and prove that it is blocked before the new site takes the catalog.
8. If the storage proxy serves one site, change its feed, token hash and origin together. The old site’s uploads and replays stop then.
9. Never reboot while a parked site’s units are still enabled, even if they were stopped long ago. They would take ports 80 and 443 at boot. Check all of them, not only the latest. Also do not reboot between parking and the end of setup, because a reboot clears `/run`.
10. Check free space again after parking and before the copy starts. A parked site keeps its image, release and data, so a server that had room once may not have it now. You need [the space listed above](BARE-SERVER-GUIDE.md#step-3-prepare-the-server) which includes 6 GB to spare. If it is short, stop and agree with the reviewer on what may go. Never remove a parked site’s files to make room.

Run the parking commands one at a time, and continue only when each result is right. Before the first, confirm that no post, upload or broadcast is in progress. `OLD_CONTROL` and `OLD_INPUTS` are the old site’s `control` and `inputs` directories. In the last list, no unit of an old site may appear.

```sh
sudo systemctl stop "$OLD_WEB_UNIT"
systemctl show "$OLD_WEB_UNIT" -p ActiveState -p Result
ls -A "$OLD_CONTROL" "$OLD_INPUTS"
sudo ss -lntp '( sport = :80 or sport = :443 )'
```

The unit must be `inactive` with `Result=success`. `active-web2-service.json` and the three `community-*.sock` files must be gone, and nothing may listen. Then stop the container without a time limit, so that Docker never kills it, and do not remove it.

```sh
sudo docker container stop --time -1 "$OLD_CONTAINER"
sudo docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$OLD_CONTAINER"
sudo systemctl stop "$OLD_AGENT_UNIT"
systemctl show "$OLD_AGENT_UNIT" -p ActiveState -p Result
sudo systemctl disable "$OLD_WEB_UNIT" "$OLD_AGENT_UNIT"
systemctl list-unit-files --type=service --state=enabled
```

When you record service state, read `MainPID` and `NRestarts` for services only. A slice such as `piratebuild.slice` has no process, so leave both out for it. Compare the ID of an old container with the hash recorded for it, and stop if they differ.
