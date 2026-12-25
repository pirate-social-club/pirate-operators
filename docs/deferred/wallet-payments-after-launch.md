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

## The same send in two browsers

The saved send is read again under the wallet lock just before it opens. The
lock covers the tabs of one browser. Two browsers can still open the same send
in the same instant. That is closed together with the new contract.

## Before guarded Send is mounted

Guarded Send is not reachable today: nothing passes the send adapter, and the
live Send opens MOSS itself. Both points need a fix before that changes.

- Try again on the Not sent screen signs the saved quote without showing its
  fee. A send that another tab prepared opens on that screen, and a declined
  send can be signed after its quote expired. It has to go through Review, as
  Send does (`wallet-sponsored-send-sheet.tsx`, `authorize(current())`).
- A send that was opened in the wallet and closed without an answer never ends.
  The same holds for one that ended with `error` before the wallet opened.
  Without a receipt from the contract `reconcile` leaves it open, and the sheet
  offers only Check again. It needs a way out that cannot pay twice.
- An expired quote is still signed after a reload or a lost answer: nothing
  between `reserve` and the wallet looks at `expiresAt` again.
- `PayOnce.pay` takes the money from whichever account approves, not from the
  account shown under From. See "Another account inside MOSS".
- A slow answer from before the wallet was asked can arrive after a lost
  `submit`, and turns "Checking this send" into "Not sent" for good.

## Before any payment on a mainnet

The owner ruled on 8 November 2026 that prizes and other payouts stay on MegaETH testnet until the wallet's approval shows the token, the recipient and the amount, and excludes changes of keys or permissions.
