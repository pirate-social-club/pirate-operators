# Falling-Price `$USDm` Auction Server API (V5)

This document summarizes the unmounted server API for `SharedNameFallingAuctionV5`, pinned to dual-reviewed `pirate-registry` PR #7 (`803f2664352db8900e241ddc4151973ce50ae266`, tree `b1565abf4924cfcb755c3c4da614320867e7d92f`) via `packages/community-names/v5-falling-auction-artifact.json`.

## Modules

- `packages/community-names/v5-falling-auction-artifact.json`: Vendored ABI, `initCode`, and build digests for `SharedNameFallingAuctionV5`.
- `packages/community-names/falling-auction-store.ts`: Dedicated SQLite intent and `(chain_id, tx_hash)` settlement claim store (`dedicated_auction_store_required` guard, atomic `BEGIN IMMEDIATE` versioned updates, bounded `pendingTxHashes`).
- `packages/community-names/falling-auction-evidence.ts`: Contract binding verification (`registry()`, `paymentToken()`, non-empty bytecode), unsigned calldata encoders, pinned `eth_call` simulation and error decoding, 3-state `safe` pin verification (`canonical | unverified | orphaned`), and canonical `safe` receipt and log verification.
- `services/pirate-falling-auction-api.ts`: Unmounted HTTP handler `fallingAuctionApi(request, options)`.

## Routes

### `GET /api/pirate-names/auctions`

Authenticated read-only listing of active and recent falling-price lots across enrolled non-retired TLDs (optional `?tld=<tld>` filter). Reconciles `LotCreated` and `LotSettled` logs with live `getLot`, `lotHash`, and `currentPrice` at pinned `safe`, exposing canonical `lotState` (`active`, `sold` with `actualBuyer`, `not_sold`, `cancelled`). Never mutates the claims database and responds with `Cache-Control: no-store`.

### `POST /api/pirate-names/operator/tlds/:tld/auctions/create`

Operator preview for `createLot`. Requires operator role, linked wallet matching live `registry.saleConfig(namespaceId).operator`, matching `Origin`, `sec-fetch-site` (`same-origin` or `none`), fail-closed CSRF, non-mainnet pre-launch chain (`chainId !== 4326`), active non-retired TLD with matching `enrollmentEpoch`, and forbids `"club"` and any configured entrance label. Requires `safe` and `latest` head agreement on live V5 setup (`salesEnabled`, `isSeller(auction)`, `reservedFor == auction`, `primaryPrice == NOT_FOR_SALE`, label availability, price/year/schedule bounds), simulates `createLot` at pinned `latest`, persists the intent, and returns one unsigned call.

### `POST /api/pirate-names/operator/tlds/:tld/auctions/:lotId/cancel`

Operator preview for `cancelLot(lotId, expectedLotHash)`. Requires operator role and live namespace operator wallet, `safe` and `latest` agreement on operator and lot state, and passes the exact live `lotHash(lotId)` into `cancelLot`. Remains callable even after namespace handover or rebind so an operator can always clear an outdated lot.

### `POST /api/pirate-names/member/auctions/:lotId/buy`

Member preview for buying an active lot. Requires explicit `maxPrice`, `maxRenewalPrice`, `maxRoyaltyBps`, and `deadline` (`60..3600` seconds from pinned `latest.block.timestamp`). Verifies `safe` and `latest` agreement on lot state, allowance, and balance (returning `200 { status: "waiting", reason: "heads_unsettled" }` on disagreement), enforces active window, funds, caps, binding, and generation, and hands out one unsigned call at a time: `approve(auction, 0)` when `0 < allowance < maxPrice`, `approve(auction, maxPrice)` when `allowance < maxPrice`, then `buy(lotId, expectedLotHash, signerWallet, maxPrice, maxRenewalPrice, maxRoyaltyBps, deadline)`. Buying never publishes a name (`published: false`).

### `POST /api/pirate-names/auctions/resume`

Canonical `safe` receipt verification and resume for both operator and member intents. Immediately checks stored `(subject, communityId, chainId, registry, auction)` scope before reading proofs or mutating state (`404 intent_not_found` on mismatch). Uses 3-state pin checks (`canonical | unverified | orphaned`) so lagging `safe` heads or transient RPC failures never drop confirmed proofs or release `(chain_id, tx_hash)` claims. Retains waiting `pendingTxHashes` without overwriting unconfirmed hashes, drops only canonically mismatched hashes, verifies `LotCreated`, `LotCancelled`, `LotSettled`, `Approval`, and `$USDm` `Transfer` flows, allows historical settlement even after `deadline` or `endTime`, and returns `executedTerms` and `actualBuyer` on both initial settlement and subsequent reads.

For buying intents, `resume` aligns with the BuyingSheet outcome model (`waiting`, `done`, `late`, `failed`): `late` (someone else canonically bought the lot at `safe`, returning `actualBuyer` and `paidNothing: true`) and `failed` (buyer tx canonically reverted at `safe`, or lot canonically cancelled, ended unsold, or mismatched at `safe`, returning `paidNothing: true`) are NEVER returned while any submitted buy transaction remains unverified or while `safe` and `latest` disagree; `resume` keeps returning `waiting` (`receipt_unconfirmed` / `heads_unsettled`) until the outcome is canonically certain at `safe`.
