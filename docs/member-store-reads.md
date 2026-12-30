# Member Store reads

`memberStoreReadApi` is an unmounted GET handler. Supply the member payment authenticator, the same verified source and claims scope, a read-only policy index path and a trusted `entrancePolicy(tld)`. The policy must return the target enrollment epoch and either a protected label or an explicit null label. Missing policy, malformed labels and stale enrollment fail closed. Only the local chain and the application testnet are accepted.

Both responses carry `tld`, `enrollmentEpoch`, `safeBlockNumber`, `safeBlockHash` and `safeBlockTimestamp`. Amounts are atomic $USDm decimal strings. Block numbers and Unix seconds are decimal strings too. Render amounts with the returned `paymentTokenDecimals`. Reads use one canonical safe block and recheck it and local enrollment before returning. Treat a source failure as unavailable and discard any stale terms.

## Browse one TLD

`GET /api/pirate-names/member/store/listings?tld=fleet&limit=10`

Pass the previous `nextCursor` as `cursor` until it is null, even when `items` is empty. The limit counts candidate labels in ASCII order and ranges from 1 to 20. Each item contains `label`, `shownName` and `firstYearPrice`. Live overrides and paid quotes exclude reservations, the entrance, zero and blocked prices, sold names and names in grace. A released name can reappear without an index event.

A `ready` page uses an index caught up to the checked block. Only a finished ready scan establishes an empty market. An `incomplete` scan can show confirmed offers while the index is missing, catching up or behind, or when pages span different safe blocks. Refresh from the beginning for a complete snapshot. An `invalidated` index needs rebuilding. A `disabled` TLD contributes no offers. Read other enrolled TLDs separately.

The opaque cursor keeps the last scanned label private. It is scoped to the member, source, community, enrollment and entrance. Each process retains at most 1,024 positions, valid for five minutes. Restart on HTTP 409 `cursor_invalidated`, including after eviction, process restart, a changed policy epoch or a lost snapshot. Routing to a different process can also require a restart.

## Look up a name

`GET /api/pirate-names/member/store/terms` requires `tld`, `label` and a linked `signerWallet`. Optional `years` ranges from 1 to 5 and defaults to 1. Accept short names and emoji. This read also checks length-based prices and works without an index. The later router should keep query parameters out of access logs.

Only `for_sale` supplies `firstYearPrice`, `annualRenewalPrice`, `totalCost`, `balance`, `years`, `proposedExpiry`, `authorityValidUntil` and `deadline`. An underfunded wallet still gets the terms. A hold permits these terms only for its linked payer. Other outcomes are `reserved`, `taken`, `not_for_sale` and `disabled`. None establishes free eligibility.

Expiry is estimated from the checked block and the registry year. The display deadline is ten minutes from that block, capped at authority expiry. No intent, payment approval or registration is created. A later purchase must recheck enrollment, wallet, prices and availability through payment preflight and obtain its own deadline.

Run `node --test test/pirate-hns-member-store-read.test.ts` with the disposable local registry to reproduce the behavior. Server mounting, index wakeups, purchase integration and UI are separate work.
