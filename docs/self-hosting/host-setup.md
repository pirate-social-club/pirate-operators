# Set up a new host

One command prepares a new Ubuntu 24.04 x86-64 server for a Web2 community and stops at the attended Wizard. The server needs the six files of a [release shipment](web2-release-shipment.md). It needs no source checkout, no installed Node and nothing from a home directory.

The command sends no transaction and moves no funds. It does not deploy contracts or cloud services. Those steps belong to the operator tooling, which runs elsewhere from a reviewed checkout.

Setup has prepared two sites on a test server that already had Docker and other sites. It has not been run on an empty server.

## Who does what

The operator tooling is everything under `harness/`. It runs on the operator's machine, never on the server, and it holds the deployer, registrar and cloud access. It begins where a step below names a contract, the registration service, the publishing Worker or the recognition service. It hands the server one public file, the services file, and the two recognition files of step 5. The registration service is planned from a checkout with its own locked packages, as [enrollment bootstrap](enrollment-bootstrap.md) describes. Keep that checkout outside any release folder. The server hands back public addresses and digests.

## Order of work

Choose a community key first. It is a public random value, and the community ID is calculated from it.

```sh
python3 -c 'import secrets; print("0x" + secrets.token_hex(32))'
```

With that key, the contract deployment and the server setup start together.

| Work | Can start | Waits for |
| --- | --- | --- |
| Server setup, up to the installed release | At once | Nothing |
| DNS record for the hostname | At once | The server's address |
| Learning contract | At once | The community key, the approved inputs and a funded deployer |
| Dance contract | As soon as Learning is `verified` | Learning's proof. Dance has its own terms and approval |
| Registration service | At once | The reviewed policy |
| Account funding | When setup prints `awaiting_services` | Addresses created on the server |
| Live writer admission | When setup prints `awaiting_services` | The token digest and feed address from the server |
| ENS listener archive, with `apps/web/scripts/check-listener-publication.ts`. Only for an ENS mirror set up by hand | At once | The release commit, the hostname and the community key. It needs a clean checkout of that commit, so the release builder can make it beside the shipment |
| ENS mirror admission, with `deploy/linux/web2-ens-mirror-admission-issuer.ts` | When setup prints `awaiting_services` | The archive, its receipt and the host issuer |
| Services file | When all of the above that you selected is ready | Dance's verified deployment block and runtime hash |
| Recognition check | When the services file is ready | The recognition binding and the provider access key |
| Approval of the commitment | When setup prints `awaiting_review` | The services file and the recognition check |
| ENS archive pin in the Filebase bucket, and its IPNS record | When the site is live | Publish in the Wizard, with the key from Connect storage or a token file on the server. No command above pins it |

No contract depends on a server key, address or certificate. If you leave `communityKey` out of the choices, the server creates one, and the contracts must wait until setup prints it.

Never send Dance before `launch-contracts.ts --action verify` reports Learning as `verified`. See [launch contract sends](launch-contracts.md).

## 1. Get the shipment

If the release is public, [download it on the server](upgrade.md#download-a-release) with one command. That checks every file against the release digest, which is `shipmentSha256`. Then take the setup program from it:

```sh
SHIPMENT=/srv/pirate-downloads/$COMMIT
tar -xf "$SHIPMENT/release-primary.tar" --strip-components=4 \
  release/source/deploy/linux/web2-host-setup-cli.py release/source/deploy/linux/web2-host-setup
```

Name that folder as `shipment.directory` in step 2. The rest of this step is for six files that came another way.

Get `shipmentSha256`, `receiverSha256` and `setupSha256` from the person who approved the release, by a separate route. As an ordinary user, put the six files in a private folder and compare. The receiver refuses to run as root.

```sh
chmod 700 "$SHIPMENT" && chmod 600 "$SHIPMENT"/*
sha256sum "$SHIPMENT/shipment.json" "$SHIPMENT/web2-release-shipment-cli.py"
/usr/bin/python3 -I -B "$SHIPMENT/web2-release-shipment-cli.py" verify "$SHIPMENT" "$SHIPMENT_SHA256"
tar -xf "$SHIPMENT/release-primary.tar" --strip-components=4 \
  release/source/deploy/linux/web2-host-setup-cli.py release/source/deploy/linux/web2-host-setup
sha256sum web2-host-setup-cli.py
```

The program needs the `web2-host-setup` folder beside it. It holds the digest of every file there, checks them all before it runs any, and stops with `setup_part_changed` if one differs. So `setupSha256` covers the folder too.

Stop if any of the three digests differs.

## 2. Write the choices

```json
{
  "schema": "pirate.web2-host-setup/1",
  "hostname": "community.example",
  "serverIpv4": "203.0.113.10",
  "communityKey": "0x<64 lowercase hex>",
  "shipment": { "directory": "/srv/shipment", "sha256": "<shipmentSha256>" },
  "features": ["study", "karaoke", "dance"],
  "installDocker": true
}
```

`features` can contain `study`, `karaoke`, `dance`, `live`, `rewards` and `telegram`, or be empty. Rewards needs Karaoke. `telegram` offers the owner an optional Wizard step to connect a bot, and needs no build option and nothing in the services file. The release must have been built with the other chosen features, and with a plan folder named `plans`, for example `/var/lib/pirate/community/plans`.

| Optional field | Meaning |
| --- | --- |
| `shipment.url` | An HTTPS folder with the six files, in place of `directory`. Setup resumes and checks each download |
| `drawingSender` | `true` creates the separate account that sends drawings. Needs Rewards and a release built with `drawingSender` in its migration selection |
| `serviceUser` | Leave it out. Setup uses the account with user ID 1000, or creates `pirate` if there is none. A named account must have user and group ID 1000 |
| `recognition` | Paths of the recognition binding and the private key file. See step 5 |
| `caddy` | Path of the pinned Caddy program. It must be a regular file, not a link. Without it, setup downloads the pinned release from GitHub |
| `ensName`, `ensKey`, `ensRpcUrl` | The ENS name of the site. Setup makes and signs its page. See [ENS name](../BARE-SERVER-GUIDE.md#ens-name) |
| `ensMirrorAdmissionFile` | Path of an ENS mirror admission that you sign yourself. Not together with `ensName`. See [ENS mirror](#ens-mirror-from-the-first-day) |
| `ports` | `front`, `inner` and `upstream`. Defaults 8789, 8790 and 29443 |
| `hnsHostname` | One Handshake name of two labels, such as `club.example-name`, that redirects to `hostname`. See below |
| `reportUrl` | The `https` address of a page where visitors report a post, on a domain name and without `?` or `#`. Ask the community owner for it. Without it the site shows no Report. You can change it until setup shows the review. Once the owner has signed the plan it is fixed: no upgrade can add, change or remove it. So name a page that the owner controls and can keep at that address |
| `returning` | Only to bring a community back from a copy: `directory` and `copySha256`, as the sending command prints them. See [Bring a community back](community-return.md) |

`installDocker` installs the Ubuntu `docker.io` package if Docker is missing. The shipment does not contain Docker, Caddy, OpenSSL or Python.

Setup refuses with `docker_packages_not_held` when automatic updates are on and could replace Docker, because the signed policy accepts one exact `/usr/bin/docker`. Its `remedy` is the command to run. When setup installs Docker itself, it holds the packages it added, normally `docker.io`, `containerd` and `runc`, prints them as `dockerPackagesHeld` and goes on. If Docker was already there, it changes nothing and only refuses. Held packages get no security updates on their own, so plan them as [an approved Docker change](../../deploy/linux/README-web2-upgrade.md#changing-the-docker-client). `docker_package_owner_unknown` means that no package owns the program. Use a client from `docker.io` or `docker-ce-cli`, and verify its owner with `dpkg -S /usr/bin/docker`. Leave automatic updates on, because they bring the security updates of the operating system.

The owner can enter both names on a page instead, which `--names` opens before the review. See [the names page](../BARE-SERVER-GUIDE.md#choose-the-names). Each Handshake name entered there has its own folder in `redirects`.

With `hnsHostname`, setup creates a key and a self-signed certificate for that name alone, valid for 30 years, in the `redirect` folder beside the other server keys. It prints `hnsRecords` at `awaiting_services` and again in the review: one `A` record and one `TLSA 3 1 1` record. Publish both in the signed Handshake zone. Setup never contacts that zone. Back up the folder: a new key needs a new TLSA record and a new signed policy.

The release takes every capability away from Caddy when it serves both names, so ports 80 and 443 must be open to ordinary accounts. Otherwise setup stops with `hns_unprivileged_ports_required`. The floor `net.ipv4.ip_unprivileged_port_start` must be 80 or lower, also after a reboot. It affects every process on the server, so read [Open the low ports for a Handshake name](../BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name) before changing it.

With this name the permanent unit also gets `CAP_NET_BIND_SERVICE`. If the floor is above 80 after a reboot, the site alone uses it to start on ports 80 and 443. A later fault in this certificate or key, or in the start with both names, also disables only the redirect. See [shared ingress](shared-ingress.md).

## 3. Run it

Comments cannot be added to a site later, so the first run must say whether it has them. For a site with comments, the first v1 site included, start with this command, before `services` is in the choices:

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --require-discussion "$DISCUSSION_APP_ID"
```

Only for a site that shall never have comments, start with this one:

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --without-comments
```

A fresh setup with neither stops with `comments_choice_required` before it changes anything, also with `--names` or `--approve`. A returning community gives neither. Once the choice is saved, the plain command continues, and so does a setup that an older version began:

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json
```

Every stop is safe. Run the same command again to continue. Setup keeps finished steps, never replaces a key and refuses changed choices.

Take the ID from the written agreement with the `service_operator`, never from the services file. Setup records it with the fixed choices and prints `requiredDiscussionAppId` on every run that continues setup. A first run can stop before anything is saved, so repeat the option until that line shows the agreed ID and `.choices.discussionAppId` in `/var/lib/pirate-web2-setup/<SITE>/steps.json` is the same. Only then can later runs, `--names` included, leave it out. Repeating the same ID is harmless. A services file that does not request song discussion (`songEngagement`) with exactly this ID stops with `discussion_requirement_unmet` before anything is prepared or signed. Do not continue a new site with votes and comments that does not print the agreed ID, and do not approve its commitment. With `--without-comments`, setup saves that as `.choices.withoutComments`, prints `withoutComments` on every run that continues, and stops with `comments_not_chosen` if the services file has any `songEngagement`. Neither choice can be added, changed or removed later on the same server (`choices_changed`), and a returning community can use neither (`discussion_requirement_return_refused`). Setup cannot check who agreed the ID or whether the provider accepts it.

At `awaiting_services` the release is installed and the server's keys exist. The output has their public addresses. Write the services file, add it to the choices, and run the command again.

```json
"services": { "file": "/srv/services.json", "sha256": "<digest>" }
```

## 4. Services file

Everything in it is public. Setup refuses a field that the server decides, and a section for a feature that was not selected.

| Field | Content |
| --- | --- |
| `schema`, `communityId` | `pirate.web2-host-services/1` and the ID that setup printed |
| `chainRpcUrl` | RPC address for chain 6343 |
| `signing` | `origin` and `closureSha256` of the signing site |
| `managedInputsTrust` | `keyId` and `spki` of the service issuer |
| `enrollment` | `notice` and `policy` of the registration service |
| `deployment` | `freshness`, `ipfsGateways`, `managedOrigin`, `postingPeriod` and `posts` |
| `signingKeyId`, `moderationSigner`, `recognition`, `controller` | The feed signing name, two public signers and the owner's address. The Wizard accepts no other wallet |
| `publishingWindow` | `validFrom` and `expiresAt` in seconds |
| `funding` | `publisherMinimumWei`, and `drawingMinimumWei` with a drawing sender |
| `learning` | `contract`, `paymentToken` and `speechAdmission`. For Study or Karaoke |
| `dance` | `source`, `captureTtlMs`, `rulesDocument`, `rubricText`, `consent`, `ownerWindow` and optional `reviewerConsent`. A consent has `version`, `text`, `publicityText` and `admission` |
| `live` | `hostWallet`, `swarmNodeUrl`, `swarmGatewayUrl`, then `postageBatchId`, or `paidOwner` and `gnosisRpcUrls`. With [the writer on this server](../BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer) only `hostWallet` and `gnosisRpcUrls` |
| `rewards` | `token`, `decimals`, `operatorWallet`, `payoutWallet`, `veryAppId`, `rpcUrl` and `group` |
| `songEngagement` | `requested`, which is `true`, and `veryAppId`, for votes, comments and replies on songs. A site with votes and comments needs it, with the ID of step 3. After `--without-comments`, leave it out. Without it discussion is off, and an ordinary upgrade cannot add it |
| `mirrors` | Optional. The CIDs that the site names as mirrors, 1 to 16, without `ipfs://` |

`group` has `numerator`, `denominator`, `prizeAtomic`, `delayMs` and `sealMarginMs`. Leave at least 20 minutes between the close and the seal.

### ENS mirror from the first day

Use `ensName` for a new site. Setup then does all of this itself, as [the guide](../BARE-SERVER-GUIDE.md#ens-name) describes. This section is the way by hand, with an archive that you build and an admission that you sign. Without both fields setup behaves as before. With them, the first signed policy already names the archive, so the daily renewal of the IPNS key needs no upgrade first.

At `awaiting_services` the host issuer exists. [Build and check the archive](#build-and-check-the-archive) first. Put it and its receipt in a private folder of the service account, outside the issuer folder, and sign the admission as that account. `RELEASE` is the installed release and `KEYS` is `/var/lib/pirate-web2-keys/SITE`.

Set `ENS_NAME` to the full `.eth` name before running the command. Without `--ens`, a new installation shows “No ENS name” in Settings.

```sh
sudo install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$KEYS/ens"
sudo install -m 600 -o "$SERVICE_USER" -g "$SERVICE_USER" site.car receipt.json "$KEYS/ens/"
sudo -u "$SERVICE_USER" "$RELEASE/toolchain/node" --import "$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs" \
  "$RELEASE/source/deploy/linux/web2-ens-mirror-admission-issuer.ts" --issuer-dir "$KEYS/issuer" \
  --installation-id "$SITE" --canonical-origin "https://$HOSTNAME" --receipt "$KEYS/ens/receipt.json" \
  --car-file "$KEYS/ens/site.car" --rpc-url "$ENS_RPC" --key-label "$KEY_LABEL" --expected-ipns "$IPNS_KEY" \
  --ens "$ENS_NAME" --allow-create false --out "$KEYS/ens/admission.json"
```

Put the `rootCid` of the receipt in `mirrors` in the services file, and the path in the choices:

```json
"ensMirrorAdmissionFile": "/var/lib/pirate-web2-keys/<SITE>/ens/admission.json"
```

Setup checks the signature, host, origin, community, source commit and archive before anything is signed. It reads the archive again on each run until then. The digest of the exact admission file goes into the signed policy as `ensMirrorAdmissionSha256`, so the commitment covers it. Another file is refused by setup and by provisioning, even with a valid signature of the same host.

Keep the admission and the archive in place and unchanged afterwards. If the admission is missing, exposed, damaged or replaced at a start, or the saved mirror state is unusable, the site still starts and only the mirror is off. Nothing is published then, and the journal has one line with `event: "ens_mirror_disabled"` and a `reason`. The [host inspection](../../deploy/linux/README-web2-host-inspect.md) shows the same under `names.ensMirror`. Restore the approved file with mode `0600`, owned by the service account, and restart the service. The IPNS record expires 7 days after its last renewal. A new admission needs a new signed policy.

Keep earlier admissions and their archives after a page replacement. Settings saves the source path beside the publication journal before switching pages. If a later update is cancelled and a publication reply is lost, Settings may need that earlier admission to verify an explicit retry. Restore the original bytes at the saved path. For a switch made before paths were saved, Settings checks the generated folders and `$KEYS/ens/admission.json`. If the original admission was elsewhere, supply an exact copy at that flat path only if it is unused. Keep the archive at its original path. A matching page CID alone is insufficient.

The line `ens_mirror_state_created` is normal at the first start. Later it means that the saved mirror state was lost. Nothing is renewed until the operator confirms the publication in the Wizard again.

An ENS name that already points to `ipns://<key>` needs no change and no Ethereum transaction. With `--allow-create false` and `--expected-ipns`, the publisher only changes the CID behind that key. Setup itself publishes nothing. The first publication is a click on Publish in the Wizard. It uses the key from Connect storage, or a token file as [listener publication](listener-publication.md#optional-ens-mirror-host-setup) describes. Renewal starts after it.

For a rehearsal, never use the IPNS key, key label or storage token of a live name. Use a separate key and a token that cannot reach the live one, or install no token. The program cannot know that a host is a rehearsal. The review in step 6 shows `ensMirror` with `keyLabel` and `expectedIpns`, and the reviewer must compare them with the launch record. The commitment covers `mirrors` and the digest of the admission file, shown as `admissionSha256`. The key label and IPNS key are inside that file.

#### Build and check the archive

The release builder normally makes the archive. If they did not, build it from a clean checkout of the release commit. That needs Git, Node 24 and the locked dependencies, installed as in the [builder document](../BARE-SERVER-BUILDER.md#build-the-release). `ARCHIVE_DIR` is a new folder and `RECEIPT` a new file, both absolute paths outside the checkout. The archive is `car/site.car` in that folder.

```sh
cd "$CHECKOUT/apps/web" &&
  node scripts/check-listener-publication.ts --source-commit "$SOURCE_HEAD" \
    --canonical-origin "https://$SITE_HOSTNAME" --expected-community-id "$COMMUNITY_ID" \
    --out-dir "$ARCHIVE_DIR" > "$RECEIPT" &&
  sha256sum "$ARCHIVE_DIR/car/site.car" &&
  jq '{sourceCommit, rootCid, carSha256}' "$RECEIPT"
```

The archive depends only on the release commit, the hostname and the community ID, which is calculated from `communityKey`. All three are known before the release is built. You receive `site.car` and `receipt.json` outside the shipment folder, because a seventh file there is refused.

Compare them before you sign. `SOURCE_HEAD` is the `sourceHead` of the release, and `SITE_HOSTNAME` and `COMMUNITY_ID` are the values you already use. `ROOT_CID` and `CAR_SHA256` are the values that the release builder sent by another route.

```sh
printf '%s  site.car\n' "$CAR_SHA256" | sha256sum --check --strict - &&
  jq -e --arg origin "https://$SITE_HOSTNAME" --arg community "$COMMUNITY_ID" --arg commit "$SOURCE_HEAD" \
    --arg root "$ROOT_CID" --arg car "$CAR_SHA256" \
    '.schema == "pirate.listener-offline-check/1" and .canonicalOrigin == $origin and
     (.expectedCommunityId | ascii_downcase) == ($community | ascii_downcase) and
     .sourceCommit == $commit and .rootCid == $root and .carSha256 == $car' receipt.json
```

It must print `site.car: OK` and `true`. Otherwise stop and ask for the right archive.

## 5. Check the recognition key

The recognition profile in the services file contains a digest of the recognition binding, and the binding contains a digest of the provider access key. A wrong key digest is otherwise found only when the recognition service refuses to start, after the host has signed and the community is registered. Setup therefore stops at `awaiting_recognition_check` until the key has been compared with the profile that will be signed.

The digest is `hashJson({ accessKey })`, the SHA-256 of the canonical JSON object. It is not the SHA-256 of the key alone.

The operator can check the services file first, on the machine that already holds the key. Nothing is sent or written. The request and the files it names must be private to the current user, mode 0600.

```json
{ "services": "/abs/services.json", "binding": "/abs/recognition-binding.json", "credentials": "env" }
```

```sh
node deploy/linux/web2-host-compose-cli.ts --action recognition --request /abs/request.json
```

`credentials` is `env` for `ACRCLOUD_ACCESS_KEY` and optional `ACRCLOUD_HOST`, `fd:N` for an open descriptor, or `file:` and an absolute path. A descriptor or file contains `{"accessKey":"...","host":"..."}`, where `host` is optional. Never put the key in the request or an argument. The access secret is not needed and is refused.

Setup repeats the check on the server, on the composed file. Add both paths to the choices and run the command again.

```json
"recognition": { "binding": "/srv/recognition-binding.json", "credentials": "/dev/shm/recognition-key.json" }
```

The credentials file must be named `recognition-key.json` and have mode 0600. Setup reads it once at the start of the run and removes it before anything else, so no exit leaves it behind: a finished run, a refusal, a signal or a crash. Keep it in `/dev/shm`, because removing a file does not wipe a disk. Ubuntu removes an account’s files there when its last login ends, so keep one open until setup has started. Setup passes the key to the check through a pipe and does not copy it.

Create the file immediately before the run that needs it, and again after a refusal. A run that stops and still needs the key says so in `recognitionKey`. The result is recorded for that composed file, so later runs do not need the key. Setup does not touch the file if it refuses the choices themselves or is killed before it has started. Remove the file yourself then. The output has digests only. `identifyHostChecked` is `false` if `host` was left out.

## 6. Approve

At `awaiting_review` setup prints the values that will be signed and a `commitment`. The reviewer compares them with the launch record. Then run:

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --approve "$COMMITMENT"
```

After this point changed services are refused. If they are wrong, stop and ask the reviewer.

## 7. Fund the publisher

The registration service sends the publisher no gas, because `publisherInitialWei` must be `0`. Somebody has to fund that account by hand.

The address is known at `awaiting_services`, so fund it while the contracts are being verified. Setup reads the balance before it opens the Wizard. Below `publisherMinimumWei` it stops at `awaiting_funding` and prints the address, chain and balance. Send test ETH on chain 6343 from an account that you choose, then run the command again.

A community that [comes back from a copy](community-return.md) needs less, and setup waits for the money.

A drawing sender is shown in the same list but does not stop setup. Fund it before the first drawing.

## 8. Open the Wizard

Setup starts the key agent and then the attended service, `pirate-web2-attended.service`. The service belongs to systemd and not to your terminal, so it keeps running when the SSH connection closes. You need no `tmux`. It has its own control group, which also holds Caddy. If the service ends unexpectedly, systemd closes Caddy and everything else in that group, so the old public site does not stay open. The permanent service is enabled but stays stopped.

Setup waits until the service has written its pairing code. It then prints `attended_wizard_ready` with the path of the private output file, and never the code. Read the file as root:

```sh
sudo cat "$OUTPUT"
```

Run the forwarding command from the file on the owner’s computer. Leave it running and paste the entire `http://localhost:PORT/` link into a new tab. OpenSSH listens on the available IPv4 and IPv6 loopback addresses on that computer and forwards to the server’s IPv4 loopback listener. A code lasts 24 hours. If nobody has used it by then, a service that renews codes adds a new one, so use the last line. A release without that feature leaves the old code there. In that case, stop the session as in step 9 and run setup again. After a first pairing, no new code is written.

If setup stops at `attended_wizard_starting`, or your connection closes, run the same command again. It finds the running service and does not start a second one. Errors of the service are in `journalctl -u pirate-web2-attended.service`. Continue with [the operator launch](wizard-operator-launch.md).

Before starting, setup prints the digest of the publishing credential. The service issuer needs it for the registration packet.

## 9. Stop the attended service

Do this once the Wizard has finished and the installation is active, before you start the permanent service.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --stop-attended
```

Setup sends one `SIGTERM` to the main process. The service then closes the site, its sockets and its lease in order. Setup waits, checks that the lock is gone, that no socket can still be in use and that the ports are free, removes the output file and prints `attended_released` with the name of the permanent unit. Only then start that unit:

```sh
sudo systemctl start "$PERMANENT_UNIT"
```

Do not use `systemctl stop` for the attended service. It signals every process at once and later kills what is left. Do not run setup without `--stop-attended` after this step, because that opens a new attended session.

## Where things are

`SITE` is the hostname with hyphens in place of dots.

| Path | Content |
| --- | --- |
| `/var/lib/pirate-web2-setup/SITE` | The record of finished steps, the shipment and the composed files. `attended` holds the output file of the attended service, and only root can open that folder |
| `/var/lib/pirate-web2-keys/SITE` | Issuer, role keys, agent folders and the drawing key |
| Parent of the release's plan folder | Service state and connection keys. `installation-owner.json` names the installation that owns the folder. Setup checks it on every run, so keep it in a backup |
| `/usr/local/lib/pirate-web2/SITE` | Caddy |

Back up the keys and the state together. Setup cannot create a lost key again.

## When it stops

Output is one line of JSON. Exit code 3 is a normal pause and 1 is a refusal.

| Code | Meaning |
| --- | --- |
| `setup_part_changed` | A file in `web2-host-setup` is missing or changed. Nothing ran. Extract the program and the folder again |
| `setup_program_not_from_this_release` | The program or one of its parts is not the one in this shipment. Extract it again |
| `disk_space_insufficient` | A filesystem is too small. `filesystems` gives the folders on it, the free and required space, and what is missing. The check runs before Docker, the account or any folder is made, and again when setup continues. Free or add space and run again |
| `dance_tools_missing` | Dance is chosen, and the server has no `ffmpeg` and `ffprobe` of the same version 6.1 with the encoders `libx264` and `aac`. The check runs at the start of every run, before the account or any folder is made. Install `ffmpeg`, then run setup again |
| `service_user_must_be_uid_1000` | `serviceUser` names an account, but `existing` has user ID 1000, or its group ID is not 1000. If the name is wrong, remove `serviceUser` |
| `state_directory_not_empty`, `release_already_installed`, `port_in_use` | This is not a new host. Setup changes nothing there |
| `unregistered_state_writer` | A running or stopped container, often from an earlier installation, can write to this community's storage. `containers` gives each name, ID and path. Find out what it belongs to. If it is no longer needed, stop and remove it, then run setup again. Setup removes none. The Wizard makes the same check before each approval |
| `state_owner_mismatch` | Another installation owns the state folder. Nothing in it was changed. Do not continue this setup |
| `state_owner_missing`, `state_owner_invalid` | Setup cannot prove that the state folder belongs to this installation, because `installation-owner.json` is missing or damaged. Nothing in it was changed. Find out which installation made the folder before you do anything else |
| `host_setup_placeholder_in_...` | The services file still has a template marker, such as `<REPLACE...>` or `<UPPER_CASE>`. The code ends with the field in lower case, for example `managed_inputs_trust_key_id`. Fill it in |
| `host_setup_speech_admission_invalid` | `learning.speechAdmission` has a missing, misspelt or extra field, or a value that the services cannot run, such as a member limit of 0 or above `dailyUnits`. Nothing is signed yet. Correct it |
| `host_setup_identities_incomplete` | Key creation was interrupted. Nothing has used these keys yet. Ask before removing them |
| `host_setup_drawing_sender_unsupported_by_release` | The release was built without the drawing sender's migration. No key was made |
| `command_failed` | A release command refused. `command` names it and `reason` gives its code |
| `preflight_refused` | The listed check failed. Correct it and run again |
| `waiting_for_current_block` | The newest block is too old. Run again later |
| `awaiting_recognition_check` | Nothing is signed yet, and this run had no key file. Every run removes it, also one that stops. Send the key again and rerun |
| `host_setup_recognition_access_key_raw_sha256` | The binding has the SHA-256 of the key alone. Make the binding, profile and services file again with `hashJson({ accessKey })` |
| `host_setup_recognition_access_key_mismatch` | The binding is for another key |
| `host_setup_recognition_identify_host_mismatch` | The binding is for another provider host |
| `host_setup_recognition_profile_mismatch`, `host_setup_recognition_policy_mismatch` | The profile to be signed does not name this binding, or the composed file has two profiles |
| `recognition_credentials_not_private` | The key file must be a regular file with mode 0600. It was removed. If it was a link, remove its target too |
| `recognition_credentials_not_removed` | Setup could not remove the key file and did not continue. Remove it |
| `host_setup_mirrors_invalid` | `mirrors` must have 1 to 16 different CIDs without `ipfs://` |
| `host_setup_ens_mirror_admission_missing` | There is no file at `ensMirrorAdmissionFile` |
| `host_setup_ens_mirror_admission_unreadable` | `ensMirrorAdmissionFile` is a link, is not a regular file or is over 128 KiB |
| `web2_ens_mirror_admission_digest_mismatch`, `web2_provision_ens_mirror_admission_changed` | The admission is not the file that setup measured. Restore the approved one |
| `web2_provision_ens_mirror_admission_invalid` | The admission is missing, not private or not signed for this host |
| `host_setup_ens_mirror_community_mismatch` | The admission is for another community |
| `host_setup_ens_mirror_root_not_listed` | `mirrors` lacks the `rootCid` of the admission, so renewal could not run |
| `host_setup_ens_mirror_source_commit_mismatch` | The archive was built from another commit than this release. Build it again from the `sourceHead` of the release and sign a new admission |
| `host_setup_ens_mirror_archive_missing` | The archive that the admission names is not there. Restore the same file |
| `host_setup_ens_mirror_archive_unreadable` | The archive is a link, is not a regular file, is over 64 MiB, or is not private to the service account. It needs mode `0600` |
| `host_setup_ens_mirror_archive_digest_mismatch` | The archive is not the one in the receipt. Restore the checked file |
| `inputs_changed_after_prepare` | The services file, the admission path or the admission file changed after review began |
| `host_not_ready` | The units are not accepted. The reasons are listed |
| `attended_wizard_starting` | The service runs but has written no code yet. Run again |
| `attended_service_stopped` | The service ended by itself. Read its journal |
| `attended_output_missing` | The service runs, but its output file was removed. No new code can be written |
| `attended_still_stopping` | The service has not finished closing. Run `--stop-attended` again |
| `attended_stop_failed` | The service ended with an error. Treat it as an unclean exit and read its journal |
| `attended_not_released` | The listed lock, socket or port is still there after an unclean exit. A Dance or Telegram socket is listed only if it may still be in use. Setup removes none of them. Ask before you do |
| `controller_already_running` | The permanent service is running |
