# How the registration service works

The registration service enters a new community in the directory contract on MegaETH testnet, with a registrar account that the community's operator does not need. [Create the registration service](enrollment-bootstrap.md) and [open, follow and close registration](enrollment-origin-cli.md) are the pages for operators. This page describes its HTTP interface and the rules it keeps. The server of the Wizard is its normal client.

The code calls it hosted enrollment. It is one Worker, `services/hosted-community-worker.ts`, with its own D1 database, `packages/community/schema/hosted-enrollment.sql`. It has no part in running a community.

## Requests

Every request is a `POST` with a JSON body of at most 128 KiB and without cookies or a query. Answers are JSON with `Cache-Control: no-store`. An error is `{"error":"<code>"}`.

| Path | Fields | What it does |
| --- | --- | --- |
| `/prepare` | `profile`, `config`, `uri`, `noticeSha256`, optionally `inviteToken` | Checks the directory, the configuration, its copy on IPFS and the digest of the notice. Returns `enrollmentId`, `expiresAt` and the message to sign, `typedData` |
| `/readiness` | `enrollmentId` | Says whether the registrar could sign now, `open` or `closed`. It needs no signature and changes nothing. Each address gets 240 answers a minute, then `rate_limited` |
| `/redeem` | `enrollmentId`, `controllerSignature`, `installationCommitment` | Checks the running site and sends the registration |
| `/status` | `enrollmentId`, `controllerSignature` | Compares the registration with the chain and returns its state. It never sends |
| `/initial-topup` | `enrollmentId`, `controllerSignature`, `recipientProofs` | Sends the first gas to the controller and the publisher. Only with an invite, and no program of this release makes one |

No request can choose an account, an amount, a nonce or the data of a transaction. The policy of the service fixes them. The reference explains [its fields](../BARE-SERVER-REFERENCE.md#values-for-the-enrollment-policy).

## The approval

`typedData` is an EIP-712 message for the domain `Pirate Hosted Enrollment`, version `1`, with the chain and the directory contract. `packages/community/hosted-enrollment.ts` builds it. It covers the controller, the publisher, the web address, the address and digest of the configuration, the service policy, the notice and the end time. Without an invite, `inviteId` and `allowanceId` are 32 zero bytes.

The same input always gives the same enrollment. After `expiresAt`, another `/prepare` with the same input gives a new end time, unless the registration has already settled.

The controller's signature is the only sign-in. An unknown ID and a wrong signature get the same answer, `enrollment_authentication_failed`. `enrollment_authentication_unavailable` means that the chain or the database could not be read, and says nothing about the signature.

Before a registration is sent, the service reads `/.well-known/pirate-community.json` from the site's own address. The site has 10 seconds to answer, without a redirect or a cached copy. The answer must hold exactly the approved configuration, signed by the publisher over a new random number. `installationCommitment` is the controller's signature over the installation plan, and must name the same server and release.

## Money

Before a transaction gets a nonce, the service reserves the most it can cost: its value, the gas limit times the highest fee, and the ceiling for extra fees. This amount stays used for good, also if the transaction costs less or fails. Nothing refills it. `globalCeiling` limits all registrations and top-ups together. `communityCeiling` and `recipientCeiling` count only with an invite.

A database belongs to the `pilotId` of its first policy. A policy with another one is refused with `hosted_budget_namespace_changed`, so new limits cannot start again from zero.

## Sending

The service saves each transaction with its nonce before it signs, and the signed bytes before it sends. After that it can only send exactly these bytes again: when `/redeem` is repeated, at most `maxBroadcastAttempts` times, and with `broadcastRetrySeconds` in between. It never gives a registration a second nonce. An unfinished transaction of the registrar holds up the next one, with `hosted_sender_unresolved_original` or `hosted_sender_nonce_unobserved`.

A registration starts from the newest block, which must not be older than `maxSafeBlockAgeSeconds`. It counts as settled only in a safe block. If the block is replaced before that, the same transaction can appear in another one.

No tool restores the database. An older copy would forget a nonce and money that is already spent. So before you put one back, close the service and compare every transaction with the chain.
