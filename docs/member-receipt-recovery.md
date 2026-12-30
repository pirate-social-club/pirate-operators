# Member receipts after a backup

A restore must establish which intent a receipt belongs to before assigning it.
Ordinary resume checks a single intent. Its success cannot establish uniqueness
across a restored history. This document describes a future offline check.

Keep the safe number and hash used for the quote or auction alongside the
separate latest number and hash observed at creation. Check both against
canonical history at a fixed safe head. A receipt in the creation head itself
is already history, even if later transactions in that block undid its effect.
Only a receipt strictly after that head can qualify. A missing latest pin
on a legacy row cannot be reconstructed from the safe pin, a timestamp or
the current tip. Leave missing, replaced or unverifiable evidence unresolved
in recovery, even when ordinary resume can verify a re-included transaction.

During ordinary resume, replacing the latest block alone cannot establish
that an earlier receipt was re-included. Compare the receipt block with the
saved safe or latest hash at the same height. New intents also retain the
latest header's parent hash when supplied, so the preceding block can be
checked directly. A changed ancestor proves its descendants changed too.
If the fork could have started on either side of the receipt, leave it
pending without assigning a claim or offering a new call. Never backfill
a missing parent from the replacement chain. Rows with only a safe pin
retain their existing ordinary resume behavior.

For each chain and transaction hash, compare all potentially matching intents
without changing their progress or claiming the hash. Require complete local
scope, account and signer bindings, the original call and terms, and canonical
safe transaction and event evidence. Keep the next generation and token ID
check for registration and the exact resulting expiry check for renewal.
Allowance changes can repeat and prove no payment. A cancelled lot can be
created again with identical terms.

Return a unique assignment only when exactly one intent qualifies and all
other candidates are ruled out. Two eligible orders must stay unresolved in
either iteration order. A missing binding, unknown history, uncertain candidate
or conflicting prior claim also prevents assignment. Preserve existing claims
and holds. Never resolve uncertainty by submitting a call or requesting another
signature.
