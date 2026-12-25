# Private song data for the managed services

A community keeps its database, private files and publisher key on its own server. The managed publishing, moderation and recognition services, and the site's own pinner, need parts of it: an accepted song, its title and lyrics, its audio and its posting transaction. They ask the community over HTTPS, with signed requests and signed answers. This page describes that protocol.

The format is in `packages/recognition/canonical-protocol.ts`. The community answers in `services/community-canonical.ts`. The services ask through `packages/recognition/canonical-transport.ts`.

## Addresses and callers

| Address on the community's origin | Who may ask |
| --- | --- |
| `POST /api/internal/catalog` | The recognition signer and the moderation signer of the current configuration. Only the moderation signer may ask `ready` |
| `POST /api/internal/community-pin-source` | The site's own pinner, with the publisher key, for `read`, `audio` and `ready`. The address exists only where the installation has that pinner |

Both exist only on an installed site. They take no query, and any other method gets 404. A browser session or a signature of the owner gives no access.

## Request

The body is JSON of at most 64 KiB, with exactly `payload`, `body` and `signature`. The payload has these fields:

| Field | Value |
| --- | --- |
| `schema` | `pirate.canonical-community-request/1` |
| `communityId`, `communityOrigin` | The community that is asked |
| `configurationSha256` | The hash of its current configuration |
| `action`, `bodySha256` | The action, and the hash of `body` |
| `signer` | The address of the caller |
| `nonce` | 32 random bytes |
| `issuedAt`, `expiresAt` | Seconds, at most 60 apart |

Every hash is `hashJson` of `packages/community/common.ts`, the SHA-256 of the canonical JSON. The signature is EIP-712. Its domain has the name `Pirate Canonical Community Request` and the version `1`, without a chain or contract. Its type is `Commitment(bytes32 payloadSha256)`, over the hash of the payload.

| Action | `body` | Answer |
| --- | --- | --- |
| `read` | `jobId` | The accepted song: intent, configuration, title, lyrics, context and owner authorization |
| `source` | `source` | The same, found from an accepted intent or a verified publication |
| `posting` | `intent`, `posting` | The signed posting transaction |
| `publication` | `intent`, `posting` | The publication, with the intent, the posting and the owner authorization |
| `find_publication` | `postId`, `revision` | The same, or `null` |
| `audio` | `source` | The bytes of the audio |
| `authorize` | `source`, `operationId` | `authorized` with `validFrom` and `expiresAt` |
| `ready` | `intent` | The recognition service's signed receipt for the reservation, with the request that it answers |

Only the first revision of a song is supported. The client refuses any other with `canonical_publication_revision_unsupported` before it sends anything. No action withdraws a song.

## Answer

The answer is canonical JSON, or raw bytes for `audio`. The header `x-pirate-canonical-receipt` holds JSON with `payload` and `signature`. The payload has the `schema` `pirate.canonical-community-response/1`, the hash of the whole request as `requestSha256`, `configurationSha256`, the SHA-256 of the sent bytes as `bodySha256`, and the `expiresAt` of the request. The publisher key signs it in the same way, in the domain `Pirate Canonical Community Response`.

An answer is therefore good for one request, one configuration and at most 60 seconds. The community does not remember nonces: the same request sent again gets a new answer to the same question.

## What the community checks

- The signer, the hashes, the times and the configuration. A refusal is 403, with `canonical_caller_forbidden`, `canonical_request_invalid`, `canonical_request_scope_changed`, `canonical_request_body_changed` or `canonical_signature_invalid`.
- The song as it is now: the job, its sealed input, the owner authorization and its time window, the linked account and the stored files. An intent that a caller sends must equal the current one.
- For `audio`, the source before and after the file is read, and the length and hash of the bytes. A request never names a file.
- For `ready`, that the posting still holds its lease, before and after it asks the recognition service.
- For `authorize`, the owner's allowance for recognition. An operation ID uses it once, also when it is sent again.
- Before an answer leaves, that the configuration has not changed (403 `canonical_authority_changed`) and the request has not expired.

## What the caller must do

The caller reads the configuration itself and never takes it from an answer. It checks the receipt against that configuration and reads the configuration again before anything takes effect.

The publisher's signature proves only who answered. It does not prove that a song is published or recognized:

- For `publication` and `find_publication`, the caller checks the transaction, its receipt and event, the contract code and the public manifest with its own RPC and its own pins (`packages/recognition/canonical-chain.ts`).
- For `ready`, it checks the signature of the recognition service. The status request inside the answer must carry the nonce of this request.
- It checks the owner authorization, which the community's controller signed, by itself.

The client waits 10 seconds for an answer. If none comes, it asks once more, with a new signature and 30 seconds. `audio` and `ready` get one try of 30 seconds. Any answer stands, also a refusal. An answer may have 1 MiB, audio 25 MiB. Redirects are refused.
