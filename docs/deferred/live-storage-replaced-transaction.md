# A replaced storage payment in the payer's wallet

Known gap, left for after launch.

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
