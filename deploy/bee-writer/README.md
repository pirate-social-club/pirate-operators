# Swarm writer proxy

`bee-proxy.mjs` gives one Bee node two HTTPS names: a writer address for admitted sites and a playback gateway for viewers. It listens on loopback behind a TLS front end. It is not part of the site release or its shipment, and there is no installer for it yet.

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

The bindings file must exist before the first upload. The proxy never creates it, because a missing file may be a lost one, and starting again from an empty file would let another site claim a paid batch. Only a first installation may create it, once.

## Tests

`run-offline.sh <node binary>` runs the suite in a sandbox without network access. It needs `bwrap` and `flock`. The suite is not part of `npm test` or CI, because it needs that sandbox.
