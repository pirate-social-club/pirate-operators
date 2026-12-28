# Keep a copy away from the server

If the server is lost, its accounts, private lessons and media, reward and Live records and keys are lost with it. This command makes an encrypted copy of them on the operator's machine while the site runs.

The copy opens only with the private key that `key` makes, which lies wherever you put it and never on the server, and without that key every copy is worthless.

To start a new server from a copy, see [Bring a community back](community-return.md).

## Once: make the key

```sh
node harness/community-copy.ts key --name "$HOME/community-copy-key"
```

It writes `community-copy-key` and `community-copy-key.pub`. Move the first file off this machine, to two places that the community owner controls, such as two USB sticks. It contains no password of its own, so whoever has it and a copy has the community's keys. The `.pub` file stays here.

## Every day: pull a copy

```sh
node harness/community-copy.ts pull --server ADMIN@SERVER --site SITE \
  --public-key "$HOME/community-copy-key.pub" --to "$HOME/community-copies"
```

It asks no questions, so a daily timer can run it. For that, the SSH key of the timer and `sudo` on the server must work without a password. Such an SSH key gives full control of the server, so protect the machine as you protect the server. The server's host key must already be known. The server needs a release that contains this command, or it answers `version_cannot_copy`.

A finished copy is one file, `SITE-2026-12-24T05-40-12Z.copy`, with the time at which it began, in UTC. It gets that name only after all of it arrived, its checksum was right and its length and checksum were the ones that the server reported. A failed verification removes the partial file and ends with code 1. A file that ends in `.partial` is never a copy. One can stay when you stop the command, and a run for the same site on a later day removes it. Other files in the folder are never touched. Let the timer tell you when the command ends with anything but 0, so you know when to check the result.

| Exit code | What it means |
| --- | --- |
| 0 | The copy is there and nothing is missing from it. |
| 3 | The copy is there, but not everything is right. The error is `copy_not_complete`, and `notComplete` names each thing and the reason. If something was missing on the server, the copy can still be used without it. If it names `publishing permission`, the site was renewed and setup refuses the copy. If a reason says that a return stops, or that the site would not start or could not post, use an older copy that is whole, or repair the server and pull again. |
| 1 | The command failed. If the error is `copy_receipt_unconfirmed`, the saved file stays at the path in `copy`. Check Settings and pull again. |

With code 3, repair the server and pull again. Keep the older copies until a pull ends with 0. A renewed site has nothing to repair, and every pull of it ends with 3.

The command never removes an old copy. Do that yourself, and only when a newer copy ended with code 0: a copy is also made when media is missing on the server, for example because its disk was not mounted. Watch the room on this machine: each copy contains all media.

## When Settings shows the backup

The site offers a receipt only for a copy with nothing reported missing. After checking the stream and syncing the file and its final name to disk, the pulling tool makes a second SSH connection to confirm the checksum. The site accepts only the checksum of its latest complete offer for that site. It records the time the copy began. A newer offer supersedes an unanswered one.

Without a matching confirmation, Settings keeps the previous time and the usual reminder. If the connection breaks after the site accepts confirmation, the tool may report `copy_receipt_unconfirmed` even though Settings already shows the new time. Keep the saved file in either case.

The copy format and the first SSH command are unchanged. An older tool can still save a copy from an updated site, but cannot update its reminder. An updated tool makes only the first connection to an older site that offers no receipt. Older sites may still count a stream before it is saved. Update both ends to rely on the displayed time.

## What it needs and does on the server

The databases are copied to the server's disk first, one file each, then sent and removed. They are readable there meanwhile, in a private folder. If the server loses power or the copy is killed, that folder stays until the site starts again or the next copy begins. The command checks before it writes anything that this leaves 2 GiB free, and otherwise refuses with `copy_space_insufficient`. Uploads of members stop while there is still room for this and for an upgrade, also if the databases then grow to twice their size. Media is sent from where it lies and needs no room, whatever its size. An upgrade or setup cannot run at the same time as a copy, and while an upgrade or a restore is unfinished the command refuses with `upgrade_unfinished` or `copy_upgrade_unfinished`. Finish it first, then pull again.

Media goes first, while the site runs. Then all databases are copied as they are at one moment, with the media that was added since, so a record and its media belong together. The date in the name is when the command began, so with much media the databases are newer than it.

Each database gets a full check on the server before it is sent. If one is damaged, the command refuses with `copy_database_damaged` and names it. The older copies stay, so keep them until the database is repaired.

If the file of a media object is gone from the server, or has another length or other content than the site's index says, the copy is still made. The index keeps a checksum of every file, also of song covers and profile pictures. The result names the object under `notComplete` with the reason. The site can also lose the index, for example because the disk of the media is not mounted. It then makes a new one and soon writes into it. So the command also compares the index with the community's database. It names each song, song cover, karaoke track, profile picture, video and Live recording that the site still keeps and the index does not have, and the setup of each Live that was paid and has not begun. A Live is named once, however many of its files are missing. If there is no index at all, it names `state/data/objects` too. If many songs are named at once, check that the disk is mounted, and keep the older copies. An empty list means that every object in the index has its file, with the content that was stored, that no such song, cover, picture, video, recording or setup is missing from the index, and that a Handshake name has its key and the certificate that fits it. A community with a Handshake name has a key and a certificate for it. If one of them is gone from the server, or the key does not fit the certificate, the copy is still made and names it there too. Such a copy brings the community back without its Handshake address: that needs a new key, a new record at the name and a new policy. An older copy may still have the key. The Wizard’s record of the registration is read as a return reads it. If it is damaged, or names no finished registration, the copy is still made and names it, but a return stops with it: use an older copy, or repair the server and pull again. The same holds for the host file, the identities, the issuer’s public record, the site’s certificate and its key, the Wizard’s other records, the saved states of the `.eth` name and of the Telegram bot, and the credential and files of the publishing approval. Each is read as setup, or the first start after a return, reads it. The signed file of the `.eth` name, `admission.json` or `web2-ens-mirror-admission.json`, is named too if it is missing or damaged: without it a return cannot bring the name back with its key. If the disk is full or fails during these checks, the reason is that the file could not be checked. Then pull again. The answer shows at most 200 rows of each list, with the files that the site needs before the media. If a list is longer, `all` says how many rows it has. The copy itself holds this list and the one of what was left out, complete, in its last file `copy-result.json`, and `open` shows both. `open` also ends with code 3 and `copy_not_complete` for such a copy, and the folder stays.

A copy that could not bring the community back is not made. Without exactly one database of the community, the command refuses with `copy_community_database_not_one` and names those it found. Without a key that setup made, it refuses with `copy_key_missing` and names the key. If such a key has the wrong length, or an account's key does not give the address in the identities, or the issuer's key does not fit its public record, it refuses with `copy_key_damaged` and names it. If the identities or the issuer's public record cannot be read, it refuses with `copy_record_damaged`. Without the identities, the host file, the issuer's public record or the private certificate of setup, or the Wizard's record of the registration, it refuses with `copy_record_missing` and names the file. Keep the older copies then.

Once the publishing permission is approved, the site needs the credential of the publishing service, `managed-inputs.json` and the two files of the approval, `managed-inputs.json.attended-request` and `managed-inputs.json.attended-proof`. If one is gone from the server, nobody can post there. The copy is still made, names the file under `notComplete` and ends with code 3. An older copy may still have it. Before the approval, and on a site that was installed by hand, nothing is named.

A site whose publishing permission was renewed cannot be brought back yet. Each copy of such a site is still made, names `publishing permission` under `notComplete` and ends with code 3. It holds the community's data and keys, but setup refuses it. Whether a copy from before the renewal still comes back has not been tried.

Three limits are accepted:

- A copy has no signature of its sender. Whoever can write to the folder with the copies, and has the `.pub` file, can put a false copy in its place.
- An older copy can be put in the place of a newer one. `open` shows the site and the date that are inside the copy, so compare them with the name.
- A `.partial` file can stay when the command is killed.

## What is left out

A copy takes only files that it knows by name: the databases, media, keys and records of an installation. [The list](../../deploy/linux/community-copy-files.ts) is part of the release. Everything else is left out, and the result names it under `leftOut` with the reason. A folder that is left out whole is one line.

The reason `not a folder of the site` names `lost+found`, which every disk of its own has, or a folder of another account that the site cannot open. Neither stops a copy or an upload. If a folder that the site made cannot be read, the copy is refused and uploads wait.

Read the entries with the reason `unknown`. Nobody told the command what these files are. If one matters to you, keep it yourself, and tell the release builder. Files named `web2-ens-source-` and a long number are not needed: they only note where an earlier `.eth` page lay on this server, and a return does without them.

The bot, Filebase, speech and Swarm writer tokens are left out, also at a path of your own that the signed policy names. A person enters new ones on a new server. A Swarm writer on the same server is not in the copy, because the site’s account cannot read its key. [Copy it separately](../BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer). The databases that upgrades keep, the downloaded release and the owner's setup link are left out as well. Nobody stays signed in: the copy has no sessions. The release itself is not in the copy, so keep its address and digest.

A provider's key inside the address of a chain endpoint is in the signed records and cannot be taken out. Use an address without one.

If the signed policy names a key file outside the installation's folders, the command refuses with `copy_key_outside_folders` and shows the path.

## Check that a copy opens

Do this once with the first copy, and again now and then, on a machine that may hold the community's keys in the open:

```sh
node harness/community-copy.ts open --copy FILE --private-key community-copy-key --to NEW_FOLDER
```

It shows the site and the date of the copy, what is missing from it and what was left out, decrypts everything, checks each database and the checksum, and refuses a copy that was changed or cut. In that case it removes `NEW_FOLDER`. If only a database in the copy is damaged, it ends with `copy_database_damaged`, names the database under `damaged` and keeps the folder with everything in it. It keeps the folder also if the copy does not say what is missing, and ends with `copy_report_missing`. Delete the folder yourself afterwards.
