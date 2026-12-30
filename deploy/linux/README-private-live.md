# Private Live on a Handshake primary

A site whose main address is a Handshake name has no public writer address.
The browser uploads to the site itself and plays from it. Two small programs
beside the site connect it to the Swarm writer on the same server. Setup
installs both. A writer on another server cannot serve this connection, and a
public writer is always refused.

Setup needs a release that carries the registrar's approval key. Without one
it stops with `hns_primary_trust_unavailable` before it changes the server.

## What setup installs

| | Reader | Author |
| --- | --- | --- |
| Does | Fetches pieces of a Live for viewers | Uploads a Live to the writer |
| Account | The site's service account, user ID 1000 | `pirate-live-author`, user ID 986, without a login |
| Program | The installed release | `/opt/pirate-live-author/SITE`, owned by root, with only the files it loads |
| Settings | `private-playback/private-live.json` in the state folder | `/etc/pirate-live-author/SITE/private-author.json` |
| Right | `private-playback/token` in the state folder | `/var/lib/pirate-live-author/SITE/token` |
| Units | `pirate-live.socket`, `pirate-live@.service` | `pirate-live-author.socket`, `pirate-live-author@.service` |

The site's account cannot read the author's right or change its program. The
writer makes both rights, and setup sees neither. Never copy a right to another
place. An encrypted copy of the community leaves both out, and a return makes
new ones.

Each socket starts its program when the site connects. Both sockets start with
the server, before the site. A socket takes one connection, so never connect to
one as a test. Only setup does, once, before the site runs.

## Order and repeats

Setup makes and binds the two rights before the review. After the approval it
copies the author's program, writes both settings, installs the units and
starts the sockets. Then it asks the installed author, through its real socket,
whether it is isolated from the site, has its right and knows the writer. Setup
cannot try a bind, the reader or an upload, because these need the records that
the Wizard's Apply signs. It lists them under `notTried`, and the test Live
below is the proof. Setup can stop at any point, and the same command goes on.
Before every start of the Wizard it checks all of it again and refuses
anything that changed:

| Stop | Meaning |
| --- | --- |
| `author_account_taken` | Another account already has the author's name or its user ID 986 |
| `private_live_unsupported` | The server cannot start the two programs in a process namespace of their own. This stops before the review |
| `installed_release_changed` | A file of the installed release differs from the reviewed release |
| `private_live_installation_changed` | An installed program, setting or unit differs. `path` names it |
| `private_live_socket_not_ready` | A socket does not listen. `next` has the command |
| `private_live_author_refused` | The installed author does not start or refuses this server, so no Live could work. Look first at `systemctl status pirate-writer-proxy.service`, because the author needs that writer. If a repeat does not help, begin again on a new or emptied server, because paid Live is a fixed choice by then. The author itself writes only `private_live_author_refused` to the journal, without a reason. The check before it, `unshare` or Node's loader can print a path there too, but never a secret |
| `unit_name_in_use` | Another unit already has one of the four names |

If the author, the reader, the writer or Bee is away, the site stays open and
only Live answers that it is unavailable. It comes back without a restart.

## Before anyone sells a Live

At every start the site reads a fixed test piece through the reader. It proves
the socket, the right, the writer's proxy and unchanged bytes. It does not
prove that Bee returns stored data. The first real installation therefore runs
one test Live with a spending limit before anybody sells one.

## Upgrade of a prepared primary

1. Verify the release and retain the previous verified release, site
   generation and writer choices. Record the result of
   `sudo /usr/bin/python3 -I -B /opt/pirate-writer/install-writer.py --status`.
   Check the running site for outstanding purchases, quotes, capture and
   replay preparation. Wait for all of them to settle. The writer update
   can restart the proxy and interrupt a running Live. It does not drain or
   resume a broadcast. The site upgrade refuses unfinished work before
   stopping and checks again after the stop.
2. Keep the existing writer and all paid records. The original peer
   configuration, running release and incoming release must agree on
   all five writer file digests. The reviewed `bee-proxy.mjs` SHA-256 is
   `760a795faf722248c3aef28b1a79e8e8b1670c4cdc0eaf9461ecb8cc0aa56459`.
   A writer change needs a separate plan
   that works on both upgrade and return. Do not replace the writer to
   satisfy an incompatible shipment.
3. Run the [site upgrade checks](../../docs/self-hosting/upgrade.md) before
   requesting approval. Preparation and the last check before shutdown
   read the peer configuration against the setup receipt, verify the
   playback file and fetch the known piece through the running reader.
   Both checks also require the local writer files, running proxy,
   startup stamp and both lists of sites. A failed check leaves the
   application running. A separate writer on an ordinary site still
   receives only a reminder.

   The site's own connection starts the reader and the author, so a site
   that is down has neither. If it gives no answer for a minute, the
   checks cover the files, the units and both sockets, and the command
   says `private_live_not_running`. The upgrade is done only when both
   programs run with the new version. A site that answers is refused
   if one of them does not run, and `program` names it.
4. Use the normal approved upgrade. Before admitting members, check the
   same community, name, certificate, address and private writer on the
   selected generation. The launcher requires a fresh peer lifetime and
   the exact bytes of an existing piece through the private socket. A
   successful local identity probe alone is insufficient.
5. If the site upgrade fails, let the upgrade command finish its recorded
   return or recovery direction. Never force a rollback past the forward
   boundary. Keep the same writer through the return. An old proxy
   cannot read a dual-role entry. Never replace the binding ledger
   with an older copy.

## After a move

A site that comes back from a copy on another server gets a new writer beside it,
with a new paying account and two new rights. Setup reserves them before it places
anything, and refuses a copy whose own signed policy does not name a private writer
(`private_live_return_refused`), a missing writer (`private_live_writer_required`)
and one that uses the account or a right of the old one (`private_live_writer_reused`).
Live stays off until the owner presses "Start broadcasts". What was paid to the old
writer is lost with it, and copied recordings do not play again.
