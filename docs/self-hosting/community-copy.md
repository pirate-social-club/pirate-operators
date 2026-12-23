# Keep a copy away from the server

If the server is lost, its accounts, private lessons and media, reward and Live records and keys are lost with it. This command makes an encrypted copy of them on the operator's machine while the site runs.

The copy opens only with the private key that `key` makes, which lies wherever you put it and never on the server, and without that key every copy is worthless.

A command that starts a new server from a copy does not exist yet. Until it does, a copy keeps what could not be made again.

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

A finished copy is one file, `SITE-2026-12-24T05-40-12Z.copy`, with the time at which it began, in UTC. It gets that name only after all of it arrived, its checksum was right and the server reported success. Anything else is removed, and the command ends with code 1. A file that ends in `.partial` is never a copy. Let the timer tell you when the command fails, because a failed copy leaves only the older ones.

The command never removes an old copy. Do that yourself, and watch the room on this machine: each copy contains all media.

## What it needs and does on the server

The databases are copied to the server's disk first, one file each, then sent and removed. The command checks before it writes anything that this leaves 2 GiB free, and otherwise refuses with `copy_space_insufficient`. Media is sent from where it lies and needs no room, whatever its size. An upgrade or setup cannot run at the same time as a copy.

The databases are copied within moments of each other, but not at one instant. Media that the site deletes during the copy can be missing while its record is still there.

## What is left out

The result lists every path under `leftOut`, with the reason. Always left out are the bot, Filebase, speech and Swarm writer tokens, which a person enters again on a new server, and the older databases that upgrades keep. The setup archive leaves out the downloaded release and the owner's setup link. The release itself is not in the copy. Keep its address and digest.

## Check that a copy opens

Do this once with the first copy, and again now and then, on a machine that may hold the community's keys in the open:

```sh
node harness/community-copy.ts open --copy FILE --private-key community-copy-key --to NEW_FOLDER
```

It decrypts everything, checks each database and refuses a copy that was changed or cut. Delete `NEW_FOLDER` afterwards.
