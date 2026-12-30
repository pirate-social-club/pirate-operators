# Falling-Price `$USDm` Auction Server API (V5)

This document summarizes the unmounted server API for `SharedNameFallingAuctionV5`, pinned to dual-reviewed `pirate-registry` PR #7 (`803f2664352db8900e241ddc4151973ce50ae266`, tree `b1565abf4924cfcb755c3c4da614320867e7d92f`) via `packages/community-names/v5-falling-auction-artifact.json`.

## Modules

- `packages/community-names/v5-falling-auction-artifact.json`: Vendored ABI, `initCode`, and build digests for `SharedNameFallingAuctionV5`.
- `packages/community-names/falling-auction-store.ts`: Dedicated SQLite intent and permanent `(chain_id, tx_hash)` final-transaction claim store (`dedicated_auction_store_required` guard, atomic `BEGIN IMMEDIATE` versioned updates, bounded `pendingTxHashes`, no approval storage or claim release).
- `packages/community-names/falling-auction-evidence.ts`: Contract binding verification (`registry()`, `paymentToken()`, non-empty bytecode), unsigned calldata encoders, pinned `eth_call` simulation and error decoding, and canonical `safe` receipt and log verification (enforcing `receipt.blockNumber >= intent.pin.number` and `labelHash` match on `LotSettled`).
- `services/pirate-falling-auction-api.ts`: Unmounted HTTP handler `fallingAuctionApi(request, options)`.

## Routes

### `GET /api/pirate-names/auctions`

Members and operators can list lots for enrolled, non-retired TLDs at a
checked `safe` block. The community proxy accepts the same query parameters.
Supply each at most once. Unknown keys and client-supplied wallets are rejected.

- `tld` limits results to one enrolled TLD.
- `limit` sets the number of lot IDs to examine, from 1 to 20 (default 20).
- `cursor` continues from the previous response's `nextCursor`. Keep the same
  filter and session. The page size may change.

Read pages in descending ID order. For a relisted label, use the first match
for that namespace and label. A page can be empty after filtering. Continue
until `nextCursor` is null. Each lot carries the current `enrollmentEpoch`.
Refresh from the first page on HTTP 409 `auction_pin_changed` and discard the
old pages. The cursor checks the position, caller, source, auction, filter and
enrollment. Each request authenticates again and checks enrollment before and
after reading. The original `checkedBlock` must remain canonical, safe and
within the source age limit even when the safe head advances.

Pinned contract reads determine `lotState` (`active`, `sold`, `cancelled` or
`not_sold`), `lotHash` and `currentPrice`. One log query covers only returned
IDs and at most the last 10,000 blocks. Creation metadata and completion
evidence require matching events, successful receipts and canonical blocks.
`completedAt` is the settlement or cancellation block timestamp in Unix
seconds as a decimal string. An elapsed schedule alone leaves it null.
Missing, conflicting or older evidence leaves the corresponding fields
(`createdBlockNumber`, `createdTxHash`, `completedAt`, `actualBuyer`) null.
Responses use `Cache-Control: no-store` and leave the claims database unchanged.

### `POST /api/pirate-names/operator/tlds/:tld/auctions/create`

Operator preview for `createLot`. Requires operator role, linked wallet matching live `registry.saleConfig(namespaceId).operator`, matching `Origin`, `sec-fetch-site` (`same-origin` or `none`), fail-closed CSRF, non-mainnet pre-launch chain (`chainId !== 4326`), active non-retired TLD with matching `enrollmentEpoch`, and forbids `"club"` and any configured entrance label. Requires `safe` and `latest` head agreement on live V5 setup (`salesEnabled`, `isSeller(auction)`, `reservedFor == auction`, `primaryPrice == NOT_FOR_SALE`, label availability, price/year/schedule bounds), simulates `createLot` at pinned `latest`, persists the intent, and returns one unsigned call.

### `POST /api/pirate-names/operator/tlds/:tld/auctions/:lotId/cancel`

Operator preview for `cancelLot(lotId, expectedLotHash)`. Requires operator role, live namespace operator wallet, `expectedLotHash` in the request body matching live on-chain `lotHash(lotId)` at both `safe` and `latest` (`409 lot_mismatch` on mismatch), and `safe`/`latest` agreement on operator and lot state. Remains callable even after namespace handover or rebind so an operator can always clear an outdated lot.

### `POST /api/pirate-names/member/auctions/:lotId/buy`

Member preview for buying an active lot. Requires `expectedLotHash` matching live `lotHash(lotId)` at both `safe` and `latest` (`409 lot_mismatch` on mismatch), plus explicit `maxPrice`, `maxRenewalPrice`, `maxRoyaltyBps`, and `deadline` (`60..3600` seconds from pinned `latest.block.timestamp`). Verifies full `safe` and `latest` agreement (excluding `currentPrice`), enforces active window, live sale availability, funds, caps, binding, and generation, returns `label` and `years` alongside the unsigned call, and hands out one unsigned call at a time: `approve(auction, 0)` when `0 < allowance < maxPrice`, `approve(auction, maxPrice)` when `allowance < maxPrice`, then `buy(lotId, expectedLotHash, signerWallet, maxPrice, maxRenewalPrice, maxRoyaltyBps, deadline)`. Buying never publishes a name (`published: false`).

### `POST /api/pirate-names/auctions/resume`

Canonical `safe` receipt verification and resume for both operator and member intents. Immediately checks stored `(subject, communityId, chainId, registry, auction)` scope before reading proofs or mutating state (`404 intent_not_found` on mismatch). Stores permanent `claimedFinalTxHash` only for a freshly verified canonical final `createLot`, `cancelLot`, or `buy` transaction (claiming in `falling_auction_tx_claims` only after `v.finish()` and never releasing it); unconfirmed approval hashes submitted before mining may temporarily occupy a slot in `pendingTxHashes` (up to 8) until pruned at `safe`, and approval transactions are never claimed. On every read when `claimedFinalTxHash` is set, the handler re-verifies the receipt and all prior claims for the intent fresh at the current `safe` head (verifying exact falling-price schedule at the canonical execution block timestamp, lot and buyer caps, and ordered two-leg `$USDm` transfers; returning `waiting` on lagging `safe` or placeholder hashes, rechecking live on-chain lot ownership before ever returning `failed` with `paidNothing: true`, and returning `settled` / `done` with fresh `executedTerms` and `actualBuyer` only when canonically confirmed). Retains waiting `pendingTxHashes` without overwriting unconfirmed hashes, rejects explicit canonical mismatches with `409 transaction_mismatch`, allows historical settlement even after `deadline` or `endTime`, and enforces active TLD, enrollment epoch, entrance-label, linked-wallet match, full `safe`/`latest` agreement (excluding `currentPrice`), and live sale/deadline/cap/binding/generation checks before handing out any new unsigned step.

For buying intents, `resume` aligns with the BuyingSheet outcome model (`waiting`, `done`, `late`, `failed`): `paidNothing: true` (`late` or `failed`) is ONLY returned when `safe` canonically proves the buy can never succeed — an occupied lot with mismatched `lotHash`, lot `Cancelled`, lot `Settled` by another buyer (`late`, returning `actualBuyer`), or `Active`/`None` with `safe.timestamp > lot.endTime` or `safe.timestamp > intent.payload.deadline` — with zero unverified pending transactions and `safe`/`latest` agreement. If a lot is absent (`None`) or a buy transaction reverts while `safe.timestamp <= intent.payload.deadline` (and `<= lot.endTime`), `resume` returns `waiting` (`lot_not_confirmed` / `deadline_not_elapsed`, without `paidNothing`). Receipt verification enforces `execTs <= payload.deadline`, net `$USDm` deltas (`buyerNet === -price`, `auctionNet === 0`, `registryNet === price`), and allows re-inclusion below `intent.pin.number` only when `intent.pin` is proven orphaned at `safe`.
