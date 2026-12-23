# Wallet payments: known gaps for after launch

## A replaced storage payment

A payer of Paid Live can speed up or cancel a transaction in the wallet after
sending it. The wallet then sends another transaction with the same nonce, and
the hash that the Pay page saved never gets a receipt. The page goes on looking
for the old hash, so this browser cannot approve or pay that order again.

A sped-up purchase is still found by the service, which looks for the order and
not for the hash. After a cancelled purchase, or a replaced approval, the host
has to set up a new stream and send a new link. Nobody pays twice.

A request whose answer was lost is already settled from the chain in
`apps/web/src/media/live-storage-recovery.ts`. The same reads could settle a
saved hash without a receipt: the payer's transaction counts, then the order's
batch. The transaction must also be known to be gone, not only slow.

## The storage price is rounded up

The Pay page shows the xBZZ price with two decimals, or up to the first digit
of a smaller amount. It is always rounded up, so the wallet signs that amount
or slightly less, never more. The exact amount is shown only by the wallet.

## Another account inside MOSS

A guarded send checks the connected account right before and after MOSS opens.
The payer can still switch accounts inside MOSS and approve from another one.
`PayOnce` keeps its records for each paying account, so it does not stop that,
and the page then calls the send unknown. The contract has to name the payer.
That comes with the new contract, before real money is used.
