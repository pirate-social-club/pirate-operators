# A prize that was paid after the copy was made

A community can [come back from a copy](../self-hosting/community-return.md)
that was made before a prize was paid. The transfer from the payout wallet is on
the chain. The payment it belongs to was only in the lost database.

The returned site finds the transfer and has no payment for it. `backing` in
`packages/rewards/group-reserve.ts:26` then refuses every payout and every new
drawing with `reward_unmatched_outgoing`. The transfer cannot be entered as a
cost either: `cost` in `packages/rewards/treasury.ts` refuses it while its
recipient is owed a prize (`reward_cost_is_payment`) or a drawing is unfinished
(`reward_cost_drawing_unfinished`). Otherwise the prize would be paid twice.
`recover` needs the lost payment. An expired claim changes nothing.

So no prize is paid twice, but Rewards stays blocked on that site. This is
accepted for launch, because prizes are paid on the test network only.

## How the transfer could be matched to its win

The owner enters the transfer as the payment of a win, in place of a cost:

1. The transfer is read again from a safe block. It must come from `PayOnce`,
   from the payout wallet, and not belong to a payment or cost already.
2. Every drawing has ended, so all wins are known.
3. Its recipient has unpaid credits that together are exactly the amount. One
   payment can cover several credits. If more than one set fits, the owner
   chooses, and sees the drawing of each.
4. In one transaction, a confirmed payment with the transfer's hash and log
   index is written, those credits are marked as paid by it, and the amount
   moves from reserved to paid. An expired win may have lost its reserve
   already, so that case needs its own rule.

The `PayOnce` ID cannot prove the match. It is made from the ID of the lost
payment, and the new database does not know that. The owner's decision, the
recipient and the exact amount have to carry it.

A prize that was paid from another wallet is not found this way, because only
transfers from the payout wallet are read.
