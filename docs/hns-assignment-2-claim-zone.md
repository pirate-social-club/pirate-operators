# Free `.pirate` names for members

A member of a community can claim one free name such as `quiet-harbor-4821.pirate`. The feature is optional and has its own programs. It is not the address of a community: for the Handshake name and the `.eth` name of a site, read [Community addresses](../README.md#community-addresses).

It has three parts: the claim service, the community site that passes requests on to it, and the publisher of the signed `.pirate` DNS zone. No setup or upgrade command switches it on. The host setup has no choice for it, and the upgrade tools only keep a selection that is already signed.

## The claim service

One claim service serves one community and one name ending. It listens on `127.0.0.1:8787` unless its configuration says otherwise:

```sh
node services/pirate-name-claim-server.ts --config <path.json>
```

`parseClaimServerConfig` in that file checks every field. Three secrets can come from the environment instead of the file: `PIRATE_CLAIM_GRANT_SIGNER_KEY`, `PIRATE_CLAIM_SUBMITTER_KEY` and `PIRATE_CLAIM_HSD_API_KEY`. The first key signs the permission for a name. The second sends the transaction and pays its gas. They must belong to different addresses. The service also needs a synchronized Handshake node (`hsd`).

| Request | Answer |
| --- | --- |
| `GET /healthz` | whether the service runs; needs no sign-in |
| `GET /api/pirate-names/mine` | the member's claim, or `claim: null` |
| `GET /api/pirate-names/suggest` | a free name; by default ten requests a minute for each member, then `429` with `Retry-After` |
| `GET /api/pirate-names/quote?label=<label>` | whether the name can be claimed, or the reason why not |
| `POST /api/pirate-names/claims` | makes the claim; the body has exactly `idempotencyKey` and `label` |
| `GET /api/pirate-names/claims/<requestId>` | the state of a claim: `pending`, `consumed` or `expired-unconsumed` |
| `POST /api/pirate-names/claims/<requestId>/reconcile` | the same; it signs and sends nothing |

A name has 8 to 63 lowercase letters, digits and hyphens. An account and its wallet get one free name between them, and a claimed name uses that up for good. The answer to a second claim is `409 already_claimed`.

After a failed or unclear claim, send the same `idempotencyKey` again. It continues the same claim with the stored signature and transaction. A new claim is accepted only after the old one has expired unused at a safe block.

Every claim reserves its highest possible gas cost from `gas.budgetLimitWei`, and a reservation is never given back. When the limit is reached, the answer is `409 budget_exhausted`. The limit of a `gas.budgetBucket` cannot be changed: a new limit needs a new bucket.

Claims, signatures and transactions are kept in one SQLite file, `sqlitePath`. Its schema, `schema/pirate-name-claims-v4.sql`, lets no claim be changed or deleted.

## The community site

The site answers the same paths, without `/healthz` and `/reconcile`, for signed-in members (`services/pirate-name-claim-proxy.ts`). It takes the account and the wallet from the session, never from the request, and signs a short-lived token for the claim service with the community's own Ed25519 key. If the claim service cannot be reached, the answer is `503 claim_service_unavailable`. Without a selection these paths answer `404`, and the site shows no name step.

The selection is `pirateNames` in the signed runtime policy. `deploy/linux/web2-pirate-names-release.ts` checks it. `claimServiceBaseUrl` must use HTTPS, and its origin must be in `graph.allowedOrigins` of the same policy. `issuer` is the site's host name. The key is made with the installation or with the upgrade that adds the feature, and `signingKeyFile` must be on storage that survives a restart.

The claim service must know the community's public key. This prints the entry for its `auth.issuers` list:

```sh
node deploy/linux/web2-pirate-names-release.ts export-issuer \
  --signing-key-file <signingKeyFile> --public-key-file <publicKeyFile> \
  --issuer <host name> --community-id <community id> --key-id <keyId>
```

A later upgrade must keep the whole selection. Only `tokenLifetimeSeconds` and `timeoutMs` may change.

## The zone publisher

The zone runner reads the claimed names at one safe block and writes them into the zone on a PowerDNS server, once or in a loop:

```sh
node services/pirate-zone-sync-runner.ts --config <path.json> --once
node services/pirate-zone-sync-runner.ts --config <path.json> --interval 60
```

`parseZoneSyncConfig` in that file checks the configuration. `PIRATE_PDNS_API_KEY` and `PIRATE_ZONE_HSD_API_KEY` replace the two keys of the file. These rules protect a zone that is in use:

- A run never changes the DNSSEC keys. If they differ afterwards, it stops with `key_rotation_invariant_violated`. Changing a key and retiring a zone are not supported.
- An existing zone without DNSSEC is refused. With `publishOptions.requireExistingZone`, a missing zone is refused too, instead of being created with new keys.
- A delegated subzone that the configuration does not list stays. Only a name in `zonePolicy.retireDelegations` is removed.
- By default only old records of names that this run has read are removed. `authoritative-full-zone` also removes all other unlisted records, and needs a complete read of the names from the chain.
- `authenticatedRoutingAllowed` is true only when the parent's `DS` record matches the live key, has been there for 36 blocks on the main network, and every delegated name server has answered with valid signatures. The newest block may be at most three hours old.

## Tests

`test/pirate-hns-*.test.ts` and `test/linux-web2-pirate-names-launcher.test.ts` run with the other root tests. `harness/hns-mixed-delegation-regtest.ts` runs the whole path locally with Docker. It needs a PowerDNS 5.1 image and an `hsd` image (`PIRATE_PDNS_IMAGE`, `PIRATE_HSD_REGTEST_IMAGE`); this repository does not build the second one.
