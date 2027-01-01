# Upgrade your community

One command brings a server to a downloaded release. The owner approves once. The site is offline for some minutes, and then the new version is there, or the old version is back with all its data.

## Before you start

Do not begin an update while a Live runs or is about to begin.

An update waits or refuses while any of these are active: a running or preparing Live (until it ends), an unsettled paid-Live replay or upload (until it finishes or its replay expires, up to 72 hours), an open paid-Live quote (a few minutes, until it expires), an unused paid Live (until the host broadcasts it or opens Live again from about 4 days after payment to release it), an in-flight prize payment from an earlier version (until settled on the running site), a prize drawing closing within 60 minutes or being opened, sealed, or drawn (until drawn or 60 minutes past its deadline), a running backup copy (briefly), or automatic system updates (waits up to 30 minutes).

During the switch the site is usually away for 1–2 minutes (up to 10 minutes more if the network is slow to confirm a block after the stop). Member sessions survive and open pages reconnect by themselves.

Before the new version opens, a failed check automatically returns the old version with all its data. Once the new version opens, there is no way back in place on a site with paid Live or comments and votes—only forward to a repaired release, keeping all data. Returning on a fresh server from an older encrypted copy pulled before the upgrade can lose what was created since that copy, and the old server must be destroyed first; read [What is lost](community-return.md#what-is-lost) before you decide.

If the main address of the site is a Handshake name, read [what happens to new songs](#new-songs-on-a-handshake-main-address) before you begin.

Right before each upgrade, [pull a copy](community-copy.md#every-day-pull-a-copy) of the community to your own computer, and keep the release that belongs to it outside the server until a copy of the upgraded site has been pulled and opened ([what to keep outside the server](../BARE-SERVER-GUIDE.md#what-to-keep-outside-the-server)). While an upgrade is open, no copy can be made.

If the main address of the site is a Handshake name, do not update its storage writer: the site keeps the writer that it was set up with, see [Private Live](../../deploy/linux/README-private-live.md#upgrade-of-a-prepared-primary).

If a site with an ordinary domain has paid Live, first fetch and verify the new release ([Download a release](#download-a-release), or copy and verify a private release folder as in [the server guide](../BARE-SERVER-GUIDE.md#step-3-prepare-the-server) and give it to root below), then update its storage writer while no Live is running and no replay is still being prepared (see [What it does not do](#what-it-does-not-do)), and only then run the upgrade below.

On a site's first upgrade, follow [The first time](#the-first-time), because `community-upgrade` is installed by that first upgrade.

If a missing song file has already stopped the feed, the upgrade will refuse to start, so restore the file first or ask for help.

You need the commit of the release and its release digest. Get both from the person who approved the release, never from the page of the download, because somebody who can edit that page could change both. Then run:

```sh
sudo community-upgrade COMMIT RELEASE_DIGEST
```

The command downloads the six release files to `/srv/pirate-downloads/COMMIT`, without an account or a token. After a broken line, repeat it and it goes on where it stopped. It uses no file that does not match the digest. If it answers `release_file_missing`, it comes from an older release that cannot download. Then [download the release first](#download-a-release) and name the folder.

A folder that is already on the server works too. Give it to root, because root uses its files, and name it in place of the commit:

```sh
sudo chown -R root:root /srv/release-folder
sudo chmod -R go-w /srv/release-folder
sudo community-upgrade /srv/release-folder RELEASE_DIGEST
```

Leave the folder where it is until the command has ended with 0 or 4. A repeat needs it. After that you can delete it. A folder that the command downloaded itself goes by itself, see [below](#what-is-deleted-afterwards).

Add `--update-ens-page` on a site with an ENS (`.eth`) name to update its `.eth` page with this release before the release is used up, then open the setup page again (`sudo community-open`) and choose Publish update in Settings, see [below](#change-the-page-at-an-installed-ens-name). Add `--names` to add a Handshake name or an ENS name, see [below](#add-a-name). Add `--speech-units N`, `--member-speech-units N` or `--guest-speech-units N` to [raise the speech units](#raise-the-speech-units). Add `--check` to prepare and show the upgrade without stopping anything. Add `--site NAME` if the server has more than one community.

## Download a release

This works on any server with Python 3. `PROGRAM_DIGEST` is the digest of the small download program. Get it with the other two values. The check matters, because the program runs as root.

```sh
COMMIT=<40 hex> RELEASE_DIGEST=<64 hex> PROGRAM_DIGEST=<64 hex>
curl -fsSLO "https://github.com/pirate-social-club/pirate-operators/releases/download/release-$COMMIT/release-download.py" &&
  echo "$PROGRAM_DIGEST  release-download.py" | sha256sum --check - &&
  sudo /usr/bin/python3 -I -B release-download.py "$COMMIT" "$RELEASE_DIGEST"
```

It ends with `release_ready` and the folder, or with an `error` and what to do. Repeat the same command after any interruption. A different folder can be named at the end. It must belong to the user that runs the program.

| Error | Meaning |
| --- | --- |
| `release_not_found` | There is no public release of this commit |
| `release_digest_mismatch`, `release_file_changed` | The files are not the ones that the digest names. Compare both values. If they are right, somebody changed the files: do not use them, and tell the person who gave you the digest |
| `download_interrupted` | No new data came for several tries. Repeat the command |
| `disk_space_insufficient` | The files need about 1.3 GB, and 2 GiB must stay free for the running site |

People who can write to the repository can edit or replace a release after it was made. That can stop a download, but it cannot make this program accept other files, because the digest reached you by another route.

## Add a name

If Handshake is the primary address, this upgrade cannot add ENS. Leave the Content record alone. The command stops before opening the form and clears any unfinished or saved ENS addition. Use the printed repeat command to continue with the existing addresses. An approval for the rejected addition is discarded. An unexpired approval for an unchanged ordinary upgrade still applies.

On a site with a Web2 hostname, use the following command to add a name with a new release. The command refuses the release already installed.

```sh
sudo community-upgrade COMMIT RELEASE_DIGEST --names
```

If the command answers `usage`, it comes from an older release that does not know `--names`. Take the program from the new release as in [the first time](#the-first-time), and add `--names` to its last line.

The command first opens a page for the names and prints `readThisFile`. That file holds the SSH command and the link for the owner. The page offers only the kind of name that the site does not have yet. It shows the records to set for a Handshake name at once. The site keeps running, and the command waits until the owner has pressed Finish. Then it prepares the upgrade and opens the page for the approval, which lists the new names. So the owner opens two links and signs once.

Closing the page in the browser ends nothing: the command still waits. Stop it with Ctrl-C and it ends with 3. A repeat opens the page again with a new link, with or without `--names`. To change the names before the upgrade begins, repeat with `--names`. To leave them out, press Change if the page shows saved names, clear every field, press Continue without names, and then Finish.

A Handshake name needs [the low ports](../BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name). The command stops with `hns_unprivileged_ports_required` until they are open, and keeps the names. An ENS name is published after the upgrade, from Settings in the Wizard. Open it with [`sudo community-open`](../BARE-SERVER-GUIDE.md#open-the-setup-page-again). Choose a name with no existing content. Changing a Content record can cost a fee and disconnect an existing page.

An upgrade cannot change or remove a name that the site has.

## Change the page at an installed ENS name

An ordinary upgrade keeps renewing the published page. This command replaces it with the page of the new release. A page that opens the community on phones keeps its key, server address and `.eth` addresses, and only its release changes. If the command reports `web2_upgrade_ens_member_approval_required`, the proposed page is of another kind or for another phone address. Use the printed repeat command to keep the existing page.

Older installed commands reject the page options with `usage`. Start with a plain check of the intended release. Use the same commit or folder, release digest and site for both commands.

```sh
sudo community-upgrade COMMIT RELEASE_DIGEST --check
sudo community-upgrade COMMIT RELEASE_DIGEST --update-ens-page
```

The check installs the release’s command and shows an ordinary plan. It stops before owner approval or a site switch. Do not complete an ordinary upgrade in between. That would use up this release. The second command discards the checked plan and asks for a fresh review of the page change.

Compare the ENS name, IPNS key, both roots and both admission digests on the owner approval page. Approval installs the choice. The published page keeps renewing until the owner chooses Publish update in Settings. Both roots stay listed. Keep both archives and the publication record.

If an unexpected target pauses renewal before a switch, check the name in Settings. Once the published page is back, choose Confirm published page to resume renewal. This leaves the update waiting. If a switch may already have been sent, check the target and confirm that same update instead. A different key or unknown target needs investigation.

To return to the previous selection during a later upgrade, use `--previous-ens-page` in place of `--update-ens-page`. If the new page is still waiting, the review offers to keep the published page. No publication is needed in that case. If the new page was already published, choose Publish update after the approved return.

Keep the chosen flag when repeating the command before the switch begins. Omitting it drops the proposal and requires a fresh review. Use only one of these options or `--names`.

The site lists up to 16 different roots. A new root needs a free slot. If the list is full, repeat without `--update-ens-page` to keep the published page renewing. A reviewed return to the previous listed page still works at the limit. No selection is removed. Publish is available only when the running site lists the page.

## Raise the speech units

```sh
sudo community-upgrade COMMIT RELEASE_DIGEST --speech-units 900 --member-speech-units 80 --guest-speech-units 300
```

Name only what you want to change. `--speech-units` sets how many speech units all members together may use in a UTC day. It cannot be lower than the amount that was signed when the site was set up, and it needs a new release, like a name. The owner sees the old and the new number before approving. Later upgrades keep it. If the upgrade goes back, the old version counts with its own amount again. What one unit is and costs is in [the guide](../BARE-SERVER-GUIDE.md#step-5-describe-the-services-to-the-server).

`--member-speech-units` sets how many one member may use, at most the total. `--guest-speech-units` sets how many all Telegram guests together may use, at most the total without the units kept for Study. An upgrade can only raise these two, because it happens in the middle of a day. The command refuses a lower number, and one that the total does not allow, before anyone signs. The units kept for Study stay as they were signed. If the site was signed without a limit for one member (`perAccountDailyUnits`), one member can use most of a raised day, and that limit cannot be added later.

If the command answers `usage` to `--member-speech-units` or `--guest-speech-units`, it comes from an older release that does not know them. Run it once with `--check` and without them. That puts the command of the new release in place and stops nothing. Then run it again with them and without `--check`.

## The first time

A server has the command after its first upgrade. For that one, [download the release](#download-a-release) (or copy a private release folder and give it to root as above), and if a site with an ordinary domain has paid Live update its storage writer first as in [What it does not do](#what-it-does-not-do). If the site has an ENS (`.eth`) name and you want its `.eth` page updated to this release, add `--update-ens-page` to the last line BEFORE running the upgrade: an ordinary upgrade without it uses up this release and leaves the `.eth` page on the earlier build until another release exists. The two checks are for a folder that came another way, and `sudo` lets them read a private root-owned folder:

```sh
RELEASE=/srv/pirate-downloads/COMMIT  # or /srv/release-folder
echo "RELEASE_DIGEST  $RELEASE/shipment.json" | sudo sha256sum --check - &&
sudo python3 -I -c 'import json, sys; d = sys.argv[1]; print(json.load(open(d + "/shipment.json"))["files"]["release-primary.tar"]["sha256"], "", d + "/release-primary.tar")' "$RELEASE" |
  sudo sha256sum --check - &&
sudo tar -xOf "$RELEASE/release-primary.tar" release/source/deploy/linux/web2-upgrade-host-cli.py | sudo tee /root/community-upgrade.py >/dev/null
sudo /usr/bin/python3 -I -B /root/community-upgrade.py "$RELEASE" RELEASE_DIGEST  # add --update-ens-page if the site has a .eth name
```

After an upgrade with `--update-ens-page`, the restart ends the owner's Wizard session, so the owner runs `sudo community-open` to open the setup page again and chooses Publish update in Settings. Whatever copy starts, it takes the program for this upgrade from the release with that digest.

## What happens

The command checks the release, the site and the free space, copies the release beside the running one, and prepares the upgrade. The site still runs. The command then prints `readThisFile`. Only root and the service account can read that file, so open it with `sudo cat`. It holds one SSH command and a link to the owner's page. The page listens only on the server itself, so the owner needs an SSH login or help from the operator. Run the SSH command on the computer with the owner's wallet, then open the link there. If it was sent in a message, copy it into the address bar. If you reach the server through a router or a jump host, use your usual address in the SSH command.

Every disk that the upgrade writes to must have room. If one is too full, the command ends with 1 and `disk_space_insufficient`, names the folder and stops nothing.

New posts need more room than the upgrade itself: the last 9 GiB plus eight times the size of the databases always stay free. The command says before anyone signs if the site will be near that limit or below it afterwards. `little_room_for_new_posts` names what is left once it is less than 5 GiB, and `no_room_for_new_posts` names what is missing. `post_room_unknown` means that the disk could not be read. None of them refuses the upgrade. Below the limit the site runs, but takes no new songs, videos and dance recordings and sells no new Live, until the disk is larger or older videos have expired. `--check` shows this too.

The warning `disk_mounted_with_discard` names disks that are mounted with `discard`. The upgrade deletes large files, and on a slow virtual disk that can stall the site or the server. The upgrade is not refused. `--check` shows the warning too, so you can [remove `discard`](../BARE-SERVER-GUIDE.md#check-for-discard-before-setup) before you upgrade.

The warning `server_start_needs_boot_mounts` names `/boot` or `/boot/efi` if the server cannot start without them. After a power cut that can leave it without login. The upgrade goes on. [Add `nofail`](../BARE-SERVER-GUIDE.md#let-the-server-start-without-its-boot-partition) when it suits you.

If the server is installing system updates, the command says `waiting_for_system_update` and waits for up to half an hour. Then it ends with 1 and `system_update_running`, and the site has not been stopped. No automatic update begins while the command works. They can run while it waits for the owner, and again as soon as it ends for whatever reason. If an earlier run has already stopped the site, the command waits only five minutes and then goes on beside the update.

You need not install every release in turn. The command goes from an older version to the newest in one step. If it ends with 1 and the `code` is `web2_upgrade_unreviewed_migration_append_profile`, the release was built without a feature that the site could then never get. The site keeps running. Ask for a release that has every feature.

Use the whole link exactly as printed. It normally begins with `http://localhost:PORT/`. If the installed signing window only accepts the older numeric address, the approval page uses that address for this upgrade. If the signing window is unavailable, have the administrator check the signing service and its version before repeating the command.

The page shows the version and the release digest. Compare both with what you were given before you approve with the owner's wallet.

Sometimes the network has not confirmed a recent state yet. The page and the command then wait up to ten minutes and try again by themselves. If the command still ends with `web2_upgrade_approval_chain_late`, repeat it later. The site keeps running, and the approval stays good.

The upgrade asks the network once more after the site has stopped. If the network is late at that moment, the site stays closed for up to ten minutes more. After that the old version returns, and the owner must approve again.

The command does not stop the site while a live runs or is being prepared, because the live would end for good. It looks once more right after the stop. If a live began in that moment, the old version starts again at once and the live can go on. On a site with paid Live it also refuses while somebody may be paying for a live, until every paid live has been broadcast or released, and until every replay is finished. It ends with 1 and `live_work_unfinished`, and `next` says what to do. An unused paid live is released when the host opens Live again, from about four days after the payment. On a site with prizes it ends the same way with `reward_payment_unfinished` while a prize payment from an earlier version is open in the wallet (settle it on the running site first) or—while the drawing container is running—while a prize drawing closes within 60 minutes or is being opened, sealed, or drawn (the output says when to look again; a drawing that closes later, an unclaimed prize, a drawing more than 60 minutes past its expected end, or a site whose container is already stopped does not block the upgrade, and the new version finishes or marks missed any remaining drawing). A drawing that stays unsettled for weeks still needs the operator before the 30-day claim window from its close runs out. An approval that the owner has given stays good. If the command cannot read the state of the lives or the prizes, it ends with 1 and `live_work_unknown` or `reward_payments_unknown` and stops nothing. If paid work, a prize payment, or a prize drawing begins in the last moment before the stop, the old version returns and the command names it as `reason`.

After the approval the command stops the site, backs up its database, starts the new version and checks it. The site opens only after that check, so going back loses nothing that a visitor did. Do not upgrade while a drawing is open, because Karaoke takes being sung when the site stops are lost.

The restart ends the owner's session in the Wizard. `sudo community-open` gives a new link whenever the owner needs that page, see [the guide](../BARE-SERVER-GUIDE.md#open-the-setup-page-again). The upgrade installs that command.

### New songs on a Handshake main address

This applies only if the main address of the site is a Handshake name, not if such a name only leads to an ordinary domain.

| How the upgrade ended | New songs with this version |
| --- | --- |
| It was refused before the site stopped | They go on as before |
| It is finished | They go on with the new version |
| It failed before the new version opened, and the old one is back | They are posted again |

There are two exceptions. If the site has finished an upgrade before and a later one goes back, new songs can stay off until the next upgrade is finished. If somebody brought an older version back by hand after members could open the newer one, new songs stay off for good, also after later upgrades.

An upgrade does not switch new songs on where they were off before: on a site that was [returned from a copy](community-return.md), or one whose publishing permission was renewed.

Members can read, play, comment and vote as before in all of these cases.

## What is deleted afterwards

Once the new version answers, the command deletes what older upgrades left: their release folders, images, prepared files and database backups, and the downloads in `/srv/pirate-downloads`. It keeps the running version, the one before it and the backup of this upgrade. It deletes files in small steps while the site runs, so it can take some minutes. Docker frees each old image in one piece, so the command removes one at a time and pauses after it. On a slow disk with [`discard`](../BARE-SERVER-GUIDE.md#check-for-discard-before-setup) that piece can still stall the site for a moment. The upgrade is finished by then, and Ctrl-C ends only the clean-up. The next run removes the rest.

If the next release has no room, the command does the same before it downloads or copies it, also with `--check`. If it still ends with `disk_space_insufficient`, free or add space yourself.

It deletes nothing if anything is unclear, for example while an upgrade or a restore is unfinished, or after somebody brought an older version back by hand. It never deletes the files of the first installation, a folder that you brought yourself, or what a restore put aside in `restore-preserved`. If the server has more than one community, release folders, images and downloads stay, because another community may use them.

`old_versions_not_removed` is only a warning. The upgrade itself has succeeded. `reason` says why, and `path` names the folder if there is one. With `download_folder_unsafe`, that folder must belong to root and nobody else may be able to write to it. Correct that, and the next run removes the rest.

## Bring the Workers at Cloudflare up to date

`community-upgrade` renews the site on your server. The two Workers in the community's Cloudflare account, for publishing with moderation and for recognition, keep their earlier code. When that code differs from the new release, the last answer of the upgrade has a part `workers` with the command to run. Without that part this upgrade adds nothing to do. A command that was named once stays due until you have run it, also when a later upgrade says nothing, because each upgrade compares only its own two releases. The first upgrade to a release that can compare them always shows it.

It is not urgent: the site goes on with the earlier Workers. Run the command on the computer of the first installation, not on the server, in the [operator tools](operator-tools.md) of the `sourceHead` in that answer. If you put it off and have upgraded again since, take the tools of the release that the site runs now, and the SHA-256 of their file `harness/managed-configuration-delivery.ts` as `DIGEST`. Unpack the tools in a new, empty folder, never over those of the first installation, because its later commands need them unchanged:

```sh
node harness/workers-update.ts --install FOLDER --workers DIGEST
```

`DIGEST` comes from the answer of the upgrade. `FOLDER` is the folder of the first installation, `directory` in the settings of [the setup](launch-setup.md), or the private config file of a manual setup. The command finds everything else.

It asks for a Cloudflare token of its own. Make it in the community's account under Manage Account, Account API Tokens, as a custom token with exactly these account permissions, and let it end tomorrow:

| Permission | Level |
| --- | --- |
| Workers Scripts | Edit |
| D1 | Read |
| Queues | Read |
| Workers R2 Storage | Read |

Paste it when the command asks. It is not shown, not saved and not written to a log. The command refuses the tokens of the first installation and a token that lasts longer than a week. It names every missing right before it changes anything. Delete the token at Cloudflare afterwards.

The command replaces only the code, and only of a Worker that is not current. Settings, databases, secrets and addresses stay. If one Worker cannot be updated, or the publishing Worker no longer answers the site, the earlier code comes back by itself. After a power cut, repeat the same command, also with a new token: it first finishes or takes back what the last run began, also a way back that was cut.

| Answer | Meaning |
| --- | --- |
| `"status":"updated"` | The Workers named in `changed` have the new code |
| `"status":"current"` | Both have the new code already, and publishing answers the site |
| `new_workers_do_not_answer` | Publishing no longer answered the site with the new code, so the earlier code is back |
| `publishing_does_not_answer` | Both have the new code, but publishing does not answer the site. The code is not the known reason, so it stays. Look at Settings in the Wizard |
| `tools_of_another_release` | These operator tools are not those of the release that the site runs. Repeating `community-upgrade` with the same values shows its answer again |
| `token_lacks_rights` | `missing` names the rights. Nothing was changed |
| `update_failed` | With `"rolledBack":true` the earlier code serves again. `next` says what to do |
| `release_changes_migrations`, `release_changes_the_resource_program`, `release_changes_configuration` | This release changes more than code, which this command never does. Nothing was changed. Ask for help |

Keep the folder `workers-update-NAME` that the command makes beside the files of the first installation. The next update needs it, and so do the later commands of the first installation, such as `managed-machine.ts`: they need `state` and `receipt` from the answer, see [the reference](../BARE-SERVER-REFERENCE.md). Run those from the tools of the first installation, as before.

The registration service needs no update for an installed site. The site asks it at most for the status of its own registration, when its server starts, and that answer has not changed. A failure there changes nothing on the site. For another community, make a new service with the tools of that release.

## If it is interrupted

Before the site stops, repeat the same command. It goes on where it was. After the site has stopped, a restart of the server goes on by itself, and you can also repeat the command. It never begins an upgrade that the owner has not approved.

Ctrl-C ends the command until the switch begins. It then says `interrupted`, or that it waits for the owner. Once the switch has begun, the command answers `upgrade_goes_on` and works on. After the switch it waits for the site to answer, and there Ctrl-C ends it with 5.

| Exit code | Meaning |
| --- | --- |
| 0 | The new version runs, or `--check` passed |
| 1 | Refused. This run stopped nothing. Read `error` and `next`. With `upgrade_already_running`, another run is at work, and the site may be down until it ends. Ctrl-C before the switch ends with 1 too |
| 3 | The command was stopped while it waited for the owner, for example with Ctrl-C. Repeat it to open the page again |
| 4 | The old version is back. A repeat asks the owner again |
| 5 | The site may be down, also after Ctrl-C on a repeat of an upgrade that had begun. Read the message and repeat the command. With `"status":"done"` a repeat does not help, see [below](#if-the-site-does-not-answer-after-the-upgrade) |

If the new key agent does not start in two tries, the old version comes back, also after a power cut. Once the upgrade has written its receipt, it is finished first instead, and the old version comes back only if that fails too.

If the server was off until the signed time of the installation had passed, neither version starts, because the old one's time never ends later. The site stays down, and the command ends with 5 at the stage `back`. First check the clock with `timedatectl`: if it is wrong, correct it and repeat the command. If it is right, a repeat does not help, and no command on the server renews that time. Change and delete nothing, and ask the people who gave you the release for help.

The new version starts no work of its own before the upgrade is finished: it posts nothing, pays nothing and deletes nothing. Jobs that waited when the site stopped are done by the new version afterwards, or by the old version if the upgrade goes back.

The warning `public_address_not_reached` means that the site answers on the server, but the server cannot reach it at its public address. That is normal behind some routers. Open the site from another network to be sure.

After a restart, the server tries to finish by itself until it succeeds, also when the network, the chain or a lock is away for hours. It waits one minute between two tries, and about ten minutes after six failures, whatever failed. You can repeat the command at any time; `upgrade_already_running` means that a try is at work.

Some reasons need a person. The server cannot tell, so it keeps trying, and `systemctl --failed` does not list it. If the site stays down after a restart, read why:

```sh
sudo journalctl -n 20 -u 'community-upgrade-*'
```

`recovery_waits` gives the time of the next try, and the line above it the reason. `recovery_ended` means that no further try comes, although the site does not answer. If the reason stays the same, repeat the command and follow its `next`.

### Look at the state before you do anything by hand

If every repeat ends with `going_back_incomplete` or `upgrade_cleanup_unfinished`, look first. A restore by hand puts the database back to the moment of the upgrade, and that is safe in few cases. Take the values from the last answer of `community-upgrade`. Its `repeat` ends with the release digest, `--site` and SITE. `FOLDER` is the first 16 characters of that digest:

```sh
sudo grep -h web2-upgrade-cli.ts /var/lib/pirate-web2-upgrade/SITE/FOLDER/receipts.jsonl | tail -n 1  # shows RELEASE, after --config OPERATION, and after --operation-sha256 OPERATION_DIGEST
umask 077 && cd / && sudo setpriv --reuid 1000 --regid 1000 --groups "$(stat -c %g /run/docker.sock)" env -i HOME=/ PATH=/usr/sbin:/usr/bin:/sbin:/bin RELEASE/toolchain/node --import RELEASE/toolchain/node_modules/tsx/dist/loader.mjs RELEASE/source/deploy/linux/web2-upgrade-cli.ts --config OPERATION --operation-sha256 OPERATION_DIGEST --action status
```

`RELEASE` is the part of the program's path before `/toolchain/node`. Take all three values from that one line, and never from another folder: each upgrade has its own, and the one that comes last by name need not be the newest. If the first command shows nothing, or the second one refuses, [stop](#if-you-have-to-stop).

`--action status` only reads. Compare its `state` and `journalPhase` with this table, letter by letter. `starting_predecessor` is not `starting`.

| Last answer of `community-upgrade` | `state` | `journalPhase` | What to do |
| --- | --- | --- | --- |
| `going_back_incomplete` with `journalPhase` `starting` | `in_progress` | `starting` | [Go back once](#go-back-once) |
| `upgrade_cleanup_unfinished` | `completed` | `completed` | [Go back once](#go-back-once) |
| `going_back_incomplete` with `journalPhase` `null` | `restoring` | `null` | Only if you began that restore yourself: [finish it](#finish-a-restore-that-you-began) |
| Anything else, also `rolling_back` | | | Repeat `community-upgrade` only. If the answer stays the same, [stop](#if-you-have-to-stop) |

With `rolling_back` the old version may already have run again and posted, paid or deleted something. A restore would remove that from its database, and the tool does not refuse it on every site, with or without `--successor-never-opened`. So run no `restore-backup` there.

### Go back once

Only for the first two rows of the table. The new version may have lost its container, or it does not answer. The service opens the site only after the upgrade's last step, so the tool can still go back if that step has not begun. Run the second command above once more, with `--action restore-backup --successor-never-opened` in place of `--action status`:

- If it refuses with `web2_restore_successor_was_opened`, [stop](#if-you-have-to-stop).
- After any other answer, repeat `community-upgrade`. It finishes the way back, or upgrades again. If it ends the same way again, stop there too.

### Finish a restore that you began

Only for the third row: you finished the upgrade by hand, then began a restore by hand, and that was cut. `community-upgrade` does not go on with it, because only you may give up what members did since. If members have used the new version, finishing the restore gives up everything they did since the upgrade, so decide that with the community owner. Then run the second command above with `--action restore-backup` in place of `--action status`, and repeat `community-upgrade`.

To keep the new version instead, use `--action abort-restore-pre-swap`, then repeat `community-upgrade`. That works only before the database was replaced.

If you did not begin that restore yourself, or do not know who did, [stop](#if-you-have-to-stop).

### If you have to stop

The site stays down until people have reviewed it. That is better than a step that may lose data.

After `web2_restore_successor_was_opened` this is why: just before its last step, the upgrade records that the new version may open. From then on `--successor-never-opened` is refused for good, also if the power failed right after that record and nobody has reached the site. If the new container still exists, repeating `community-upgrade` can still finish the upgrade once that container answers. If the container is gone, no repeat helps: the upgrade never makes a new one at this point, and there is no approved way back.

Do not try to get past a refusal. Run no `restore-backup`, with or without `--successor-never-opened`: some sites do not refuse it, and it can replace newer data with the old copy. Do not delete, edit or put back a journal, a receipt or the record of opening, do not make a container by hand, do not start another upgrade, and do not run a Docker clean-up. The server's own repeats may go on.

Keep the server and its disk as they are, above all:

- `/var/lib/pirate-web2-upgrade/SITE` with all its folders, and the file `OPERATION` with the folder it lies in;
- the folders that `OPERATION` names as `bindingDirectory`, `maintenanceDirectory`, `controlDirectory` and `stateRoots`, with every backup, `upgrade-opened` and `restore-preserved` in them;
- the release folders and Docker images of both versions, and any container that is left;
- your latest encrypted copy from before the upgrade. A new one is refused while the upgrade is open.

Save the last answer of `community-upgrade`, the output of `--action status`, of `sudo docker ps -a --no-trunc` and of the `journalctl` command above, without `-n 20`, in a private folder on another computer. Ask the people who gave you the release for help. Tell them the commits of both versions, the error codes, `state` and `journalPhase`, whether the container is gone, and whether anybody ran a command or changed a file by hand. Send no databases, keys or tokens.

Somebody who maintains the upgrade tool must compare this with the code of exactly these releases, and a second person must review any step before you run it. The community owner must agree if a step can lose data. If they find no safe step, this server cannot go on. What remains is [a return on a fresh server](community-return.md) from the copy pulled before the upgrade, using the release that belongs to that copy (keep the old release until a copy of the upgraded site has been pulled and opened, as in [what to keep outside the server](../BARE-SERVER-GUIDE.md#what-to-keep-outside-the-server)). Everything since that copy is lost, and the old server must be destroyed first, and with it everything you kept. So begin that only after the review and with the owner's agreement.

## If the site does not answer after the upgrade

The command ends with 5 and either `"status":"done","siteOk":false` or an error at `"stage":"forward"`. The upgrade is finished and the data is there, but the site cannot open or its service did not finish starting. The old version does not come back by itself.

Read the reason with `sudo journalctl --no-pager -n 100 -u pirate-web2-SITE.service`. The service tries again every five seconds. "Waiting for network confirmation" ends by itself. Otherwise check the clock with `timedatectl`, the disks with `df -h`, and that nothing else uses ports 80 and 443; start `pirate-web2-SITE.service` if it is stopped, then repeat the same `community-upgrade` command.

Do not restore the pre-upgrade backup. It is meant for an upgrade that never finished. A site with paid Live cannot be put back to that copy once the upgrade has finished; if neither a server fix nor a repaired release works, [return the site on a fresh server](community-return.md) from an encrypted backup pulled before the upgrade, using the release that belongs to that copy (everything since that backup is lost). Do not rely on a refusal on any other site. A site with comments and votes refuses it too, but elsewhere the tool may accept the restore long after members have come back, and then everything since the upgrade is gone from the site.

If the reason is in the release, ask the people who gave it to you for a repaired one and install it with `community-upgrade` as usual, even if `pirate-web2-SITE.service` is failed or inactive or the earlier command stopped at `"stage":"forward"`. All data stays. Check the new version's container with `sudo docker ps -a --filter name=pirate-web2-SITE-gen-`: if it stays `Up` twice a minute apart, or is stopped cleanly (for example after a reboot, because containers use `--restart=no`), install the repaired release with `community-upgrade`—the update checks the stopped container's identity and image against the installed record and starts it itself before taking the pre-upgrade baseline. If the container is missing or keeps crashing, start no other upgrade and ask for help. On a Handshake site with private Live, the command waits a minute to be sure that the site is down, says `private_live_not_running` and checks the two Live programs once the new version is open. If the site answers but one of them does not run, it refuses with `private_live_playback_unavailable`, and `program` names it: read `sudo journalctl -n 50 -u 'PROGRAM@*'`. If a repaired release is needed because that program stays dead on the new version, run `sudo systemctl stop pirate-web2-SITE.service` while no Live is running, then `community-upgrade`, and leave the site stopped until the command ends, because it looks again after the owner's approval. If the site was down before and the upgrade goes back, the command can end once with 5 and `private_live_playback_unavailable`: repeat it. If the repaired release refuses with `old_service_did_not_release` because a killed service left its control lock or sockets behind, verify no `web2-service` or `caddy` process still runs (`pgrep -af 'web2-service|caddy'`), remove only the listed stale file from `state/control` or `state/inputs`, and repeat `community-upgrade`.

If the site went down during a Live or while a replay was unfinished, `community-upgrade` proves the site has been continuously down for a full minute (either its service is stopped, failed, or missing with no listener, or no TCP connection is accepted at all; any HTTP error, certificate error, timeout, or unhealthy answer counts as unclear and refuses without stopping anything) and refuses without changing anything, naming the Live id, its actual state (whether a preparing start without a confirmed playlist may still release its payment when retired, or whether the payment is already used), when its replay expires, that paid storage funding expiry is not stored in the local database, and what is not lost. Repeat with `--give-up-live LIVE_ID` to open a fresh owner approval page that lists that exact Live and its consequences and binds that exact Live, its loss, and a fresh one-attempt nonce into the owner's signed upgrade commitment; saved approvals are never reused for this choice, a failed or rolled-back attempt leaves no give-up record in the site's policy, a completed upgrade keeps it only as history (authorizing nothing on renewal, restart, repair, return from a copy, or later upgrades), and nothing in the database is changed, so a way back to the old version still works. A paid but unused Live or an open quote only waits and is kept untouched for the repaired release to use, without `--give-up-live`, once the outage is confirmed. On a running site, when the site's state is unclear, or after a single missed health check, `--give-up-live` and the down-site Live exception are refused and nothing changes. If a resumed attempt sees the old site answer once and then fall silent again before anything is switched, the command refuses with `old_site_does_not_answer` (exit 5) and keeps the boot unit armed: start `pirate-web2-SITE.service` if stopped and repeat the command, or ask for help while waiting (nothing is lost and the server keeps trying after each start).

## What it does not do

It does not touch the Workers at Cloudflare, see [above](#bring-the-workers-at-cloudflare-up-to-date), and it does not touch the storage writer for paid Live. If the main address is a Handshake name, leave the writer as it is ([Private Live](../../deploy/linux/README-private-live.md#upgrade-of-a-prepared-primary)). On any other site with paid Live, first fetch and verify the new release ([Download a release](#download-a-release), or copy and verify a private release folder and give it to root as above). Next, when no Live is running and no replay is still being prepared, in a separate empty folder (not the private release folder) run `sudo tar -xf /srv/pirate-downloads/COMMIT/release-primary.tar --strip-components=4 release/source/deploy/bee-writer` (using the full path to `release-primary.tar` in your verified release folder) and then `sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .` beside the site (or `sudo /usr/bin/python3 -I -B install-writer.py /path/to/choices.json .` on a writer's own server, using the full path where its choices file lies). Only then upgrade the site: follow [The first time](#the-first-time) on a site's first upgrade, or run `sudo community-upgrade COMMIT RELEASE_DIGEST` (or name the verified release folder in place of `COMMIT`) afterwards. That replaces only `bee-proxy.mjs` (and the writer's own scripts beside the site) and restarts only `pirate-writer-proxy.service`, leaving Bee running and synced; the older site keeps working with it until the site upgrade finishes. Beside the site, `community-upgrade` refuses before stopping anything until the writer matches the new release and is running; on a writer's own server it cannot check the writer and prints a reminder instead, and upgrading the site first leaves already-paid Lives and replays working while new paid Live offers refuse with “Storage isn’t ready” until the writer is updated. It changes only the version, and adds the names that the owner chose with `--names`, and raises the speech units that the command names. A new Docker program, a new bot or turning on paid Live need their own steps. A site that already has paid Live keeps its Live settings. An approval is good for seven days.
