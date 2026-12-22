# Swarm writer proxy

`bee-proxy.mjs` gives one Bee node two HTTPS names: a writer address for admitted sites and a playback gateway for viewers. It listens on loopback behind a TLS front end. `install-writer.py` sets up all three on one server. Neither is part of the site release or its shipment.

Start it with Node 24 and the path of one JSON settings file, at most 16 KiB. `public.json.example` shows every required setting. An invalid, unknown, repeated or missing setting stops the start with `bee_proxy_public_config_required`.

| Setting | Meaning |
| --- | --- |
| `writerHost` | Hostname that sites upload to. Lowercase DNS name, without scheme, port or trailing dot. |
| `gatewayHost` | Hostname that viewers play from. Same rules, and different from `writerHost`. |
| `batchBindingsFile` | Absolute path of the file recording which site owns each batch. |
| `deniedBatches` | Batches no site may upload with. May be empty. |
| `retainedBatches` | Optional. Batches the host already holds for another purpose. A new writer omits it. |
| `sites` | One to 8 admitted sites. |

The proxy refuses uploads that name a retained or denied batch. It also refuses all uploads if the bindings file names a retained batch, because that batch should never have been bound. A host that holds batches worth keeping must list them: the proxy has no built-in list and cannot notice that one is missing.

The bindings file must exist before the first upload. The proxy never creates it, because a missing file may be a lost one, and starting again from an empty file would let another site claim a paid batch. Only the installer creates it, once, on a first installation.

## Install a writer

Use a separate x86-64 Linux server with systemd and Python 3.11 or later. Ports 80 and 443 must be free, and both hostnames must already point to it. Port 1634 carries Bee's own traffic.

Put four files in one payload directory: `bee` (2.8.5), `caddy` (2.11.9), `node` (24.18.1) and `bee-proxy.mjs`. The installer pins the SHA-256 of each one and downloads nothing. Then write a choices file:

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

`run-installer-offline.sh <node binary> <caddy binary> <bee binary>` runs the installer's suite the same way. It stops the installer after every write, simulates a power loss at each of those points, and checks the result with the real programs. It does not cover systemd starting the units, real accounts, a public certificate or a synchronized node.
