# Bring a community back after its server is lost

This puts a [copy](community-copy.md) of a community on a fresh server. The community keeps its identity, accounts, songs, lessons, records and keys. It is not registered again. The owner signs one new installation plan. A community whose own address is a Handshake name also needs a [new approval from its registrar](#a-community-with-a-handshake-address), which the owner signs separately.

It has been done twice from start to finish on a test server that was emptied first, the second time on 24 December 2026 in 16.5 minutes from the empty server to the open site.

## Before you begin

The old server must be destroyed. That means it was deleted at its provider together with its disk, or the disk of your own machine was wiped. Nothing here can prove that it is. The command and setup look for a site that still answers under the community's hostname, and for accounts of the site that still send transactions. A server that is only switched off or cut off shows neither. When it comes back, it can pay, post and stream beside the new one, with the same keys.

Your provider may rebuild the server with an empty disk and leave it its address. For a community whose main address is a Handshake name, that counts as another server, and the community can come back on it. Setup refuses the same machine with its old disk, or a snapshot of it, at either address: the registrar's old approval would still fit it. But a snapshot that somebody simply starts runs the old site by itself, and nothing here stops it. So delete the provider's snapshots and backups of the old disk too.

Bring one copy back on one server only. Setup looks for another server only before the first start, and can miss it. Two servers from the same copy would then both pay, post and stream with the same keys.

Revoke the old Telegram, Swarm, Filebase and speech tokens at their providers, and make new ones. At Filebase that means [rotating the key pair of the account](../BARE-SERVER-GUIDE.md#a-filebase-account-for-each-site). They are not in the copy, and setup cannot tell whether the old ones still work.

You need the following. The list of [what to keep outside the server](../BARE-SERVER-GUIDE.md#what-to-keep-outside-the-server) says where the files among it should lie.

- a copy, and the private key that opens it;
- the release that belongs to the chosen copy (not a newer release that ran later). The sending command below prints its commit as `release`, or `null` if the copy does not name it. Keep an old release until a copy of the upgraded site has been pulled and opened ([what to keep outside the server](../BARE-SERVER-GUIDE.md#what-to-keep-outside-the-server)). Bring the community back first and upgrade it afterwards;
- the choices file of the first setup, with the new server's address. After an upgrade, `shipment` in it still names the release of the first setup: change it to the release that belongs to the chosen copy. If it had a `reportUrl`, give it again: setup does not take it from the copy, and without it the returned site shows no Report. It must be an `https` page on a domain name, without `?` or `#`, and it is fixed once the owner signs the new plan;
- the same `services.json` as on the lost server, unchanged. Setup compares it with the one in the copy and stops with `return_other_services` if they differ, because the community would come back with other rules or limits. Other spacing or another order of the fields does not matter. Only two fields may be others: the Gnosis addresses in `live.gnosisRpcUrls`, for example because a provider is gone, and `signing.closureSha256`, which changes whenever the signing site is deployed again. Take its new value from the signing site's operator by the separate route, never from the site itself; setup still refuses a wrong one. For both, setup warns with `return_services_values_changed` and goes on. Every other field must stay, also every other address. If the copy does not hold the file, setup only warns with `return_services_not_compared`: then compare it yourself. Do not write speech units into it that an upgrade raised: setup takes those from the copy and shows them as `speechUnits` under `names_returned`. The speech limits in it must stay exactly as they were, because every Study lesson names them. With others, no lesson that was begun before can go on, and earlier Study results are not shown;
- the services of the site as they were, at the same addresses. The signing site is asked by setup, and the owner signs the new plan there. The publishing Worker, with its database, queue and secrets, puts the permission to publish in force again. The recognition Worker, with its database, bucket, queue and the queue's subscription, checks new songs. Never remove any of them while the community exists, also not after the server is lost;
- the registration Worker and its database. Keep them too. If the Worker is gone, setup says `registration_service_silent` and goes on, because the community is registered already. That is enough only for a community with an ordinary domain. One whose own address is a Handshake name cannot open on a new server without them: the registrar must approve the new server, even one that kept its address, and it needs the earlier approval in that database for this;
- the recognition binding file and the provider's access key, for the same project as before. Setup asks for the key again;
- an empty server for the site, with room for the media twice while setup runs;
- the community owner's wallet;
- 0.0001 test ETH on the account that pays for the posts, or the `publisherMinimumWei` of `services.json` if that is less. This is enough for about 260 posts at the price that was measured, about 0.00000038 test ETH each. A site that has only posted usually still has it. If it is short, setup says `awaiting_funding` with the address, the chain (6343) and the missing amount in `missingWei` and in words. Send at least that much from any account. Setup goes on by itself once it is there. It waits for an hour, and after that you run the same command again;
- with paid Live and the storage writer on the lost server, a new writer on the new one, [installed](../BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer) before setup. Give it the same two names, or replays from before stop playing;
- with private Live, a new writer on the new server with a new paying account. Name `services` in the choices file from the first run on, because setup reserves the new writer's rights before it puts the copy in place. Without it, or while the writer is not ready, setup stops before it asks anything. Setup compares it with the policy that the old site had signed. If the account or a right of the old writer is used again, it stops with `private_live_writer_reused`, before anything is placed. That server has then already reserved the refused writer and takes no other one (`live_writer_admission_changed`). Go on with a fresh server and a new writer, and send the copy there. Delete the opened copy on the first server, because every key of the community lies in it in the clear: `sudo rm -rf --` and the `directory` of `returning` in the choices file. Recordings from before do not play again: they could only be read through the old writer.

This cannot bring back a site whose publishing permission was renewed. The copy says so itself, under `notComplete`, and setup refuses it with `community_return_after_renewal_unsupported`. A community that uses Study, Karaoke or Dance comes back with them. The permission for them lasts ten years from the day it was given, and cannot be renewed after a return yet.

A copy that says `copy_report_missing` when it is opened is from an older version of the copy command and cannot be used here.

## 1. Point the hostname at the new server

Change the DNS record from the old address to the new one, and wait until the old address is gone from it. A Handshake name has its own `A` record in its zone. Change that one too, and leave its `TLSA` record as it is, unless the copy says that the key is missing. If the Handshake name is the community's own address, there is no other DNS record to change, but [its name server](#the-name-server-of-a-handshake-address) was lost with the server. The ENS record of an `.eth` name stays as it is. But its page for phones is a new one after every return, so the owner chooses “Publish update” in the Wizard once the community is live (step 5). If the server was rebuilt and kept its address, no record changes, but that page is published all the same.

### The name server of a Handshake address

This applies when the community's own address is a Handshake name and its [name server](../BARE-SERVER-GUIDE.md#more-ports-for-a-handshake-main-address-or-live) ran on the lost server. The copy holds neither the zone nor the key that signs it, and setup installs no name server. So keep a backup of the zone file, the name server's settings and the zone key in another place than the server, now and after every change. Whoever has that key can answer for the name: keep it as secret as the key that opens the copy.

1. If the new server has another address, the owner first changes the address of the name server in the name's own Handshake record (`GLUE4`), in the wallet that holds the name. Leave the `DS` record as it is. The change costs a small fee in HNS and counts only some hours later, about 2 to 8 after it is in a block. At the same address nothing changes here.
2. Open port 53 for TCP and UDP on the server and at the provider, and install the same name server with the settings from the backup. If the server has another address, change it in those settings too, where they say on which address the name server listens (`listen` in Knot DNS). With the old one it cannot answer here.
3. Put the zone key from the backup in place before the name server starts for the first time. Started without it, a name server can make a key of its own, and then every resolver that checks signatures refuses the name. The key must give exactly the `DS` that stands in the Handshake record. If the key is lost, the owner has to put the `DS` of a new one there.
4. Put both records of the community into the zone: the `A` record with the address of this server, and the `TLSA` record exactly as it was. Setup prints both again as `hnsRecords`. If the server has another address, also change the name server's own `A` record in the zone, for example that of `ns1`. With the old one, some resolvers go on to the lost server, and the name fails for some people only. Load the zone again.
5. Ask from another computer, over UDP and over TCP. Some home and office networks block port 53; then use another network. `NAME` is the community's address:

```sh
for WAY in +notcp +tcp; do
  dig "@SERVER_ADDRESS" NAME. A +dnssec +norecurse "$WAY"
  dig "@SERVER_ADDRESS" _443._tcp.NAME. TLSA +dnssec +norecurse "$WAY"
done
```

All four answers must show the record and an `RRSIG` beside it. No answer means that port 53 is closed or the name server does not run. Look at it again after a reboot. The registrar can approve the server only when these records are right. Nobody has brought back a name server this way on a real server yet.

## 2. Send the copy

On the machine that has the copy and the private key:

```sh
node harness/community-return.ts --copy FILE --private-key community-copy-key \
  --work NEW_FOLDER --server ADMIN@SERVER --site SITE
```

It opens the copy into `NEW_FOLDER`, sends it and removes that folder. Meanwhile the community's keys lie there in the open, so use a machine that may hold them. The private key itself is not sent.

A rebuilt server has a new SSH host key. Sending then stops with `return_incomplete`, until the old key in `known_hosts` is replaced. Compare the new key's fingerprint with the one in the provider's console first, because the copy holds every key of the community.

Read `notComplete` in the answer. It names what was already missing or damaged when the copy was made. That stays so. Do not use a copy whose reason says that a return stops, or that the site would not start: take an older one without such a reason. If only other things are named, such as media, and an older copy is whole, decide now which of the two you want.

## 3. Run setup

Add the `returning` part of that answer to the choices file, in the place of one from an earlier return. Setup refuses with `community_return_other_copy` if it does not name the copy that was sent. Then run [setup](host-setup.md) at a terminal as for a new server. It cannot be confirmed by a script.

On a site with Live and the storage writer on its own server, setup first looks whether that writer is ready. If it stops with `live_writer_not_ready`, wait and run it again. Nothing was asked or placed, unless an earlier run had no `services` in the choices file: then the copy is already in place. Then setup asks for the address of the old server. It is `serverIpv4` in the choices file of the first setup, as it was before you entered the new one, and the provider of the old server may still show it too. By typing it you confirm that the old server is destroyed, that no other server is bringing this community back and that the old tokens are revoked. Setup compares the address with the one in the copy. Before placing anything or asking anybody to sign, it compares both the copy's recorded release commit and its database tables with this server's release. If either differs it stops with `return_other_release` (and the Wizard refuses with `community_return_other_release`), even when both releases have the same tables, and names both releases: `copyRelease`, which is the one you need, and `thisRelease`. That server is already set up for the wrong release, so use an empty one. The opened copy, with every key of the community in the clear, is still on it. Delete it there with the command in `deleteCopy`, and do not give that server away before you have wiped its disk. A copy whose release note is missing or damaged is not refused when its tables match; setup warns and names both releases. Before anything is placed or the opened copy is removed, setup also checks that the site's own chain provider answers for network 6343; if it does not, setup stops with `return_chain_unreadable` and keeps the opened copy. Setup then puts everything in place, removes the opened copy and goes on to the Wizard. The site cannot start yet, also not after a restart of the server.

For a community whose main address is a Handshake name, setup compares this server with the lost one before it places anything. If you type the address that this server has now, it says that it cannot ask the old server whether it still runs, and asks you to confirm that the old server is erased or gone and will not come back. Later the Wizard cannot ask it either. It still compares the transactions of the accounts. In these cases nothing was placed and the opened copy was kept:

| Answer | What to do |
| --- | --- |
| `return_not_confirmed` | You did not confirm that the old server is erased or gone. Run setup again when it is. |
| `community_return_other_machine` | This is the machine that the community was lost from, or a snapshot of it. Have it rebuilt with an empty disk, or take another server, and send the copy again. The address may stay the same. |
| `community_return_site_invalid` | This server has an address of the old server beside its own `serverIpv4`. Remove that address from the server and run setup again. |
| `return_other_services` | The `services.json` that this run names is not the one of the lost site. `differs` names the sections. Name the lost site's own file, with its digest, and run setup again. If you named the file only after the copy was put in place, the copy stays in place and setup goes on from there. |
| `private_live_writer_required` | The lost site had private Live, and this run names no new writer. Name the lost site's `services.json` and the same Live in the choices file, and install the new writer first. If setup then says `choices_changed`, begin again on an empty server. |
| `private_live_return_refused` | The signed plan of the lost site has no private Live with a storage writer, but this run or a file of the first setup names one. Use the lost site's own `services.json` and choices, unchanged. If they are the ones, stop and ask the release builder. |

Setup takes the Handshake name and the `.eth` name from the copy, with the keys that their records hold. You enter neither. If the choices file names them, it must name the same ones. Setup prints both under `names_returned` before anybody approves or signs, and says what is left to do for each. If one of them would be missing, it stops:

| Answer | What to do |
| --- | --- |
| `return_other_name` | `hnsHostname` in the choices file is not the old Handshake name. Remove it. Nothing is in place yet. |
| `return_name_missing` | The new site would not have the name in `old`. Correct the choices file as `next` says. |
| `ens_key_not_named`, `ens_key_differs` | The `.eth` name was published, or got another key, after the copy was made. Add that key as `next` says. |

If `names_returned` carries the warning `ens_page_not_verified`, setup could not prove from the copy which `.eth` page is published, for example because a change of the page was never confirmed. The rest of the community comes back all the same. But this server does not renew that page and cannot publish another one, and at most seven days after its last renewal the name stops opening the community. Decide about that before you approve.

The warning `ens_first_page_not_confirmed` means that the storage key of the `.eth` name exists, but no page was ever confirmed before the server was lost. The owner cannot publish a page with that key on this server. Decide about that before you approve, too.

Use the newest copy. If a server that came back in the meantime had published its own `.eth` page, an older copy does not know that page, and the Wizard says that the name points to an unexpected page. The simple way out is a copy made after that last "Publish update", placed on an empty server. The other way has not been tried at Filebase itself: point the name's key there back at the page that this copy knows, which must still be pinned, then choose "Check again" and "Publish update" in the Wizard. The key stays the same, so the record of the `.eth` name does not change.

If you had to place the same older copy again, the name may already show the page that this server made. The first "Publish update" can then be refused, because the Wizard only finds that out by looking. Choose it once more.

If the copy does not have the key of the Handshake name, or that key does not fit its certificate, setup makes a new one and says so. The name then works only after you publish the new `TLSA` record.

## 4. The owner approves the new plan

The owner opens the Wizard, enters the speech key again and signs the plan. The Wizard then ends what the old server had begun, puts the new plan in the place of the old one and starts the site. The old plan is kept in `returned/plan.json`.

It refuses, and changes nothing, in these cases:

| Answer | What it means |
| --- | --- |
| `community_return_too_early` | Setup read the accounts less than five minutes ago. Wait and try again. |
| `community_return_old_site_answers` | Another server still answers under the community's hostname. Destroy it. |
| `community_return_keys_in_use` | An account of the site sent a transaction since it was last looked at. The old server is still running. Destroy it, wait five minutes and try again. The accounts are then compared with what they had at this refusal. |
| `community_return_address_unread` | The hostname could not be looked up. Try again. This check is not made for a community whose own address is a Handshake name. |

After a power cut the Wizard opens again. Continue there.

Nobody can post when the site starts, and Study, Karaoke and Dance are off. Keep the Wizard's page open until it says that the community is live. It first puts the owner's permission to publish in force again. If the community used Study, Karaoke or Dance, it then looks on the chain for what the owner approved for them and switches them on again. The owner signs nothing more for this.

If the community's own address is a Handshake name, new songs stay off after a return, although the permission to publish is in force again. This version has no way to switch them on there. The songs that are in the copy stay, and members can read and play them. Comments and votes do not depend on this. The owner [starts them in Settings](#5-the-owner-starts-what-is-on-hold).

Study, Karaoke and Dance come back only if the chain still names the contract, the owner and the settings that are in the copy. If one of them is different, the Wizard cannot make the new plan and answers `install_current_authority_changed`. The site then does not start at all. Practice that was switched on after the copy was made is such a case, so use the newest copy.

Members go on with the Study lessons that were half finished in the copy. Karaoke takes that were being sung are settled. For this, setup takes from the copy the release that the site was first installed with and the time window of its Karaoke tickets, as every upgrade does. The owner does not sign these values: the community's own issuer signed them, before the loss and again now. A site that was upgraded and then returned with an earlier version of setup has the wrong values for good. There a half-finished lesson says that it cannot be opened again and offers a new one.

### A community with a Handshake address

This applies when the community's own address is a Handshake name, not when a Handshake name only leads to an ordinary domain. The copy holds the last approval of the registrar, but it names the old server. The site stays closed to members until there is one for the new server. A rebuilt server that kept its address needs one too, because the approval also names the machine.

1. The name's `A` record must give the address of this server, and the site must run with the plan that the owner has just signed.
2. If the server has another address, the operator of the registrar first gives it to the Handshake verifier. In its [`site.json`](../../deploy/linux/README-hns-verifier.md#settings-for-one-site) it stands twice: in the `A` line of `hnsRecords`, and as the `host` of the name server under `authorities`. Then they run the settings program again and restart the verifier. Without this every approval is refused, and the Wizard only goes on waiting. At the same address nothing changes there.
3. The operator of the registrar enters the new server for this site: its address, its `hostFingerprint`, the digest of the certificate key that it serves, and as `previousSequence` the newest approval in the registrar's database. This must not be lower than `.body.sequence` in `wizard/primary-approval.json` of the site. It is rightly higher if the copy is older than the last approval: the Wizard then takes over the registrar's number. If the database is behind, its operator first puts the missing approvals back from the site's own files `wizard/primary-approval-N.json`. For a site with Study, Karaoke or Dance, the registrar's route must also hold the [`practice` pin](../../deploy/linux/README-hns-verifier.md). Without it the registrar refuses the new server. `site-plan` says so before anything is changed, with `site_practice_pin_missing`.
4. The Wizard shows the address of this server and asks for one more signature. The owner signs it with the same wallet. If the registrar is not ready yet, the Wizard keeps the request and asks again by itself.

The site opens when the approval has arrived. A lost registrar database is restored first. Without the community's earlier approval in it, the registrar refuses, and nothing on the site's side replaces that.

## 5. The owner starts what is on hold

Everybody has to sign in again, the owner too. Telegram and Filebase are connected again in the Wizard; after a return finishes, or whenever a Telegram secret file is missing, empty or wrong for the saved bot, the bot counts as not connected on the site, during upgrades and in Settings, so one press connects it and Disconnect ends cleanly. The Wizard checks the bucket name saved with the purchases, or looks for sample files on an older site. If the old bucket is gone, choose “Old storage is gone, use this one”. Unfinished songs that needed that bucket end. An uncertain upload is never bought again just because the server came back.

If the inventory is incomplete, the placement result in `returned/placed.json` contains `storageWarning`. The file count is unknown and automatic deletion is disabled.

The site keeps files from before the return in storage, including files bought later by the same jobs and copies of the same bytes in another bucket. A member can withdraw a video from the site. Anyone with its address may still read it from storage until the owner deletes it there. The site may still need to publish a hidden page to finish hiding the post.

The page of the `.eth` name lives for seven days after its last renewal, and the site cannot renew it without Filebase. So connect Filebase within that time, with a new token of the same account and bucket, because the key of the name is in that account. If that account is gone, the site cannot renew the page with a token of another one, and the page goes away when the seven days are over. The Web2 address and the Handshake name are not affected. If the page was last published with the release that runs now, the renewal then goes on by itself, at the latest an hour later. With a new bucket in the same account it does not, because the page is not in that bucket: after three failures the Wizard offers “Publish update”, and the owner chooses it. If the lost site was upgraded after it last published the page, the new site has a newer page. The owner then chooses “Publish update” once in the Wizard, and the renewal goes on from there. `names_returned` says which of the two it is.

A `.eth` page that opens the community on phones names the address of the server, so it always changes on a return. It keeps its key and its `.eth` addresses. Until the owner chooses “Publish update”, phones that open the `.eth` name try the old address and fail. If the server kept its address, that is still the right one, and the page is published all the same.

If the lost site had [a separate token file for the `.eth` name](listener-publication.md#optional-ens-mirror-host-setup), the key of the name is in the account of that token, not in the one under “Connect storage”. The copy leaves this file out, like every token. Put it on the new server again, in the same place, with a new token of the same account and bucket. Without it the renewal fails, and the page is gone seven days after the last one. The key itself is not lost: it stays in that Filebase account, and the page comes back once the file is there and the name is renewed or published again.

Live broadcasts, comments and votes, prize payouts and drawings stay on hold, because the old server may have done some of that after the copy was made. The owner signs in on the community's site with their wallet, opens Settings and starts each of them. A site that had no comments still has none, and Settings does not list them. Nobody else sees this or can do it. Whoever has root on the server could still go around it.

The site keeps two files about the return beside its plan: the permit for the return and the record of what is on hold. If the record is gone or does not match the permit, Settings says so. Everything in this list then stays on hold, also what the owner had started before, and the owner cannot start it. There is no tested way to repair the record yet. If both files are gone, the running site cannot tell that it came back and holds nothing.

Comments and votes come back as they were when the copy was made. Settings shows that time if the copy names it. A comment that was deleted after the copy shows again, and somebody who was blocked after it can write again. So before starting comments, open the songs and look: until then only the owner sees the comments, and can remove them and block people. The signed-in wallet is enough for that. Nobody can write or vote yet, the owner included, and no votes are shown. After the start, memberships from the copy count as before and nobody has to prove again that they are human. For this the services file must name the same verification app as before, and none if the lost site had no comments. Otherwise setup stops with `community_return_other_verification` before anything is signed. Correct the file and repeat setup.

Before starting payouts, compare the history of every wallet that was used to pay prizes with the date of the copy. A prize that was paid after the copy is not in the records, and the site cannot enter it afterwards.

Pay prizes only from the payout wallet, before and after a return. The site looks only at transfers from that wallet. It cannot see a prize that was paid from another one, and would offer to pay it again.

A prize that was paid from the payout wallet after the copy is not paid again. But the site finds a transfer that it cannot match, and then refuses every payout and every new drawing with "Check the unmatched payment first". For now there is no way out of this on the returned site. [What is planned](../deferred/prize-paid-after-copy.md) is work for after launch.

While broadcasts are on hold, nobody can reserve or pay for the storage of a Live, because it could not start.

Drawings cannot be started before Rewards is on again, because the site cannot say until then which of them are unfinished. Before starting them, read which drawings go on. The entries are shown when they are final, which is after a drawing closed. If its deadline passed in the meantime, it can no longer be completed and ends without a prize. A result that was drawn after the copy was made is not in the records either.

## 6. Start the daily copy again

The [daily copy](community-copy.md) does not find the new server by itself. A rebuilt or new server has another SSH host key, and the timer asks no questions, so every pull fails until somebody has checked that key. Until the first new copy is there, a second loss would take everything since the return. Do this on the day the community comes back, on the machine that pulls the copies and as the account that its timer uses.

1. Stop the timer, so that no copy begins meanwhile. Keep all copies of the lost server.
2. If the server has another address, enter it in the timer's command, and wherever a firewall or an SSH key names the old one.
3. In the provider's console of the new server, print the fingerprint of its host key:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

4. On the machine that pulls, fetch the key and compare its fingerprint with that one. `SERVER` is the address or name in the timer's command:

   ```sh
   ssh-keyscan -t ed25519 SERVER > new-host-key
   ssh-keygen -lf new-host-key
   ```

   Go on only if both are the same. Then put it in the place of the old one:

   ```sh
   ssh-keygen -R SERVER
   cat new-host-key >> ~/.ssh/known_hosts
   ```

5. Give the timer's SSH key its access on the new server again, with `sudo` that asks for no password. It was lost with the old one.
6. Use the operator tools of the release that runs now. The public key of the copies stays the same as long as the private one is still in its two places.
7. Pull one copy by hand, with the timer's own command. It must end with code 0. [Check that it opens](community-copy.md#check-that-a-copy-opens), and look in the site's Settings for its time.
8. Start the timer again, and look the next day that a second copy is there. Only then remove copies of the lost server, if you need the room.

If the site has the storage writer on its own server, [copy its keys](../BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer) again too, because the new writer has new ones. Then renew [what you keep outside the server](../BARE-SERVER-GUIDE.md#what-to-keep-outside-the-server): the address in `choices.json` and the settings of the name server have changed.

## Check files kept in storage

As the owner, run this read-only command privately on the installed host. Replace the argument with the [service state folder](host-setup.md) containing `installation-owner.json`. It shows the number of distinct addresses and each associated post, song job or purchase. Member withdrawals come first. A purchase ID alone means the original post could not be identified. Keep the output private.

```sh
sudo python3 - /path/to/state <<'PY'
import pathlib, sqlite3, sys
root = pathlib.Path(sys.argv[1]).resolve()
def read(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
try:
    journal = read(root / "wizard/community-pin-journal/pin-journal.sqlite")
    withdrawn = set()
    for path in (root / "data/db").rglob("*.sqlite"):
        app = read(path)
        if app.execute("SELECT 1 FROM sqlite_schema WHERE name='community_media'").fetchone():
            withdrawn.update(row[0] for row in app.execute(
                "SELECT json_extract(body,'$.videoPost.postId') FROM community_media WHERE state='withdrawn'"))
        app.close()
    journal.execute("BEGIN")
    count, = journal.execute("SELECT files FROM kept_storage_count").fetchone()
    print("Files kept in storage", count)
    if count == "unknown":
        print("Incomplete inventory. Automatic deletion disabled.")
    rows = [(bool(old or source in withdrawn), uri, role, source)
            for uri, role, source, old in journal.execute("SELECT uri,role,source,withdrawn FROM kept_storage")]
    for member, uri, role, source in sorted(rows, key=lambda r: (not r[0], r[1])):
        print("withdrawn" if member else "unknown" if role == "purchase" else "no", uri, role, source)
except (OSError, sqlite3.Error):
    sys.exit("Incomplete inventory. Count unknown. Do not delete files.")
PY
```

This list records withdrawals and ended jobs. It cannot tell you whether another post needs the same bytes, or whether storage still has them. Check every use before deleting a file by hand. When the count is unknown, keep the files.

## What is lost

Everything after the copy: new accounts, posts that are not on the chain, comments, votes, blocks, lessons, results and entries. Broadcasts that were running have ended, and what was not yet stored of their recordings is gone. Telegram messages that were waiting are not sent.

If the storage writer was on the lost server, a new one has a new key, and nobody can use what was paid to the lost one. A Live that was paid but had not begun can no longer start, with or without a copy made after the payment. The site cannot give that payment back. Its old links ask nobody to pay, and the owner sees in Settings who paid. A payment that was not yet final when the copy was made is missing from that list: the owner learns of it only from the payer, whose wallet shows the transaction, and can look that transaction up in a block explorer for Gnosis. A payment that is confirmed after the return, in a wallet window that was opened before the loss, is lost too, also if its order was in the copy. A new Live is a new reservation with its own payment.

With paid Live, stored recordings play again until their own replay time is over, if Swarm still has them and either the storage writer is on another server and still works, or the new writer gets the same two names. With private Live, recordings from before do not play again.

If the storage writer is on another server and still works, a Live that was paid before the copy was made can still start. One that was paid between the copy and the loss cannot: the new site does not know that payment, and it is gone. So with a writer on another server, make a copy right after a Live is paid.

A Live that was reserved after the copy was made is lost as well, because the new site does not know that order. If its payer still confirms the payment in a wallet window that was already open, that payment is lost with it.
