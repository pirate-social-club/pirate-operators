# Highest-Bid Auction Preview

Local clickable preview for V5 highest-bid `$USDm` auctions (`SharedNameHighestBidAuctionV5`, pinned from `pirate-registry` PR #8 `f47d89f98`) backed by the real `#890` HTTP API on an ephemeral local Anvil V5 chain.

## Ports and isolation

- Binds strictly to `127.0.0.1:4183` and refuses ports `4177` through `4182`.
- Builds strictly to `apps/web/dist/highest-bid-preview` via `apps/web/vite.highest-bid-preview.config.ts`.
- Uses `#880` components from `apps/web/src/shell/names/name-store.tsx` unmodified (`NamesForSale`, `NameAuction`, `BidSheet`, `BuyingSheet`, `AuctionList`, `NewAuction`).
- Leaves all existing v1 files, `#883`, `#886`, `#888`, and `#890` untouched.

## Running locally

```sh
cd apps/web && ./node_modules/.bin/vite build --config vite.highest-bid-preview.config.ts
node harness/hns-member-names-highest-bid-preview-server.ts
```

Open `http://127.0.0.1:4183`.

## Preview controls and seeded flows

Top bar controls:
- Tabs: `Names for sale`, `Handles`, and `Auctions` (shown only when role is `Moderator`).
- Layout: `Desktop` (1280) and `Mobile` (390 iframe).
- Role: `Member`, `Second member`, `Moderator` (persisted across reload).
- Chain clock: `Near end` (jumps into the final 10 minutes of an active auction), `+12 hours`, and `+7 days` (past `endTime + 7 days`).

Seeded scenarios on startup:
1. Bidding: `cove.harbor` (active, `$20` start, 2 days left) runs real 2-step approve + `bid` via `#890`, with `BidSheet` capping bids at the member's balance (`most`) and disabling `Bid` with `Not enough $USDm` when balance is below `minNextBid` (`star.lights`).
2. Outbid by second member: switch to `Second member` and bid `+$5 USDm` or more; `Member` sees `You were outbid` with the exact refunded amount (`$20 is back in your wallet`) when paid immediately.
3. Last-10-minute extension: press `Near end` (shows `After a new bid: 10 minutes left`) and place a bid; `endTime` extends by 10 minutes (capped at `+24h`).
4. Get name: `reef.harbor` ended with `Member` as winner (`Get it by`, `After that: Money back`); pressing `Get name` settles via `#890`, verifies the name in `Handles` (`indexUpToDate === true`), and shows `It’s yours.`.
5. Seven days later with Get refund: `mist.lights` ended with `Member` as winner; pressing `+7 days` moves past `endTime + 7 days` (`Not sold`, `Get refund`) to call `#890` `POST .../refund-expired`, then displays `Refunded` with the actual completion day.
6. Refund to collect: `tide.harbor` was seeded with a failed payout on outbid, giving `Member` a `$20` `pendingRefunds` balance and rendering `Refund available` with `Collect` at the top of `Names for sale` and on `tide.harbor` only.
7. Moderator controls: `Auctions` lists all lots (opening the newest lot when relisted), supports `New auction` with pre-sign `Taken` / `Reserved` / `In another auction` checks, disables `Cancel auction` once any bid exists, and shows the actual cancel day on cancelled auctions.

## Reliability requirements

- Automatic checking on lost answers: pending steps persist to `localStorage` before signing (aborting on `QuotaExceededError`); explicit refusal clears immediately (`Not sent.`); lost answers automatically poll (`Checking…`) with all signing buttons disabled for up to 30 seconds before showing `Couldn’t check yet.` and `Check again`, which clears never-sent steps cleanly without permanent lock.
- Initial `waiting` without `intentId`: every mutating action automatically retries with bounded backoff instead of dropping silently.
- Synchronous first-press disable: `Start` (even before the 80 ms label-check debounce finishes), `Cancel auction`, `Bid`, `Get name`, `Get refund`, and `Collect` lock synchronously on the first click before any preparation, fetch, or signing.
- Verified `It’s yours.`: shown only after `indexUpToDate === true` confirms the settled name is in `Handles`; failed or stale refreshes stay on waiting.
