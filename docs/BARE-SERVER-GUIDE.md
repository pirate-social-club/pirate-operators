# From a bare server to a working community site

This guide takes one community from an empty Linux server to a public HTTPS site on MegaETH testnet, chain `6343`. Read it from top to bottom. Every command, value and file format for a first installation is on this page, and each operator command runs from an unpacked archive instead of a source checkout. Whether a command has been shown to start that way is stated [near the end](#the-26-operator-commands). Optional features and incidents have their own chapters in the [reference](BARE-SERVER-REFERENCE.md). Release building is in the [builder document](BARE-SERVER-BUILDER.md).

## What you receive and from whom

A release can be a public download, but there is no public contact for outside teams. Continue only if you already work with someone who can act as `release_builder`, `service_operator` and `reviewer`. Ask them for the release, the operator tools, the signing site, room in the registrar, sponsorship and the review, all before you pay for anything.

The shortest route is a site with songs only. Set `"features": []` in step 3. You then need no Karaoke test token and no Learning or Dance contract, and there is no approval 4. You still need the community key in step 2, the ElevenLabs key and everything else in the table. Activities cannot be added later. Do not take this route with a Handshake main address: in this version such a site can post songs only after approval 4, which this route does not have. Nobody has finished this route on a server yet.

Collect everything in this table before you rent a server. Each item has a role, because one person can hold several roles. Where nobody is named for an item in version 1, the table says so. An item without a provider stops you at the step shown.

| Item | Provided by | What you get | Needed in | State in version 1 |
| --- | --- | --- | --- | --- |
| Server release | `release_builder` | Six files, listed below, and by another route the digests `shipmentSha256`, `receiverSha256` and `setupSha256` | Step 3 | Built for your features and paths. Ask for one before you rent |
| Operator tools | `release_builder` | `operator-tools.tar.gz` with `operator-tools.json`, and by another route the archive’s SHA-256 | Step 1 | Built once for each release, from the same commit. It is not signed |
| Worker file | `release_builder` | One `.json` file and, by another route, its SHA-256 | Step 9 | Not one of the six files. You can also make it yourself from the operator tools, as step 9 shows |
| Shared contract record | `reviewer` | `shared-contracts-6343.v1.json`, in `docs/self-hosting/` of the operator tools | Step 2 | Status `verified-live-6343`, read at safe block `38184649` and matched to a real installation. Its values are printed in step 2 |
| Signing site | `service_operator` | Its HTTPS address, and by another route its `closureSha256` | Step 5 | No release document names a site or its operator. That operator deploys the site from a source checkout, because the operator tools do not hold that command. Ask who runs it before you rent |
| Registrar | `service_operator` | Its address and revision, the name of its key in Infisical, a grant with room for one more community, and the public funder address | Step 4 | Shared by all communities. Nobody is named to give room to an outside team |
| Test ETH of the owner | `community_owner` | Some test ETH in the owner’s wallet, for the network fee of approval 4. A site with songs only needs none | Step 10 | From the public faucet below. The signing site does not pay this fee |
| Infisical and Cloudflare access | `service_operator` | Two Infisical projects, a signed-in CLI profile, a machine identity that reads one folder, and a Cloudflare account with the Workers Paid plan, an R2 subscription and a `workers.dev` name | Step 4 | Your own accounts, or the ones of the operator who helps you. Workers Paid costs at least 5 USD a month (at the time of writing) |
| Two computers | `service_operator` | The server, with Ubuntu 24.04 on x86-64, and a separate Linux x86-64 computer for the operator | Steps 1 and 3 | Your own. [Below](#choose-these-values-first) are the server’s requirements |
| Song recognition | `service_operator` | An ACRCloud account with room for one more project and one more File bucket | Step 4 | The plan may allow only one bucket. See [Recognition catalog](#recognition-catalog) |
| Test ETH | `service_operator` | About 0.02 test ETH on chain `6343` | Steps 2 and 6 | From the public MegaETH testnet faucet at `https://testnet.megaeth.com` (at the time of writing) |
| Karaoke test token, not for songs only | `community_owner` | A token address on chain `6343` and its decimals | Step 5 | Nobody is named to supply one. The recorded installation used `0xc5321666f425812d1c12f44da7bfe08ceb00044b`. Get its issuer’s agreement and read its decimals before you use it. The site calls the token of `rewards.token` “test USDm” in notices and in the wallet, whatever its real name is |
| Hostname, storage key and speech key | `community_owner` | A domain, a Filebase bucket with an IPFS RPC token, and an ElevenLabs key | Steps 3 and 7 | Your own accounts, with [a Filebase account for this site alone](#a-filebase-account-for-each-site). Choose its plan for videos: at the most 200 a day of 32 MiB, which is 6.25 GiB a day, and nothing is removed by itself |
| First song | `community_owner` | Three MP3 files of up to 25 MB each: the full song, the instrumental and the vocals. For Study and Telegram also the lyrics, with at least four different lines | After setup | Music you have the right to publish. One ordinary MP3 is not enough |
| Acceptance and approvals | `reviewer` | Written acceptance of the open risks below, and a check of every digest before a signature or a send | All steps | A person other than the one who prepared the file. Nobody is named for outside teams |
| Swarm writer and gateway, for Live only | `service_operator` | An HTTPS address for Gnosis, and two more DNS names that point to the server. A site whose main address is a Handshake name needs no such names | Before step 5 | [Installed on the site’s own server](#for-live-only-install-the-storage-writer). It needs no money of its own |
| Very app ID for song discussion | `service_operator` | The public application ID agreed for this community. Record it in writing with the community ID, separately from the setup files | Before the first run of setup in step 3 | Needed only for a site with votes and comments. A site started with `--without-comments` needs none, also with songs. No supplier is confirmed for outside teams. Do not start a site with votes and comments while the ID is missing or unconfirmed |
| Very app ID and wallet checks for Rewards only | `service_operator` | The agreed prize app ID, which may be the same as the discussion ID, and a second site on which both wallets were tried | Before step 5 | Without both, leave Rewards out |

The six release files are `shipment.json`, `release-primary.tar`, `image.tar`, `release-build-manifest.json`, `bootstrap-body.json` and `web2-release-shipment-cli.py`. A shipment with a seventh file is another kind, and the setup program refuses it.

Ask the `release_builder` to confirm these points in writing.

1. Both archives come from the same commit. `sourceHead` and `sourceTree` are equal in `operator-tools.json` and `release-build-manifest.json`.
2. The release was built from `e5454a19c41fd0e71038403be0e03e968a166fd1` or a later commit that contains it. Earlier commits lack parts that this guide uses. They also refuse the [publishing terms](#publishing-terms) shown here with `invalid_integer`, because their largest numbers were smaller. The [builder document](BARE-SERVER-BUILDER.md#what-the-release-commit-contains) lists them. For v1, also confirm that the release includes `0033_song_engagement.sql`, host setup for `songEngagement`, `services/linux-discussion-policy.ts`, `services/linux-song-engagement.ts` and the setup options `--require-discussion` and `--without-comments`. A release without them does not ask about votes and comments, so do not use it for a new site. The commit floor alone does not establish this.
3. The release was built for exactly the activities you want, with Live and Rewards only if you selected them. They cannot be added later. If the release does not exist yet, ask for a date. The recorded build and packing took 12:39 on the builder’s machine, and making the Worker file was not timed.
4. The operator tools hold the [26 commands](#the-26-operator-commands) listed below, and the start test of that exact archive passed. The release build does this test itself. For an archive packed by hand, ask for its table, `COMMAND-SMOKE.md`.

The `reviewer` accepts these open risks in writing. The command that creates the service keys has created and read back four keys on at least two staging installations. The provider’s refusal of a duplicate name was proven once, on 24 December 2026, on `https://app.infisical.com`. Two creates of one name at the same moment were not tried, and another Infisical site needs [its own test](create-install-roles.md#before-creating-keys) first. The registration commands completed one staging installation with an earlier release. The committed-lock registration and `observe-inclusion` have completed on a test server. The only command that signs the recognition settings is still labelled rehearsal-only. The three small Cloudflare tokens in step 4 have not been tried live. Setup has completed several sites on a test server that was emptied first, but no run on a newly rented server is recorded. If any of these is not acceptable, stop here.

## Who does what

| Role | Work |
| --- | --- |
| Owner, `community_owner` | Supplies the domain and provider keys, pairs once, connects the controller wallet and gives four approvals |
| Administrator | Has `sudo` on the server and runs every command marked for the server |
| Operator, `service_operator` | Runs contracts, registration, cloud deployment, attachment and health from the operator machine |
| Service issuer | Holds the key that signs the registration and the recognition settings. Usually the operator |
| Reviewer, `reviewer` | Compares digests and records with independent copies before a signature, a send or an approval |
| Release builder, `release_builder` | Makes the release, the operator tools and the Worker file. Does nothing on your server |

## Choose these values first

| Value | Rule or example | Who chooses |
| --- | --- | --- |
| Hostname | A domain or new subdomain you control, lowercase | Owner |
| Handshake name, optional | One name of two labels that redirects to the hostname, such as `club.example-name`. The owner enters it on [the names page](#choose-the-names). After the review it can only be added with a new release | Owner |
| ENS name, optional | One name such as `your-name.eth` that the owner controls. Entered on the same page. Needs a release with the ENS page, a free IPNS name at Filebase and a small Ethereum fee, once | Owner |
| `SITE` | The hostname with dots replaced by hyphens. For example, `pirate-community.example` becomes `pirate-community-example`. For the optional managed login it has at most 47 characters and does not end in `-publish` | Follows from the hostname |
| Activities | Any of `study`, `karaoke` and `dance`. Rewards needs Karaoke | Owner |
| Controller wallet | The owner’s MOSS account that will control the community [for good](#what-can-never-be-changed). It opens in the signing site’s window. Choose “Create account” on `https://account.megaeth.com`, before the setup day. An ordinary Ethereum wallet does not work here | Owner |
| Registration prefix | `pirate-` and up to 48 lowercase letters, digits or hyphens, not ending in a hyphen | Operator |
| Publishing prefix | The same rule, and a different name | Operator |
| Chain endpoint | `https://carrot.megaeth.com/rpc`, or another HTTPS address without a login or query | Operator |
| IPFS gateways | Two HTTPS addresses | Operator |
| Setup notice | Text shown to the owner, for example “This site is registered on MegaETH testnet by the operator of this server. Your wallet address and approvals are public on the chain.” | Operator, reviewer |
| Feed signing name, posting period | Short lowercase names, for example `feed` and `open` | Operator |
| Worker addresses | `https://<publishing prefix>.<account subdomain>.workers.dev` and `https://<publishing prefix>-recognition.<account subdomain>.workers.dev`. Known before deployment, because the prefix fixes them | Operator |
| Publishing terms | Songs, pins, bytes, recognition requests, post fee, dates, moderation cap and quotas. Step 5 has an example | Owner, reviewer |
| Speech allowance | For example `400` units a day, `130` of them kept for Study and at most `150` for Telegram guests | Operator |
| Dance texts | Rules, judging text, consent text and publicity text. Step 5 has a sample | Owner |

### Votes and comments

The owner decides about votes and comments on songs before the first run of setup, which [starts only with that choice](#run-setup-for-the-first-time). They cannot be added later, not even by an upgrade. To have them, the first run names the agreed app ID, and the operator adds this line with the same ID to `services.json` in [step 5](#step-5-describe-the-services-to-the-server), next to `funding`:

```text
"songEngagement": { "requested": true, "veryAppId": "<Very app ID>" }
```

Members prove once with a palm scan in the Very app that they are human, and the app ID belongs to that check. It is signed with the rest and cannot be changed, so try it with one real palm scan before the first run of setup in [step 3](#run-setup-for-the-first-time), which already fixes the ID. In a source checkout, `npm run very:probe -- --live --app-id "$VERY_APP_ID"` opens a test page for that, and the verifier must answer `valid`. Without that answer, do not start setup.

When setup stops at `awaiting_review` in step 6, and before the reviewer approves, the administrator looks at what will be signed:

```sh
. "$HOME/server.env"
sudo jq '[.bindingPolicyBody.graph.applicationBindings[] | select(.name == "SONG_ENGAGEMENT_PROFILE_JSON").text | fromjson | {requested, appId}]' "$HOST_FILES/provision.json"
```

It must show one entry with `"requested": true` and the app ID that was tried. An empty list `[]` means that votes and comments are off for good. That is right only if setup was started with `--without-comments`. Otherwise stop and do not approve. The owner sees the same choice as “Votes and comments” in Approval 1.

### What can never be changed

Decide these before step 2. They are signed or stored once, and no upgrade, page or command changes them later. The way out of a wrong value is a new community, which starts empty.

| Value | What it means later | What to choose |
| --- | --- | --- |
| Hostname and community key | They are the site’s identity | A domain that the owner will keep |
| Controller wallet | It alone posts songs, and it approves every upgrade. Without its passkey there are no more songs and no more upgrades | The owner’s own MOSS account with a passkey they will not lose, never a throwaway or test account |
| Publisher, and the community’s configuration after approval 4 | The publisher signs and pays for every post. After any change to it, to the controller or to the configuration, posting stops and the site does not start again, with no way back in this release | Nothing. Setup makes the publisher’s key on the server. When fees are high, [wait](#when-network-fees-are-high) |
| Handshake name and ENS name | An upgrade can add a missing one, but never change or remove one | Only names that the owner will keep |
| Activities | Only Telegram can be added later | All that the community may ever want |
| Paid Live: the host account (`hostWallet`), the two names of the storage writer and the two Gnosis addresses | Only the host account may broadcast. If it is lost, or one of the Gnosis addresses disappears, Live ends for good | A host account with a passkey that will not be lost, never a spare or test account, names under the community’s own domain, and two established providers |
| Rewards: program wallet, payout account, drawing account, token, chance, prize, times and Very app ID | Every drawing has the same prize and chance. The upgrade’s approval page has labels for these fields, but the program refuses a changed value. With a wrong Very app ID no prize can be claimed | Accounts, a prize and an app ID that were tried on another site first. Once this site is funded, no other site may pay from its payout account, because a transfer that this site does not know stops all payouts and new drawings |
| Song discussion | Ordinary upgrades refuse to add, drop or change the active request (`discussion_request_changed`). On a site returned from a copy, discussion stays closed until the owner starts it in Settings | Check the public app ID before the first installation. Keep discussion support in successor releases |
| Publishing limits | By count, the largest numbers are enough for ten years at 1000 posts a day, which is 3,650,000 posts. How fast the recognition database is at that size was not measured. A song uses 1 of the 10,000,000 `songs` and 3 of the 30,000,000 `pinAdds`. A video uses 2 `pinAdds`, or 3 once it is hidden. When a smaller number is used up, songs and videos stop | The largest numbers, as in [the example](#publishing-terms) |
| Publishing period | Publishing ends after ten years. New terms can begin then, but a site with renewed terms [cannot come back from a copy](self-hosting/community-copy.md) yet. The permission for Study, Karaoke and Dance also lasts ten years | Ten years, the only length that is accepted |
| Speech units kept for Study, and whether one member has a limit | The other speech numbers can be raised, never lowered below the signed ones | A limit for one member, because it cannot be added later |
| Dance rules, judging text and consent | An upgrade refuses other texts | Texts that the owner has read and accepts for ten years |
| Song recognition project and bucket | They are part of the signed settings | A pair that no other site uses |

The server’s address is signed too. Another server means [bringing the community back](self-hosting/community-return.md) from its encrypted copy, so start on the one you will keep.

### The server

The server needs Ubuntu 24.04 on x86-64, systemd, a public IPv4 address, administrator rights through SSH and nothing on ports 80 and 443. A Handshake main address and Live need [more ports](#more-ports-for-a-handshake-main-address-or-live). `timedatectl` must say `System clock synchronized: yes` and `RTC in local TZ: no`, before setup and after each restart of the server. Before it changes anything, the setup program prints the free and required space of each filesystem that it will use, and stops if one is short. If they are all one filesystem, it asks for about three times the size of the shipment plus 14 GB, which is about 18 GB free for a 1.3 GB shipment. That is counted after the shipment has been copied to the server, so with the copy plan about 20 GB. Give a community a disk of 40 GB or more. Members’ videos may use all of it except the last 9 GiB plus eight times the size of the databases, which stay free for the site, its next upgrade and the daily copy. The server keeps an ordinary video while at least 5 GiB remain for new posts, and a dance that others can learn for good. Once room for new posts drops below 5 GiB, it removes local copies of ordinary videos older than 30 days once the community’s storage account in use says that it has the file and the file can be read from outside, and keeps a played video on the server again when room allows. It keeps an unconfirmed video longer, and asks again every day, until that check succeeds. So after a change to another bucket the videos that are still on the server stay there and take room. When the disk is that full, or its free space cannot be read, the site goes on and only refuses new songs, videos and dance recordings, and sells no new Live. A Live that is paid or on air goes on. The member reads only that posting is not possible right now, and the owner reads under Notifications that the disk is nearly full and what to do, until there is room again. The owner need not wait for that: Settings in the Wizard always says how much room is left for new posts, and warns once it is less than 5 GiB. A larger disk ends it. If space is short, setup stops with `disk_space_insufficient`, names each filesystem and has started no step. Processor count and memory have not been measured, so there is no tested minimum. For paid Live on the same server take at least 4 processor cores, 8 GB of memory and 40 GB of disk. The writer takes 8 GB of that disk for itself, and its installer refuses unless it leaves the site what setup then asks for, so 26 GiB must be free before it. On 40 GB about 12 GiB remain for posts after a second version is installed, and with the writer beside the site only about 4. That is enough for a quiet community. Songs and dances that others can learn stay for good, so take 80 GB or more if you expect many, or paid Lives with replays. All this is calculated and has not been measured. The operator machine is a second Linux x86-64 computer.

You need no external name reader and no mirror file. Those belong to sites with a name outside public DNS.

Work through the steps in order. Step 2 waits for the chain, so start step 3 as soon as its first `send` is done.

## How long to expect

No promise of a finish time is possible. One recorded installation of `586a9e81` took 1:16:09 without an outage of 0:13:03. Scripts did the operator’s work and a test account signed, so people will need longer. That release stopped for a safe block twice, 8:52 for the registration and 7:01 for the activation, so plan 7 to 9 minutes for each such wait there.

A first installation of this release continues when the transaction is included, before its block is safe. In the recorded run, inclusion came within about 10 seconds of the send. With [the one command](self-hosting/launch-setup.md) and a program that answered for the owner, an install on 24 December 2026 took 470 seconds from pairing to the open site. It still waits for a safe block in the places where this guide says so. In samples, a block became safe 115 to 574 seconds after it was made. After 15 minutes without a new safe block, stop and ask the operator of the chain endpoint. Never send again to make a wait shorter.

## Step 1. Prepare the operator machine

The operator does this once. The machine needs `/usr/bin/flock`, `jq`, `curl`, `python3`, `openssl` and the `infisical` command, signed in. It needs no Git, Foundry, npm or installed Node.

You receive one SHA-256 for the whole archive, by another route. Check it before you unpack or run anything. Then unpack into a new, empty folder that will never move. Never unpack over an older copy, because old files would stay among the new ones.

Set `ARCHIVE` to the absolute path of the archive, `ARCHIVE_SHA256` to that value and `TOOLS_PARENT` to the absolute path of a folder that does not exist yet.

```sh
printf '%s  %s\n' "$ARCHIVE_SHA256" "$ARCHIVE" | sha256sum --check --strict - &&
  mkdir -m 700 "$TOOLS_PARENT" &&
  tar -xzf "$ARCHIVE" -C "$TOOLS_PARENT" &&
  cd "$TOOLS_PARENT/operator-tools" &&
  sha256sum -c --quiet --strict SHA256SUMS && echo tools_ready
```

Go on only after `tools_ready`. If `mkdir` says that the folder exists, choose another name. The last check only finds a damaged copy. It does not replace the digest from the other route, because the list is inside the archive.

```sh
export PATH="$PWD/bin:$PATH"
umask 077; ulimit -c 0
node --version
```

The version must be `v24.18.1`, from the archive’s own Node. The archive unpacks to about 1.1 GB in roughly 45,650 files. The check reads each of them, and its time was not recorded. It prints nothing while it works, so look again after 10 minutes, and stop if the disk is idle and there is still no answer. Never run `npm` here, and never edit or move the folder. Registration records its path and the digest of its packages, and closing registration needs both unchanged.

Compare the two source records. The second file is in the server release.

```sh
jq -r '.sourceHead, .sourceTree' "$OPERATOR_TOOLS_JSON"
jq -r '.sourceHead, .sourceTree' "$RELEASE_BUILD_MANIFEST"
```

Both pairs must be equal and must be the commit that the reviewer approved. This replaces `git rev-parse` and `git status`, because an archive has no repository to ask.

Then check the packages that registration uses. It only reads.

```sh
node --input-type=module -e 'import { pathToFileURL } from "node:url"
const { ownedManagedPackageDependencies: read } = await import(pathToFileURL("harness/managed-install-dependencies.ts").href)
const install = await read(); await install.verify(); console.log(install.provenance.kind)'
```

It must print `owned-committed-lock`. An earlier form of this check accepted only one existing workstation. That limit is gone with this archive.

The archive has 26 operator commands. The [list near the end](#the-26-operator-commands) shows where each is used and has a check that all are present. Run it now.

Run every later operator command from this folder. In a new shell, repeat the `cd`, `export PATH` and `umask` lines, and set again every value you use, such as `RPC` and `DIRECTORY` from step 2. Some commands refuse any environment variable they do not expect, so define this Bash function in each shell. `OPERATOR_PROFILE` is the signed-in Infisical profile.

```sh
export INFISICAL_PROFILE="$OPERATOR_PROFILE"
clean_env() (
  ulimit -c 0
  for NAME in $(compgen -e); do
    case "$NAME" in
      PATH|HOME|TMPDIR|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS) ;;
      INFISICAL_PROFILE|INFISICAL_CLIENT_ID|INFISICAL_CLIENT_SECRET) ;;
      *) unset "$NAME" ;;
    esac
  done
  exec env -u _ -u PWD -u OLDPWD -u SHLVL "$@"
)
```

These rules hold for every operator command below.

- Input files are regular files with one link and mode `0600`, in folders with mode `0700`, given by absolute path without links.
- A name that ends in `_SHA256` is the plain `sha256sum` of the file with the same name. Take it from the review record, not from the copy you are about to use.
- A `canonicalDigest` is another value, printed by `harness/launch-digest.ts record`, with `0x` in front.
- Exit code 0 is the only success. Most commands print one JSON line, `{"error":"<code>"}`, on stderr or stdout; `harness/launch-contracts.ts` and `harness/megaeth/deploy-community-activation.ts` print a bare text code (for example `launch_contract_usage`), and `harness/managed-registration-cli.ts` prints `{"ok":false,"error":"<code>"}`.
- Send output to a private folder of its own. Never send it into a `stateDir`, because the shell empties the file before the command starts.

Most names in the commands are explained where they first appear. These are not, so set them when you reach their step. Give files by absolute path in your private folder. A file that a command writes must not exist yet.

| Name | Value |
| --- | --- |
| `OPERATOR_TOOLS_JSON`, `RELEASE_BUILD_MANIFEST` | The received `operator-tools.json` and `release-build-manifest.json` |
| `SITE`, `SITE_HOSTNAME`, `PUBLISHING_PREFIX`, `SIGNING_ORIGIN` | The values you chose or received, from the tables above |
| `PUBLISHING_ORIGIN`, `RECOGNITION_ORIGIN` | The two Worker addresses, without a slash at the end |
| `WORKERS`, `WORKERS_SHA256` | The Worker file and the digest that came by another route. A Handshake main address needs [another file](#a-handshake-main-address-needs-the-handoff-program) than an ordinary one |
| `ACCOUNT_ID` | The 32-character ID of the Cloudflare account |
| `BOOTSTRAP_TOKEN_ID`, `CLOUD_TOKEN_ID` | The 32-character IDs of the creation token and the automation token |
| `ADMIN_DESTINATION` | The administrator’s SSH destination, `<user>@<server>` |
| `COMMITMENT` | The `commitment` that the setup program prints, after the reviewer has approved it |
| `CLOUDFLARE_INVENTORY`, `EVIDENCE_DIGEST` | A new file for the list of Cloudflare writers, and the evidence digest that the catalog check prints |
| `REGISTRATION_ORIGINAL`, `REGISTRATION_JSON`, `SIGNED_REGISTRATION` | New files for the exported, the prepared and the signed registration. `REGISTRATION_SHA256` belongs to `REGISTRATION_JSON` |
| `RECOGNITION_BODY`, `SIGNED_RECOGNITION` | New files for the prepared and the signed recognition settings |
| `PACKAGE_INPUT`, `PACKAGE_REPORT` | New files for the package request and its printed result |
| `PUBLISHING_READBACK`, `RECOGNITION_READBACK` | New files for the captured replies about the two databases |
| `BATCH_COPY`, `BATCH_AFTER` | Two copies of the activation batch, made before and after approval 4 |
| `REQUEST_DIGEST`, `ACTIVATED_CONFIGURATION` | The `requestDigest` printed before approval 4, and a new file for the changed configuration |

## Step 2. Community key and contracts

The operator does this. It needs nothing from the server. Choose the community key once. It is public, and the contracts are bound to the ID calculated from it, so never replace it.

```sh
node -e 'console.log("0x" + require("node:crypto").randomBytes(32).toString("hex"))'
```

Save the printed value as `COMMUNITY_KEY` in the review record, then calculate `COMMUNITY_ID`.

```sh
node --input-type=module - "$COMMUNITY_KEY" <<'JS'
import { pathToFileURL } from "node:url"
const { directoryInstanceId } = await import(pathToFileURL("packages/community/shared-identity.ts").href)
console.log(directoryInstanceId(6343, process.argv[2]))
JS
```

Four contracts already exist on the chain. These values are from `docs/self-hosting/shared-contracts-6343.v1.json`, version 1, whose status is `verified-live-6343`. Two endpoints agreed on them at safe block `38184649` on 21 December 2026, and they matched the recorded installation.

| Contract | Address | Runtime code hash |
| --- | --- | --- |
| Directory | `0x86e98ef27c6a19c9572d23e088272ec3692f00fe` | `0x79e29292b6b6108646c977e795ef2c1670f543e24c3dad0b47d846fe6a4e1973` |
| Posts | `0x45dba0800412fb78ea5cedf7147e924f14d3c890` | `0x4c1c0c269d97d30f059a28865937f401f31a95d9543e708244592b991c76ce69` |
| Capture policy | `0xfd2ca8319cbed9df74eb2a36b8cdadd391e64054` | `0x00bf638e1bce708719d0237ca13ed2e5012c641921c6544be5898e5cd828b076` |
| Fee oracle proxy | `0x420000000000000000000000000000000000000f` | `0xfa8c9db6c6cab7108dea276f4cd09d575674eb0852c0fa3187e59e98ef977998` |
| Fee oracle implementation | `0xc0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3000f` | `0x4d195a9d7caf9fb6d4beaf80de252c626c853afd5868c4f4f8d19c9d301c2679` |

The genesis hash is `0x37521b7ab268caffc10a6e23bee0ace6e53f8227b7595fff117b00ac837f29a8`. The directory was deployed in block `35319754`, the posts contract in block `35320117` and the capture policy in block `37060213`.

Read them again before use. This sends nothing. The proxy’s implementation is printed last.

```sh
RPC=https://carrot.megaeth.com/rpc
DIRECTORY=0x86e98ef27c6a19c9572d23e088272ec3692f00fe
POSTS=0x45dba0800412fb78ea5cedf7147e924f14d3c890
CAPTURE_POLICY=0xfd2ca8319cbed9df74eb2a36b8cdadd391e64054
```

```sh
node --input-type=module - "$RPC" "$DIRECTORY" "$POSTS" "$CAPTURE_POLICY" \
  0x420000000000000000000000000000000000000f <<'JS'
import { createPublicClient, http, keccak256 } from "viem"
const [rpc, ...addresses] = process.argv.slice(2)
const client = createPublicClient({ transport: http(rpc) })
if (await client.getChainId() !== 6343) throw Error("wrong_chain")
const { number: blockNumber } = await client.getBlock({ blockTag: "safe" })
const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
const word = await client.getStorageAt({ address: addresses.at(-1), slot, blockNumber })
const implementation = "0x" + word.slice(-40)
console.log("genesis", (await client.getBlock({ blockNumber: 0n })).hash)
for (const address of [...addresses, implementation]) {
  const code = await client.getCode({ address, blockNumber })
  console.log(address, code ? keccak256(code) : "no_code")
}
JS
```

Every line must equal the table. If one differs, stop and ask the reviewer. Confirm with the operator of the registrar that it uses this same directory.

Write `INPUTS`, a private file. The template hashes are fixed by the release. `sender` is a new account used only for the two sends, and its key is the secret that `signerKey` names, as `0x` and 64 lowercase hex characters. `stateDirectory` exists, is empty and has mode `0700`.

```json
{
  "schema": "pirate.launch-contract-inputs/2",
  "chainId": 6343,
  "sourceCommit": "<sourceHead of the release, 40 hex, no 0x>",
  "runtimeTemplates": {
    "learning": "0xd41f9dc386c517a4e4f8795e74dd2955644ef0857207328ed47256629031439c",
    "dance": "0x71b5db0d6f9fc2d85e3cda532ec0ea927d5348f977272997634d4bd1e25d9f80"
  },
  "genesisHash": "0x37521b7ab268caffc10a6e23bee0ace6e53f8227b7595fff117b00ac837f29a8",
  "communityId": "<COMMUNITY_ID>",
  "saltVersion": 1,
  "sender": "<deployer address, lowercase>",
  "signerKey": {
    "projectId": "<Infisical project UUID>",
    "environment": "staging",
    "secretPath": "</path/of/the/secret>",
    "secretName": "<SECRET_NAME>"
  },
  "stateDirectory": "<absolute path of a new private directory>",
  "directory": {
    "address": "0x86e98ef27c6a19c9572d23e088272ec3692f00fe",
    "runtimeHash": "0x79e29292b6b6108646c977e795ef2c1670f543e24c3dad0b47d846fe6a4e1973"
  },
  "posts": {
    "address": "0x45dba0800412fb78ea5cedf7147e924f14d3c890",
    "runtimeHash": "0x4c1c0c269d97d30f059a28865937f401f31a95d9543e708244592b991c76ce69"
  },
  "capturePolicy": {
    "address": "0xfd2ca8319cbed9df74eb2a36b8cdadd391e64054",
    "runtimeHash": "0x00bf638e1bce708719d0237ca13ed2e5012c641921c6544be5898e5cd828b076"
  },
  "feeOracle": {
    "address": "0x420000000000000000000000000000000000000f",
    "proxyRuntimeHash": "0xfa8c9db6c6cab7108dea276f4cd09d575674eb0852c0fa3187e59e98ef977998",
    "implementation": "0xc0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3000f",
    "implementationRuntimeHash": "0x4d195a9d7caf9fb6d4beaf80de252c626c853afd5868c4f4f8d19c9d301c2679"
  }
}
```

Write the Learning terms as `STEP_TERMS`. These figures worked on 21 December 2026 and are not a recommendation for another fee level.

```json
{
  "schema": "pirate.launch-contract-terms/1",
  "step": "learning",
  "confirmation": "included",
  "rpcUrl": "https://carrot.megaeth.com/rpc",
  "maxSafeAgeSeconds": 600,
  "approvalWindowSeconds": 2592000,
  "walletBalanceCapWei": "2000000000000000",
  "gas": "160000000",
  "maxFeePerGasWei": "2000000",
  "maxPriorityFeePerGasWei": "0",
  "dataFeeReserveWei": "1000000000000",
  "danceReserveWei": "1000000000000000",
  "reviewedTopUpWei": "0"
}
```

The highest cost of a step is `gas` times `maxFeePerGasWei`, plus `dataFeeReserveWei`. The deployer’s balance must cover that and `danceReserveWei`, and stay below the cap. Send it 0.0015 test ETH before you start and do not touch it until Dance is verified. At the time of writing, the public MegaETH testnet faucet at `https://testnet.megaeth.com` gives 1 test ETH per 24 hours per IP address, covering the roughly 0.02 test ETH needed across steps 2 and 6.

The Dance terms are a second file with the same fields, with `step` as `dance`, `gas` as `"320000000"` and `danceReserveWei` as `"0"`. Keep `confirmation` as `included` there too: without it, Dance waits for a safe block. Write both files now, so that the reviewer can approve them together. Only tools from an earlier release refuse `confirmation` in the Dance terms.

```sh
FIXED=(--inputs "$INPUTS" --inputs-sha256 "$INPUTS_SHA256")
TERMS_ARGS=(--terms "$STEP_TERMS" --terms-sha256 "$STEP_TERMS_SHA256")
node harness/launch-contracts.ts --action stock-command "${FIXED[@]}" "${TERMS_ARGS[@]}"
```

This prints a JSON object; run the command in its `invocation` field. It is a dry run and saves `stock-plan.json` in `stateDirectory`. The reviewer approves the SHA-256 of that file, `STOCK_PLAN_SHA256`. The one plan serves both steps. Then run these four with `STEP` as `learning`. `prepare` prints `OPERATION_DIGEST`. The reviewer runs `review` and approves the `REVIEW_DIGEST` it prints.

```sh
STEP_ARGS=(--step "$STEP" "${FIXED[@]}" "${TERMS_ARGS[@]}" --plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256")
node harness/launch-contracts.ts --action prepare "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action review --operation "$OPERATION_DIGEST" "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action send --approve "$REVIEW_DIGEST" "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action verify "${STEP_ARGS[@]}"
```

Repeat only `verify`, every few seconds, while it says `waiting`. Never repeat `send`. With `confirmation` as `included`, a step should be verified soon after inclusion. That was not timed. Without that line it waits for a safe block, 2 to 10 minutes in samples.

As soon as Learning is `verified`, set `STEP_TERMS` to the Dance terms, `STEP` to `dance`, and run `TERMS_ARGS`, `STEP_ARGS` and the four commands again. If `prepare` stops with `launch_contract_learning_not_verified`, Learning is not in the checked block. Nothing was sent. Run `verify` for Learning, then the same `prepare` again. After 15 minutes of `waiting`, give the output to the reviewer.

The network can still replace a recent block. Dance contains its own block number, so it would then be another contract. Run Dance’s `verify` once more just before approval 4. It must say `verified` again, and it does not wait for a safe block. After anything else, stop and ask the reviewer.

| Stop | What to do |
| --- | --- |
| `launch_contract_budget_exceeds_cap`, `launch_contract_terms_reserve` | Correct the terms by the rule above |
| `launch_contract_safe_stale` before `send` | Wait for a newer block and prepare again |
| `launch_contract_approval_expired`, `launch_contract_changed_since_approval` before `send` | Prepare and review again |
| `launch_contract_shared_changed`, `launch_contract_fee_oracle_changed` | A shared contract differs from `INPUTS`. Stop and ask the reviewer |
| Any result of `send` other than `sent` | Final hold. Never send again. Give the output to the reviewer |

Verifying Dance writes `launch-contracts-result.json`. Keep it and its SHA-256. It has the Learning address and the whole Dance `source`. A site with Study, Karaoke or Dance needs both contracts, because Study and Karaoke are set up only together with Dance. A site with songs only skips this step, and approval 4 later.

## Step 3. Prepare the server

The administrator does this. First compare the server’s SSH host key fingerprint with the one in the provider’s console. Then add the DNS-only A record for the hostname, and check that no old A, AAAA or CNAME record conflicts. If the hosting provider has a firewall, allow incoming TCP 80 and 443. Do not open any other port except SSH and [those named below](#more-ports-for-a-handshake-main-address-or-live).

```sh
sudo true && echo administrator_can_use_sudo
sudo apt-get update
sudo apt-get install --yes jq openssl python3 curl ca-certificates rsync
sudo ss -lntp '( sport = :80 or sport = :443 )'
getent passwd 1000
sudo ufw status
```

If the site will have Dance, also run `sudo apt-get install --yes ffmpeg` now and check that `ffmpeg -version` and `ffprobe -version` both say 6.1, because setup and the service refuse Dance without that version of both.

Nothing may listen on ports 80 and 443. If `ufw` is active, run `sudo ufw allow 80/tcp` and `sudo ufw allow 443/tcp`. If user ID `1000` exists, setup uses that account for the site. On a fresh Ubuntu server it is often the administrator’s own account. That works. If it belongs to something else, use another server.

#### More ports for a Handshake main address or Live

Skip this for an ordinary web address without Live. Open each port in the provider’s firewall too.

| Site | Incoming ports | If `ufw` is active |
| --- | --- | --- |
| Main address is a Handshake name | 53, TCP and UDP | `sudo ufw allow 53/tcp` and `sudo ufw allow 53/udp` |
| Storage writer for Live beside the site | 1634, TCP | `sudo ufw allow 1634/tcp` |

A site whose main address is a Handshake name runs its own name server for that name, beside the site. Setup neither installs nor checks one. `sudo ss -lntup '( sport = :53 )'` may show only `127.0.0.53` and `127.0.0.54`, which belong to Ubuntu. Let the name server listen on the server’s own address, not on all addresses. It must give signed answers over both UDP and TCP, and hold the `A` and `TLSA` records that setup prints as `hnsRecords`. After each reboot, check that it runs. This was rehearsed in a container with Knot DNS on 28 December 2026. The first run on a real server is still to come.

Copy the six files to a private folder on the server with `rsync --partial --compress --bwlimit=<KB per second>`, which can resume. Set the limit to about half of your upload speed. At full speed the copy slows the chain requests of the steps beside it until they stop. The files are 1.3 GB, or about 430 MB compressed, which takes about 6 minutes at half of 20 Mbit/s. If the release builder says that the release is public, you can instead [download it on the server](self-hosting/upgrade.md#download-a-release), set `SHIPMENT` to its folder, use the same folder as `shipment.directory` below and go on with the `tar` line. On 24 December 2026 no release was public, and that command ended with `release_not_found`. Then check them as an ordinary user, because the receiver refuses to run as root. The three digests came by another route.

```sh
umask 077
SHIPMENT="$HOME/shipment"
chmod 700 "$SHIPMENT" && chmod 600 "$SHIPMENT"/*
printf '%s  %s\n' "$SHIPMENT_SHA256" "$SHIPMENT/shipment.json" | sha256sum --check -
printf '%s  %s\n' "$RECEIVER_SHA256" "$SHIPMENT/web2-release-shipment-cli.py" | sha256sum --check -
/usr/bin/python3 -I -B "$SHIPMENT/web2-release-shipment-cli.py" verify "$SHIPMENT" "$SHIPMENT_SHA256"
cd "$HOME"
tar -xf "$SHIPMENT/release-primary.tar" --strip-components=4 \
  release/source/deploy/linux/web2-host-setup-cli.py release/source/deploy/linux/web2-host-setup
printf '%s  %s\n' "$SETUP_SHA256" web2-host-setup-cli.py | sha256sum --check -
```

`verify` prints the image ID and exits with 0. The recorded check and unpacking on the server took under 5 seconds. A slow disk can need a minute or two. If `tar` finds no such file, the release was built without the setup program. In that case the server must be [set up by hand](BARE-SERVER-REFERENCE.md#set-up-the-server-by-hand), which is much longer.

### For Live only: install the storage writer

Do this before the setup program, because the writer first reads the Gnosis chain. That took 20 minutes in the run of 24 December 2026, and setup refuses paid Live until it is done. Paid Live can only be chosen in this first setup, never later.

1. The owner adds two more A records at the registrar that point to this server, one name for uploads and one for viewers. The first signed policy names both, and [they can never be changed](#what-can-never-be-changed). A site whose main address is a Handshake name needs neither: skip these two records, because its own address carries uploads and playback. If `ufw` is active, run `sudo ufw allow 1634/tcp`. If the provider has a firewall of its own, open TCP `1634` there too.
2. Unpack the writer from the release that you just checked, and download Bee. The installer checks every program.

   ```sh
   mkdir "$HOME/writer" && cd "$HOME/writer"
   tar -xf "$SHIPMENT/release-primary.tar" --strip-components=4 release/source/deploy/bee-writer release/source/deploy/linux/web2-host-setup/room.py
   tar -xf "$SHIPMENT/release-primary.tar" --strip-components=2 release/toolchain/node
   curl --fail --location --output bee https://github.com/ethersphere/bee/releases/download/v2.8.5/bee-linux-amd64
   ```

3. Write `writer.json` there. `site` is the hostname of the community. `lineMbit` is how fast this server can send, in Mbit/s, at least 100. Take it from the provider’s offer, and the smaller number if there are two. It decides [how many people can watch](#how-many-people-can-watch).

   ```json
   {
     "site": "community.example",
     "writerHost": "swarm-writer.community.example",
     "gatewayHost": "swarm-gateway.community.example",
     "gnosisRpcUrl": "https://gnosis-rpc.example",
     "lineMbit": 500
   }
   ```

   If the main address is a Handshake name, leave out `writerHost` and `gatewayHost`. The installer then uses two names that exist only inside this server, and says so in its status.

4. Install it. It ends with exit code 3 and `awaiting_site`, because the site does not exist yet.

   ```sh
   sudo /usr/bin/python3 -I -B install-writer.py writer.json "$PWD"
   ```

5. Ask how far it is, as often as you like. Go on with setup meanwhile.

   ```sh
   sudo /usr/bin/python3 -I -B /opt/pirate-writer/install-writer.py --status
   ```

6. In step 5, the `live` section of `services.json` then holds only `hostWallet` and `gnosisRpcUrls`. Setup fills in the two addresses and the owner of the storage, and gives the writer the site’s values.
7. Once setup is done, and again after each Live, keep a copy of the writer’s key away from the server. Whoever has it owns the storage that people paid for. Run this on the operator’s machine. It asks for a new password for the copy, and nothing readable is written to a disk. Then it opens the copy once, checks that all seven files are inside and not empty, and names the key that is inside, which must be the `paidOwner` that the installer printed. If anything fails, it says so and leaves no file.

   ```sh
   (
     set -euo pipefail
     umask 077
     COPY="writer-$(date -u +%FT%H-%M-%SZ).tar.gz.gpg"
     trap 'rm -f "$COPY.part"; test -e "$COPY" || echo "NO COPY WAS MADE" >&2' EXIT
     ssh ADMIN@SERVER sudo -n tar -C / -czf - var/lib/pirate-writer-bee/keys var/lib/pirate-writer-bindings var/lib/pirate-writer-setup etc/pirate-writer |
       gpg --symmetric --cipher-algo AES256 --output "$COPY.part"
     gpg --decrypt "$COPY.part" | python3 -I -c \
       'import json,re,sys,tarfile; need=sys.argv[1:]; tar=tarfile.open(fileobj=sys.stdin.buffer,mode="r|gz"); found={m.name.removeprefix("./"):(tar.extractfile(m).read(1<<20).strip() if m.isreg() else b"") for m in tar if m.name.removeprefix("./") in need}; tar.close(); sys.stdin.buffer.read(); bad=[n for n in need if not found.get(n)]; bad and sys.exit("missing or empty: "+", ".join(bad)); addr=json.loads(found[need[0]]).get("address",""); (isinstance(addr,str) and re.fullmatch(r"[0-9a-fA-F]{40}",addr)) or sys.exit("unreadable swarm.key"); print("The copy holds the key of 0x"+addr)' \
       var/lib/pirate-writer-bee/keys/swarm.key var/lib/pirate-writer-bee/keys/libp2p_v2.key var/lib/pirate-writer-bee/keys/pss.key \
       etc/pirate-writer/bee.password var/lib/pirate-writer-bindings/batch-bindings.json \
       var/lib/pirate-writer-setup/binding-file.json var/lib/pirate-writer-setup/node.json
     mv "$COPY.part" "$COPY"
   )
   ```

   If `sudo` on the server asks for a password, this cannot work from outside. Then log in to the server, run `sudo -v`, run the same block there without `ssh ADMIN@SERVER`, fetch the file with `scp` and delete it on the server.

#### How many people can watch

A viewer needs 1.2 Mbit/s. All viewers together get three quarters of the line, less 40 Mbit/s that the storage writer may use itself, so the site always keeps a quarter.

| `lineMbit` | People at the same time, about |
| --- | --- |
| 100 | 20 |
| 250 | 90 |
| 500 | 200 |
| 1000 | 400 |

All Lives and replays on this server count together. The table keeps a fifth in reserve for people who open the page at the same moment. When all places are taken, a player waits and asks again, so the picture can stop for some. The proxy was tested with 200 viewers and a stand-in for the storage. The rest is calculated, and nothing was measured on a real server yet.

To change `lineMbit` later, correct `writer.json` and run the command of step 4 again, but not during a Live.

The writer never stops the site. [Its limits, and what a restart, an upgrade or a lost server does to it](../deploy/bee-writer/README.md#beside-the-site-on-one-server), are on its own page.

Write `choices.json` beside the program. Set `hostname`. The owner enters a Handshake or ENS name later, on [the names page](#choose-the-names). Leave out the activities you do not want, and keep `communityKey` from step 2. Study and Karaoke need Dance: without `"dance"`, they are refused with `study_and_karaoke_require_dance`. For Live, add `"live"` to `features`. For Rewards, add `"rewards"` and also set `"drawingSender": true`. Without `"rewards"`, that flag is refused with `drawing_sender_requires_rewards`. To let the owner connect a Telegram bot in the Wizard, add `"telegram"` to `features`. It needs nothing in `services.json`. Decide before the first run. A finished site can add it only [in an upgrade](../deploy/linux/README-web2-upgrade-prepare.md).

```json
{
  "schema": "pirate.web2-host-setup/1",
  "hostname": "pirate-community.example",
  "serverIpv4": "203.0.113.10",
  "communityKey": "<COMMUNITY_KEY>",
  "shipment": { "directory": "/home/<administrator>/shipment", "sha256": "<shipmentSha256>" },
  "features": ["study", "karaoke", "dance"],
  "installDocker": true
}
```

`serverIpv4` is signed with the policy, so enter the address of the server that you will keep.

Leave `serviceUser` out. Setup then uses the account that has user ID `1000`, or creates `pirate` if there is none. If you name an account, it must be the one with that ID.

`installDocker` installs Ubuntu’s `docker.io` when Docker is missing. Setup downloads the pinned Caddy 2.11.9 from GitHub and checks it. To use a copy you already have, add its path as `caddy`. Local ports default to `8789` for the Wizard, `8790` behind it and `29443` for the application. Change them with `ports` only if one is in use.

Setup refuses with `docker_packages_not_held` when automatic updates are on and could replace Docker, because the signed policy accepts one exact `/usr/bin/docker`. Its `remedy` is the command to run. When setup installs Docker itself, it holds the packages it added, normally `docker.io`, `containerd` and `runc`, prints them as `dockerPackagesHeld` and goes on. If Docker was already there, it changes nothing and only refuses. Held packages get no security updates on their own, so plan them as [an approved Docker change](../deploy/linux/README-web2-upgrade.md#changing-the-docker-client). `docker_package_owner_unknown` means that no package owns the program. Use a client from `docker.io` or `docker-ce-cli`, and verify its owner with `dpkg -S /usr/bin/docker`. Leave automatic updates on, because they bring the security updates of the operating system.

The names page replaces the first two fields below. Use a field only if the administrator must set the name, for example to keep an IPNS key with `ensKey`. The page then does not offer that name.

| Optional field | Meaning |
| --- | --- |
| `hnsHostname` | One Handshake name of two labels, such as `club.example-name`, that redirects to `hostname`. After the first run has recorded the choices, setup refuses to add or change it, with `choices_changed`. [Open the low ports](#open-the-low-ports-for-a-handshake-name) before that run. Setup prints an `A` and a `TLSA` record as `hnsRecords`, which the operator publishes in the signed zone. The Wizard shows these records and whether the redirect runs. Only the operator check proves the name |
| `ensName` | One ENS name, such as `your-name.eth`, that opens a page for listening. You need control of it in the ENS app. You can change it until setup shows the review. See [ENS name](#ens-name) |
| `ensKey` | Only if the name already points to `ipns://<key>`. `{ "label": "<its name in Filebase>", "ipns": "<key>" }` keeps that key |
| `ensRpcUrl` | An HTTPS address for Ethereum. The default is `https://ethereum-rpc.publicnode.com`, a public service of Allnodes. Change it if you want another provider |
| `reportUrl` | The `https` address of a page where visitors report a post, on a domain name and without `?` or `#`. Ask the community owner for it. Without it the site shows no Report. You can change it until setup shows the review. Once the owner has signed the plan it is fixed: no upgrade can add, change or remove it. So name a page that the owner controls and can keep at that address |

### ENS name

Skip this without an ENS name. Ask the release builder first whether your release contains the ENS page. Setup has named a `.eth` name on a test server, but nobody has pressed Publish there yet.

1. The owner enters the name on [the names page](#choose-the-names).
2. The owner opens the Wizard and pastes their Filebase key under Connect storage, as for every site. It also publishes the name.
3. When the permanent site runs, the administrator [opens the setup page again](#open-the-setup-page-again). The owner opens the name in Settings and chooses Publish.
4. The owner copies the value from that page and sets it in the ENS app as the Content record of the name. This costs a small Ethereum fee, once. Then they choose Check once. The page keeps looking by itself until it says Connected. If it stops, the Check button is back.

Setup makes the page and signs it. It publishes nothing and never changes the ENS name. The server renews the page every day and needs no further Ethereum fee. New songs and pictures appear by themselves, because the page reads the site each time it opens. If renewal keeps failing, the name’s row in Settings says “Needs attention”, and its page says what the owner can do. That is after three failures in a row, or after two days without a renewal. A published page works for seven days without one.

If you put a snapshot of the whole server back that is older than the last “Publish update”, the server does not know the page that the name shows, and says that the name points to an unexpected page. It publishes and renews nothing until you act, and the page stops working seven days after its last renewal. At Filebase, point the name’s key back at the page that was published before, which must still be pinned there. Then choose “Check again”, “Confirm published page” and “Publish update” in the Wizard. The key and the ENS record stay the same. Nobody has tried this at Filebase itself yet.

Do not use `ensName` together with `ensMirrorAdmissionFile`. Setup refuses that with `choices_ens_name_and_admission_file`.

Setup stops in these cases before the policy is signed. To go on without the name, open the names page again and clear it. If the name is in `choices.json`, remove `ensName`, `ensKey` and `ensRpcUrl` together, because setup refuses the other two alone with `choices_ens_name_missing`.

| Message | Meaning |
| --- | --- |
| `host_setup_ens_page_not_in_release` | This release has no ENS page. Go on without the name, or ask the release builder for a release with the page |
| `ens_name_unread` | The Ethereum address gave no answer. Run setup again, or go on without the name |
| `ens_key_not_named`, `ens_key_differs` | The name already uses the IPNS key in the message. To keep it, clear the name on the names page and add `ensName` and `ensKey` with exactly that key to `choices.json`. Otherwise go on without the name. Setup never makes a second key for such a name |

Filebase allows one IPNS name on its free plan. When the limit is reached, Publish says so and creates nothing.

The site makes its IPNS key once, in the Filebase account of the first Publish. With any other account the page says “This Filebase account didn’t publish this name.”, and the owner connects the first one again under “Storage” in Settings, after `sudo community-open`. If that account or its key is lost for good, the site cannot publish this name any more. Ask the release builder, and delete nothing.

#### A Filebase account for each site

A site that stays gets a Filebase account of its own. Never give a test server a token of an account that holds a live name or a live site’s files, not even for another bucket. On 24 December 2026 [Filebase’s pages](https://filebase.com/docs/get-started/access-keys) said that it “currently issues one access key pair per account”, that scoped permissions are “on the roadmap”, and to consider “separate Filebase accounts for each isolated workload”. They call the RPC tokens [“bucket-specific”](https://filebase.com/docs/ipfs/rpc-api) and do not say what a token contains. The token we looked at has the shape of the account’s key pair with the name of the bucket, so treat every token as a key to the whole account. A new bucket in the same account separates nothing.

The pair is changed by hand in the Filebase console, under Access Keys, with Rotate. The old one works “until you confirm rotation”. Expect that this then ends every token of the account at once, which the pages do not say. So first list everything that uses the account, give each its new token, and see that it works before you confirm. Only [when the key may be stolen](#if-somebody-else-may-have-the-publishers-key), confirm at once. Confirm only when no post is still being published: a file that was sent with the old key and is not confirmed yet stays unconfirmed for good once that key has ended.

If a test server already had a token of the account with the live name, keep the name there with `ensKey`, and connect a new account under Connect storage. Before Publish, put a token of the old account in [a separate file](self-hosting/listener-publication.md#optional-ens-mirror-host-setup) on the live server, which then serves the name alone. Rotate the old account’s pair once no test server needs it.

#### Add a name later

Both names are part of the policy that the host signs. Until setup shows the review, the owner can change them on [the names page](#choose-the-names). After that, a name can only be added together with a new release, by `community-upgrade` with `--names`. See [add a name](self-hosting/upgrade.md#add-a-name). The release that is already installed cannot add one. Setup then refuses with `names_fixed_after_prepare`, or with `inputs_changed_after_prepare` for a change in `choices.json`. Ask the release builder when the next release comes before you promise a name to anyone.

### Open the low ports for a Handshake name

Only with a Handshake name. The release takes every capability away from Caddy when it serves two names, so ordinary accounts must be allowed to listen on ports 80 and 443. Ubuntu normally reserves every port below 1024. Setup never changes this itself. It stops with `hns_unprivileged_ports_required` before it prepares anything to sign. The names from the names page are kept, so open the ports and run setup again.

The floor of 80 is host-wide, which is acceptable on a server used for this site alone. It covers the whole network namespace, not one program. Every account on the server, and every container that uses the host network, can then listen on any free port from 80 up. SSH on port 22 stays reserved. The administrator first looks for other accounts, containers and existing settings.

```sh
getent passwd | awk -F: '$3 >= 1000 && $3 < 65534 { print $1 }'
if command -v docker >/dev/null; then sudo docker ps --format '{{.Names}} {{.Networks}}'; fi
grep -rs ip_unprivileged_port_start /etc/sysctl.conf /etc/sysctl.d /run/sysctl.d /usr/lib/sysctl.d || echo no_existing_setting
cat /proc/sys/net/ipv4/ip_unprivileged_port_start
```

If another tenant or an unknown service is there, stop and use another server. A current value of 80 or lower is already enough. Never raise it. The next block writes one file only when the value is above 80, and keeps the old value for the way back.

```sh
FLOOR_FILE=/etc/sysctl.d/60-pirate-hns-ports.conf
FLOOR="$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start)"
if [ "$FLOOR" -gt 80 ]; then
  printf '%s\n' "$FLOOR" > "$HOME/port-floor-before"
  printf 'net.ipv4.ip_unprivileged_port_start = 80\n' | sudo tee "$FLOOR_FILE"
  sudo sysctl -p "$FLOOR_FILE"
else
  echo floor_already_low_enough
fi
cat /proc/sys/net/ipv4/ip_unprivileged_port_start
```

The last line must be 80 or lower. Read it again after [the reboot check](#check-a-reboot), because a later file in `/etc/sysctl.d` can override this one. If the value is above 80 after a reboot, the site still starts and only the Handshake name is off. The host inspection then shows `names.hnsRedirect` as `disabled` with the reason `shared_ingress_unprivileged_port_start`. Set the floor again and restart the service. That needs no new approval.

To undo it, remove the file and put the old value back. The Handshake name is then off from the next start of the service.

```sh
sudo rm /etc/sysctl.d/60-pirate-hns-ports.conf
sudo sysctl -w "net.ipv4.ip_unprivileged_port_start=$(cat "$HOME/port-floor-before")"
```

### Check for discard before setup

Run `findmnt -no TARGET,OPTIONS --target PATH` for Docker's data directory
(normally `/var/lib/docker`), the containerd store if used, the site release
and its data directory. Use the nearest existing parent for a new directory.
Check `systemctl is-enabled fstrim.timer` and `systemctl is-active fstrim.timer`.

Setup checks the filesystems in its space report. If it finds the mount option
`discard`, it lists the affected mounts and the timer status and continues.
On a slow virtual disk, deleting files can stall database writes and take the
site offline. Setup leaves mount options and the timer alone.

Keep a copy of `/etc/fstab` before editing it. For each listed mount managed
there, remove only `discard` from its options. If another tool manages a
mount, check its configuration with the server owner.

After editing, run these commands in order.

```sh
sudo systemctl daemon-reload
sudo findmnt --verify
```

Reboot during maintenance only after the reload succeeds and verification
reports no new errors. Repeat the checks after reboot.

Weekly `fstrim` sends the same requests in a batch, so check the schedule with `systemctl list-timers --all fstrim.timer`
and plan for a quiet time. An unknown status means setup could not verify it.

### Let the server start without its boot partition

Ubuntu's cloud images mount `/boot` and `/boot/efi` as disks that the server cannot start without. After a power cut such a disk can be late or damaged. The server then stops before anybody can log in, and the site stays down until somebody uses the provider's console. Look before setup.

```sh
grep -E '^[^#]+[[:space:]]/boot(/efi)?/?[[:space:]]' /etc/fstab
```

No output means that there is nothing to do. Otherwise each line needs `nofail` and a short limit in its fourth field. Setup and `community-upgrade` name the lines that lack them in a warning and go on. They never change `/etc/fstab`. Keep a copy of the file, then add `,nofail,x-systemd.device-timeout=10s` to the options that are there, for example:

```text
LABEL=BOOT  /boot      ext4  defaults,nofail,x-systemd.device-timeout=10s    0 2
LABEL=UEFI  /boot/efi  vfat  umask=0077,nofail,x-systemd.device-timeout=10s  0 1
```

Leave the line of `/` as it is. Then run `sudo systemctl daemon-reload` and `sudo findmnt --verify`, which must report no new errors. The next start uses it.

After a power cut, run `findmnt /boot`. If it prints nothing although the file has a line for it, run `sudo mount /boot` and, if there is a line for it, `sudo mount /boot/efi` before the next system update. Otherwise a new kernel is written to the wrong disk.

### System updates during setup

Leave Ubuntu's automatic updates on. They are security updates. A new server often updates itself in its first hour, and the update restarts services. So setup waits while an update runs and says `waiting_for_system_update`. No automatic update begins while setup works. As soon as the program ends, for whatever reason, or while it waits on the names page or for a typed answer, updates can run again. After half an hour of waiting it ends with `system_update_running`. Run the same command again later. Do not install packages by hand while setup works.

Setup also writes `/etc/needrestart/conf.d/50-pirate-web2-<site>.conf`. With it an update does not restart the setup page, the site or an unfinished upgrade. [What that means for the site](#system-updates-on-the-permanent-site) is below.

### Run setup for the first time

Every site needs this step, with or without a Handshake name. The administrator runs it in the home folder, where `choices.json` is.

Votes and comments cannot be added later, so the first run says whether the site has them. For a site with votes and comments it names the agreed ID. The administrator takes `DISCUSSION_APP_ID` from the written agreement with the `service_operator`, never from a services file, and a second person compares it with the agreement. A wrong ID cannot be changed later. `services` must not be in `choices.json` yet. `SITE` is the hostname with hyphens in place of dots.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --require-discussion "$DISCUSSION_APP_ID"
sudo jq -e --arg app "$DISCUSSION_APP_ID" '.choices.discussionAppId == $app' "/var/lib/pirate-web2-setup/$SITE/steps.json"
```

Setup must print `requiredDiscussionAppId` with exactly the agreed ID, and the second command must print `true`. It reads the saved record, because setup prints the ID shortly before it saves it. A run can stop earlier, for example with `disk_space_insufficient` or `system_update_running`, and then nothing is saved. Repeat both commands, always with the option, until both show the agreed ID. Do not open the names page or go on to step 5 before that. Without the option setup stops with `comments_choice_required` and changes nothing. Afterwards the option is no longer needed, and repeating it with the same ID does no harm.

If setup answers `choices_changed`, first undo any edit of the other recorded choices. If it still does, or the saved ID is different, stop. This setup record cannot become a site with the agreed ID. That needs a new or emptied server, with new server keys.

Only a new site that shall never have comments starts with this command instead. Setup saves that too, and then refuses a services file with `songEngagement`.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --without-comments
```

Once either choice is saved, continue with `sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json`. A returning community starts with that command, without either option.

This creates the service account, verifies the shipment again, loads the image, makes the host issuer, the server’s keys and certificates, measures the container and imports the release. It prints each step’s name. Each completed step appends its duration to `$SETUP/timing.jsonl`, and each release command and receiver part appends its breakdown to `$SETUP/timing-parts.jsonl`. In the recorded run the image load took 24 seconds, the container measurement 4 seconds and the import 75 seconds, so allow 5 minutes, and more if Docker must be installed. A single release command is given at most 15 minutes, and the import and image load an hour. Every stop is safe. Run the same command again to continue. It keeps finished steps and never replaces a key.

It ends with exit code 3 and the status `awaiting_services`. The output is public. Copy it to the review record.

| Printed value | Used for |
| --- | --- |
| `communityId` | Must equal `COMMUNITY_ID` from step 2 |
| `addresses.publisher` | The site’s publisher. It signs and pays for every post |
| `addresses.operator` | The Karaoke operator |
| `addresses.live-feed`, `swarmTokenSha256` | The Swarm writer’s admission, for Live only |
| `drawingWallet` | The drawing account, for Rewards only |
| `issuer` | The host issuer’s digest and public record, `hostTrust` below |

### Choose the names

Skip this if the community will have neither a Handshake name nor an ENS name. Do it any time between the first run of setup, for a site with votes and comments with its saved discussion ID checked, and [step 6](#step-6-review-sign-and-open-the-setup-page), for example while the operator does step 4. Nobody has used this page on a server yet.

1. The administrator starts the page. The command waits until the owner has finished, so keep the terminal open.

   ```sh
   sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --names
   ```

2. It prints the path of a private file as `readThisFile`. The administrator reads that file with `sudo cat` in a second terminal and gives the owner the `ssh` command and the link, by phone or private message. The link works once and lasts 24 hours. A new one then replaces it in the same file.
3. The owner runs the `ssh` command, pastes the link into the address bar of a new tab, enters one name, both or none, and chooses Save.
4. The page shows an `A` and a `TLSA` record for the Handshake name. The owner sets both where they manage that name. An ENS name needs nothing yet. [Its Content value](#ens-name) comes from Settings in the Wizard once the community is online.
5. If the page asks for the low ports, the administrator [opens them](#open-the-low-ports-for-a-handshake-name).
6. The owner chooses Finish. Setup prints `names_saved` and goes on to its usual stop.

If the command ends with `awaiting_names`, the owner had not finished. Run it again. The later setup page uses the same port and also opens with one link, so the owner can leave the `ssh` command running.

Save the server’s names in a file for later shells. It holds no secret.

```sh
cat > "$HOME/server.env" <<'EOS'
SITE='<hostname with hyphens in place of dots>'
SERVICE_USER='pirate'
SETUP="/var/lib/pirate-web2-setup/$SITE"
KEYS="/var/lib/pirate-web2-keys/$SITE"
WORK="/var/lib/pirate-web2-operator/$SITE"
OUT="$HOME/pirate-out"
WEB_UNIT="pirate-web2-$SITE.service"
AGENT_UNIT="pirate-web2-agent-$SITE.service"
RELEASE=$(sudo jq -er .verify.release "$SETUP/steps.json")
STATE=$(dirname "$(sudo jq -er .verify.plans "$SETUP/steps.json")")
HOST_FILES=$(sudo jq -r '.prepare.host // empty' "$SETUP/steps.json")
INSTALLATION_FILE=$(sudo jq -r '.provisioned.installation // empty' "$SETUP/steps.json")
FRONT_PORT=$(sudo jq -er .choices.ports.front "$SETUP/steps.json")
as_service() { (cd / && sudo -u "$SERVICE_USER" env -i HOME="$STATE" PATH=/usr/bin:/bin LANG=C.UTF-8 "$@"); }
release_run() {
  local SCRIPT=$1; shift
  as_service "$RELEASE/toolchain/node" --import "$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs" \
    "$RELEASE/source/deploy/linux/$SCRIPT" "$@"
}
EOS
chmod 600 "$HOME/server.env"
```

Edit the first two lines, then load it. Do this again in every new shell on the server, and after setup has finished a later stage.

```sh
. "$HOME/server.env"
umask 077
sudo install -d -m 0755 /var/lib/pirate-web2-operator
sudo install -d -m 0700 -o 1000 -g 1000 "$WORK"
mkdir -p "$OUT"
```

`WORK` holds files that the service account reads. `OUT` holds copies that the administrator sends to the operator. Move files between the machines with `scp` and compare the SHA-256 at both ends. This is what “the private route” means below.

## Step 4. Keys, cloud accounts and registration

The operator does this from the operator tools folder.

### Cloudflare tokens

Create exactly three account-owned API tokens for one account. Cloudflare calls the write level Edit in the dashboard. Give them these account permissions and nothing else. In particular, give them no DNS, Zone or Workers Routes permission.

| Account permission | Registration token | Creation token | Automation token |
| --- | --- | --- | --- |
| Workers Scripts | Edit | Edit | Read |
| D1 | Edit | Edit | Edit |
| Queues | None | Edit | Read |
| Workers R2 Storage | None | Edit | Read |
| Connectivity Directory | Bind, for Handshake main addresses | None | None |
| Any zone permission | None | None | None |

Cloudflare’s name for the fifth one is `Connectivity Directory Bind`. The registration token needs it if the registrar checks Handshake main addresses, because its Worker then binds a private Workers VPC service. It needs it to create, open and close the registrar. Look at the token’s permissions before `create`: [without this one it fails halfway](#if-create-fails-halfway).

The account needs three things first. It needs an R2 subscription, [as Cloudflare says](https://developers.cloudflare.com/r2/get-started/), and a `workers.dev` name, which you can see and change under “Workers & Pages”. It also needs the Workers Paid plan: the three Workers are set to 30 seconds of processor time per request, the [Free plan allows 10 milliseconds](https://developers.cloudflare.com/workers/platform/limits/#cpu-time), and only the paid plan lets you raise it. An installation on the Free plan has not been tried.

One installation adds three Workers to the account, one here and two in step 9.

The creation and automation tokens need an expiry date, or they are refused. Let both last 60 days, and the machine identity below as well, so that a pause in setup does not end them. Record the 32-character ID of each, which is not the token. The two IDs must differ and become `bootstrapTokenId` and `cloudTokenId`. No setup command changes DNS. If your domain is at Cloudflare, add its records by hand. If a command is refused for a missing permission, stop and tell the reviewer. Do not widen a token, and do not try a second `deploy`.

### Infisical projects and secrets

Create two projects in Infisical, one for the operator’s secrets and one for automation. The project ID is the UUID in the project’s settings. Both use the environment `staging` on `https://app.infisical.com`. The commands accept another site or environment, but that has no live record and the examples here do not cover it. In the automation project, create a machine identity. If Infisical refuses it with status 400 and only `BadRequest`, the plan’s number of identities is used up: on 24 December 2026 it refused the fifth in one account, and on 28 December again. Remove one of a retired site or take a larger plan. The identity can only read the folder `/services/<publishing prefix>/automation`. Keep its client ID and secret for step 9.

Create these folders and secrets. Never put a secret in a command, a file or a chat.

| Project | Folder | Names |
| --- | --- | --- |
| Operator’s | `/runner` | `CLOUDFLARE_API_TOKEN`, the registration token, and `PIRATE_WIZARD_STATE_PASSWORD` |
| Operator’s | `/services/hosted-enrollment` | The registrar’s key, and `HOSTED_PRIMARY_KEYS` if the registrar checks Handshake main addresses. The `service_operator` already keeps both |
| Operator’s | `/services/<publishing prefix>/bootstrap` | `CLOUDFLARE_CREATE_TOKEN`, the creation token, `ACRCLOUD_ACCESS_KEY` and `ACRCLOUD_ACCESS_SECRET` |
| Automation | `/services/<publishing prefix>/automation` | `CLOUDFLARE_API_TOKEN`, the automation token, `PIRATE_WIZARD_STATE_PASSWORD` and `ACRCLOUD_CATALOG_TOKEN` |

Each state password is a new random text of at least 32 characters. If one is lost, its cloud state cannot be read again. The registrar’s key is a secret that the `service_operator` already keeps. You need only its name.

### Recognition catalog

The `service_operator`, who holds the ACRCloud account, creates a new project and an empty bucket in the ACRCloud console for this installation alone. Do this before [the catalog capture](#journal-values-and-catalog-evidence).

1. Use an account in the region of `https://api-v2.acrcloud.com` or `https://us-api-v2.acrcloud.com`. That address is `catalogOrigin`.
2. Create one bucket of type File with private access and leave it empty. Its number is `bucketId`. On 24 December 2026 the plan in use allowed one File bucket for each account and refused the second with “Your bucket number exceeds limits”. Then use another account, a larger plan, or [the bucket of a retired site](#take-over-the-bucket-of-a-retired-site).
3. Create one project for audio identification in the same account and region, with that bucket and no other. Its number is `projectId` and its host is `identifyHost`. Wait until the console shows the project, bucket and index as ready.
4. Store the project’s access key and access secret, and a console token that can read the project and bucket and upload and delete files, under the names in the table above.
5. Before the capture, confirm in the console that the bucket holds 0 tracks. The reviewer confirms that no existing installation uses this pair of `projectId` and `bucketId`.

Keep only the public values in the launch record: `projectId`, `bucketId`, `identifyHost` and `catalogOrigin`, and later `accessKeySha256`, which [a command calculates in memory](#journal-values-and-catalog-evidence). Never write the access key itself to a file on disk.

ACRCloud cannot show every outside writer to a catalog, so the product alone cannot prove that nobody else writes to it. Use a dedicated project for each site, and have the reviewer sign the list of people and systems that hold access.

#### Take over the bucket of a retired site

Only if that site is gone for good, because without its recognition Worker it can neither post nor come back from a copy. No command does this. The operator removes its recognition Worker at Cloudflare, which still holds the catalog token, and then deletes every track in the bucket and the old project in the ACRCloud console. Go on with point 3 above: the new project has a new access key.

### Four service keys

`ROLE_PLAN` is a private file. `ROLE_OUTPUT` is a new empty folder. The two key names must be new.

```json
{
  "schema": "pirate.install-role-plan/2",
  "prefix": "<publishing prefix>",
  "projectId": "<UUID of the operator’s Infisical project>",
  "automationProjectId": "<UUID of a different Infisical project>",
  "roles": {
    "managedInputs": {
      "secretPath": "/services/<publishing prefix>/bootstrap",
      "secretName": "MANAGED_INPUTS_PKCS8_BASE64",
      "keyId": "<new name for the packet signer>"
    },
    "serviceIssuer": {
      "secretPath": "/services/<publishing prefix>/bootstrap",
      "secretName": "MANAGED_SERVICE_ISSUER_PKCS8_BASE64",
      "keyId": "<new name for the service issuer>"
    },
    "moderationSigner": {
      "secretPath": "/services/<publishing prefix>/bootstrap",
      "secretName": "MODERATION_SIGNER_PRIVATE_KEY"
    },
    "recognitionSigner": {
      "secretPath": "/services/<publishing prefix>/bootstrap",
      "secretName": "RECOGNITION_SIGNER_PRIVATE_KEY"
    }
  }
}
```

The first command prints `canonicalDigest`. The reviewer approves it as `ROLE_PLAN_DIGEST`. Run the second command once.

```sh
node harness/launch-digest.ts record --file "$ROLE_PLAN" --sha256 "$(sha256sum "$ROLE_PLAN" | cut -d' ' -f1)"
clean_env node harness/create-install-roles.ts \
  --plan "$ROLE_PLAN" --approval "$ROLE_PLAN_DIGEST" --output "$ROLE_OUTPUT"
```

Require `verified` for the result and for each of the four roles. After any other result, do not run it again. A role marked `not-attempted` got no request, and one that is unconfirmed may exist. Never test a duplicate name with a real key. Keep the plan and output for the reviewer, who starts a new plan with new names. No time was recorded for this command. If it prints nothing for 10 minutes, treat the outcome as unknown.

Then write the two public trust files.

```sh
node --input-type=module - "$ROLE_OUTPUT" "$ROLE_PLAN_DIGEST" <<'JS'
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const load = (file) => import(pathToFileURL(file).href)
const { createJSON, hash } = await load("deploy/linux/backend-state.ts")
const { readPrivateText, readPrivateJSON } = await load("deploy/linux/installed-records.ts")
const { exact, hashJson, insist } = await load("packages/community/common.ts")
const [output, approval] = process.argv.slice(2)
const text = await readPrivateText(join(output, "role-identities.json"))
const ids = JSON.parse(text)
const result = await readPrivateJSON(join(output, "role-outcome.json"))
insist(ids.approval === approval && result.approval === approval && result.state === "verified" &&
  result.identitiesSha256 === hash(text) &&
  ["managedInputs", "serviceIssuer", "moderationSigner", "recognitionSigner"]
    .every((role) => result.roles[role] === "verified"), "roles_not_verified")
for (const [role, name] of [["managedInputs", "inputs-trust"], ["serviceIssuer", "service-trust"]]) {
  const { trust, trustDigest } = ids.roles[role]
  exact(trust, ["keyId", "spki"])
  insist(hashJson(trust) === trustDigest, "trust_digest_changed")
  await createJSON(output, name, trust)
}
JS
```

`ROLE_OUTPUT` now holds `role-identities.json`, `service-trust.json` and `inputs-trust.json`. They are `ROLE_IDENTITIES`, `SERVICE_TRUST` and `INPUTS_TRUST` below. The private keys stay in Infisical. `harness/launch-key-custody.ts` reads one when it needs it, keeps it in `/dev/shm` for one command and removes it.

```sh
CUSTODY_PINS=(--role-plan "$ROLE_PLAN" --role-plan-digest "$ROLE_PLAN_DIGEST" \
  --identities "$ROLE_IDENTITIES" --identities-sha256 "$ROLE_IDENTITIES_SHA256")
```

### Journal values and catalog evidence

One command makes the two journal epochs and their anchors. You choose nothing. `JOURNAL_VALUES` is a new `.json` file in a private folder. The command never replaces it.

```sh
node harness/launch-journal-values.ts init-epoch --output "$JOURNAL_VALUES"
```

The file has a `publishing` and a `recognition` object, each with `epoch` and `restoreAnchorSha256`. Step 9 uses both. Never change them afterwards.

Now calculate the digest of the ACRCloud access key. It is not the plain SHA-256 of the key, so do not use `sha256sum`. `PROJECT_ID` is the operator’s project and `KEY_PATH` is `/services/<publishing prefix>/bootstrap`.

```sh
node --input-type=module - "$PROJECT_ID" "$KEY_PATH" <<'JS'
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const { openInfisicalCli } = await import(pathToFileURL("harness/launch-deploy.ts").href)
const [projectId, secretPath] = process.argv.slice(2)
const read = await openInfisicalCli("https://app.infisical.com", process.env)
const accessKey = await read({ projectId, environment: "staging", secretPath, secretName: "ACRCLOUD_ACCESS_KEY" })
if (!accessKey || /\s/.test(accessKey)) throw Error("access_key_missing_or_has_whitespace")
console.log(hashJson({ accessKey }))
JS
```

Save `BINDING` without the evidence digest. `namespace` is a new random value from `echo "0x$(openssl rand -hex 32)"`.

```json
{
  "schema": "pirate.managed-recognition-binding/1",
  "namespace": "<0x and 64 hex>",
  "catalogOrigin": "https://api-v2.acrcloud.com",
  "bucketId": "<number>",
  "projectId": "<number>",
  "identifyHost": "<host from the console>",
  "accessKeySha256": "<printed above>"
}
```

Capture ACRCloud’s own replies about the project and bucket, and check them. The token reaches only this one command. `AUTOMATION_PROJECT` is the UUID of the automation project and `AUTOMATION_PATH` its folder from the table.

```sh
secret() { infisical secrets get "$1" --projectId "$AUTOMATION_PROJECT" --env staging --path "$AUTOMATION_PATH" --plain --silent; }
ACRCLOUD_CATALOG_TOKEN="$(secret ACRCLOUD_CATALOG_TOKEN)" \
  node harness/launch-evidence-capture.ts catalog --binding "$BINDING" --output "$ACRCLOUD_READBACK"
node harness/launch-journal-values.ts association --binding "$BINDING" --readback "$ACRCLOUD_READBACK"
```

A refused capture leaves no file. On success, add the printed digest as `associationEvidenceSha256`, and save the result as a second file, `BINDING_FILE`. This is the final binding. The capture command checks the access key in memory and leaves it out of the file. `ACRCLOUD_READBACK` holds only its digest, as `accessKeySha256`, and the few fields that are checked. Keep it private all the same. A file from an earlier version that holds `access_key` itself is refused. Make a new capture, and delete the old file.

These two commands were tested offline only and have not met a real provider reply.

Make the recognition profile. `RECOGNITION_ORIGIN` is the address of the recognition Worker.

```sh
node --input-type=module - "$BINDING_FILE" "$ROLE_IDENTITIES" "$RECOGNITION_ORIGIN" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const [bindingFile, idsFile, origin] = process.argv.slice(2)
const binding = JSON.parse(await readFile(bindingFile, "utf8"))
const ids = JSON.parse(await readFile(idsFile, "utf8"))
const signer = ids.roles.recognitionSigner.address
if (!/^0x[0-9a-fA-F]{40}$/.test(signer ?? "")) throw Error("recognition_signer_address_missing")
const profile = { schema: "pirate.recognition-profile/1", namespace: binding.namespace, origin,
  signer, providerBindingSha256: hashJson(binding) }
console.log(JSON.stringify({ ...profile, sha256: hashJson(profile) }, null, 2))
JS
```

Save the output as the `recognition` object for step 5.

### Registration policy

Read the registrar from the directory. This sends nothing.

```sh
node --input-type=module - "$RPC" "$DIRECTORY" <<'JS'
import { pathToFileURL } from "node:url"
import { createPublicClient, http } from "viem"
const { directoryV3Abi } = await import(pathToFileURL("packages/community/web2-directory.ts").href)
const [rpc, address] = process.argv.slice(2)
const client = createPublicClient({ transport: http(rpc) })
const { number: blockNumber, baseFeePerGas } = await client.getBlock({ blockTag: "safe" })
const grant = await client.readContract({ address, blockNumber, abi: directoryV3Abi, functionName: "registrarPermission" })
const balance = await client.getBalance({ address: grant.account, blockNumber })
console.log(JSON.stringify({ ...grant, balance, baseFeePerGas },
  (_, value) => typeof value === "bigint" ? String(value) : value, 2))
JS
```

`account` is `registrar` and `revision` is `registrarRevision`. `validUntil`, in seconds, must be more than 30 days away, because the owner’s approval can be used for that long. Check it before you create the service. `totalRegistered` must be below `totalLimit`. If the grant has no room or time left, only the directory’s administrator can change it, so stop and ask the `service_operator`.

Write the policy. `inviteMaxSeconds` and `challengeSeconds` are 30 days, so an approval given today still works later. Never change them on a service that already exists. The other dates and limits are the ones of the recorded installation. The registration token’s Workers subdomain gives `serviceOrigin`. `noticeSha256` is `0x` and the SHA-256 of the exact notice, from `printf %s "$NOTICE" | sha256sum`.

```json
{
  "schema": "pirate.hosted-enrollment-policy/1",
  "pilotId": "<registration prefix>",
  "serviceOrigin": "https://<registration prefix>.<account subdomain>.workers.dev",
  "deployment": {
    "schema": "pirate.web2-directory/3",
    "chainId": 6343,
    "directory": "0x86e98ef27c6a19c9572d23e088272ec3692f00fe",
    "directoryCodeHash": "0x79e29292b6b6108646c977e795ef2c1670f543e24c3dad0b47d846fe6a4e1973",
    "directoryAbiSha256": "0x4fba8e677f4acd83f77151dde8f5cc39900b2b427f809892dfea8369f6972935",
    "sourceCommit": "30106a358dd13c6319e53a4db9f30bd36a59a110",
    "deploymentBlock": "35319754"
  },
  "registrar": "<account printed above>",
  "funder": "<public funder address from the service_operator>",
  "registrarRevision": "<revision printed above>",
  "noticeSha256": "<0x and SHA-256 of the notice>",
  "inviteMaxSeconds": 2592000,
  "challengeSeconds": 2592000,
  "maxSafeBlockAgeSeconds": 600,
  "broadcastRetrySeconds": 30,
  "maxBroadcastAttempts": 1,
  "registrationGas": "8000000",
  "topupGas": "60000",
  "maxFeePerGas": "2000000",
  "maxPriorityFeePerGas": "0",
  "extraFeeCeiling": "4000000000000",
  "extraFeeField": "l1Fee",
  "globalCeiling": "20000000000000",
  "communityCeiling": "20000000000000",
  "recipientCeiling": "0",
  "controllerInitialWei": "0",
  "publisherInitialWei": "0"
}
```

One registration reserves `registrationGas` times `maxFeePerGas`, plus `extraFeeCeiling`. That is 0.00002 test ETH here, so these ceilings allow exactly one registration. The registrar’s balance must cover it. Keep both initial amounts at `"0"`, because any other value is refused. The operator funds the publisher by hand in step 6.

### Registration service

`BOOTSTRAP_REQUEST` is a private file outside `directory`. Make `directory` first, with `mkdir -m 0700`. If it is missing or open to others, `plan` answers `bootstrap_directory_missing_or_not_private` and nothing has begun. Add `registrarRevision` beside the policy only when the revision is not `9`.

```json
{
  "directory": "<absolute path of a new empty private directory>",
  "prefix": "<registration prefix>",
  "accountId": "<Cloudflare account ID, 32 lowercase hex>",
  "projectId": "<UUID of the operator’s Infisical project>",
  "registrarReference": "<NAME_OF_THE_REGISTRAR_KEY>",
  "policy": "<the policy object above>",
  "rpcUrl": "https://carrot.megaeth.com/rpc",
  "configurationGateway": "<HTTPS gateway address ending in a slash>"
}
```

These commands need no `TMPDIR`. Without one, `enrollment-bootstrap.ts` makes a private `0700` folder in `/tmp` and removes it at the end. If you do set `TMPDIR`, use a private `0700` folder outside any Git repository. On `fead22cc` you must set it (`mkdir -m 0700 -p "$WORK/tmp" && export TMPDIR="$WORK/tmp"`), because that release refuses with `operator_environment_required` when it is unset.

```sh
node harness/launch-safe-block.ts prompt --rpc "$RPC"
node harness/enrollment-bootstrap.ts plan "$BOOTSTRAP_REQUEST"
node harness/enrollment-bootstrap.ts create "$BOOTSTRAP_REQUEST" "$BOOTSTRAP_REVIEW"
```

Go on from the first line only after `prompt_allowed`. `plan` prints `review`, which the reviewer approves as `BOOTSTRAP_REVIEW` after reading `plan.json`. It must name `owned-committed-lock`, the intended account and prefix, and the policy above. Require `disarmed` from `create`. No time was recorded. After an error or 10 minutes without output, assume that something may have changed, and repeat only the same `create` command. Keep `complete.json`. Its `deployment` and `target` are used in step 8.

For a site with a Handshake main address, make this service with the operator tools of the release that you install, and keep that tools folder where it is. The [handoff program](#a-handshake-main-address-needs-the-handoff-program) can only close a service that was made from the same folder. Do this before step 5, because `services.json` names the service.

#### If create fails halfway

The first `create` ends with `bootstrap_unconfirmed_preserve_operation`, and the repeat, which only reads, with `bootstrap_state_unconfirmed`. The command hides Cloudflare’s own message. On 28 December 2026 the cause was the missing `Connectivity Directory Bind`, which Cloudflare refuses with error `10196`. The database already existed, the Worker did not. A third `create` in the same folder cannot succeed. The reviewer approves each of these steps.

1. Check the registration token’s permissions. If only this one is missing, add it to the same token. Its value stays, so nothing changes in Infisical. If nothing is missing, stop: the cause is another one.
2. Confirm at Cloudflare that no Worker has the registration prefix as its name. If there is one, stop.
3. Count the rows of every table in the database `<registration prefix>-hosted-db`. Ask the database itself, because Cloudflare’s list can still say 0 tables. Only `__alchemy_migrations` may hold rows, and `hosted_schema` exactly one. If there is any other row, stop.
4. Delete only that database, by its ID, and see that it is gone. Otherwise `plan` refuses with `bootstrap_resource_collision`.
5. Keep the old folder unchanged. Make a new empty one, enter it as `directory`, run `plan` again and have the new `review` approved. Then run `create` once. From here on use the new folder’s `complete.json`.

## Step 5. Describe the services to the server

The operator writes `services.json`. Everything in it is public. Setup refuses a section for an activity you did not select, and any value that the server decides.

First ask the `service_operator` for `closureSha256` by another route, then see what the signing site publishes. The two must be equal.

```sh
curl --fail --silent --show-error "$SIGNING_ORIGIN/operator-signing/manifest.json" | jq -r .closureSha256
```

Do not copy the published value without the independent one, because then the check compares the site with itself.

`speechAdmission.perAccountDailyUnits` is the most speech units one member may use in a UTC day, from 1 to `dailyUnits`. Leave it out for no member limit: then one member can use most of the day, also of a day that is raised later. Decide that before the first signing, because an upgrade cannot add a member limit. An upgrade can [raise](self-hosting/upgrade.md#raise-the-speech-units) `dailyUnits`, `perAccountDailyUnits` and `telegramTrialUnits`. The units kept for Study stay as signed. Only this field reaches the signed host policy. The Wizard's learning settings have a field with the same name, but they make a plan for review with its own shape (`speechDailyUnits`, `websiteReservedUnits`, `telegramDailyUnits`), and nothing copies it to a host.

One unit is one recording in Study or on Telegram, one connection of a Karaoke take to the speech service, which counts again if the line drops, or one song prepared for Karaoke. With songs of up to 4 minutes, the 400 units of the example cost at most about 4.50 dollars a day at the public ElevenLabs prices of December 2026 ($0.20 an hour for recordings, $0.22 for live Karaoke). Karaoke costs by the length of the song: with 10-minute songs a full day costs about 10 dollars, and with hour-long songs far more, about 60. To raise the 400 later, upgrade with [`--speech-units`](self-hosting/upgrade.md#raise-the-speech-units). When the units are used up, members read that practice is used up today and can go on after midnight UTC.

Setup refuses a misspelt field or an impossible value in `speechAdmission` with `host_setup_speech_admission_invalid`, before anything is signed.

`telegramTrialUnits` is the most units that all Telegram guests together may use in a UTC day. Guests have no community account, so `perAccountDailyUnits` does not cover them. One guest can use up to 30 units a day, or `telegramTrialUnits` if that is lower. A member who also practises as a guest can use that much on top of the member limit. Set `0` to close trials. The example allows 150, so several guests can practise on the same day.

```json
{
  "schema": "pirate.web2-host-services/1",
  "communityId": "<COMMUNITY_ID>",
  "chainRpcUrl": "https://carrot.megaeth.com/rpc",
  "signing": { "origin": "<signing site origin>", "closureSha256": "<independent value>" },
  "managedInputsTrust": { "keyId": "<from inputs-trust.json>", "spki": "<from inputs-trust.json>" },
  "enrollment": { "notice": "<exact notice text>", "policy": "<the policy object from step 4>" },
  "deployment": {
    "freshness": { "maxSafeBlockAgeSeconds": "600" },
    "ipfsGateways": ["<HTTPS gateway>", "<second HTTPS gateway>"],
    "managedOrigin": "<publishing Worker origin>",
    "postingPeriod": "open",
    "posts": {
      "address": "0x45dba0800412fb78ea5cedf7147e924f14d3c890",
      "runtimeCodeHash": "0x4c1c0c269d97d30f059a28865937f401f31a95d9543e708244592b991c76ce69",
      "deploymentBlock": "35320117"
    }
  },
  "signingKeyId": "feed",
  "moderationSigner": "<moderationSigner address from role-identities.json>",
  "recognition": "<the recognition profile object from step 4>",
  "controller": "<controller wallet address>",
  "publishingWindow": { "validFrom": 1797900000, "expiresAt": 2113260000 },
  "funding": { "publisherMinimumWei": "10000000000000000" },
  "songEngagement": { "requested": true, "veryAppId": "<VERY_APP_ID>" },
  "learning": {
    "contract": "<Learning address from launch-contracts-result.json>",
    "paymentToken": "<Karaoke test token>",
    "speechAdmission": {
      "keyGeneration": "gen-1", "dailyUnits": 400, "websiteStudyReservedUnits": 130, "telegramTrialUnits": 150,
      "perAccountDailyUnits": 40
    }
  },
  "dance": {
    "source": "<the whole Dance source object from launch-contracts-result.json>",
    "captureTtlMs": 600000,
    "rulesDocument": "Dance to the chosen song. One person in the picture.",
    "rubricText": "Stay on rhythm and follow the movement.",
    "consent": {
      "version": "private-review-v1",
      "text": "Your dance is judged by this community. The recording stays private.",
      "publicityText": "The recording stays private.",
      "admission": "admitted"
    },
    "ownerWindow": { "validFromSeconds": 1797900000, "expiresAtSeconds": 2113260000 }
  }
}
```

Where the example shows a text for `policy`, `recognition` or `source`, put the object itself. Use `inputs-trust.json` for `managedInputsTrust`, not the service issuer’s record. `validFrom` is a time in seconds that must be in the past when you run the command, or it is refused. `date +%s` prints the current time, so take 60 less than that. `expiresAt` is exactly `315360000` later. Use the same two dates in the terms below and in `ownerWindow`. The consent text must contain the publicity text word for word. The sample texts only show the form, so the owner writes the real ones. For Live, add the section in [Prepare Live](BARE-SERVER-REFERENCE.md#prepare-live). For Rewards, add the one in [Prepare Rewards](BARE-SERVER-REFERENCE.md#prepare-rewards).

### Check song discussion before sending the files

After `--without-comments`, remove the whole `songEngagement` entry and skip this check. Setup itself refuses a file that still has the entry. For a new site with votes and comments, replace `<VERY_APP_ID>` with the agreed public discussion ID. Keep `requested` set to `true` and include only those two fields in `songEngagement`. For songs only (`"features": []`), remove `learning` and `dance` and keep `songEngagement`. For Rewards, also follow [Prepare Rewards](BARE-SERVER-REFERENCE.md#prepare-rewards), including the drawing sender and minimum. Rewards alone leaves discussion off.

The operator and reviewer take `DISCUSSION_APP_ID` from the independent agreement with the `service_operator`, `COMMUNITY_ID` from step 2 and `REWARDS_APP_ID` from the agreed prize settings (set `REWARDS_APP_ID=''` without Rewards). Never read these expected values from the files under review. Use 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `_` and `-` for each app ID. Confirm with the issuer that the discussion ID is usable for this site. Matching text cannot prove that.

Before sending, staging or pinning `services.json`, including for [setup with one start](self-hosting/launch-setup.md), run this on the finished local file.

```sh discussion-input
jq -es --arg app "$DISCUSSION_APP_ID" --arg community "$COMMUNITY_ID" --arg prize "$REWARDS_APP_ID" '
  def app_id: type == "string" and test("^[A-Za-z0-9_-]{1,128}\\z");
  length == 1 and (.[0] |
    .schema == "pirate.web2-host-services/1" and .communityId == $community
    and ($app | app_id)
    and .songEngagement == {requested: true, veryAppId: $app}
    and (if $prize == "" then (has("rewards") | not)
         else ($prize | app_id) and .rewards.veryAppId == $prize end))
' services.json
```

Require `true` and exit code 0. Otherwise stop here. Correct the unprepared file and repeat the check. With the ID saved in step 3, setup refuses any other request with `discussion_requirement_unmet` before it prepares anything. It does not check the prize ID. After `--without-comments` it refuses any request with `comments_not_chosen`. Only a setup that an older version began has neither choice saved, and then it accepts omission and some disabled requests. `launch-setup.ts --check` does not enforce this requirement. Record the checked file’s SHA-256 with `sha256sum services.json` and compare it with the server copy before using its digest in `choices.json`. Use the same bytes for the launch settings. Leave existing installations and returns on their original settings.

### Publishing terms

Every site needs these, for step 9. Write them now, as `TERMS`, and have the owner and reviewer accept them. The limits and quotas shown are the largest that are accepted. Signed terms cannot be changed later, so a small number stops the site one day. The small balance of the publisher wallet protects network fees. Storage is billed by the pinning provider: every signed-in account can post up to 20 videos of 32 MiB a day. A video is stored only while the wallet can pay for its post, so the balance also limits how many are stored before the next refill. Over the whole life of the site `pinAdds` and `pinBytes` are the only totals. Decide on `pinBytes` with that in mind. [The table above](#what-can-never-be-changed) says what the numbers mean in songs, videos and years. The dates are examples. The command warns when a count is enough for fewer than 1000 songs a day until the period ends, and when `postFeeWei` is enough for fewer than 1000 songs. [Publishing limits](self-hosting/publishing-limits.md) says what each one counts and what happens at its end.

```json
{
  "schema": "pirate.managed-launch-terms/1",
  "limits": {
    "songs": 10000000, "pinAdds": 30000000, "pinBytes": "219902325555200",
    "recognitionRequests": 20000000, "postFeeWei": "10000000000000000000"
  },
  "validFrom": 1797900000,
  "expiresAt": 2113260000,
  "requestCap": 25,
  "quotas": { "service": 20000000, "community": 20000000 }
}
```

| Field | Meaning |
| --- | --- |
| `songs`, `pinAdds`, `pinBytes`, `recognitionRequests` | The most songs, storage additions, stored bytes and song checks for the whole period. At any of these limits publishing stops. `pinAdds` normally ends first, because videos use it too |
| `postFeeWei` | The most that network fees may cost for the whole period, in wei. Hiding a video also uses it. When it is used up, publishing stops with `funding_cap_exhausted`. A post reserves at most 0.00003 ETH and gets back what it did not cost |
| `requestCap` | Moderation requests, from `1` to `100` |
| `quotas.service`, `quotas.community` | Recognition limits for the whole service and for this community, up to `20000000`. The second cannot be above the first |

```sh
node harness/launch-terms.ts record --terms "$TERMS" --terms-sha256 "$TERMS_SHA256"
```

The reviewer records the printed `termsDigest` as `TERMS_DIGEST`.

## Step 6. Review, sign and open the setup page

The operator sends `services.json` and `BINDING_FILE` to the server over the private route. The administrator moves them to root’s side and adds them to `choices.json`.

```sh
. "$HOME/server.env"
sudo install -m 0600 services.json "/var/lib/pirate-web2-operator/services.json"
sudo install -m 0600 recognition-binding.json "/var/lib/pirate-web2-operator/recognition-binding.json"
sudo sha256sum /var/lib/pirate-web2-operator/*.json
```

```json
{
  "services": { "file": "/var/lib/pirate-web2-operator/services.json", "sha256": "<digest>" },
  "recognition": {
    "binding": "/var/lib/pirate-web2-operator/recognition-binding.json",
    "credentials": "/dev/shm/recognition-key.json"
  }
}
```

Those are two more fields of the same object in `choices.json`. Change nothing else there except the ENS fields, because setup refuses other changed choices.

Before sending the recognition key, check the address mode in `choices.json`. The optional `hnsHostname` above redirects to `hostname`. If `hostnameMode` is `hns-primary`, add `services` before you send the key. Without it, setup refuses with `hns_primary_trust_unavailable` before it touches the key file. A release without the registrar’s pinned approval key refuses the same way. In that case wait for a release that has it. The pin does not open the site. A primary site stays closed to visitors until the registrar’s signed approval arrives. Do not change the mode to get past the check.

Setup compares the recognition key with the profile before anything is signed. A mistake there could not be corrected after registration. The administrator logs in to the server with the account in `ADMIN_DESTINATION`, checks that `/dev/shm/recognition-key.json` is absent (even a broken symbolic link counts as occupied) and keeps the login open through cleanup. If the path is occupied, stop. The operator then sends the key straight from Infisical to the server’s memory. `IDENTIFY_HOST` is the host in the binding.

```sh
(
set -euo pipefail
infisical secrets get ACRCLOUD_ACCESS_KEY --projectId "$PROJECT_ID" --env staging --path "$KEY_PATH" --plain --silent |
  jq -cR --arg host "$IDENTIFY_HOST" 'select(length > 0) | {accessKey: ., host: $host}' |
  ssh "$ADMIN_DESTINATION" 'umask 077; cat > /dev/shm/recognition-key.json'
)
```

The administrator then runs setup at once. Setup checks the choices and registrar trust for a primary name first. An early refusal can leave the file untouched. Once setup reads the key, it removes the file before continuing, even if a later step fails. If removal fails, setup reports `recognition_credentials_not_removed`.

If the transfer or setup stops early, or removal fails, wait until both have stopped. Without displaying the contents or following links, the administrator checks `/dev/shm/recognition-key.json`. If a file remains, remove it only after confirming it is the private, single-link regular file that account staged for this attempt. Verify that the path no longer exists. If unsure or unable to remove it, stop and resolve this before retrying. Never rely on logout for cleanup.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json </dev/null
```

Redirecting stdin from `/dev/null` makes setup stop cleanly at `awaiting_review` instead of waiting at an interactive terminal prompt for the commitment before the publisher is funded.

| It stops with | What to do |
| --- | --- |
| `awaiting_recognition_check` | Setup still needs the key for this profile. Check the mode and file path as above, keep the login open, send a fresh copy and rerun |
| `host_setup_recognition_access_key_raw_sha256`, `host_setup_recognition_access_key_mismatch` | The binding has the wrong key digest. Make the binding, the evidence, the profile and `services.json` again |
| `preflight_refused` | Correct the listed check and rerun. `endpoint_reachability` means that [the registration service](#registration-service) does not answer, normally because it has not been created yet. The missing storage and speech keys are expected and are not listed |
| `waiting_for_current_block` | The newest block is too old. Rerun after a minute |
| `discussion_requirement_unmet` | `songEngagement` does not request discussion with the ID saved in step 3. Nothing was prepared. Correct `services.json`, repeat [its check](#check-song-discussion-before-sending-the-files), and change its digest in `choices.json` |
| `comments_not_chosen` | Setup was started with `--without-comments`, but `services.json` has `songEngagement` or is not valid. Nothing was prepared. Correct `services.json` and change its digest in `choices.json`. The choice itself cannot be changed on this server |
| `awaiting_review` | This is the normal stop |

At `awaiting_review` it prints a `review` object and a `commitment`. The recorded preflight took 10 seconds and the preparation about 5. The reviewer compares every value with the launch record, including installation ID, origin, server address, community ID, all addresses, source commit, image, registrar, signing origin, allowed origins and dates. For Rewards, also run [the two checks before approval](BARE-SERVER-REFERENCE.md#check-the-payout-account).

Before the reviewer approves the commitment or anyone funds or signs, the administrator reloads `. "$HOME/server.env"` and sets the same three variables from the independent records in step 5. Compare `review.servicesSha256` with the checked digest and `review.provisionSha256` with `sudo sha256sum "$HOST_FILES/provision.json"`. After `--without-comments`, the short check in [Votes and comments](#votes-and-comments) must show `[]`, and the rest of this check does not apply. For a new site with votes and comments, the reviewer gets the whole output of this run, because `requiredDiscussionAppId` is printed before the `review` object. If it is absent or differs from the agreed ID, stop here. The reviewer approves no commitment, and nobody funds or signs. The summary omits the discussion binding. Rewards alone can explain both Very origins. Check the prepared file itself.

```sh discussion-policy
sudo jq -es --arg app "$DISCUSSION_APP_ID" --arg community "$COMMUNITY_ID" --arg prize "$REWARDS_APP_ID" '
  def scope: type == "string" and test("^[1-9][0-9]*\\z");
  length == 1 and (.[0].bindingPolicyBody |
    .privatePracticeTemplate.rewards as $r
    | .graph
    | [.applicationBindings[] | select(.name == "SONG_ENGAGEMENT_PROFILE_JSON")] as $rows
    | ($rows | length) == 1
      and (.fixtureTransport == null)
      and (.allowedOrigins | index("https://bridge.very.org") != null)
      and (.allowedOrigins | index("https://verify.very.org") != null)
      and ($rows[0].text | fromjson |
        .schema == "pirate.song-engagement/1" and .requested == true
        and .purpose == "song-engagement" and .communityId == $community
        and ($app | test("^[A-Za-z0-9_-]{1,128}\\z")) and .appId == $app
        and (.scope | scope) and has("rewardsAppId") and has("rewardsScope")
        and (if $prize == "" then
               $r == null and .rewardsAppId == null and .rewardsScope == null
             else
               $r.profile.veryAppId == $prize and .rewardsAppId == $prize
               and (.rewardsScope | scope) and .rewardsScope != .scope
             end)))
' "$HOST_FILES/provision.json"
```

This checks for positive, distinct scopes when Rewards is present. The runtime checks their exact derivation. Require matching digests, `true` and exit code 0 before replying with the approved commitment. On any mismatch stop and refer the prepared installation to the operator and reviewer for recovery. Preserve the journal and all prepared files. Preparation has already fixed the inputs. Editing the file can give `services_digest_mismatch` and changing its digest can give `inputs_changed_after_prepare`.

Now fund the publisher. Nothing in this release does that for you. From any account that is not one of this site’s own, the operator sends 0.01 test ETH on chain `6343` to `addresses.publisher` from step 3, once. Read the balance.

```sh
PUBLISHER='<publisher address>'
curl --fail --silent --show-error -H 'content-type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$PUBLISHER\",\"safe\"]}" \
  https://carrot.megaeth.com/rpc
```

`0x2386f26fc10000` is 0.01 test ETH. For a site with Rewards, send the same amount to the drawing account that setup lists, and look for it in the same way. This reads the safe block, so the change takes 2 to 10 minutes to show, and longer than 15 minutes needs a look at the original transaction. Never send twice. The setup program reads the newest block and accepts the deposit earlier. The release spends at most 0.00003 test ETH on a post and 0.002 on a Dance record. Send another 0.01 when less than 0.004 remains.

The approval below also opens the setup page, so the owner must be online with a terminal open and the next section ready.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --approve "$COMMITMENT"
```

Setup signs, provisions, creates the publishing credential, installs and enables both units, starts the key agent and starts the setup service. In the recorded run these steps took about 2 minutes, of which `provision` was 18 seconds and the temporary agent 8. Silence for a few minutes is normal. A release command is stopped after 15 minutes with `command_timed_out`. If it stops with `awaiting_funding`, the publisher’s balance is below the minimum. Fund it and run the same command without `--approve`.

On `attended_wizard_ready` the page is open. Setup prints the path of a private file, `output`, and never the code. The command waits up to 5 minutes for the code. If it ends with `attended_wizard_starting`, run it again without `--approve`. It finds the running service and does not start a second one. Load `$HOME/server.env` again now (`. "$HOME/server.env"`) so `HOST_FILES` and `INSTALLATION_FILE` pick up the paths that step 6 just recorded in `steps.json`.

The setup service, `pirate-web2-attended.service`, is a transient systemd unit. No SSH session owns it, so a lost connection cannot stop it, and you need no `tmux`. It runs with `KillMode=control-group`, and Caddy is in the same group. If the main process ends unexpectedly, systemd ends the rest, and no old public page stays open. Never start it with `systemd-run --pty` or `--pipe`.

Do not reboot the server from here until the permanent site runs. Turn off automatic reboots with the commands below, and any reboot or maintenance planned at the hosting provider. Setup has already enabled the permanent unit, so a reboot starts that unit and not the setup service. The setup page, its code and its pairing are then gone, and the setup program answers `controller_already_running`. If a reboot happens anyway, follow the two points after the commands.

```sh
echo 'Unattended-Upgrade::Automatic-Reboot "false";' | sudo tee /etc/apt/apt.conf.d/99-pirate-setup-no-reboot
apt-config dump Unattended-Upgrade::Automatic-Reboot
```

The last line must end in `"false";`. When the permanent site runs, remove the file with `sudo rm /etc/apt/apt.conf.d/99-pirate-setup-no-reboot` if you want your earlier setting back.

1. Before approval 2, nothing is installed or registered. If the operator has already armed registration, ask the reviewer first. Otherwise the administrator stops the permanent unit with `sudo systemctl stop "$WEB_UNIT"`, checks that it is `inactive` and runs setup again without `--approve`. The owner pairs again with the new code. If setup answers `attended_not_released`, stop and ask the reviewer.
2. After approval 2, leave the permanent unit as it is and start nothing. The single session is broken. The operator and the reviewer compare the records first.

## Open the Wizard

The owner uses one computer, one browser and one tab from here to the end. Pairing happens once, after the names page if there was one. The service, the tunnel, the tab and the key agent all stay up.

1. The administrator reads the file and gives the owner the link after “Then open” and the port, by phone or private message.

   ```sh
   . "$HOME/server.env"
   OUTPUT=$(sudo jq -er .attended.output "$SETUP/steps.json")
   sudo cat "$OUTPUT"
   ```

   The file belongs to the service account, has mode `0600` and is new for each start. The link holds the code, works once and lasts 24 hours. If nobody has paired by then, the service adds a new link and its code as the last two lines of the same file within about 15 seconds, with the expiry time. The last two lines are always the current ones, so later use `sudo tail -n 2 "$OUTPUT"`. After the first pairing no new code is ever written.

2. The owner runs this on their computer, with their normal SSH destination and the port they were given, and leaves it open. An owner without a login on the server gets one from the administrator first. It needs no `sudo`. The command prints nothing while it works.

   ```sh
   PORT='<port from the administrator>'
   SSH_DESTINATION='<you@your-server>'
   ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -o ExitOnForwardFailure=yes \
     -L "localhost:$PORT:127.0.0.1:$PORT" "$SSH_DESTINATION"
   ```

3. The owner pastes the whole link beginning with `http://localhost:PORT/` into the address bar of a new tab. Keep the port and the part after `#` exactly as given. A click in webmail only shows a page that says so. The link connects by itself, and the Wizard opens on “Name your community”. The recorded start and pairing took 27 seconds.
4. The administrator confirms the pairing on the server.

   ```sh
   curl --silent --output /dev/null --write-out '%{http_code}\n' --max-time 5 --ipv4 "http://localhost:$FRONT_PORT/"
   sudo find "$STATE/pairing" -type f -name 'paired-*.json' | wc -l
   ```

| Page | Files | Meaning |
| --- | --- | --- |
| `200` | `0` | Waiting. The code is still valid |
| `403` | `0` | The code expired or was tried ten times, and nobody has paired. Wait for the next code as below |
| `403` | `1` | Paired. Never restart anything for a code after this |
| `000` | Any | The page is not listening. Read `sudo journalctl --no-pager -n 50 -u pirate-web2-attended.service` |
| Any other pair | | Stop and ask the reviewer |

Use a new code only while the second number is `0`. It appears when the 24 hours of the old one are over, or 30 minutes after ten wrong tries, so read the last two lines of the file then. If you cannot wait, or no new line appears, stop the session cleanly and start it again. Nothing is on the chain yet, so this loses nothing.

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --stop-attended
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json
```

Run the second only after the first prints `attended_released`. It sends one `SIGTERM` to the main process and waits up to 5 minutes. The page after an expired code also mentions typing `pair` in a terminal. That does not apply here, because the service has none.

Only when setup was started in the foreground of a private terminal: type `pair` there and press Enter, reload the page, and enter the fresh code. This also works after “Setup session ended”.

## Step 7. Name the community and connect providers

The owner does this in the browser, except where another role is named.

1. On “Name your community”, enter the public name and choose Continue. An avatar and a cover are optional.
2. In “Connect storage”, paste the Filebase token into “Filebase key” and choose Save. In Filebase it is under Access Keys, for the IPFS RPC API and this one bucket. S3 keys fail, and copying one again does not help. Take it from [an account that serves this site alone](#a-filebase-account-for-each-site), because it probably opens the whole account, and from the bucket that the site will keep. Files stay in the bucket where they were stored.
3. In Domains, choose “Add” beside “Web2 domain”. The page shows the hostname from `choices.json` and refuses any other. Choose Continue.
4. On “Connect your domain”, copy the type, name and value of each record into your DNS provider. The A record is there from step 3. Add the TXT record exactly. Some providers add the domain to the name for you, so do not add it twice. Every new installation asks for a new value, also for a domain that was proven before. An owner who cannot come back to the registrar each time can once set `_pirate-challenge.<hostname>` as a CNAME to a name in a zone of the operator, who then adds the TXT record there. The check follows it, but no installation has used it yet.
5. After the TXT record is saved, and not before, the administrator checks it on the server. An early miss can be cached, so wait a minute between tries.

   ```sh
   HOSTNAME_NAME='<your hostname>'
   resolvectl query --type=TXT "_pirate-challenge.$HOSTNAME_NAME"
   ```

   In the recorded run it resolved in 5 seconds. Other providers can need as long as the record’s time to live, which is often 5 to 60 minutes. After 30 minutes, compare the record at the provider with the page.

6. Once both records resolve, choose Check. Afterwards remove only the TXT record.
7. When the check succeeds, the page returns to Domains and shows your domain. Choose Continue there. In “Connect speech”, paste the ElevenLabs key and choose Save. It needs the Speech to Text, Forced Alignment and User read permissions.

   Both key checks together took 5 seconds in the recorded run. If one shows no result after 2 minutes, choose “Check again” once. Do not paste a key again before that. The storage check proves access to the pin list only. The first song proves a real upload. To replace a key once the site runs, [open the setup page again](#open-the-setup-page-again) and open Settings. For the Filebase key, open “Storage” and choose “Replace key”. For the ElevenLabs key, open “ElevenLabs”. Use a Filebase key of the same bucket: the running site accepts one of another bucket without a warning, and then cannot remove earlier files or renew the page of its ENS name.

8. Before Connect wallet, the administrator repeats the server checks for lifetimes, signing, enrollment, the chain and DNS. Leave the owner’s session in the paired browser. Never copy or send a session cookie.

   ```sh
   . "$HOME/server.env"
   release_run web2-provisioning-preflight.ts --bundle "$HOST_FILES/preflight.json" --server-only
   ```

   Every server check must pass. For `WAITING`, wait for a fresh block and repeat the check. The paired Wizard checks the saved storage and speech results and the service’s signed home directory before offering approval 1 and again when accepting it. If a provider check failed, check the saved key again or replace it. If the home directory was not verified, stop and have the administrator compare the service configuration with the signed target.

## Step 8. Approve the installation

There are four approvals. For each one the owner compares what the page shows with the values the operator read to them from the review record. Stop on a difference.

| Approval | The page shows |
| --- | --- |
| 1 | Community, address, “Votes and comments” and the full address of the connected wallet |
| 2 | Community, address and “This server” |
| 3 | The full address of the owner’s wallet, “This server” as publisher, the dates and the limits |
| 4 | Community and address |

Do not reload the tab or send a request twice. From “Connect wallet” the owner has 30 days for approvals 1 and 2, and may stop between them. If less than 15 minutes are left before approval 1, the page shows “Waiting for a new approval” with a time, and continues by itself then.

### Prepare registration

[Setup with one start](self-hosting/launch-setup.md) does the operator’s work from here to approval 4 with one command, and is the recommended way. It has completed two installs on a test server. The second took 8 minutes from pairing to the open site, with a program that answered for the owner. The commands below do the same by hand. Do not mix the two.

#### A Handshake main address needs the handoff program

If `hostnameMode` is `hns-primary`, [setup with one start](self-hosting/launch-setup.md) cannot open registration, and the commands of step 9 cannot finish it. The package of such a site must carry a signed posting source, and those commands have no field for it. They would fail only after approval 2, when the registration is used up. Open registration by hand as described below, and let [the publishing handoff](self-hosting/launch-break.md), `harness/launch-break.ts`, do step 9.

Do two things before approval 1, while nothing is used up.

1. Make the Worker file with `prebundle-collector`. The file from `prebundle` is for an ordinary web address and is refused here. The reviewer records its digest.

   ```sh
   node harness/managed-install-cli.ts --action prebundle-collector --workers "$WORKERS"
   ```

2. Ask the registration service from the tools folder of the release that you install. `READY_REQUEST` is a new private file.

   ```sh
   jq '{deployment, target}' "$COMPLETE" > "$READY_REQUEST"
   node harness/enrollment-origin-cli.ts ready "$READY_REQUEST"
   ```

   If this service has approved a site before, take `target` from the last `site-apply` and not from `complete.json`. Go on to approval 1 only after `disarmed`. After `armed`, close the service first. `stock_dependencies_changed` or `stock_stack_changed` means that other tools made the service. Then stop: the handoff could not close registration after approval 2. Make a new service with these tools, as in [step 4](#registration-service), and repeat what names it from step 5 on.

The administrator exports two public files before the owner connects, and sends them to the operator.

```sh
. "$HOME/server.env"
sudo cat "$KEYS/signed/binding-policy.json" > "$OUT/binding-policy.json"
sudo jq .issuer.trust "$SETUP/steps.json" > "$OUT/host-trust.json"
sudo jq .credential "$SETUP/steps.json" > "$OUT/credential.json"
sha256sum "$OUT"/*.json
```

The operator keeps them as `HOST_POLICY`, `HOST_TRUST` and `CREDENTIAL`. The last one holds only the hash of the publishing credential. The credential itself never leaves the server.

Arming opens the registrar to every eligible caller of that registration service, so agree on the time with everyone who uses it.

### Connect the wallet

The operator runs this right before the owner connects, and again right before each approval. The operator machine’s clock must be synchronized.

```sh
node harness/launch-safe-block.ts setup --rpc "$RPC"
```

Go on only after `setup_allowed`. If you wait past the `invite_before` time it prints, run it again. That time is not a deadline for the owner. After `setup_held`, wait a minute and run it again. In this release it looks at the newest block, so it normally passes at once. On `586a9e81` run it with `connect` in place of `setup` before the wallet, and with `prompt` before each approval. There the wait is usually 2 to 10 minutes.

The owner chooses “Connect wallet” and checks the signing origin, account and network. MOSS remembers one account for each site in a browser. So use the controller here, and later open Rewards (where the program wallet signs in and the payout account approves payments) and a singer’s account each in a private window of its own. If the page says “Waiting for network confirmation…”, leave it open. It checks again every 5 seconds. After 10 minutes the operator runs `setup` and `prompt` and reads both ages.

If the page says “This server is set up for a different wallet.”, nothing was approved. It shows the connected wallet and, under “Wallet to use”, the `controller` from step 5. Choose “Use another wallet” and connect that one. If the wallet under “Wallet to use” is itself wrong, stop and call the operator.

### Approval 1, “Register your community”

Before approving, the owner reads the row “Votes and comments”. It shows “On” or “Off, can’t be added later”. If that is not what the owner chose, stop: do not approve, and call the operator. Votes and comments cannot be added later, not even by an upgrade.

The operator runs `setup`. Then the owner reviews and approves. Until then “Use another wallet” on this page changes the wallet. Once the plan is ready, the server requests the certificate for the public address, so that it can arrive before approval 2. Until the installation the address answers with an error. The recorded approval took 4 seconds. Registration stays closed until this is done.

### Approval 2, “Install on this server”

With a Handshake main address, arm only after `launch-break.ts --check` has said “Inputs checked”. Step 2 below has the command.

Plan and arm only now, when the owner is present for approval 2. The owner may take a break of days before this. Never leave registration open over a pause. The service refuses to register 15 minutes after `arm-service`. If the owner stops after `armed`, or the 15 minutes have passed, run `disarm` and require `contained` or `closed`. After `disarm_outcome_unknown_do_not_retry`, do not repeat it, and call the reviewer. Closing removes the key from the service. It does not cancel a request that the service already accepted, or a registration that is already signed. Keep `REQUEST`, `REVIEW` and the whole `ORIGIN_JOURNAL`. The old journal cannot arm again.

The next step depends on the main address.

- With an ordinary web address, use a new empty `ORIGIN_JOURNAL`, run `plan` again, have its `review` approved and arm once. That is allowed only if no registration was sent. First run `observe` with the old `REQUEST` and `REVIEW`. If it says `signed`, `dispatched`, `confirming`, `safe` or `closed`, follow that original instead. An error settles nothing.
- With a Handshake name as the main address (`hostnameMode` is `hns-primary`), a request that the service accepted before it was closed can still claim the registration until the end time of that opening, 15 minutes after `arm-service` started. An earlier `prepared` therefore proves nothing. After `disarm` answers `contained`, wait until 20 minutes after the last `arm-service` command ended, then run `observe` with the old `REQUEST` and `REVIEW`: only if it says `prepared` may you correct the list with `site-apply` if needed and open once more with a new journal and a new `plan`; after any other answer do not open again and ask the reviewer. Leave the closed service unchanged until then, even for other sites.

  ```sh
  node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"
  ```

  When the 20 minutes have passed:

  ```sh
  node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"
  ```

  After `prepared`, [the reference](BARE-SERVER-REFERENCE.md#open-registration-again-for-a-primary-handshake-site) has the commands for the list and the new opening. Keep the old `REQUEST` under another name. After any other answer, the reviewer follows [If registration is unresolved](self-hosting/launch-setup.md#if-registration-is-unresolved). This does not lift the stop for `hns-primary` in step 6.

1. The administrator exports the plan, which exists only now, and sends it to the operator as `PREPARATION`.

   ```sh
   . "$HOME/server.env"
   sudo jq -e '.plan | {profile, config, uri}' "$STATE/wizard/web2-wizard-original.json" > "$OUT/preparation.json"
   ```

2. The operator writes `REQUEST`. `COMPLETE` is `complete.json` from step 4, `ENROLLMENT_POLICY` the policy from step 4 as its own file, and `ORIGIN_JOURNAL` a new empty private folder. `SITE` is the installation ID. A site whose own address is a Handshake name must [be approved first](BARE-SERVER-REFERENCE.md#approve-a-primary-handshake-site), and then takes `target` from that answer.

   ```sh
   jq -n --slurpfile complete "$COMPLETE" --slurpfile trust "$HOST_TRUST" --slurpfile host "$HOST_POLICY" \
     --slurpfile prep "$PREPARATION" --slurpfile policy "$ENROLLMENT_POLICY" \
     --arg journal "$ORIGIN_JOURNAL" --arg site "$SITE" \
     '{deployment: $complete[0].deployment, journal: $journal, target: $complete[0].target,
       selection: {hostInstallationId: $site, trust: $trust[0], hostPolicy: $host[0],
         preparation: ($prep[0] + {noticeSha256: $policy[0].noticeSha256})}}' > "$REQUEST"
   node harness/launch-safe-block.ts setup --rpc "$RPC"
   node harness/enrollment-origin-cli.ts plan "$REQUEST"
   ```

   Run `plan` only after `setup_allowed`. On `586a9e81` use `prompt` and wait for `prompt_allowed`, because that release needs a fresh safe block. It took 51 seconds in the recorded run. The reviewer compares `preview.json` in `ORIGIN_JOURNAL` with the launch record and approves the printed `review` as `REVIEW`.

   With a Handshake main address, now write the [handoff plan](self-hosting/launch-break.md#prepare-the-plan) with this `REQUEST` and `REVIEW`, and the administrator’s statement about it. Then run the check. Arm only after “Inputs checked”. A wrong Worker file or a registration service from other tools stops it here, while registration is still closed.

   ```sh
   clean_env node harness/launch-break.ts --check "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256"
   ```

3. The operator arms once. As in step 4, `arm-service` and `disarm` need `TMPDIR` only on `fead22cc`, where they refuse with `operator_environment_required` without it.

   ```sh
   node harness/enrollment-origin-cli.ts arm-service "$REQUEST" "$REVIEW"
   ```

   It took up to 142 seconds. The owner’s page shows “Waiting for registration to open” and offers approval 2 by itself within a few seconds of arming. If there is no answer after 10 minutes, repeat the same command with the same values. It does not arm twice.

4. The operator observes once. `prepared` is the right answer and permits approval 2, because nothing has been sent yet.

   ```sh
   node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"
   ```

   With a Handshake main address, start [the handoff](self-hosting/launch-break.md#before-you-start) after `prepared` and before approval 2. It closes registration itself once the registration is sent, and does the work of step 7 below and of step 9. If the owner does not approve, it does not close the service: run `disarm` within the 15 minutes.
5. The operator runs `setup`. The owner reviews the installation and approves. The page starts the service, for up to 5½ minutes. The recorded run needed up to 115 seconds.
6. The page then sends the registration and shows “Registering your community”. It checks every 3 seconds for up to 15 minutes. In this release it moves on when the transaction is included, normally within seconds. On `586a9e81` it waited 8:52 for a safe block. If it shows “Setup stopped”, choose “Try again” once. That follows the same registration for another 15 minutes.
7. When the page shows “Waiting for publishing”, the owner’s first part is done. The operator closes registration at once.

   ```sh
   node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"
   node harness/enrollment-origin-cli.ts observe-inclusion "$REQUEST" "$REVIEW"
   ```

   `disarm` took up to 3 minutes. It normally prints `contained`, which means that the key is removed and the safe block has not caught up. Only `included` from the second command lets you continue. After any other result wait a minute and run the second command again, for up to 15 minutes. It names its file in `inclusionFile`, normally `inclusion.json`. On `586a9e81` this command does not exist. Repeat `observe` until it says `safe`, then `disarm` until it says `closed`, and use `registration.json`.

An error from these commands has exit code 2 and can follow a real change. Repeat only the same command with the same values. Never delete the journal, and never arm again after a registration was sent, not even with a new journal. If the page or a command says `install_chain_reorganized`, try once more, then stop and call the reviewer.

The owner now waits while step 9 is done. With the one command this takes about 3 minutes, so the owner stays. By hand, expect 1 to 2 hours, which is an estimate. Once the page shows “Waiting for publishing”, the owner may close the tab, the tunnel and the computer. Until then all three stay on. Before the owner leaves, agree how to reach them, and tell them to come back in the same browser, not in a private window, and not to clear its cookies. The browser stays connected for 30 days. A restart of the setup service ends that at once. Setup stays saved, but the owner then needs a new code from the administrator, and the page says so. If the tunnel closed, they run the same `ssh` command with the same port again and open the same address.

## Step 9. Deliver publishing in the same session

With a Handshake main address, do not use the commands of this step. [The handoff program](#a-handshake-main-address-needs-the-handoff-program) does this work.

This is work for the operator, service issuer, reviewer and administrator. Nothing on the server stops or restarts. Never send output into `STATE_DIR` below.

### Export the registration

The administrator sends two records to the operator.

```sh
. "$HOME/server.env"
sudo jq -e '{schema: "pirate.public-registration-input/1", plan, deployment, enrollment}' \
  "$STATE/wizard/web2-wizard-original.json" > "$OUT/registration-input.json"
sudo jq -e '.installPlan | {planId, planDigest}' "$STATE/wizard/web2-wizard-original.json" > "$OUT/install-plan.json"
sudo cat "$STATE/plans/web2-original.json" > "$OUT/web2-original.json"
sha256sum "$OUT"/*.json
```

They are `REGISTRATION_INPUT`, `INSTALL_PLAN` and `PLAN_COPY`. The third can contain the owner’s signature, so use only the private route. `OBSERVATION` is the file named in `inclusionFile`, inside `ORIGIN_JOURNAL`.

```sh
node harness/launch-registration-export.ts --confirmation included \
  --input "$REGISTRATION_INPUT" --input-sha256 "$REGISTRATION_INPUT_SHA256" \
  --policy "$ENROLLMENT_POLICY" --policy-sha256 "$ENROLLMENT_POLICY_SHA256" \
  --observation "$OBSERVATION" --observation-sha256 "$OBSERVATION_SHA256" \
  --output "$REGISTRATION_ORIGINAL"
```

The output is a new `.json` file. Run this export before approval 4 changes the on-chain configuration; once approval 4 has activated, it refuses with `install_current_authority_changed`. `rpcOrigin` must be your chain endpoint. `registration_export_observation_changed` can mean that the Wizard has not recorded the registration yet. Wait a minute, make a new copy and try again, up to five times. On `586a9e81` leave out `--confirmation included`.

### Sign the registration

Build the input from the records. `ADMISSION` names this admission, for example `pirate-community-example:original:1`. It has up to 200 characters, only letters without accents, digits and `:`, `_`, `.`, `/`, `-`, and no space. `PERIOD` names the moderation budget, for example `pirate-community-example-1`. It has 2 to 64 characters, only small letters without accents, digits, `_` and `-`, and begins with a letter or digit. The signer refuses anything else. The service issuer chooses both.

```sh
node --input-type=module - "$REGISTRATION_INPUT" "$REGISTRATION_ORIGINAL" "$TERMS" "$CREDENTIAL" \
  "$SITE" "$ADMISSION" "$PERIOD" > "$REGISTRATION_JSON" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const files = await Promise.all(process.argv.slice(2, 6).map(async (file) => JSON.parse(await readFile(file, "utf8"))))
const [input, registrationOriginal, terms, credential] = files
const [hostInstallationId, admissionReference, budgetPeriod] = process.argv.slice(6)
const { config } = input.plan, { controller, publisher } = config
console.log(JSON.stringify({
  schema: "pirate.managed-registration-input/1", admissionReference, deployment: input.deployment,
  scope: { enrollmentId: input.enrollment.enrollmentId, hostInstallationId, controller, ownerWallet: controller,
    policy: config.policies.admission, publisher },
  grant: { limits: terms.limits, validFrom: terms.validFrom, expiresAt: terms.expiresAt },
  configurationSha256: hashJson(config), registrationOriginal,
  custody: { keyReference: "publisher", generation: 1 },
  credential: { keyReference: credential.ref, generation: credential.generation, sha256: credential.sha256 },
  moderation: { budgetPeriod, requestCap: terms.requestCap }
}, null, 2))
JS
```

Compare it with the accepted terms, sign it and verify the result.

```sh
TERMS_PINS=(--terms "$TERMS" --terms-sha256 "$TERMS_SHA256" --terms-digest "$TERMS_DIGEST")
node harness/launch-terms.ts registration "${TERMS_PINS[@]}" \
  --registration "$REGISTRATION_JSON" --registration-sha256 "$REGISTRATION_SHA256"
clean_env node harness/launch-key-custody.ts registration "${CUSTODY_PINS[@]}" \
  --input "$REGISTRATION_JSON" --trust "$SERVICE_TRUST" --output "$SIGNED_REGISTRATION"
node harness/managed-registration-cli.ts verify --record "$SIGNED_REGISTRATION" --trust "$SERVICE_TRUST"
```

Require `"ok":true` and `"keyRemoved":true`. Run the custody command while `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET` are unset. After `custody_cleanup_unconfirmed` or `custody_previous_files_present`, stop and look at `/dev/shm/pirate-launch-signing` with the reviewer. Each command is given 2 minutes for the key and 2 for the signature.

### Sign the recognition settings

```sh
jq -n --slurpfile services "$SERVICES" --slurpfile binding "$BINDING_FILE" --slurpfile values "$JOURNAL_VALUES" \
  --slurpfile terms "$TERMS" --slurpfile registration "$SIGNED_REGISTRATION" \
  '{schema: "pirate.shared-recognition-service/1", profile: $services[0].recognition, binding: $binding[0],
    journal: ($values[0].recognition | {epoch, restoreAnchorSha256}), quotas: $terms[0].quotas,
    communities: [$registration[0]]}' > "$RECOGNITION_BODY"
node harness/launch-terms.ts recognition "${TERMS_PINS[@]}" \
  --configuration "$RECOGNITION_BODY" --configuration-sha256 "$RECOGNITION_BODY_SHA256"
for FILE in "$SERVICE_TRUST" "$SIGNED_REGISTRATION" "$BINDING_FILE" "$RECOGNITION_BODY"; do
  node harness/launch-digest.ts record --file "$FILE" --sha256 "$(sha256sum "$FILE" | cut -d' ' -f1)"
done
```

`SERVICES` is `services.json` from step 5. The four `canonicalDigest` values are, in order, `TRUST_DIGEST`, `REGISTRATION_DIGEST`, `BINDING_DIGEST` and `BODY_DIGEST`. The reviewer compares them with their own copies. Sign once. Only the body digest is given without `0x`.

```sh
clean_env node harness/launch-key-custody.ts recognition "${CUSTODY_PINS[@]}" \
  --trust "$SERVICE_TRUST" --trust-digest "$TRUST_DIGEST" \
  --registration "$SIGNED_REGISTRATION" --registration-digest "$REGISTRATION_DIGEST" \
  --body "$RECOGNITION_BODY" --body-digest "${BODY_DIGEST#0x}" \
  --binding-digest "$BINDING_DIGEST" --community "$COMMUNITY_ID" \
  --project-id "$(jq -r .projectId "$BINDING_FILE")" --bucket-id "$(jq -r .bucketId "$BINDING_FILE")" \
  --output "$SIGNED_RECOGNITION"
node harness/launch-recognition-check.ts --record "$SIGNED_RECOGNITION" --record-digest "$RECORD_DIGEST" \
  --trust "$SERVICE_TRUST" --trust-digest "$TRUST_DIGEST" --body-digest "${BODY_DIGEST#0x}"
```

`RECORD_DIGEST` is the `digest` in the first command’s receipt. The reviewer runs the second command. It needs no key.

### Build the package

If you did not receive a Worker file, make one from the operator tools. It works offline and is good for every site of this release with an ordinary main address. The reviewer records its digest.

```sh
node harness/managed-install-cli.ts --action prebundle --workers "$WORKERS"
```

The time for this was not recorded. Ask the reviewer if it has printed nothing after 10 minutes. `PACKAGE_DIR` is a path that does not exist yet.

```sh
jq -n --arg directory "$PACKAGE_DIR" --arg prefix "$PUBLISHING_PREFIX" --arg plan "0x$(openssl rand -hex 32)" \
  --arg origin "$PUBLISHING_ORIGIN" --arg community "$COMMUNITY_ID" --slurpfile services "$SERVICES" \
  --slurpfile values "$JOURNAL_VALUES" --slurpfile registration "$SIGNED_REGISTRATION" \
  --slurpfile recognition "$SIGNED_RECOGNITION" --slurpfile trust "$SERVICE_TRUST" \
  '{directory: $directory, inputs: {prefix: $prefix, planId: $plan,
    publishing: ({schema: "pirate.managed-publishing-service/1", origin: $origin,
      journal: ($values[0].publishing | {epoch, restoreAnchorSha256}), registrations: [$registration[0]],
      disabledAdmissionReferences: []}
      + (if $services[0] | has("learning") then {privatePracticeTargets: {($community): $services[0].learning.contract}} else {} end)),
    recognition: $recognition[0], trust: $trust[0],
    admissionMigrationName: "0005_managed_publishing_admission.sql",
    admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
    recognitionMigrationName: "0001_shared_recognition.sql",
    recognitionOperationsMigrationName: "0002_recognition_operations.sql"}}' > "$PACKAGE_INPUT"
umask 077
CLI=harness/managed-install-cli.ts
node "$CLI" --action package --config "$PACKAGE_INPUT" \
  --workers "$WORKERS" --workers-sha256 "$WORKERS_SHA256" > "$PACKAGE_REPORT"
```

A refused Worker file means a wrong release or digest. Do not leave out the two flags to get past it. The package took 30 seconds.

Calculate the draft digest, then write `CONFIG`. `STATE_DIR` is a new empty private folder. The first command prints `DRAFT_DIGEST`, with `0x`.

```sh
node harness/launch-digest.ts draft --file "$PLAN_COPY" --sha256 "$PLAN_COPY_SHA256" \
  --plan-id "$(jq -r .planId "$INSTALL_PLAN")" --plan-digest "$(jq -r .planDigest "$INSTALL_PLAN")"
: "${ACCOUNT_ID:?set it to the Cloudflare account ID}"
write_config() {
  jq -n --slurpfile report "$PACKAGE_REPORT" --slurpfile service "$SERVICE_TRUST" --slurpfile host "$HOST_TRUST" \
    --slurpfile inputs "$INPUTS_TRUST" --slurpfile policy "$ENROLLMENT_POLICY" --slurpfile plan "$INSTALL_PLAN" \
    --arg package "$PACKAGE_DIR/deployment" --arg state "$STATE_DIR" --arg account "$ACCOUNT_ID" \
    --arg cloud "$CLOUD_TOKEN_ID" --arg bootstrap "$BOOTSTRAP_TOKEN_ID" --arg site "$SITE" \
    --arg draft "$DRAFT_DIGEST" --arg writer "$PUBLISHING_PREFIX-recognition" --arg inventory "$1" \
    '{packageDir: $package, stateDir: $state, profileHash: $report[0].profileHash, accountId: $account,
      cloudTokenId: $cloud, bootstrapTokenId: $bootstrap, installationId: $site,
      registrationDigest: $report[0].registrationDigest, serviceTrust: $service[0], hostTrust: $host[0],
      inputsTrust: $inputs[0], publisherPolicy: $policy[0], planId: $plan[0].planId, planDigest: $plan[0].planDigest,
      draftDigest: $draft,
      custody: {bindingDigest: $report[0].bindingDigest, writers: [$writer], inventoryDigest: $inventory},
      confirmation: "included"}'
}
write_config "0x$(printf '0%.0s' {1..64})" > "$CONFIG"
```

`confirmation` lets a first installation continue before its registration is safe. It is part of the approved commitment and cannot be added or removed later. Leave that line out on `586a9e81`. The zeros are replaced below.

### Prove that nobody else writes to the catalog

First confirm again that the `service_operator` created the project and bucket for this installation alone, as in [Recognition catalog](#recognition-catalog), and that the bucket still holds 0 tracks. Its pair of `projectId` and `bucketId` must not appear in `OTHER_CATALOGS`. If it does, stop and create a new project and bucket.

`OTHER_CATALOGS` is a file with `{"otherCatalogs": []}`. If another site in the same Cloudflare account has a recognition Worker, list it as `{"worker", "projectId", "bucketId"}`, and the reviewer confirms it. If `launch-evidence-capture.ts inventory` finds an unlisted Worker holding the catalog token or an unexpected producer or consumer on this installation’s queue, it refuses with `journal_values_other_writer`, writes no output file, and does not name which Worker or queue caused the refusal.

```sh
write_custody() {
  jq -n --slurpfile config "$CONFIG" --slurpfile binding "$BINDING_FILE" --arg evidence "$1" \
    '{schema: "pirate.managed-catalog-custody/1", accountId: $config[0].accountId,
      installationId: $config[0].installationId, profileHash: $config[0].profileHash, binding: $binding[0],
      writer: $config[0].custody.writers[0], httpWriters: [], scheduledWriters: [], queueWriters: [],
      externalWriters: []} + (if $evidence == "" then {} else {evidenceDigest: $evidence} end)'
}
CUSTODY="$STATE_DIR/catalog-custody.json"
write_custody "" > "$CUSTODY"
CLOUDFLARE_API_TOKEN="$(secret CLOUDFLARE_API_TOKEN)" \
  node harness/launch-evidence-capture.ts inventory --config "$CONFIG" --custody "$CUSTODY" \
  --others "$OTHER_CATALOGS" --output "$CLOUDFLARE_INVENTORY"
node harness/launch-journal-values.ts custody --config "$CONFIG" --custody "$CUSTODY" \
  --readback "$ACRCLOUD_READBACK" --inventory "$CLOUDFLARE_INVENTORY"
```

The phase must be `before_deploy`. `undeployedWorkers` counts Workers that exist but have no deployment. They cannot hold the token, so the number is for the record only. Put the printed `evidenceDigest` in the file and check it once more. Then finish `CONFIG`. `INVENTORY_DIGEST` is the `canonicalDigest` that the third command prints.

```sh
write_custody "$EVIDENCE_DIGEST" > "$CUSTODY"
node harness/launch-journal-values.ts custody --config "$CONFIG" --custody "$CUSTODY" \
  --readback "$ACRCLOUD_READBACK" --inventory "$CLOUDFLARE_INVENTORY"
node harness/launch-digest.ts record --file "$CUSTODY" --sha256 "$(sha256sum "$CUSTODY" | cut -d' ' -f1)"
write_config "$INVENTORY_DIGEST" > "$CONFIG"
node "$CLI" --action intent --config "$CONFIG" > "$RUN_OUT/intent.json"
jq . "$RUN_OUT/intent.json"
```

`RUN_OUT` is a private folder outside `STATE_DIR`. Check the nine proposed resources: two Workers, two databases, two queues with one consumer each, and one bucket. `commitment` is `MANAGED_COMMITMENT` and `planDigest` is `CLOUD_PLAN_DIGEST`. The reviewer repeats the `custody` command on their copies before the deployment, because afterwards this inventory is too old and is refused.

### Deploy once

`BOOTSTRAP_PLAN` is a private file.

```sh
jq -n --slurpfile config "$CONFIG" --arg file "$CONFIG" --arg commitment "$MANAGED_COMMITMENT" \
  --arg digest "$CLOUD_PLAN_DIGEST" --arg prefix "$PUBLISHING_PREFIX" --arg own "$PROJECT_ID" \
  --arg automation "$AUTOMATION_PROJECT" --argjson until "$(( ($(date +%s) + 2592000) * 1000 ))" \
  '("/services/" + $prefix + "/bootstrap") as $b | ("/services/" + $prefix + "/automation") as $a |
   {schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: $file, commitment: $commitment,
    planDigest: $digest,
    target: ($config[0] | {accountId, bootstrapTokenId, prefix: $prefix, profileHash, packageDir, stateDir,
      bindingDigest: .custody.bindingDigest}),
    validUntilMs: $until,
    secrets: {siteUrl: "https://app.infisical.com", projectId: $own, automationProjectId: $automation,
      environment: "staging", locations: {
        CLOUDFLARE_API_TOKEN: {secretPath: $b, secretName: "CLOUDFLARE_CREATE_TOKEN"},
        PIRATE_WIZARD_STATE_PASSWORD: {secretPath: $a, secretName: "PIRATE_WIZARD_STATE_PASSWORD"},
        MODERATION_SIGNER_PRIVATE_KEY: {secretPath: $b, secretName: "MODERATION_SIGNER_PRIVATE_KEY"},
        RECOGNITION_SIGNER_PRIVATE_KEY: {secretPath: $b, secretName: "RECOGNITION_SIGNER_PRIVATE_KEY"},
        ACRCLOUD_ACCESS_KEY: {secretPath: $b, secretName: "ACRCLOUD_ACCESS_KEY"},
        ACRCLOUD_ACCESS_SECRET: {secretPath: $b, secretName: "ACRCLOUD_ACCESS_SECRET"},
        ACRCLOUD_CATALOG_TOKEN: {secretPath: $a, secretName: "ACRCLOUD_CATALOG_TOKEN"}}}}' > "$BOOTSTRAP_PLAN"
node harness/launch-digest.ts record --file "$BOOTSTRAP_PLAN" --sha256 "$(sha256sum "$BOOTSTRAP_PLAN" | cut -d' ' -f1)"
```

The plan is valid for 30 days. `STATE_DIR` must hold exactly `catalog-custody.json` and `installation.json`. The reviewer checks the plan and approves its `canonicalDigest` as `BOOTSTRAP_APPROVAL`.

The deployment checks the digest of `catalog-custody.json` but not its age. If the plan has been waiting, for example overnight, the operator captures the Cloudflare inventory again and rewrites `catalog-custody.json` just before the deployment. Do this only while `STATE_DIR` has no `bootstrap-dispatch.json`. First move `installation.json` from `STATE_DIR` to `RUN_OUT`, and give `CLOUDFLARE_INVENTORY` a new file name. Then repeat [the custody commands](#prove-that-nobody-else-writes-to-the-catalog) from `write_custody ""` to `intent`. This changes `MANAGED_COMMITMENT`, so write `BOOTSTRAP_PLAN` again and have the reviewer repeat the `custody` command and approve the new plan. The old approval is refused.

```sh
node harness/launch-deploy.ts --plan "$BOOTSTRAP_PLAN" --approval "$BOOTSTRAP_APPROVAL" --commitment "$MANAGED_COMMITMENT"
```

The recorded deployment took 59 seconds. The command gives up after at most 25 minutes. Success prints `"action":"deploy"` and the same commitment. A refusal before `bootstrap-dispatch.json` appears in `STATE_DIR` changed nothing, so correct the cause and run it again. Once that file exists the one deployment is used, whatever the reply says. Never deploy again. When the deployment is verified, revoke the creation token at Cloudflare. After `bootstrap_outcome_unknown`, use `recover` below.

### Initialize and seal

For the [attended handoff](self-hosting/launch-break.md), use its two groups and short lifetimes. Do not mix its commands with the manual path below. Its health check follows approval 4 and uses the health approval. Stop with less than 16 minutes left, including when the owner returns a day later.

These actions go through a launcher that signs in as the machine identity from step 4. Each action needs its own approval, saved in Infisical. The operator and reviewer both print the values. `VALID_HOURS` is 720 here, 30 days, so that one set of approvals serves this step and step 10, also when the owner returns another day. They are deleted at the end of step 10.

```sh
ACCOUNT_ID=$(jq -r .accountId "$CONFIG")
VALID_HOURS=720
for ACTION in recover init seal attach health; do
  echo "MANAGED_ACCESS_APPROVAL_${ACTION^^}"
  node --input-type=module - "$CONFIG" "$PUBLISHING_PREFIX" "$ACTION" "$MANAGED_COMMITMENT" "$AUTOMATION_PROJECT" "$VALID_HOURS" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const [file, prefix, operation, commitment, projectId, hours] = process.argv.slice(2)
const { accountId, cloudTokenId, profileHash, packageDir, custody } = JSON.parse(await readFile(file, "utf8"))
const targetDigest = hashJson({ accountId, prefix, profileHash, packageDir, bindingDigest: custody.bindingDigest, operation })
console.log(JSON.stringify({ scope: "existing-only", commitment, targetDigest, projectId, cloudTokenId,
  validUntilMs: Date.now() + Number(hours) * 3600000 }))
JS
done
```

An Infisical administrator saves each JSON line under the name above it, in the automation folder. The two printouts differ only in `validUntilMs`. An action needs more than 15½ minutes left. `machine_approval_required` means a wrong or expired value.

```sh
read -rp 'Machine client ID: ' INFISICAL_CLIENT_ID
read -rsp 'Machine client secret: ' INFISICAL_CLIENT_SECRET; echo
export INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET
MACHINE_ARGS=(--config "$CONFIG" --commitment "$MANAGED_COMMITMENT" --project "$AUTOMATION_PROJECT")
```

Typing the login is the normal way here. `harness/launch-managed-login.ts` can read it from Infisical for the installation ID made from the hostname. [Read the machine login from Infisical](BARE-SERVER-REFERENCE.md#read-the-machine-login-from-infisical) has its rules.

Only if the deployment’s reply was lost or unclear, read it back now. This creates nothing.

```sh
node harness/managed-machine.ts --action recover "${MACHINE_ARGS[@]}"
```

Now prove that both new databases are empty and match the signed journal values. The reviewer must see `journal` succeed before `init`, because `init` does not check this itself.

```sh
CLOUDFLARE_API_TOKEN="$(env -u INFISICAL_CLIENT_ID -u INFISICAL_CLIENT_SECRET \
  infisical secrets get CLOUDFLARE_API_TOKEN --projectId "$AUTOMATION_PROJECT" --env staging \
  --path "$AUTOMATION_PATH" --plain --silent)" \
  node harness/launch-evidence-capture.ts databases --config "$CONFIG" \
  --publishing "$PUBLISHING_READBACK" --recognition "$RECOGNITION_READBACK"
node harness/launch-journal-values.ts journal --config "$CONFIG" \
  --publishing "$PUBLISHING_READBACK" --recognition "$RECOGNITION_READBACK"
node harness/managed-machine.ts --action init "${MACHINE_ARGS[@]}"
clean_env node harness/launch-key-custody.ts seal "${CUSTODY_PINS[@]}" "${MACHINE_ARGS[@]}"
```

`journal_values_nonempty_database` is a stop. In the recorded run `init` took 39 seconds and `seal` 30. Each action is given 15 minutes, and `seal` 20. `init` may be repeated after an interruption. After `machine_outcome_unknown` from another action, show the reviewer the journal before you repeat anything except `recover`.

`digest` in the seal receipt is `SEAL_DIGEST`. The packet is `sealed.json` in `STATE_DIR`. It is signed and holds no credential.

### Stage the packet

The operator writes the receiver file from the host’s own records, not from the packet. `REGISTRATION_HASH` is `transactionHash` in `OBSERVATION`.

```sh
jq -n --arg site "$SITE" --arg file "$MANAGED_INPUTS_FILE" --slurpfile trust "$INPUTS_TRUST" \
  --slurpfile plan "$INSTALL_PLAN" --slurpfile credential "$CREDENTIAL" \
  --arg hash "$REGISTRATION_HASH" --arg seal "$SEAL_DIGEST" \
  '{schema: "pirate.attended-managed-import/1", installationId: $site, managedInputsFile: $file,
    inputsTrust: ($trust[0] | {keyId, spki}), planDigest: $plan[0].planDigest, registrationHash: $hash,
    credential: ($credential[0] | {keyReference: .ref, generation, sha256}), sealDigest: $seal}' > "$RECEIVER"
node harness/launch-digest.ts record --file "$RECEIVER" --sha256 "$(sha256sum "$RECEIVER" | cut -d' ' -f1)"
```

`MANAGED_INPUTS_FILE` is `service/service-secrets/managed-inputs.json` under the server’s state folder. The administrator prints it with `echo "$STATE/service/service-secrets/managed-inputs.json"`. The reviewer compares every field and approves the `canonicalDigest` as `RECEIVER_COMMITMENT`.

Compare the limits and dates in the packet with the accepted terms before staging. The owner’s one press for approval 3 accepts and signs them. This must print `true`. Otherwise do not stage.

```sh
jq -e --slurpfile terms "$TERMS" '.record.body.registration.body.grant as $grant |
  ($grant | {limits, validFrom, expiresAt}) == ($terms[0] | {limits, validFrom, expiresAt})' "$STATE_DIR/sealed.json"
```

The operator sends `RECEIVER` as `receiver.json` and the packet as `sealed.json`. The administrator stages them.

```sh
. "$HOME/server.env"
sudo install -m 0600 -o 1000 -g 1000 receiver.json sealed.json "$WORK/"
DELIVERY=(--config "$WORK/receiver.json" --commitment "$RECEIVER_COMMITMENT" --packet "$WORK/sealed.json" --seal-digest "$SEAL_DIGEST")
release_run web2-managed-delivery-cli.ts --action stage-attended "${DELIVERY[@]}"
```

It prints the same seal digest and `"admitted":false`. Allow a few minutes. The time was not recorded by itself. Now tell the owner to come back to the setup page in the same browser. An open page changes to “Turn on publishing” by itself. The owner does not press Approve yet.

## Step 10. Publishing, activation and the permanent site

### Approval 3, “Turn on publishing”

1. The owner opens “Details” in the same browser. It shows the delivered dates and limits. Opening it saves nothing and approves nothing. The operator runs `setup`, and confirms that dates, songs, pin additions, bytes, recognition requests and fee equal the accepted terms.
2. The owner chooses Approve once. This admits the packet, checks that its terms are the ones on the page, and opens the wallet to sign. If anything differs, the page stops before the signature.
3. The administrator collects the receipt.

   ```sh
   release_run web2-managed-delivery-cli.ts --action read-attended "${DELIVERY[@]}" > "$OUT/delivery.json"
   jq . "$OUT/delivery.json"
   ```

   `install_receipt_unavailable` means that the packet is not admitted yet. Check that the owner pressed Approve, wait a minute and try again. On success, `handbackDigest` equals `RECEIVER_COMMITMENT`, and `sealDigest` and `commitment` match. The operator saves the file as `delivery.json`, mode `0600`, in `STATE_DIR`. This is one of three records that belong there.

The page attaches publishing by itself. On a site with songs only the application then restarts, which took about a minute, and the page goes to its last page. Any other site goes straight to the fourth approval without a restart. The site stays open, but nobody can post until the restart of approval 4.

### Approval 4, “Turn on Study, Karaoke and Dance”

A site with songs only skips this section and continues at [Attach and check health](#attach-and-check-health).

This approval sends a transaction, so it is more than a signature. It also names the owner’s wallet as the one that decides Dance results, for ten years. The page says so under “Details”.

1. The administrator copies the saved batch.

   ```sh
   . "$HOME/server.env"
   sudo jq -e 'if has("transactionHash") then {schema, transactionHash, requestDigest, batch}
     else error("transaction_hash_absent") end' "$STATE/wizard/web2-activation-sidecar.json" > "$OUT/batch-before.json"
   ```

2. The operator runs `verify` for Dance from step 2 once more. It must say `verified`. This shows that Dance is still in the block that was reviewed. Then the operator compares the batch with the contracts. `RESULT` is `launch-contracts-result.json` and `STOCK_PLAN` the dry run, both from step 2. `CONTROLLER` is the owner’s controller address.

   ```sh
   node harness/launch-approval4.ts before \
     --result "$RESULT" --result-sha256 "$RESULT_SHA256" --result-format stock \
     --plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256" \
     --batch "$BATCH_COPY" --batch-sha256 "$BATCH_COPY_SHA256" --controller "$CONTROLLER"
   jq -e --arg learning "$LEARNING_ADDRESS" \
     '.plan.config | .configurationRevision = 2 | .learningRecords = $learning' \
     "$REGISTRATION_INPUT" > "$ACTIVATED_CONFIGURATION"
   node harness/launch-digest.ts record --file "$ACTIVATED_CONFIGURATION" --sha256 "$(sha256sum "$ACTIVATED_CONFIGURATION" | cut -d' ' -f1)"
   printf %s "https://$SITE_HOSTNAME" | sha256sum
   ```

   Record `requestDigest`. `LEARNING_ADDRESS` is the lowercase address that the first command prints. Compare the values under `compareByHand` yourself. `configurationSha256` equals the digest of the new configuration. `originSha256` equals the last line with `0x` in front. `publisher` is the server’s publisher. `operatorPayments` is the zero address. `expiresAtSeconds` is exactly `315360000` after `validFromSeconds`. `commandId` is only recorded.

3. The operator runs `setup` and tells the owner to approve once. The screen does not mention Live or Rewards even when they are selected. The owner’s wallet sends the transaction and pays its fee, so it needs some test ETH. If the window asks for money, nothing was sent: send test ETH to the owner’s address and approve again. If the window cannot send it for another reason, stop. Never send it from another tool.
4. The page shows “Turning on Study, Karaoke and Dance” and checks every 5 seconds for up to 15 minutes. In this release it finishes after inclusion, normally within seconds. On `586a9e81` it waited 7:01 for a safe block. “Try again” checks the same transaction for another 15 minutes and does not send. Then the page shows “Your community is live” with “Open community”. The restart of this approval also starts publishing. The operator’s and administrator’s work is not finished at that point, so the owner leaves the server and its settings alone until [the handover](#hand-over-to-the-permanent-service) is done.
5. The administrator copies the batch again as `batch-after.json`, with the same command, and the operator checks it.

   ```sh
   node harness/launch-approval4.ts after --batch "$BATCH_AFTER" --batch-sha256 "$BATCH_AFTER_SHA256" \
     --request-digest "$REQUEST_DIGEST"
   ```

   `result_unknown` does not mean that nothing was sent. After that or any error, do not ask the owner again. Ask the reviewer. If the page was reloaded before the approval, use [the recheck](BARE-SERVER-REFERENCE.md#recheck-a-reloaded-activation) in place of a second `before`.

Approval 4 changes the community’s configuration. It is the only configuration change that this release supports. Never make another one on an installed site, and never change its publisher or its controller, not even with a tool written for that. The hosted services and the site accept no other configuration. New songs and videos stop at once, the site does not start again after its next stop, and an upgrade is refused. Putting the old values back does not help, because the contract counts that as one more change. This release has no way back.

If a post or a removal is on its way during approval 4, the schedule repairs it: it sends a lost transaction once more so that the contract refuses it, then signs a removal again. The log names each such send as `publication_bytes_resent`. A lost song fails with `publication_configuration_outdated`, and its author can post it again. If the chain accepted the song before the change, its author is told that it is saved but does not show yet (`publication_outdated_posted`), and must not post it again.

### When network fees are high

The site pays at most 0.03 gwei per unit of gas for a post. While the network asks for more, songs and videos wait. They are saved, and they go out by themselves once the fee falls, so nobody posts them again. A waiting song says “Waiting for lower fees.” In Settings, the “Posting wallet” row says “Fees too high”. The page it opens says “Network fees are too high.”, and adds “Posts are waiting.” when there are any. More money in the wallet does not help.

If the log says `publication_nonce_fee_too_low`, the network fee is above what one lost transaction may pay, and nobody can post until it falls. The site then sends that transaction again by itself. This can happen below 0.03 gwei, and then the row in Settings does not mention fees.

In both cases, wait. Do not change the publisher or the controller. If the fee stays high for days, tell the reviewer: a new release is needed, and no setting on the server replaces it.

### If somebody else may have the publisher’s key

Whoever has this key can publish as the community and replace its posts on the chain, and can spend what is in the publisher’s wallet. Stopping the site or emptying the wallet does not end that, because they can pay the fees themselves. Tell the reviewer at once.

Do not change the publisher here either. Only a new publisher ends this for good, and a release that accepts one must come first. Until then the change would stop your own posts and the site. The owner keeps the passkey of the controller wallet safe, because only that wallet can make the change later.

Send the publisher’s wallet no more money. Your own posts then wait once it is empty.

If somebody else may also have been on the server, they may have the storage key and the speech key too. The owner ends both at the providers at once and sets or lowers the limits there, if the plan has them:

- Storage: at Filebase, [rotate the key pair of the account](#a-filebase-account-for-each-site). Here confirm the rotation at once, before the site has the new key, because the old one works until then. A file that is on its way may then stay unconfirmed for good, and no new post can be stored until the new key is entered.
- Speech: delete the key at ElevenLabs and make a new one. Until the new one is entered, nothing that needs speech recognition works.

Enter the new keys in Settings, behind the rows “ElevenLabs” and “Storage” (there choose “Replace key”), only when the reviewer says that the server is safe again, or they are lost in the same way.

### Attach and check health

Do this when the page shows “Your community is live”. The second record exists only after the restart of the last approval. The administrator sends the two activation records.

```sh
. "$HOME/server.env"
sudo cat "$STATE/admission/web2-publishing-activation.json" > "$OUT/web2-publishing-activation.json"
sudo cat "$STATE/plans/web2-publishing-activation-applied.json" > "$OUT/web2-publishing-activation-applied.json"
```

The operator puts both in `STATE_DIR` under the same names, mode `0600`, and runs these.

```sh
(
set -eu; umask 077; set -o noclobber
case "$(realpath -e "$RUN_OUT")/" in "$(realpath -e "$STATE_DIR")"/*) echo run_out_inside_state_dir; exit 1;; esac
node harness/managed-machine.ts --action attach "${MACHINE_ARGS[@]}" > "$RUN_OUT/attach-1.json"
node harness/managed-machine.ts --action health "${MACHINE_ARGS[@]}" > "$RUN_OUT/health-1.json"
)
```

Each took about 35 seconds and is given 15 minutes. `machine_outcome_unknown` from `attach` can mean that the page has not finished. Wait until it shows its last page, then run `attach` again with a new output name. `managed_registration_not_safe` from either means that the registration is not in a block at the moment, because the network replaced its block: run the same command again after a minute, with a new output name. Neither waits for the safe block, unless the config leaves out `confirmation` or `health` has already passed once. Both can be repeated without a new approval. Both must pass before the handover.

### Hand over to the permanent service

The owner’s work is done. Nothing here waits for a safe block. The administrator does this as soon as `health` has passed, and on a site with approval 4 also its check. This is the first time the setup service stops.

```sh
. "$HOME/server.env"
release_run web2-host-inspect-cli.ts "$INSTALLATION_FILE" > "$OUT/inspect-before-stop.json"
# 2 after approval 4. Set 1 for a site with songs only.
ACTIVE_REVISION=2
jq -e --argjson revision "$ACTIVE_REVISION" '.installation.configurationRevision.activeRevision == $revision' "$OUT/inspect-before-stop.json"
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --stop-attended
```

The middle command must print `true`. The last one sends one `SIGTERM` to the main process only, waits up to 5 minutes, and checks that the lease is gone, that no socket can still be in use and that ports 80 and 443 are free. A Dance or Telegram socket file that refuses connections may stay, because the next start replaces it. It prints `attended_released` and the name of the permanent unit. A normal time was not recorded. If it prints `attended_still_stopping`, run it once more. If that also takes 5 minutes, or it prints `attended_stop_failed` or `attended_not_released`, change nothing and read [After an unclean exit](BARE-SERVER-REFERENCE.md#after-an-unclean-exit).

Read the publisher’s balance once more as in step 6. Then start the site.

```sh
sudo systemctl start "$WEB_UNIT"
systemctl is-active "$WEB_UNIT" "$AGENT_UNIT"
sudo ss -lntp '( sport = :80 or sport = :443 )'
```

Do not run the setup program without `--stop-attended` after this. From a computer outside the server’s network, ask the site every 10 seconds.

```sh
curl --fail --silent --show-error --max-time 20 "https://$SITE_HOSTNAME/health"
```

The recorded site answered 48 seconds after the start. If it does not answer within 5 minutes, read `sudo journalctl --no-pager -n 100 -u "$WEB_UNIT"`. A new certificate normally takes seconds to a few minutes, which was not measured. If it is still pending after 15 minutes, check the A record and that ports 80 and 443 are reachable from outside. Do not restart again and again, because the certificate authority limits failed attempts.

A healthy answer has `"infrastructure":"provisioned"` and `"signIn":"available"`. `firstSong` is `not_ready` until a song is published. Save the [evidence of the run](BARE-SERVER-REFERENCE.md#keep-evidence-of-the-run) the same day.

### Open the setup page again

The owner needs the Wizard again to connect a Telegram bot, publish the `.eth` name or replace a storage or speech key. The permanent service shows its code nowhere, and a restart or an upgrade ends every earlier session. All of this is behind the Settings button of the finished page. Settings opens by itself when something there waits for the owner, such as an almost empty posting wallet. The administrator opens the page at any time, as often as needed:

```sh
sudo community-open
```

The site keeps running. The command prints the `ssh` line and `readThisFile`. Only root can read that file, so open it with `sudo cat`. It holds the same `ssh` line and a link. Send both to the owner privately. The owner runs the line on their own computer, leaves it running, and pastes the link into the address bar of a new tab. The Wizard opens on the finished page, or on Settings when something there waits for the owner.

The link starts with `http://localhost:PORT/`. An older installation can still give you a numeric loopback link. Use the address exactly as printed. The two spellings have separate browser sessions.

The link works once and for 24 hours, or until the site restarts. A new link ends an earlier unused one. A browser that is connected stays connected until the link is used, because only one browser can be connected at a time. Add `--site NAME` if the server has more than one community.

| Error | What to do |
| --- | --- |
| `site_not_running` | Start the site, or wait until it has started, and repeat |
| `port_not_held_by_site` | No link was made, because another program listens on the port of the setup page. During setup, use the link that setup gave. Otherwise find it with `sudo ss -ltnp`, stop it, start the site and repeat |
| `version_cannot_open_the_page` | The running version is older than this command. Upgrade first |
| `site_refused` | Repeat once. If it stays, read `sudo journalctl --no-pager -n 100 -u "$WEB_UNIT"` |

### Connect a Telegram bot

Only for a site that was set up with `telegram`. When the site is live, the administrator [opens the setup page](#open-the-setup-page-again) for the owner. In Settings, the owner chooses the Telegram row, pastes the token of the bot and saves it. The same row replaces or disconnects the bot later.

Use a separate Telegram bot for each site so that two sites never compete for the same messages. After a return from a backup, a member who sent a message while the copy was being made may need to send it again.

### Clean up after the site is open

Two things remain. Neither holds up the site. Then [put away what must lie outside the server](#what-to-keep-outside-the-server).

The machine approvals have done their work once `health` has passed. The Infisical administrator deletes any of these five values present in the automation folder and checks that all five names are absent. An unused recovery approval can already be absent. Check `MANAGED_ACCESS_APPROVAL_RECOVER`, `MANAGED_ACCESS_APPROVAL_INIT`, `MANAGED_ACCESS_APPROVAL_SEAL`, `MANAGED_ACCESS_APPROVAL_ATTACH` and `MANAGED_ACCESS_APPROVAL_HEALTH`. A later action needs a new approval. Then unset the machine login.

```sh
unset INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET
```

The registration’s gas budget is settled when its block is safe, 2 to 10 minutes after the registration. The permanent service does this by itself. It asks the registration service every 30 seconds, or up to every 10 minutes if that service was unreachable, also after a restart. Leave it running, and later on the same day the operator checks once:

```sh
node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"
```

It must report `closed`. Until then no other community can be registered with this registrar. If it does not say so after 20 minutes, call the reviewer. This is also what shows that the network kept the registration. Nothing sends a lost registration again by itself.

## What to keep outside the server

If the server is lost, [the daily copy](self-hosting/community-copy.md) alone does not bring the community back. A return also needs the files below. The copy holds only one of them, `services.json`, and setup uses that one just to compare. The operator puts them away on the day the site opens, in two places that are not the server, for example the operator machine and a USB stick that the owner keeps.

| What | Why | Where it comes from |
| --- | --- | --- |
| The six release files of the version that runs, with `shipmentSha256`, `receiverSha256`, `setupSha256` and the commit | A copy comes back only with the release that it was made with | The `release_builder`. A release built on GitHub is deleted there after seven days, so do not rely on fetching it later |
| `operator-tools.tar.gz` and `operator-tools.json` of the same commit, with the archive’s SHA-256 | They pull and open the copies and send one to a new server | As above, and just as briefly on GitHub |
| `choices.json` | Setup on the new server starts from it | The folder where you ran setup |
| `services.json`, unchanged | Setup refuses another one. If the signing site was deployed again since, take the new `signing.closureSha256` from its operator by the separate route | Step 5 |
| `recognition-binding.json` | Setup asks for it and for the provider’s key | Step 4 |
| For a Handshake main address: the zone file and the settings of the name server | The copy has neither, and setup installs no name server | The name server, see [more ports](#more-ports-for-a-handshake-main-address-or-live) |
| For a Handshake main address: the zone key | Without it the owner has to change the name’s `DS` record | The name server. Secret |
| The private key that opens the copies | Without it every copy is worthless | [Once: make the key](self-hosting/community-copy.md#once-make-the-key). Secret |
| For Live: the copy of the writer’s keys, and its password | What was paid for storage belongs to them | [The storage writer](#for-live-only-install-the-storage-writer). Secret |

Keep the secret ones apart from the rest: whoever has the key of the copies and a copy has the community’s keys, and whoever has the zone key can answer for its name. Never send them, and never put the key of the copies on the server or on the machine that pulls the copies.

The Workers at Cloudflare, their databases, the Infisical projects and the accounts at the providers are not on the server either. Leave them as they are. The operator of the registrar keeps its key, its deployment folder and a backup of its database: a community with a Handshake main address cannot open on a new server without them.

Check the release files with the digest that came by the separate route, not with one that you read from the same folder. `KEEP` is the folder with the six files on the operator machine:

```sh
chmod 700 "$KEEP" && chmod 600 "$KEEP"/*
/usr/bin/python3 -I -B "$KEEP/web2-release-shipment-cli.py" verify "$KEEP" "$SHIPMENT_SHA256"
```

After you copied everything to the stick, eject it, plug it in again and compare. Only that shows that the files are really on it. `STICK` is the same folder there. It must print nothing:

```sh
diff -r "$KEEP" "$STICK"
```

Renew all of it after every upgrade, as soon as the new version runs and before the seven days of its build are over. Then the release files and the tools are new, and the other files usually stay. Keep the old release until a copy of the upgraded site has been pulled and opened, because the older copies still need it. Renew the zone file and the settings after every change to them, and the writer’s keys after every paid Live.

## Use the permanent site

1. Open the public address in a new tab and check the certificate and the name.
2. The owner signs in there with the controller wallet. This sign-in is separate from the Wizard. It works as soon as the site is open. A song can be posted at once. Until the registration and approval 4 are safe, 2 to 10 minutes in samples, it says “Waiting for the network to confirm this new community.” Then it goes on by itself, within about a minute. Never post it a second time. The one exception is a song posted before approval 4: it can end with “The community’s settings changed. Nothing was published.” Then choose “Start again” on that song.
3. Use music you have the right to publish. Add the full MP3 mix, the instrumental and the vocals in their own fields, enter a title, review and choose Post once. Add the lyrics too if the site has Study or Telegram, one sung line per line. A song with fewer than four different lines does not appear in the bot, which then says “No songs are ready yet.” Keep the post’s address.
4. Open that address in a second browser. Play the song and move to another place in it. The home page alone proves nothing.
5. Open `/health?firstSong=wait` on the site. `firstSong` should become `ready`. The time for a first song was not measured. Look once a minute. A song check without a usable answer is repeated after 1, 2, 4, 8, 16 and 30 minutes and then hourly, for about a day. After one hour, tell the operator and do not post again.
6. Steps 6 through 8 are only for new sites with votes and comments. Check the saved song from outside the server’s network. With Rewards, wait for approval 4 and the restart that activates the prize profile. Set `SONG_URL` to the full saved address from step 3. Use the agreed site hostname and the community ID from step 2. The feed can change and playback can start before publication finishes.

   ```sh discussion-public
   (
     set -euo pipefail
     POST_ID=${SONG_URL##*#song-}
     [[ "$SONG_URL" == "https://$SITE_HOSTNAME/#song-$POST_ID" && "$POST_ID" =~ ^0x[0-9a-f]{64}$ ]] || exit 1
     curl --fail-with-body --silent --show-error --max-time 20 --write-out "%{stderr}HTTP %{response_code}\n" \
       "https://$SITE_HOSTNAME/api/public/posts/$POST_ID/engagement" |
       jq -es --arg post "$POST_ID" --arg community "$COMMUNITY_ID" '
         length == 1 and (.[0] |
           if .error then error(.error)
           else .postId == $post and .communityId == $community and .participation == true end)
       '
   )
   ```

   Require HTTP 200, `true` and exit code 0. This route requires a published song. On `catalog_pending` wait for catalog completion and check the same link again. On `song_discussion_temporarily_unavailable` refer the hold to the operator. Neither 503 proves a missing binding. On missing or false participation check the prepared request, activation, page approval, storage and verifier readiness. Keep acceptance blocked on any failure. Never repost to clear a check.
7. Open that same link and sign in as a member who has yet to verify for discussion here. Choose Upvote on the song once. Complete the Very palm check by scanning the desktop code or opening the Very.org app on the phone. Wait for Upvote to stay selected. An existing membership can skip the prompt and cannot prove a new verification.
8. Enter a distinct public comment in Add a comment and choose Send comment. Find it, choose Reply under it, enter different text and choose Send reply. Complete any further prompt. Reload the saved address as the same member. Check the selected song vote, the comment and the reply attached to it, using More comments if needed. Record the community ID, post ID and results without verification links or codes. Keep acceptance blocked if any action or readback fails.
9. To test a restart, the administrator runs `sudo systemctl restart "$WEB_UNIT"` while nobody is live, and looks at the same post again. The site should answer in about a minute.
10. Do the reboot check below once, on the first day.
11. If a Telegram bot is connected, the community page links to it with “Practice on Telegram”, under Links. In the Wizard, open the Telegram row in Settings and choose “Open in Telegram”. The bot shows each line as text. [Voice examples](self-hosting/telegram-reference-clips.md) are optional.

If a song says “Waiting for funds to post.”, the operator sends the publisher another 0.01 test ETH. The saved song is tried again by itself. The time was not measured. If it has not moved 15 minutes after the balance shows at the safe block, call the operator.

All communities on one recognition service share a queue. A song that waits for its next check lets the others pass, but a song that needs the operator holds up new songs for all of them. Songs that are already public keep playing. The operator clears it as described in [Clear a stalled song check](BARE-SERVER-REFERENCE.md#clear-a-stalled-song-check). Its last action, `recognition-adopt`, can cost one paid recognition check each time it is run by hand.

### If a phone is lost

Sign in on another device (at the community's own address or its `.eth` address), open Settings, and choose “Sign out everywhere”. Every session of that account ends at once, including any open Live uploads and chat; the device in hand signs in again. If the owner cannot reach the site, the operator can clear all sessions on the server directly in the site's SQLite database with `DELETE FROM community_sessions;`.

### Withdrawing a song

Withdrawing a song immediately hides it from the site, the `.eth` page and practice. The site also hides linked member videos. It keeps the published audio, lyrics and manifest pinned in your Filebase account, so you continue to pay for storage. Anyone with the content addresses (CIDs) may still fetch the files directly.

The on-chain post and its content addresses remain public. Withdrawal cannot recall copies that others downloaded, cached or pinned, or remove content from third-party sites.

Save a new backup after withdrawal. Restoring an earlier backup can make the song and linked videos visible again. Check the restored site and withdraw the song again if needed.

### System updates on the permanent site

An automatic update may restart the key agent, and the site finds it again by itself. It does not restart the site, because a live that is running would end for good. The site then uses a replaced system library only after its next start. An upgrade of the community is such a start. Once a month, and after news of a serious fault in a system library, run `sudo needrestart -r l` while nobody is live. If it lists `$WEB_UNIT`, run `sudo systemctl restart "$WEB_UNIT"`. If it lists a service of the [storage writer](#for-live-only-install-the-storage-writer), restart that one in the same way. Visitors cannot reach the site for about a minute.

If the server's clock was ahead and has been corrected, run `sudo systemctl restart "$WEB_UNIT"` while nobody is live. Until then the site's minute job can wait for the wrong date, and nothing is posted, paid out or cleaned up by itself.

A server that was set up by an earlier release gets these rules with its next `community-upgrade`.

### Check a reboot

Both units start by themselves after a reboot. Prove it once while nobody is live and no song is being published, because the public site is down meanwhile. The administrator records the current boot first.

```sh
. "$HOME/server.env"
cat /proc/sys/kernel/random/boot_id > "$HOME/boot-before"
sudo systemctl reboot
```

Log in again and run this.

```sh
. "$HOME/server.env"
cmp -s "$HOME/boot-before" /proc/sys/kernel/random/boot_id && echo same_boot || echo new_boot
systemctl show "$WEB_UNIT" "$AGENT_UNIT" -p Id -p ActiveState -p Result -p NRestarts
stat -c '%F %a %u:%g' "/run/$(systemctl show "$WEB_UNIT" -p RuntimeDirectory --value)"
sudo ss -lntp '( sport = :80 or sport = :443 )'
```

Require `new_boot`, `active` for both units and `directory 700 1000:1000`. `/run` is empty after a boot, and the permanent unit creates that folder again before it starts. `NRestarts` should be `0`. The unit starts again after five seconds if the chain’s safe block was too old, so a small number that no longer rises is acceptable. Then ask `/health` from outside as before, and look at the same post again. Do not start anything by hand while the unit is still trying.

After an unexpected stop, let systemd start the permanent units. Each service can reclaim its own lease after it proves that the old process is gone. It checks any leftover sockets before replacing them. A maintenance guard, an active listener or an unverifiable owner can still prevent startup. If the site is not back after 5 minutes, delete nothing and read [After an unclean exit](BARE-SERVER-REFERENCE.md#after-an-unclean-exit).

These times come from one run in an isolated Ubuntu 24.04 virtual machine on 22 December 2026. It ran Caddy 2.11.9 with the setup program, systemd units and lease and socket checks from `8a9f044b`. The Wizard, chain check, application container and key agent used stand-ins. Recovery time for the full installation is still unknown.

| Wait | Time in the virtual machine | Act when |
| --- | --- | --- |
| Clean reboot until the page answers | 19 seconds | After 5 minutes, read the journal |
| Crash of the service until the page answers | 6 seconds once and 28 seconds once. systemd waits 5 of them. The reason for the longer time is not known. Six more crashes on `fead22cc` recovered in 5.6 to 6.1 seconds. | After 5 minutes |
| Crash of the key agent until it runs again | 6 seconds. The service stayed active | After 5 minutes |
| Forced reset until the page answers | At most 11 seconds | After 5 minutes |

The forced reset restarted the kernel without a clean stop. A power cut can also lose pending writes. This run did not test that case.

## Run a live stream

Skip this without Live. It covers storage paid for each stream. With storage you already hold, the host goes straight to the title and camera. In the first minutes after setup the live pages say “Waiting for the network to confirm this new community. Paying opens in a few minutes.” Nobody can pay before that ends. Then choose “Try again”, or open the link again.

An order buys eight days of storage, and the site needs at least 96 hours left at the start, so pay less than four days before the event. The payer needs a direct browser wallet on Gnosis, chain `100`, with real xBZZ for the storage and a little xDAI for fees. Both are bought on public exchanges, and the amount is shown in the order. The payer signs in with that same wallet, not with the site’s signing window. Never send xBZZ or xDAI to the address a member or the host signs in with: it cannot be spent on Gnosis. On 24 December 2026 two test Lives were paid on these pages with real xBZZ, about 5.6 each. A program stood in for the wallet, so nobody has paid with an ordinary browser wallet yet. One of the payments waited 16 minutes for a block. Both Lives broke off after four and seven minutes, and neither “End live” nor ten minutes on air is proven. So try it before you agree on a date.

1. The host signs in with the `hostWallet` account and opens the site’s live page. Enter a title and choose “Continue to payment”. A host who pays, in a browser with the Gnosis wallet, chooses “Pay”, which opens the link in a new tab. Otherwise choose “Copy link” and send it to the payer.
2. The payer opens the link in the browser that has the wallet, signs in with it and chooses “Reserve”. The page then goes on to the price by itself, and the host’s page shows it too. A host who pays stays signed in as host.
3. The quote lasts 10 minutes, so everyone should be present. A payer who closed the page opens the same link again and signs in. The host’s page also has “Copy payment link”, which leads straight to the price.
4. If the page says “Connect a wallet”, “Wrong account” or “Switch to Gnosis”, the payer puts that right first. The payer then chooses “Pay”. The price is shown rounded up; the wallet shows the exact amount. Keep the page open and visible.
5. The payer chooses “Approve … xBZZ”. The page waits for the approval by itself and then offers “Pay … xBZZ”. Never send tokens to the contract by hand.
6. After the purchase is sent, the page checks it by itself, because both Gnosis endpoints must agree that it is final. Wait for “Paid”. If the page shows “Check again” after 5 minutes, it still checks once a minute, and the button checks at once. Never pay again. If the price expired and the host sends a new link, the payer first cancels the old request in the wallet if it is still open, or looks in the wallet’s history to see that nothing was sent. An old request that is confirmed later still pays.
7. The host’s own page finds the payment by itself. The host chooses “Open camera”, checks picture and sound and chooses “Go live”. Look at the post from another device.
8. The host presses “End live”, confirms with “End live” and waits for “Live ended”. The remaining files are sent first. The time was not measured. Keep the page open, and after 5 minutes choose “End live” again. Then open the post every minute until the replay plays. After 30 minutes call the operator. The replay stays for 72 hours from the start.

While a live is open, the browser asks before the tab closes or reloads. If the camera page closes, open Live again at once and choose “Resume live” within 30 seconds. To end it instead, resume it and press “End live”, or leave it. Viewers see a lost broadcast end after about 100 seconds, or after about two minutes when storage is slow. Other messages are in [Live messages and limits](BARE-SERVER-REFERENCE.md#live-messages-and-limits). If a site rolls back to an earlier release that predates Live moderation controls, a hidden replay appears again until its 72-hour replay window ends, and a paused Live chat reopens until the newer release is restored.

## Run Rewards

Skip this without Rewards. The accounts, prize, chance and times are [fixed for good](#what-can-never-be-changed). The program wallet and the payout account must be different wallets, and both are used in one private window for Rewards (keep a singer’s account in a private window of its own). A song must be published and Karaoke must work. Both wallets must have been tried on another site first. Tell singers that a drawing takes at most 500 entries.

1. The operator sends the full prize of every open or unpaid drawing, in the prize token, to the payout account, and keeps test ETH in it for fees. After the safe block has passed, 2 to 10 minutes, sign in with the program wallet, open `/operator/rewards`, and record the transfer under “Record reserve funding” with “Prefunded reserve”, the transaction hash and the log index. Then choose “Audit outgoing transfers” until it has caught up.
2. In the Drawing panel, choose the song and the times. Entries open at least 30 minutes from now. The reviewer compares them. Choose “Open drawing” once.
3. The site closes and seals the drawing by itself on a one-minute clock. The seal takes one or two minutes plus the time to a safe block, 2 to 10 minutes. The result comes at the close plus `delayMs`, one hour in the example. Look at the panel after the close and after the result. If a button appears, choose it once.
4. The winner claims the prize in their wallet page and passes the Very palm check. An unclaimed prize expires 30 days after the close.
5. In that same browser window signed in with the program wallet, under “Ready claims”, the operator chooses “Prepare payment” once and compares the recipient, amount, token, chain and sender. The payout holder then chooses “Approve in wallet” in that same window: the page asks MOSS for the payout account by address so the payout holder switches to it and approves there (a separate window signed in with the payout account cannot open `/operator/rewards`). Afterwards MOSS remembers the payout account in that window; the next time the operator signs in there, choose “Use another account” (or open a fresh private window) to sign in with the program wallet again.
6. Wait for “confirmed”, which needs a safe block, 2 to 10 minutes. “Submitted” is no proof. The page checks by itself while it is open. After 15 minutes without proof it says “Couldn’t confirm the payment”: choose “Check again”. Never prepare a second payment and never send a prize by hand.

The records to keep and the guarded retry are in [Pay a winner](BARE-SERVER-REFERENCE.md#pay-a-winner).

## If setup stops

When a reply is lost, keep the original operation and look up its state. Do not send it again, erase local state, delete a lock or start a second installation.

| What you see | What to do |
| --- | --- |
| “Pairing code required” | Use the table in “Open the Wizard”. On `200` and `0`, open the current link again. Once the permanent site runs, the administrator runs [`sudo community-open`](#open-the-setup-page-again) |
| “That code didn’t work” | Copy the code again from the last line of the file. Ten wrong tries lock the page for 30 minutes |
| “Code expired” or “Too many tries” | During setup, wait for the next code as in “Open the Wizard”. Once the permanent site runs, the administrator runs [`sudo community-open`](#open-the-setup-page-again) |
| “Setup stopped” with your progress saved | The page no longer checks. The operator runs `setup` and `prompt`. Then choose “Try again” |
| “The network changed while this step was checked.” | Choose “Try again” once. Then stop, keep all records and call the reviewer |
| “The registration service needs an update” | The registration service is too old to say whether it is open. Tell the operator, who has the person who runs that service update it. Leave the page open. It continues by itself afterwards |
| “This server is set up for a different wallet.” | Nothing was approved. Choose “Use another wallet” and connect the one under “Wallet to use” |
| “Lost connection to your server” | Check that the tunnel is open, then choose Reload |
| “Setup can’t continue” | A transaction failed. Trying again does not help. Keep all records and call the operator, who asks the reviewer |
| “This server isn’t ready” | The administrator finishes the setup of the server. Then choose Reload |
| “Install was not confirmed.” or “Your community is not running on this server.” | The administrator runs `systemctl is-active pirate-web2-attended.service "$AGENT_UNIT"`. Both must be `active`. Then choose “Try again” |
| “Publishing has expired” | The delivered dates have ended, normally after ten years. The operator prepares and stages new terms. After that the site cannot come back from a copy yet |
| “Couldn’t check publishing” | Nothing was approved. Choose “Check again”. If it stays, tell the operator |
| The tab or tunnel is lost after approval 2 | Run the same `ssh` command with the same port again and open the same address in the same browser. The setup is saved. If the page had not yet shown “Waiting for publishing”, do this at once and tell the operator |
| “Setup session ended”, or the owner’s browser lost its cookies | Do not start a new session. Call the operator, who decides with the reviewer |
| The setup service is lost after approval 2 | Do not start a new session. The operator and the reviewer compare the records first. Only the reviewer allows a new start |
| The key agent stopped | systemd starts it again after 5 seconds, and the running service finds it by itself. Check `systemctl is-active "$AGENT_UNIT"`, then choose “Try again”. Do not restart the setup service for it |
| The server rebooted, or setup says `controller_already_running` before the end | The permanent unit runs in place of the setup service. Follow the two cases before “Open the Wizard” |
| The setup service ended unexpectedly, or a service does not start because something exists or is in use | Delete nothing. The permanent unit repairs an ordinary crash by itself. Read [After an unclean exit](BARE-SERVER-REFERENCE.md#after-an-unclean-exit) |
| `recognition_provider_binding_changed` | Stop and keep the records. Do not change the binding or the profile |
| `bootstrap_inventory_incomplete` | The list of Workers or databases was not complete, or changed while it was read. `plan` created nothing. Run it once more, and give a second refusal to the reviewer |
| “This server doesn’t match its signed installation.” | The administrator compares `HOME` of the service with the signed value and corrects the unit, not the policy. Then choose “Try again” |
| `web2_service_home_mismatch` | `HOME` differs from the signed value. Correct the unit, not the policy |
| A setup command stops with a code that is not on this page | Nothing was approved by that. Give the code and the last step’s name to the reviewer |

## The 26 operator commands

All 26 start from the unpacked archive without a source checkout, Git or an installed Node. Every release build tests this on the archive that it has just packed. It unpacks the archive into an empty folder and starts each command there without arguments, with no network, an empty home folder and no checkout. Each must refuse with exactly the code in the table, which is the expected answer without arguments. If one does not, or if a test is skipped, the build produces no archive.

A clean start proves that the modules it loads are in the archive. It does not prove that a command finishes its work, and the test meets no live service. The same test also loads the modules of the guide’s inline scripts and `viem`, bundles the three Workers with the packed `esbuild`, and expects `owned-committed-lock` from the package check.

An archive that was packed by hand has not been through the release build. It needs its own result: a `COMMAND-SMOKE.md` from the `release_builder` that names its SHA-256.

| Step | Command under `harness/` | Note | Refusal without arguments |
| --- | --- | --- | --- |
| 2 to 9, setup with one start | `launch-setup.ts` | [Its own page](self-hosting/launch-setup.md) | `setup_arguments_required` |
| 9, handoff | `launch-break.ts` | [Its own page](self-hosting/launch-break.md) | `break_arguments_required` |
| 2, contracts | `launch-contracts.ts` |  | `launch_contract_usage` |
| 2, contracts | `megaeth/deploy-community-activation.ts` | `stock-command` prints it | `activation_deploy_directory_and_posts_required` |
| 4, service keys | `create-install-roles.ts` |  | `roles_environment_refused` |
| 4 to 10, digests | `launch-digest.ts` |  | `launch_arguments_invalid` |
| 4 and 9, evidence | `launch-evidence-capture.ts` |  | `launch_arguments_invalid` |
| 4 and 9, journal values | `launch-journal-values.ts` |  | `launch_arguments_invalid` |
| 4, registration service | `enrollment-bootstrap.ts` |  | `bootstrap_arguments_invalid` |
| 4 to 10, block age | `launch-safe-block.ts` |  | `launch_arguments_invalid` |
| 5 and 9, terms | `launch-terms.ts` |  | `launch_arguments_invalid` |
| 8 and 10, registration | `enrollment-origin-cli.ts` |  | `origin_arguments_invalid` |
| 9, export | `launch-registration-export.ts` |  | `launch_arguments_invalid` |
| 9, signing | `launch-key-custody.ts` |  | `custody_command_unknown` |
| 9, signing | `managed-registration-cli.ts` |  | `registration_command_required` |
| 9, signing | `launch-recognition-check.ts` |  | `launch_arguments_invalid` |
| 9, signing | `managed-recognition-signer-cli.ts` | The custody command runs it | `recognition_sign_arguments_refused` |
| 9, package and Worker file | `managed-install-cli.ts` |  | `install_arguments_required` |
| 9, deployment | `launch-deploy.ts` |  | `bootstrap_input_invalid` |
| 9 and 10, later actions | `managed-machine.ts` |  | `machine_existing_operation_required` |
| 10, approval 4 | `launch-approval4.ts` |  | `launch_arguments_invalid` |
| Repair of a stalled song | `recognition-recovery-cli.ts` | `managed-machine.ts` starts it | `recognition_recovery_arguments_required` |
| 9 and 10, optional | `launch-managed-login.ts` | Requires the separate login project and an approved publishing prefix | `managed_login_arguments_refused` |
| After setup, every day | `community-copy.ts` | [Keep a copy away from the server](self-hosting/community-copy.md) | `copy_arguments_invalid` |
| After an upgrade | `workers-update.ts` | [Bring the Workers up to date](self-hosting/upgrade.md#bring-the-workers-at-cloudflare-up-to-date) | `workers_arguments_invalid` |
| After the server is lost | `community-return.ts` | [Bring a community back](self-hosting/community-return.md) | `return_arguments_invalid` |

`operator-signing-helper-cli.ts` is not in the archive, and no step here needs it. It deploys a signing site. The operator of that site runs it from a source checkout, because it needs the `alchemy` program and a retained dependency folder. That folder exists in the home of one workstation only, and a checkout alone does not replace it. You receive the site’s address and `closureSha256` from them. [Its own page](self-hosting/operator-signing-helper-cli.md) has the steps.

```sh
for NAME in launch-contracts megaeth/deploy-community-activation create-install-roles launch-digest \
  launch-evidence-capture launch-journal-values enrollment-bootstrap launch-safe-block \
  launch-terms enrollment-origin-cli launch-registration-export launch-key-custody \
  managed-registration-cli launch-recognition-check managed-recognition-signer-cli managed-install-cli \
  launch-deploy managed-machine launch-approval4 recognition-recovery-cli \
  launch-managed-login community-copy community-return workers-update launch-setup launch-break
do test -f "harness/$NAME.ts" || echo "missing $NAME"; done
```

It must print nothing. If a command stops with `ERR_MODULE_NOT_FOUND` or `ENOENT` for a file of the tools, the archive is incomplete. Stop, and ask for a corrected one. Do not run `npm` or copy files in.

## What has not been shown

Nobody has followed this text word for word yet. The commands were read against the source of `0647af563dd4e337c753479025033e070cea4c1a`, and the builders for the registration, package, config and receiver files were compared with the records of one real installation. Setup has completed several sites on a test server that was emptied first, with a program that answered for the owner. The command that captures provider replies and the custody command have run against live services. The three small Cloudflare tokens have not. Setup has named a `.eth` name on a server, but nobody has pressed Publish. The takeover after a crash or a forced reset has automated tests and passed once in a virtual machine with a stand-in for the service, but has no record on a server. The recorded times come from one scripted run of `586a9e81` on a server that already held other sites, on 21 December 2026.

A fresh installation with the agreed discussion ID and a real Very check through vote, comment, reply and reload remains unconfirmed.
