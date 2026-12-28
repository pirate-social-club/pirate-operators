# Swarm writer proxy

`bee-proxy.mjs` gives one Bee node two HTTPS names: a writer address for admitted sites and a playback gateway for viewers. It listens on loopback behind a TLS front end. `install-writer.py` sets up all three on a server of their own, or Bee and the proxy [beside the site](#beside-the-site-on-one-server). A release carries these programs as source, but the site never runs them.

Start it with Node 24 and the path of one JSON settings file, at most 16 KiB. `public.json.example` shows every required setting. An invalid, unknown, repeated or missing setting stops the start with `bee_proxy_public_config_required`.

| Setting | Meaning |
| --- | --- |
| `writerHost` | Hostname that sites upload to. Lowercase DNS name, without scheme, port or trailing dot. |
| `gatewayHost` | Hostname that viewers play from. Same rules, and different from `writerHost`. |
| `batchBindingsFile` | Absolute path of the file recording which site owns each batch. |
| `deniedBatches` | Batches no site may upload with. May be empty. |
| `retainedBatches` | Optional. Batches the host already holds for another purpose. A new writer omits it. |
| `sites` | One to 8 admitted sites. |
| `viewerMbit` | Optional. What all viewers together may take of the line, in Mbit/s. Without it nothing holds them. |

The proxy refuses uploads that name a retained or denied batch. It also refuses all uploads if the bindings file names a retained batch, because that batch should never have been bound. A host that holds batches worth keeping must list them: the proxy has no built-in list and cannot notice that one is missing.

The bindings file must exist before the first upload. The proxy never creates it, because a missing file may be a lost one, and starting again from an empty file would let another site claim a paid batch. Only the installer creates it, once, on a first installation.

## Install a writer on its own server

Use a separate x86-64 Linux server with systemd and Python 3.11 or later. Ports 80 and 443 must be free, and both hostnames must already point to it. Port 1634 carries Bee's own traffic.

Put five files in one payload directory: `bee` (2.8.5), `caddy` (2.11.9), `node` (24.18.1), `bee-proxy.mjs` and `viewer-pieces.mjs`. The installer pins the SHA-256 of each one and downloads nothing. Then write a choices file:

```json
{
  "writerHost": "swarm-writer.example.test",
  "gatewayHost": "swarm-gateway.example.test",
  "gnosisRpcUrl": "https://gnosis-rpc.example.test"
}
```

`sites`, `deniedBatches` and `retainedBatches` are optional and have the meaning given above. Run this as often as needed. It continues after any stop.

```
sudo /usr/bin/python3 -I -B install-writer.py choices.json <payload directory>
```

Without `sites`, it starts Bee and the TLS front end, prints the three public values that the site's `live` settings need, and exits with status 3. `paidOwner` is the node's Gnosis address. Once the site has its feed address and token hash, add `sites` and run the command again. The proxy starts only then.

The installer does not fund the node, wait for it to synchronize or check the public certificate. Back up `/var/lib/pirate-writer-bee/keys`, `/etc/pirate-writer/bee.password` and the binding file. Whoever loses the key loses the storage it owns. The installer never makes a second key.

The binding file is `/var/lib/pirate-writer-bindings/batch-bindings.json`. Its marker is `/var/lib/pirate-writer-setup/binding-file.json`, outside that directory, so that a lost file is not mistaken for a first installation.

| Marker | Binding file | Installer does |
| --- | --- | --- |
| None | None | Creates both |
| `creating` | None, or exactly empty | Finishes the first installation |
| `created` | Valid | Leaves it alone |
| `created` | Missing or invalid | Stops |
| None | Present | Stops, because the file's history is unknown |

Before the file is finished, any other entry in its directory also counts as unknown history.

## Beside the site on one server

Name the site in the choices as `site`, and leave out `sites`. [The guide](../../docs/BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer) has the steps. The payload then needs no `caddy`: the site's own Caddy is the only one on ports 80 and 443, and hands the two names to the proxy on `127.0.0.1:17633`. A writer cannot change between its own server and the site's (`writer_mode_fixed`).

Leave out `writerHost` and `gatewayHost` when the site's main address is a Handshake name. The installer then uses `writer.<site>` and `gateway.<site>`. Nobody registers, resolves or sees them: the site itself carries uploads and playback, and both names are only labels on `127.0.0.1`. Status shows `"names": "inside"`. An ordinary site publishes both names, so setup refuses it without them (`live_writer_names_missing`).

This is only for a new installation of the site. Its first signed policy names the writer, and an upgrade keeps those names but cannot add or change them.

The site always comes first:

| What | Limit |
| --- | --- |
| Memory | 3 GB for Bee and the proxy together, without swap. When the server runs short, the kernel ends the writer first |
| Processor | At most one and a half cores, and a small share when the site needs them |
| Disk | One file of 8 GB, `/var/lib/pirate-writer-disk/bee.img`, reserved at installation. Bee and its temporary files can write nowhere else |
| Network | 5 MB a second in each direction for Bee's own traffic with Swarm. Viewers of a Live together get three quarters of the line (`lineMbit`), without those 5 MB |
| Order | The writer starts after the site and never holds it up. If it is away, its two names answer 502 and only Live is away |

The installer refuses a server with less than 8 GB of memory, or without 26 GiB free before the site is installed: 8 for the writer, and what the site's setup then asks for. That number comes from setup's own file `web2-host-setup/room.py`, which the guide unpacks beside the installer. With the site that comes to 4 cores, 8 GB of memory and 40 GB of disk. These numbers are calculated from the limits. How much Bee really uses has not been measured.

The node needs no xDAI and no xBZZ of its own. The payer buys the storage for it.

`--status` says whether the site can sell a Live now: `ready`, or `starting`, `synchronizing`, `no_peers`, `disk_low`, `disk_missing`, `records_damaged`, `records_not_writable`, `proxy_not_running` or `proxy_outdated` with a sentence (the proxy checks begin once a site has been admitted). A timer looks every five minutes. With less than 1 GB left on the writer's disk, the site tells the host and the payer that there is no room for a Live, before anyone pays, and `systemctl --failed` shows `pirate-writer-watch`. Each time it also checks that the proxy is active, listens on port 17633 and was started from the files on disk, and writes, syncs and removes a small file beside the [binding file](#lost-or-damaged-binding-file), as the proxy would. The site offers no Live while any of those fails, while the binding file is missing or damaged, or while the timer has not reported for 20 minutes. Before making an offer and again at the final review before the wallet opens, the site also asks the proxy itself (`POST /pirate-writer/bindings-check`, authenticated) to prove under the binding queue that the binding file is valid, that the next entry fits within the 1 MiB limit, and that a durable rewrite of the unchanged file succeeds. After a restart of the server the timer report lasts about two minutes. The owner then sees under Notifications that the storage is not ready. A Live that is already paid or running is not stopped.

To update an installed writer to a new `bee-proxy.mjs`, first fetch and verify the new release ([Download a release](../../docs/self-hosting/upgrade.md#download-a-release), or verify a private release folder). Next, when no Live is running and no replay is still being prepared, in a separate empty folder (not the private release folder) unpack the writer with `sudo tar -xf /path/to/release-primary.tar --strip-components=4 release/source/deploy/bee-writer` (using the full path to the verified release's `release-primary.tar`, such as `/srv/pirate-downloads/COMMIT/release-primary.tar`) and run `sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .` beside the site (or pass the full path `/path/to/choices.json` where that server's choices file lies on a writer's own server). Update the writer before upgrading the site (follow [The first time](../../docs/self-hosting/upgrade.md#the-first-time) on a site's first upgrade, or `community-upgrade` afterwards); beside the site `community-upgrade` refuses until the writer is updated and running, and on a writer's own server upgrading the site first leaves already-paid Lives and replays working while new offers refuse with “Storage isn’t ready” until the writer is updated.

The site's container calls the writer by its public name but arrives from its Docker address. The site's Caddy gives only that one network, and only on the writer's name, the address that the proxy knows for the site. The token is still required. Caddy replaces any address that a caller claims in a header.

The installer installs no packages, so it does not wait for Ubuntu's own updates. It writes `/etc/needrestart/conf.d/51-pirate-writer.conf`, on a server of its own as well, so an update does not restart a service of the writer during a Live.

What happens to the writer:

| Event | Result |
| --- | --- |
| Restart of the server | It starts by itself after the site |
| Upgrade of the site | It keeps running. Its names are away while the site is stopped |
| Encrypted copy of the site | It is not in it. The site's account makes that copy and may not read Bee's key. The guide has one line that copies the key separately |
| The site comes back from its copy on a new server | It needs a new writer with the same two names. [What that means for paid Lives](../../docs/self-hosting/community-return.md#what-is-lost) |
| The site is removed and installed again | It stays, with its key and its storage. Setup gives it the new site's values |
| The server is lost | There is no command yet that brings a writer back. Keep the copy: it holds the key and the record of paid batches. Never start two nodes with one key, and do not go on uploading to a batch from before, because Bee's own count of it is lost |

## Viewers

The proxy reads each piece of a Live from Bee once, gives it to everybody who asks, and keeps it for a minute. All pieces together take at most 64 MiB of memory.

There are only as many places as can each get 1.2 Mbit/s, the rate of the picture, and never more than 512. A viewer without a place gets 503. The player then asks for the same piece again and keeps playing from what it already has. [The guide](../../docs/BARE-SERVER-GUIDE.md#how-many-people-can-watch) says how many people a line can take.

## Lost or damaged binding file

The installer stops with `binding_file_lost`, `binding_file_invalid`, `binding_file_not_empty`, `binding_file_history_unknown` or `binding_marker_invalid`. It has changed neither the file nor the marker. Playback continues, and the proxy refuses uploads while the file is missing or invalid. Do not put an empty file in its place or delete the marker: any batch left out can be claimed by the first site that uploads with it.

1. Stop `pirate-writer-proxy.service` and copy both directories elsewhere.
2. Restore the newest backup of the binding file. A backup lacks batches bound after it was made, so add those from each site's order records.
3. Set the file's mode to `0600` and its directory's to `0700`, both owned by `pirate-writer-proxy`.
4. For `binding_file_invalid`, also check that the file has one name, is not a link and names no retained batch.
5. Run the installer again with the same choices. It starts the proxy once the file is valid.

If the marker is missing or damaged but the file is known to be the latest one, write the marker as root with mode `0600` and exactly this text, without a newline: `{"schema":"pirate.bee-writer-binding-file/1","state":"created"}`.

## Tests

`run-offline.sh <node binary>` runs the suite in a sandbox without network access. It needs `bwrap` and `flock`. The suite is not part of `npm test` or CI, because it needs that sandbox.

`run-installer-offline.sh <node binary> <caddy binary> <bee binary>` runs the installer's suite the same way. It stops the installer after every write, simulates a power loss at each of those points, and checks the result with the real programs. `test/writer-installer.test.ts` runs the same suite in the ordinary checks, without the one case that needs the real Bee and Caddy. It does not cover systemd starting the units, real accounts, a mounted disk, a public certificate or a synchronized node.
