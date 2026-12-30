# Free claim sponsorship after v1

Each accepted new request reserves `gasLimit * maxFeePerGas` wei in its
`budgetBucket`. The reservation is permanent, even if the request expires,
the transaction costs less or the service never sends it. Retrying or resuming
the same request uses its original reservation. A new request after a policy
change needs its own reservation.

The server checks each bucket at startup, when adding a TLD and after each
committed reservation. Subtract `reserved_wei` from `budgetLimitWei` and divide
by the reservation cost, rounding down, to get the number of whole claims
left. On a shared bucket, `wholeClaimsByTld` shows how many would fit if only
that TLD used the remainder. Never add these counts together. All TLDs sharing
a bucket must use the same limit.

The server logs `claim_server_allowance_low` when at most 10% remains or
any TLD can fit at most one more claim. It logs
`claim_server_allowance_exhausted` when none can fit a claim. Each event
appears at most once per bucket per server run. Both can appear at startup.
A TLD that cannot fit its next reservation returns HTTP 409 with
`budget_exhausted`, even if another TLD can still use the bucket.

## Adding allowance

Check the submitter's gas balance separately. Allow for outstanding transactions
and unsigned requests from earlier buckets as well as the new allowance.
A higher spending allowance adds no funds to the wallet.

For routine rotation, keep the submitter and all gas and fee caps unchanged.
Set a fresh, unique nonzero 32-byte `budgetBucket` in lowercase hex and set
its `budgetLimitWei`. Restart with the updated configuration. Keep all old
bucket rows and limits intact. Database guards prevent reducing reservations
or changing an existing limit.

Check explicit `tlds[].gas` overrides as well as the global `gas`. Dynamically
added TLDs retain their override or inherit the current global settings if
added without one. A matching static entry takes precedence while configured.
Keep that entry configured if it supersedes a stored override. For a legacy
or malformed stored gas choice, new reservations return HTTP 503 until the
operator supplies a trusted static entry with the intended settings.

## Upgrading a legacy TLD

If startup reports a pending signed claim with missing or invalid gas settings,
add the affected TLD to the static `tlds` list alongside the other configured
TLDs. Use its trusted authorization and set `tlds[].gas` explicitly with the
original `gasLimit`, `maxFeePerGas`, `maxPriorityFeePerGas`, `budgetBucket` and
`budgetLimitWei`. Keep the same submitter. Recover these values from trusted
operator records. Neither the signed transaction nor the reservation proves
the original settings. If the records are unavailable, leave sponsorship stopped.

Restart and check the original claim status. The worker validates the stored
bytes before rebroadcast. While the legacy nonce remains unresolved, new
reservations on every TLD sharing the submitter return HTTP 503 without a
debit. A blocked request starts one recovery pass if none is running, even
with the timer disabled. Retry after confirmation or verified expiry.
Keep the static settings until then, even if you retire the TLD. Recovery
can still check retired claims but cannot rebroadcast them or reopen the TLD.
Wait for confirmed consumption or verified expiry before adding the same TLD
again. A pause still allows recovery of transactions signed before the pause.
If recovery stalls, verify the original caps and chain connectivity.
Do not raise caps to force a retry or delete the reservation. A confirmed
claim needs no new reservation. An unsigned request with unknown settings
stays on hold until configured and can then resume within its original window.

These steps give no permission to resume sponsorship after restoring a backup.
