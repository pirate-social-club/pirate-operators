# Small C3: Direct `$USDm` Buy, 5-Argument `renew`, and Expiry Reminders

This module implements the unmounted member payment API for direct `$USDm` name registration (`register`), 5-argument renewal (`renew`), and read-only expiry reminders against `SharedNameRegistryV5`.

## On-Chain Single-Execution Design

`SharedNameRegistryV5.renew` takes `uint64 expectedExpiry` as argument 3:

```solidity
function renew(
  uint256 tokenId,
  uint8 years_,
  uint64 expectedExpiry,
  uint256 maxCost,
  uint256 deadline
) external;
```

When `t.expiry != expectedExpiry`, the contract reverts with `ExpiryMismatch(uint64 current, uint64 expected)`. For `register`, the contract reverts with `Unavailable()` once the label is taken.

Because single execution is enforced on-chain, the server does not maintain cross-quote holds, inferred holds, `observedExpiry` fields, renewal watermarks, or cross-quote sibling scans.

## Core Rules

1. One durable SQLite record per accepted intent in a dedicated store (`member-payment-store.ts`), with atomic versioned progress updates and a unique `(chain_id, tx_hash)` settlement claim table preventing one confirmed transaction from settling two quotes.
2. Never silently advance `expectedExpiry` on resume or retry. If on-chain expiry moves without a matching confirmed receipt for the quote, resume returns `409 terms_changed` with the updated current expiry so the member reviews the new date and starts a fresh renewal.
3. Exact preflight and hand-off: authenticated private session, Origin and CSRF verification on `POST`, linked signer wallet check, TLD enrollment and `club.<tld>` entrance guard, `safe` and `latest` agreement before issuing a fresh quote or handing out a new unsigned step, separate `reservedFor` check for Buy, balance check, exact `reset` (`0`) then `approve` (`totalCost`) only when `totalCost > 0 && allowance < totalCost`, and `eth_call` simulation at pinned `latest`.
4. Canonical receipt verification at `safe`: checks block inclusion and transaction slot, exact sender, target, zero value, exact calldata, receipt status, and strict `Approval`, `Transfer`, `NameRegistered`, and `Renewed` event logs. Historical settlement is allowed even after `deadline` has passed or after on-chain expiry moves further. A mismatched confirmed transaction returns `409 transaction_mismatch` and drops `pendingTxHash` so the member can submit the real hash. Reorged confirmed steps are reconciled cleanly without advancing `expectedExpiry`.
5. Buy publication separation: a Buy payment receipt never publishes a name; `choice` and `selectionRevision` are stored as separate metadata.
6. Renew holder disclosure: V5 `renew` checks `holder` and `recordVersion` pre-sign only, not on-chain. Pre-sign drift returns `409 holder_changed` or `409 record_version_changed`, and every renew response carries an explicit disclosure.
7. Read-only reminders (`GET /api/pirate-names/member/reminders`): classifies holdings across the member's linked wallets into `grace`, `7d`, and `30d` buckets sorted by urgency, reading `claimsDbPath` strictly read-only and never mutating claims, policy, or operator write stores.

## Routes (Unmounted)

- `POST /api/pirate-names/member/payments/quote`
- `POST /api/pirate-names/member/payments/resume`
- `GET /api/pirate-names/member/reminders`

## Known Limits

- While an `approve` or `reset` step is outstanding, an unconfirmed hash is checked ephemerally at `safe` and returned without being queued in SQLite; the caller should retain it and resubmit once `safe` advances.
- ERC-20 `approve` calls bind only token, spender, and exact amount and have no on-chain deadline.
- Registration checks generation through simulation and receipt verification; renewal checks holder and `recordVersion` before signing. Those fields are not part of the on-chain calldata.
