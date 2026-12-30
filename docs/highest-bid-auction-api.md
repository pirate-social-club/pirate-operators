# Highest-Bid `$USDm` Auction Server API (V5)

This document summarizes the unmounted server API for `SharedNameHighestBidAuctionV5`, pinned to `pirate-registry` PR #8 (`f47d89f9828afecab2b895b908815567682b3a60`, tree `e298602e5ee751afa36222d2285aabbd1814ec81`) via `fixtures/hns-v5-highest-bid-auction-artifact.json`.

## Modules

- `fixtures/hns-v5-highest-bid-auction-artifact.json`: Vendored ABI, `initCode`, `runtimeTemplate`, immutable byte offsets (`registry`, `paymentToken`, `minBidIncrement`), sizes, and build digests for `SharedNameHighestBidAuctionV5`.
- `packages/community-names/highest-bid-auction-store.ts`: Dedicated SQLite intent and permanent `(chain_id, tx_hash)` final-transaction claim store (`dedicated_auction_store_required` guard, atomic `BEGIN IMMEDIATE` versioned updates, bounded `pendingTxHashes`, no approval storage or claim release).
- `packages/community-names/highest-bid-auction-evidence.ts`: Contract verification (`runtimeCodeHash` with patched immutables, `registry()`, `paymentToken()`, `minBidIncrement()`, and `IERC20Metadata(paymentToken).decimals()`), unsigned calldata encoders, pinned `eth_call` simulation and error decoding, and canonical `safe` receipt, event, and net `$USDm` `Transfer` balance-delta verification.
- `services/pirate-highest-bid-auction-api.ts`: Unmounted HTTP handler `highestBidAuctionApi(request, options)`.

## Decimal-Agnostic `$USDm` Handling

All token amounts and increments are read on-chain (`decimals()` and `minBidIncrement()`), processed as `bigint`, serialized as canonical decimal integer strings in JSON, and stored as SQLite `TEXT`. Neither 6-decimal nor 18-decimal `$USDm` is hardcoded.

## Routes

All mutating (`POST`) routes enforce authentication (`member` or `operator`), exact `Origin`, `sec-fetch-site` (`same-origin` or `none`), fail-closed CSRF (`verifyCsrf` or `auth.csrfVerified === true`), pre-launch chain guard (`chainId === 4326` returns `403 prelaunch_chain_blocked`), linked non-zero wallet, and a 32 KiB body cap. Every JSON response sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

### `GET /api/pirate-names/highest-bid-auctions`

Members and operators can read lots across enrolled, non-retired TLDs. Pass
`tld` to narrow the list. The first page verifies the registry source and the
auction contract at the safe block. Each page reports that `checkedBlock`, the
token and its decimals, and exact amounts as decimal integer strings.

`limit` counts lot IDs examined, from 1 to 20, with a default of 20. The scan
starts at the highest ID and works down. Use the first occurrence of a label
within its namespace for the newest listing. Earlier lots remain in the history.
Pass `nextCursor` as `cursor` with the same filter until `nextCursor` is null,
even if a page returns no lots. The community proxy accepts only `tld`, `limit`
and `cursor` on this listing, each at most once.
Every page checks authentication and enrollment
again. A continuation reads the original canonical block even if the safe head
advances. Restart from the first page on `409 auction_pin_changed`, including
after a change in scope, a replaced block or expiry of the source freshness
window. A malformed cursor or invalid limit returns 400.

Each lot includes the current local `enrollmentEpoch` of its TLD for bid and
settlement requests. Changing that epoch invalidates a continuation.
Each lot keeps its extended `endTime`, `settleDeadline`, `minNextBid` and
`status`. Only a matching `LotCancelled`, `LotSettled` or `LotRefunded` supplies
`completedAt` in Unix seconds. Otherwise it is null. Only a matched settlement
supplies `settledPrice` and `settledTokenId`.

`pendingRefund` is the linked wallet's total across the auction, including lots
outside the filter. It is null without a wallet. For a specific lot, offer
collection only when `refund.status` is `credited`. The contract collects all
outstanding credits together. Each wallet-wide `RefundClaimed` clears earlier
credits in log order. The lot's `pendingAmount` and `collectedAmount` count
only its credits. `lastPaidAmount` is the latest direct `RefundPaid` amount
or null. When the winner uses `refundExpiredTo`, a matching `LotRefunded` and
`RefundClaimed` in the same transaction supply `expiredBidAmount` separately
from the older credits included in `collectedAmount`.
With no open credit the status is `collected` for a previously
collected credit, then `paid` for a direct payment, otherwise `none`.

The listing queries at most the last 10,000 blocks in three filtered log
requests. It accepts up to 128 logs per request and 64 distinct event blocks
per page. Missing or inconsistent evidence can leave completion unknown and
`refund.status` at `unknown` with no amounts. In particular, a missing wallet,
incomplete bid history or unreconciled wallet balance cannot prove a per-lot
refund. The reader checks displaced bids even on other lots in the wallet's
bounded history. A missing payment or credit can make the wallet's per-lot
attribution unknown while the pinned `pendingRefund` remains available.
A new page does not extend the block window.

### `POST /api/pirate-names/operator/tlds/:tld/highest-bid-auctions/create`

Operator preview for `createLot`. Requires operator role, linked wallet matching `registry.saleConfig(namespaceId).operator`, active TLD with matching `enrollmentEpoch`, canonical non-entrance label (forbidding `"club"` and any configured entrance label), valid years (`1..5`), `0 < startPrice <= MAX_SELL_PRICE`, `endTime > startTime`, `endTime > latest.timestamp`, `endTime <= maxUint64 - 86400 - 604800`, `safe`/`latest` head agreement (`waiting` `heads_unsettled` on drift), live V5 preconditions, `activeLotId == 0`, pinned `eth_call` simulation, and canonical checks before storing the intent.

### `POST /api/pirate-names/operator/tlds/:tld/highest-bid-auctions/:lotId/cancel`

Operator preview for `cancelLot(lotId, expectedLotHash)`. Requires operator role, live namespace operator wallet, `enrollmentEpoch`, non-zero `expectedLotHash`, `safe`/`latest` head agreement, active lot in the TLD, exact `lotHash`, and `bidCount === 0` (`409 bids_already_placed` once any bid exists).

### `POST /api/pirate-names/member/highest-bid-auctions/:lotId/bid`

Member or operator preview for bidding on an active lot. Requires `enrollmentEpoch`, `expectedLotHash`, `amount`, `maxRenewalPrice`, `maxRoyaltyBps`, `deadline` (`60..3600` seconds ahead of `latest.timestamp`), and optional `recipient` (defaults to signer wallet, rejects `0x0` and `auction`). Enforces `safe`/`latest` agreement, active TLD and entrance guard, `wallet !== lot.highestBidder` (`409 already_highest_bidder`), `amount >= minNextBid` (`409 bid_too_low`), `balance >= amount` (`409 insufficient_funds`), and all live V5 preconditions and tighter caps before preparing any allowance step (`resetAllowance` -> `approveAllowance` -> `bid`) and simulating at pinned `latest`.

### `POST /api/pirate-names/member/highest-bid-auctions/:lotId/settle`

Preview for settling an ended lot with bids during `(endTime, endTime + 604800]`. Supports permissionless `settle(lotId)` when `recipient` is omitted or equals `lot.highestRecipient`, and winner-only `settleTo(lotId, recipient)` when redirecting to another address (`403 forbidden` for non-winners). Enforces `enrollmentEpoch`, `expectedLotHash`, `safe`/`latest` agreement, live V5 preconditions, winner renewal/royalty caps, and pinned simulation.

### `POST /api/pirate-names/member/highest-bid-auctions/:lotId/refund-expired`

Preview for refunding an ended lot with bids strictly after `endTime + 604800` at both `safe` and `latest`. Makes zero V5 registry state preconditions. Refuses any caller-supplied `to` (`400 invalid_to`): refunds always return to the member's own wallet. Defaults to winner-only `refundExpiredTo(lotId, wallet)` when called by `lot.highestBidder` (returning `bidAmount`, `pendingRefund`, total sweep `amount`, and `sweepsAllPendingRefunds: true`, verified against pinned simulation return), and permissionless `refundExpired(lotId)` when called by a non-winner.

### `POST /api/pirate-names/member/highest-bid-auctions/claim-refund`

Preview for `claimRefund(wallet)`. Refuses any caller-supplied `to` (`400 invalid_to`). Completely independent of lots, operator, and V5 state. Reads `pendingRefunds(wallet)` at `safe` and `latest` (`waiting` `heads_unsettled` on drift, `409 no_refund_available` when zero), simulates and verifies exact sweep return at pinned `latest`, returns `amount` and `sweepsAllPendingRefunds: true`, and stores the intent.

### `POST /api/pirate-names/highest-bid-auctions/resume`

Canonical `safe` receipt verification and resume for all intent kinds. Checks stored `(subject, communityId, chainId, registry, auction)` scope before reading proofs or mutating state, verifies all pending and prior claimed hashes fresh at `safe` (enforcing `tx.from`, `tx.to`, `tx.input`, canonical block, 3-state pin check against `latest.block` rejecting `receipt.blockNumber <= intent.pin.number` with `receipt_at_or_before_pin` when canonical, ending orphaned-pin `claimRefund` intents with `failed` / `preview_replaced` without `paidNothing` while keeping orphaned-pin recovery for unique lot-bound intents, ordered logs, decoded events, V5 `NameRegistered` terms on settle, and exact net `$USDm` `Transfer` deltas), and runs `v.finish()` before any `store.advance(...)` write.

For `bid` intents, when no hash has settled yet, `resume` searches canonical `LotCreated` + `BidPlaced` logs at `safe` (`findMatchingBidTxAtSafe`) and runs any discovered transaction through full `verifyCanonicalHighestBidTx` + permanent claim to settle cleanly. `failed` with `paidNothing: true` is returned only when zero pending or claimed hashes are waiting, the canonical log scan succeeds with no matching `BidPlaced` and `highestBidder !== signerWallet`, and `safe` proves the bid can never execute (`Cancelled`, `Settled`, `Refunded`, mismatched `lotHash`, `safe.timestamp > payload.deadline`, `safe.timestamp > lot.endTime`, or `None` after `deadline`). `claimRefund` and `refundExpired` never use hashless `pendingRefunds === 0` or `Refunded` shortcuts and always require a verified canonical payout transaction. For `settle` intents, if `safe` proves another caller already settled the lot via permissionless `settle()` to `highestRecipient` (or `payload.recipient`), `resume` returns `settled` / `done` with `settledByOther: true`.
