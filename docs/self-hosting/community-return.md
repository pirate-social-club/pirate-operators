# Bring a community back after its server is lost

This puts a [copy](community-copy.md) of a community on a fresh server. The community keeps its identity, accounts, songs, lessons, records and keys. It is not registered again. The owner signs one new installation plan.

It has been done twice from start to finish on a test server that was emptied first, the second time on 24 December 2026 in 16.5 minutes from the empty server to the open site.

## Before you begin

The old server must be destroyed. That means it was deleted at its provider together with its disk, or the disk of your own machine was wiped. Nothing here can prove that it is. The command and setup look for a site that still answers under the community's hostname, and for accounts of the site that still send transactions. A server that is only switched off or cut off shows neither. When it comes back, it can pay, post and stream beside the new one, with the same keys.

Bring one copy back on one server only. Setup looks for another server only before the first start, and can miss it. Two servers from the same copy would then both pay, post and stream with the same keys.

Revoke the old Telegram, Swarm, Filebase and speech tokens at their providers, and make new ones. At Filebase that means [rotating the key pair of the account](../BARE-SERVER-GUIDE.md#a-filebase-account-for-each-site). They are not in the copy, and setup cannot tell whether the old ones still work.

You need:

- a copy, and the private key that opens it;
- the same release as on the lost server. The sending command below prints its commit as `release`, or `null` if the copy does not name it. Bring the community back first and upgrade it afterwards;
- the choices file of the first setup, with the new server's address. If it had a `reportUrl`, give it again: setup does not take it from the copy, and without it the returned site shows no Report. It must be an `https` page on a domain name, without `?` or `#`, and it is fixed once the owner signs the new plan;
- the same `services.json` as on the lost server, unchanged. Setup does not compare it with the copy. With another file the community could come back with other rules or limits, and nothing would say so. Do not write speech units into it that an upgrade raised: setup takes those from the copy and shows them as `speechUnits` under `names_returned`. The speech limits in it must stay exactly as they were, because every Study lesson names them. With others, no lesson that was begun before can go on, and earlier Study results are not shown;
- the services of the site as they were, at the same addresses. The signing site is asked by setup, and the owner signs the new plan there. The publishing Worker, with its database, queue and secrets, puts the permission to publish in force again. The recognition Worker, with its database, bucket, queue and the queue's subscription, checks new songs. Never remove any of them while the community exists, also not after the server is lost;
- the registration Worker and its database. Keep them too. If the Worker is gone, setup says `registration_service_silent` and goes on, because the community is registered already;
- the recognition binding file and the provider's access key, for the same project as before. Setup asks for the key again;
- an empty server for the site, with room for the media twice while setup runs;
- the community owner's wallet;
- 0.0001 test ETH on the account that pays for the posts, or the `publisherMinimumWei` of `services.json` if that is less. This is enough for about 260 posts at the price that was measured, about 0.00000038 test ETH each. A site that has only posted usually still has it. If it is short, setup says `awaiting_funding` with the address, the chain (6343) and the missing amount in `missingWei` and in words. Send at least that much from any account. Setup goes on by itself once it is there. It waits for an hour, and after that you run the same command again;
- with paid Live and the storage writer on the lost server, a new writer on the new one, [installed](../BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer) before setup. Give it the same two names, or replays from before stop playing.

This cannot bring back a site whose publishing permission was renewed. The copy says so itself, under `notComplete`, and setup refuses it with `community_return_after_renewal_unsupported`. A community that uses Study, Karaoke or Dance comes back with them. The permission for them lasts ten years from the day it was given, and cannot be renewed after a return yet.

A copy that says `copy_report_missing` when it is opened is from an older version of the copy command and cannot be used here.

## 1. Point the hostname at the new server

Change the DNS record from the old address to the new one, and wait until the old address is gone from it. A Handshake name has its own `A` record in its zone. Change that one too, and leave its `TLSA` record as it is, unless the copy says that the key is missing. An `.eth` name needs no change.

## 2. Send the copy

On the machine that has the copy and the private key:

```sh
node harness/community-return.ts --copy FILE --private-key community-copy-key \
  --work NEW_FOLDER --server ADMIN@SERVER --site SITE
```

It opens the copy into `NEW_FOLDER`, sends it and removes that folder. Meanwhile the community's keys lie there in the open, so use a machine that may hold them. The private key itself is not sent.

Read `notComplete` in the answer. It names what was already missing or damaged when the copy was made. That stays so. Do not use a copy whose reason says that a return stops, or that the site would not start: take an older one without such a reason. If only other things are named, such as media, and an older copy is whole, decide now which of the two you want.

## 3. Run setup

Add the `returning` part of that answer to the choices file, in the place of one from an earlier return. Setup refuses with `community_return_other_copy` if it does not name the copy that was sent. Then run [setup](host-setup.md) at a terminal as for a new server. It cannot be confirmed by a script.

On a site with Live and the storage writer on its own server, setup first looks whether that writer is ready. If it stops with `live_writer_not_ready`, wait and run it again. Nothing was asked or placed, unless an earlier run had no `services` in the choices file: then the copy is already in place. Then setup asks for the address of the old server. It is `serverIpv4` in the choices file of the first setup, as it was before you entered the new one, and the provider of the old server may still show it too. By typing it you confirm that the old server is destroyed, that no other server is bringing this community back and that the old tokens are revoked. Setup compares the address with the one in the copy. It also compares the tables of the copy with those of its own release, before it puts anything in place or anybody signs. If they differ it stops with `return_other_release` and names both commits: `copyRelease`, which is the one you need, and `thisRelease`. That server is already set up for the wrong release, so use an empty one. The opened copy, with every key of the community in the clear, is still on it. Delete it there with the command in `deleteCopy`, and do not give that server away before you have wiped its disk. Setup then puts everything in place, removes the opened copy and goes on to the Wizard. The site cannot start yet, also not after a restart of the server.

Setup takes the Handshake name and the `.eth` name from the copy, with the keys that their records hold. You enter neither. If the choices file names them, it must name the same ones. Setup prints both under `names_returned` before anybody approves or signs, and says what is left to do for each. If one of them would be missing, it stops:

| Answer | What to do |
| --- | --- |
| `return_other_name` | `hnsHostname` in the choices file is not the old Handshake name. Remove it. Nothing is in place yet. |
| `return_name_missing` | The new site would not have the name in `old`. Correct the choices file as `next` says. |
| `ens_key_not_named`, `ens_key_differs` | The `.eth` name was published, or got another key, after the copy was made. Add that key as `next` says. |

If the copy does not have the key of the Handshake name, or that key does not fit its certificate, setup makes a new one and says so. The name then works only after you publish the new `TLSA` record.

## 4. The owner approves the new plan

The owner opens the Wizard, enters the speech key again and signs the plan. The Wizard then ends what the old server had begun, puts the new plan in the place of the old one and starts the site. The old plan is kept in `returned/plan.json`.

It refuses, and changes nothing, in these cases:

| Answer | What it means |
| --- | --- |
| `community_return_too_early` | Setup read the accounts less than five minutes ago. Wait and try again. |
| `community_return_old_site_answers` | Another server still answers under the community's hostname. Destroy it. |
| `community_return_keys_in_use` | An account of the site sent a transaction since it was last looked at. The old server is still running. Destroy it, wait five minutes and try again. The accounts are then compared with what they had at this refusal. |
| `community_return_address_unread` | The hostname could not be looked up. Try again. |

After a power cut the Wizard opens again. Continue there.

Nobody can post when the site starts, and Study, Karaoke and Dance are off. Keep the Wizard's page open until it says that the community is live. It first puts the owner's permission to publish in force again. If the community used Study, Karaoke or Dance, it then looks on the chain for what the owner approved for them and switches them on again. The owner signs nothing more for this.

Study, Karaoke and Dance come back only if the chain still names the contract, the owner and the settings that are in the copy. If one of them is different, the Wizard cannot make the new plan and answers `install_current_authority_changed`. The site then does not start at all. Practice that was switched on after the copy was made is such a case, so use the newest copy.

Members go on with the Study lessons that were half finished in the copy. Karaoke takes that were being sung are settled. For this, setup takes from the copy the release that the site was first installed with and the time window of its Karaoke tickets, as every upgrade does. The owner does not sign these values: the community's own issuer signed them, before the loss and again now. A site that was upgraded and then returned with an earlier version of setup has the wrong values for good. There a half-finished lesson says that it cannot be opened again and offers a new one.

## 5. The owner starts what is on hold

Everybody has to sign in again, the owner too. Telegram and Filebase are connected again in the Wizard. The first Filebase token has to be of the bucket that holds the community’s files. The Wizard looks for some of them and saves nothing if it finds none. If that bucket is gone as well, choose “Old storage is gone, use this one” there. Songs that were not posted yet then end, and their authors start them again. The community’s own configuration is stored in the new bucket. Files that were still to be removed cannot be removed there. The Wizard lists them once. With a new token of the same bucket, half-posted songs and videos finish only if the lost server had already stored their files in Filebase before the copy was made; uploads that had not reached Filebase are not sent again and must be started again. The site removes files that were already stored and waiting to be removed, except that if a video upload was still starting or refused when the copy was made and the lost server stored it afterwards, withdrawing it on the returned site reports it removed without checking Filebase, so check the bucket by hand for uploads from around the copy time. If a posted video was being withdrawn when the copy was made and its hidden record had not yet reached Filebase, the returned site hides it locally and removes its media from Filebase, but cannot send the hidden record or update the chain post yet, leaving an unfinished-removal notice.

The page of the `.eth` name lives for seven days after its last renewal, and the site cannot renew it without Filebase. So connect Filebase within that time, with a new token of the same account and bucket, because the key of the name is in that account. If that account is gone, the site cannot renew the page with a token of another one, and the page goes away when the seven days are over. The Web2 address and the Handshake name are not affected. If the page was last published with the release that runs now, the renewal then goes on by itself, at the latest an hour later. With a new bucket in the same account it does not, because the page is not in that bucket: after three failures the Wizard offers “Publish update”, and the owner chooses it. If the lost site was upgraded after it last published the page, the new site has a newer page. The owner then chooses “Publish update” once in the Wizard, and the renewal goes on from there. `names_returned` says which of the two it is.

If the lost site had [a separate token file for the `.eth` name](listener-publication.md#optional-ens-mirror-host-setup), the key of the name is in the account of that token, not in the one under “Connect storage”. The copy leaves this file out, like every token. Put it on the new server again, in the same place, with a new token of the same account and bucket. Without it the renewal fails, and the page is gone seven days after the last one. The key itself is not lost: it stays in that Filebase account, and the page comes back once the file is there and the name is renewed or published again.

Live broadcasts, prize payouts and drawings stay on hold, because the old server may have done some of that after the copy was made. The owner signs in on the community's site with their wallet, opens Settings and starts each of them. Nobody else sees this or can do it. Whoever has root on the server could still go around it.

Community coin reward payments have no release button on the site and are not tied to `web2-return-hold.json`. After a return, the coin service asks the chain before it counts, pays, or reports balances, taking over any payment the chain already knows so nothing is paid twice even if the old server kept paying after the copy; while the chain does not answer, it pays nothing and reports no chain balance. Coins of the days between the copy and the end of the day of the return that were not paid yet are lost; activities on the day of the return keep streaks alive with zero coins, and the coin starts again the day after. Only an active update, restore, or return-in-progress guard, or the operator's pause in Settings -> Coin, holds coin reward payments (and never stops members from moving coins already in their wallet, or USDm and ETH). If a community returns from an older copy where the coin is not yet marked live (with no coin files, a draft, or an initialized key), the Wizard checks the chain before creating any new key or second launch, compares any key in the copy against the on-chain rewards signer, and shows "Coin found, its key is missing" if a launch already exists without its matching key; restore from a newer copy made after launch. Returning from a complete copy carries over its backup copy marker only from the archive's verified creation time; without that timestamp (for example from an older sender) or if the marker cannot be written, backup age stays unknown and the ordinary missing-backup notice is not held back.

Before starting payouts, compare the history of every wallet that was used to pay prizes with the date of the copy. A prize that was paid after the copy is not in the records, and the site cannot enter it afterwards.

Pay prizes only from the payout wallet, before and after a return. The site looks only at transfers from that wallet. It cannot see a prize that was paid from another one, and would offer to pay it again.

A prize that was paid from the payout wallet after the copy is not paid again. But the site finds a transfer that it cannot match, and then refuses every payout and every new drawing with "Check the unmatched payment first". For now there is no way out of this on the returned site. [What is planned](../deferred/prize-paid-after-copy.md) is work for after launch.

While broadcasts are on hold, nobody can reserve or pay for the storage of a Live, because it could not start.

Drawings cannot be started before Rewards is on again, because the site cannot say until then which of them are unfinished. Before starting them, read which drawings go on. The entries are shown when they are final, which is after a drawing closed. If its deadline passed in the meantime, it can no longer be completed and ends without a prize. A result that was drawn after the copy was made is not in the records either.

## What is lost

Everything after the copy: new accounts, posts that are not on the chain, lessons, results and entries. Broadcasts that were running have ended, and what was not yet stored of their recordings is gone. Telegram messages that were waiting are not sent. Community coins of the days between the copy and the end of the day of the return that were not paid yet are lost; the coin starts again the day after.

If the storage writer was on the lost server, a new one has a new key, and nobody can use what was paid to the lost one. A Live that was paid but had not begun can no longer start, with or without a copy made after the payment. The site cannot give that payment back. Its old links ask nobody to pay, and the owner sees in Settings who paid. A payment that was not yet final when the copy was made is missing from that list: the owner learns of it only from the payer, whose wallet shows the transaction, and can look that transaction up in a block explorer for Gnosis. A payment that is confirmed after the return, in a wallet window that was opened before the loss, is lost too, also if its order was in the copy. A new Live is a new reservation with its own payment. Replays that were already stored keep playing for as long as Swarm has them.

If the storage writer is on another server and still works, a Live that was paid before the copy was made can still start. One that was paid between the copy and the loss cannot: the new site does not know that payment, and it is gone. So with a writer on another server, make a copy right after a Live is paid.

A Live that was reserved after the copy was made is lost as well, because the new site does not know that order. If its payer still confirms the payment in a wallet window that was already open, that payment is lost with it.
