# HNS Assignment 2: V4 Claim Service, Signed `.pirate` Zone Publisher, and Mixed-Delegation Regtest

This document describes the standalone `pirate-operators` implementation for HNS Assignment 2 (`pirate-hns-assignment-2-claim-zone-20261208`), built against the reviewed `SharedNameRegistryV4` interface from `pirate-registry` commit `a5393f1c5ae89e0775cd4564e4d7f1340fb282c6`.

## Source provenance and clean-break boundary

All V4 contract artifacts and codec helpers live independently inside `pirate-operators` with no workspace or runtime dependency on `pirate-registry` or legacy application trees.

- `packages/community-names/v4-registry-artifact.json`: copied from `pirate-registry` `a5393f1c5ae89e0775cd4564e4d7f1340fb282c6` (`abiSha256` `a289d75e4dc349f2aa9f52c98fb41972640f0554e2c0653b65f4658fe321767b`, `initCodeSha256` `e59448d22e0a2cc6b23ce2b1ca85d94f2c19af354cdc8a46f89ac732491f896f`, `runtimeTemplateSha256` `d05d46e2937b42bba69090c5d8bb26da66ba42c5ee3bea978c0a4c0edf60a8ab`, `runtimeBytes` 41,835, `completeInitCodeBytes` 43,471).
- `packages/community-names/v4-codec.ts`, `v4-source.ts`, and `v4-claims.ts`: independently owned V4 identity formulas, DNS RRset codecs, safe-block EIP-1898 bytecode/immutable verifier, grant-only claim preparation (`claimFreeName(claim, grantSignature)`), resolution (`resolveSharedNameV4`), and canonical receipt reconciliation (`reconcileSharedClaimV4`).

## Claim service (`services/pirate-name-claim-service.ts`)

The claim service delivers eligible free `label.pirate` claims (canonical lowercase ASCII LDH labels of 8 to 63 characters, zero effective initial price, locked annual renewal rate) over HTTP:

- `GET /api/pirate-names/quote?label=<label>`: verifies the pinned V4 contract at the safe block, checks live external HNS namespace and scope proofs, and returns eligibility, generation, zero initial price, renewal rate, and remaining caps.
- `POST /api/pirate-names/claims`: validates the authenticated recipient and idempotency key, prepares the grant-only `FreeClaimV4` (no recipient wallet signature per V4 launch scope), persists the original claim, active slot (`pirate_v4_active_slots`), and gas budget reservation atomically in the append-only D1 schema (`schema/pirate-name-claims-v4.sql`) using transactional CAS guards (`pirate_v4_transaction_guards`). Concurrent identical-key callers reload and drive strictly from the winning persisted row. Explicit same-key `POST` retries resume an incomplete persisted original (after signer outage, service restart, or pre-broadcast failure) using the stored `PreparedSharedClaimV4`, stored grant, and stored signed transaction/nonce within their windows (`submitBy` and `deadline`). Every signed EIP-1559 transaction is cryptographically validated (type, chain, registry target, zero value, nonce, gas/fee cap, recovered sender, `claimFreeName` calldata, and `requestHash`) before persistence and before broadcast. A fresh explicit `POST` with a new idempotency key may supersede an active slot only after canonical safe-block reconciliation proves either `expired-unconsumed` or `consumed` with on-chain `Released` status and a higher generation, preserving all historical rows and recording an immutable `pirate_v4_slot_releases` entry.
- `GET /api/pirate-names/claims/:requestId` and `POST /api/pirate-names/claims/:requestId/reconcile`: remain observation-only, reconciling an original claim against on-chain `claimReceipt`, `FreeNameClaimed` logs, and canonical safe blocks without signing, broadcasting, or allocating a replacement request or nonce.

## Signed `.pirate` zone publisher and DS delegation lifecycle

The standalone publisher (`packages/community-names/pirate-zone-publisher.ts`) and DS lifecycle evaluator (`packages/community-names/hns-ds-lifecycle.ts`) were compared read-only against the legacy specifications `hns-verification-flow.md`, `hns-ds-delegation-lifecycle.md`, and `hns-authoritative-dns.md` while keeping the standalone `pirate-operators` implementation authoritative:

- Single safe-block complete zone projection and ownership-aware deletion: `projectV4ClaimsForZone` delegates to `resolveSharedNamesV4`, pinning one canonical safe block once (enumerating active labels from on-chain events when `enumerateFromChain` is enabled) and verifying canonical finality at the end. `publishSignedZone` refuses `authoritative-full-zone` deletion on partial projections, discovers and preserves unlisted subzone delegations (`NS`, `DS`, and in-bailiwick glue) unless explicitly listed in `policy.retireDelegations`, and in `managed-only` mode removes stale RRsets only for `coveredLabels`.
- Cryptographic DNSSEC evidence: `probeAuthoritativeZoneHealth` cryptographically verifies RFC 4034/4035 `RRSIG` signatures over `DNSKEY`, `SOA`, and supplied `requiredPayloads` RRsets using `node:crypto` (algorithms 13, 14, 15). `applyParentAndZoneObservation` requires that at least one parent DS-matched key cryptographically signed the live `DNSKEY` RRset (chain participation), checks TLD match, node sync (`verificationProgress`), monotonic chain height, and tip recency, and classifies operator-side authority key loss or mismatch under an active issued DS as `bogus` with a `check_authority_health` failure rather than owner parent drift.
- Freshness and scope boundaries: `evaluateDsDelegationState` requires finite positive `maxObservationAgeSeconds` and freshness of both parent chain observation and authoritative zone health before setting `secureDelegationVerified` / `authenticatedRoutingAllowed`. Key rollover transitions (`rolloverState`) and destructive zone retirement are explicitly unsupported in Assignment 2; `canRetireManagedZone` fails closed on wrong-name, unsynced, stale, non-`CLOSED`, unparsed-record, matching-glue-IP, or pre-cache-window observations.
- Key-preservation invariant and mixed-delegation safety: `publishSignedZone` creates `pirate.` once with `dnssec: true` (ECDSAP256SHA256 CSK, NSEC3, RFC 4034 SHA-256 and SHA-384 DS independently recomputed from `DNSKEY`), refuses to silently mint keys onto an existing unsigned zone, applies incremental `PATCH` + `rectify` updates on republish, asserts active key tags and DS digests remain identical before and after every update, protects separately delegated subzones (`partner.pirate.`), and automatically drops seller records on republish when an on-chain transfer advances `recordVersion`.

## Reproducible local commands

All local checks run with `TMPDIR=/media/t42/codedrive/Code/pirate-scratch/tmp` and serialize heavy runs through `bin/heavy-job`. Public deployment, live `.pirate` mutations, and funded mainnet actions remain out of scope.

```bash
# Offline CI-safe integration suite (ephemeral Anvil + Miniflare D1 + loopback PowerDNS API)
TMPDIR=/media/t42/codedrive/Code/pirate-scratch/tmp \
  node --test test/pirate-hns-claim-and-zone.test.ts

# Full mixed-delegation regtest proof (Anvil + Miniflare D1 + 2x PowerDNS 5.1 + hsd 8.0.0 regtest)
TMPDIR=/media/t42/codedrive/Code/pirate-scratch/tmp \
  node harness/hns-mixed-delegation-regtest.ts
```
