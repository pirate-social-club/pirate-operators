# Operator write preview fixture

This handler is unmounted. A host supplies the operator session, Setup or
Manage permissions, the verified V5 source, community and local databases.
Supply a canonical entrance label from the trusted hostname for each TLD.
Only a known names-only TLD gets null. Use a dedicated SQLite file for
`sqliteWritePlans`. The host must separately keep the C1b policy checkpoint
current. The handler only reads the claims and policy databases.

## Example

The following synthetic request for
`POST /api/pirate-names/operator/tlds/fleet/write-preview` illustrates a
two-label block followed by a royalty update. Replace the four review
fields with the exact values from the reviewed C1b policy snapshot.

```json
{
  "review": {
    "operator": "0x1111111111111111111111111111111111111111",
    "enrollmentEpoch": 1,
    "safeBlockNumber": "42",
    "safeBlockHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "changes": {
    "premiums": [
      { "label": "port", "price": { "primary": "not_for_sale", "renewal": "100000" } },
      { "label": "🌊", "price": { "primary": "not_for_sale", "renewal": "100000" } }
    ],
    "royaltyBps": 250
  }
}
```

With a protected entrance, no existing overrides and revision 7, the
first ready response offers one unsigned `setPremiumPrices` call. The
batch reaches revision 8. Send the returned `planId` and optional
`transactionHash` as JSON to the sibling `write-resume` endpoint.
Only a verified receipt and matching state unlock `setRoyaltyBps` for
revision 9. A missing hash with an observed change requires reconciliation.
A waiting response never authorizes retrying a transaction.

Use decimal strings in payment token atomic units. A complete `tiers`
array contains pairs in wire order and its final tier repeats. Retain
all existing tiers, including distinct long renewals. Null `price`
restores inherited pricing. A separate `reservations` array contains
`label` and `claimant`, with null for release. The `sellers` array contains
`address` and `allowed`. Public sales use `salesEnabled`. A standalone
`gift` contains `label` and `recipient`, either a wallet or a live name.
Manage is required for paid premiums and gifts.

The original plan and its completed steps survive restart. Existing holders
keep locked terms. V5 has no revision or deadline argument for these calls.
A previously exported call can still execute after expiry. Obtain a fresh
ready response immediately before any future wallet handoff. Each step
is a separate transaction.

Run `node --test test/pirate-hns-operator-write-c2.test.ts` for the
repeatable local example. The fixture performs its own writes and decodes
the unsigned data independently. It requires no external provider.

## Open auctions

When auctions are enabled, the host must supply `OperatorWriteOptions.auctions`
on preview and resume for both surfaces. Set `falling` and `highestBid` to
the trusted V5 contract addresses for the supported types. Include contracts
with outstanding lots even if new starts are disabled. Omitting the option
selects the nonauction path. The request cannot select contracts.

Before offering each unsigned call, Settings checks the remaining steps
against the same safe and latest pins as the policy. It verifies the contract
bindings, reads every ID from 1 through each contract's `nextLotId` and
recomputes each lot hash with the requested ID, contract, chain and creation
terms. It verifies the active ID for each name against the complete set,
including closed lots and relistings across batches. Every row must agree
at both pins, even outside the edited namespace. Scheduled lots
are protected through the inclusive end. A highest bid also protects the
winner through the inclusive seven-day settlement deadline after the
extended end. The lower of the bid and lot limits applies from the bid.

A conflict returns HTTP 409 with an `auction` containing the label, kind,
lot ID and applicable limits. Paid names and that seller must stay enabled.
Royalty and renewal can decrease even from above a limit. Price and
reservation edits must preserve the lock and hold. Existing
`protected_hold` checks still apply after closure. This path cannot release
an auction hold.

These checks assume the RPC provides authentic pinned state. They detect
contradictory responses but cannot establish completeness if the provider
consistently misreports the counter or fabricates a coherent history.

A disagreement returns `waiting` with `auction_heads_unsettled`. Missing
or invalid evidence returns HTTP 503 with `auction_coverage_incomplete`.
The scan admits at most 128 historical lots per contract across all TLDs,
in batches of eight per pin with a five-second read budget. Exceeding a
bound returns HTTP 503 with `auction_read_limit`. A larger deployment
needs a complete verified index or a revised bound before using this path.
An auction refusal preserves earlier verified steps. Resume with a fresh
check after the conflict clears.

The checks cover the pinned heads only. Another operator can start a lot
or change policy, or a bidder can tighten the limits, between the check
and mining. V5 cannot revoke exported calls or enforce this ordering.
Recheck immediately before signing and reconcile every submitted part.

Run `node --test test/pirate-hns-operator-auction-guard.test.ts` with the
local fixture dependencies to exercise both contracts and the write routes.
