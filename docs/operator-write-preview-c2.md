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
