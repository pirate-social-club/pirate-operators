# HNS Assignment 2: V4 Claim Service, Signed `.pirate` Zone Publisher, and Mixed-Delegation Regtest

This document describes the standalone `pirate-operators` implementation for HNS Assignment 2 (`pirate-hns-assignment-2-claim-zone-20261208`), built against the reviewed `SharedNameRegistryV4` interface from `pirate-registry` commit `a5393f1c5ae89e0775cd4564e4d7f1340fb282c6`.

## Source provenance and clean-break boundary

All V4 contract artifacts and codec helpers live independently inside `pirate-operators` with no workspace or runtime dependency on `pirate-registry` or legacy application trees.

- `packages/community-names/v4-registry-artifact.json`: copied from `pirate-registry` `a5393f1c5ae89e0775cd4564e4d7f1340fb282c6` (`abiSha256` `a289d75e4dc349f2aa9f52c98fb41972640f0554e2c0653b65f4658fe321767b`, `initCodeSha256` `e59448d22e0a2cc6b23ce2b1ca85d94f2c19af354cdc8a46f89ac732491f896f`, `runtimeTemplateSha256` `d05d46e2937b42bba69090c5d8bb26da66ba42c5ee3bea978c0a4c0edf60a8ab`, `runtimeBytes` 41,835, `completeInitCodeBytes` 43,471).
- `packages/community-names/v4-codec.ts`, `v4-source.ts`, and `v4-claims.ts`: independently owned V4 identity formulas, DNS RRset codecs, safe-block EIP-1898 bytecode/immutable verifier, grant-only claim preparation (`claimFreeName(claim, grantSignature)`), resolution (`resolveSharedNameV4`), and canonical receipt reconciliation (`reconcileSharedClaimV4`).

## Claim service (`services/pirate-name-claim-service.ts`)

The claim service delivers eligible free `label.pirate` claims (canonical lowercase ASCII LDH labels of 8 to 63 characters, zero effective initial price, locked annual renewal rate) over HTTP:

- `GET /api/pirate-names/quote?label=<label>`: verifies the pinned V4 contract at the safe block, checks live external HNS namespace and scope proofs, and returns eligibility, generation, zero initial price, renewal rate, and remaining caps.
- `POST /api/pirate-names/claims`: validates the authenticated recipient and idempotency key, prepares the grant-only `FreeClaimV4` (no recipient wallet signature per V4 launch scope), persists the original claim and gas budget reservation in the append-only D1 schema (`schema/pirate-name-claims-v4.sql`), signs the EIP-712 grant with the separate `grantSigner`, builds and persists the signed EIP-1559 transaction from the separate `submitter` strictly before broadcast, broadcasts `claimFreeName`, and reconciles canonical consumption via `reconcileSharedClaimV4`.
- `GET /api/pirate-names/claims/:requestId` and `POST /api/pirate-names/claims/:requestId/reconcile`: reconcile an original claim against on-chain `claimReceipt`, `FreeNameClaimed` logs, and canonical safe blocks without ever allocating a replacement request or nonce.

## Signed `.pirate` zone publisher and DS delegation lifecycle

The standalone publisher (`packages/community-names/pirate-zone-publisher.ts`) and DS lifecycle evaluator (`packages/community-names/hns-ds-lifecycle.ts`) were compared read-only against the legacy specifications `hns-verification-flow.md`, `hns-ds-delegation-lifecycle.md`, and `hns-authoritative-dns.md` while keeping the standalone `pirate-operators` implementation authoritative:

- Orthogonal state dimensions: `delegationSecurity` (`unknown`, `unsecured`, `pending`, `secure`, `bogus`, `drifted`) and `rolloverState` (`none`, `required`, `new_key_prepublished`, `new_ds_pending`, `overlap`, `old_ds_removal_pending`) are stored separately.
- Dynamic read-time freshness: `observationFresh` is evaluated on every read, and `secureDelegationVerified` / `authenticatedRoutingAllowed` is one derived conjunction (`parentDsMatchesLiveDnskey && authoritativeDnssecValid && observationFresh`). Provider outages record `lastFailure` without erasing prior security findings or fabricating `dsUpdateRequired`.
- Key-preservation invariant: `publishSignedZone` creates `pirate.` once with `dnssec: true` (ECDSAP256SHA256 CSK, NSEC3, RFC 4034 SHA-256 and SHA-384 DS independently recomputed from `DNSKEY`), refuses to silently mint keys onto an existing unsigned zone, applies incremental `PATCH` + `rectify` updates on republish, and asserts active key tags and DS digests remain identical before and after every update.
- Mixed-delegation safety: separately delegated subzones (such as `partner.pirate.` carrying `NS`, glue, and `DS` records to an independent authoritative nameserver) and reserved hosts are strictly protected; any colliding registry record or CNAME exclusivity violation is rejected fail-closed without touching the delegation.
- Transfer record reset: active claimed names are projected via `resolveSharedNameV4` at a verified safe block, so transferred names whose on-chain `recordVersion` advanced automatically drop seller records on republish.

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
