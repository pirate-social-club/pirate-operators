# Member receipt recovery

## Ordinary Buy and Renew resume

Once a quote has issued a reset or approval, resume records new hashes
on that open quote before contacting the chain. This includes hashes
received after the debit instruction. Keep the same quote ID after a lost
response. A resume without a hash rechecks the recorded attempts.
While evidence is missing, `pendingTxHash` identifies a waiting hash. The
`pendingTxHashes` list, settlement claims and `confirmedSteps` are reserved
for registration and renewal.

Resume checks the exact call and its receipt against the instructions
already issued when the hash arrived. A delayed reset can still match its
original handout after the member loses the response containing the next
approval. A hash cannot confirm a later instruction. An unrelated transaction
returns a conflict and the member can submit the correct hash. Once the
canonical transaction body rules out every eligible call, its hash frees
a slot. A wrong hash alone cannot release another allowance instruction.
Correcting it does not require receipts for older unsigned steps.

A missing original, ambiguous handout or exact token call with incomplete
or contradictory events stays unresolved even if another candidate succeeds.
A rollback can put an earlier step back into waiting. A lone verified
revert reports the failure. While a retry is pending, resume returns its
hash and waits. Only a separately verified final receipt can settle a
payment. If that receipt disappears, resume checks even the hashes received
during an allowance step for a replacement debit. Both settlement claims
remain permanent.

Expiry stops new instructions. It cannot cancel a token approval. A late
receipt can therefore leave a residual allowance on an expired quote. A
retired or superseded enrollment only permits the existing historical lookup
of a previously claimed final payment.

The two SQLite tables are unchanged. The progress JSON keeps up to eight
allowance handouts. Only a verified receipt binds a hash to a handout.
The next instruction has room for eight unclassified hashes independently
of those proofs. A duplicate takes no extra space. At capacity, another
unknown hash is refused without eviction. A verified debit can still settle.

On reopening an older quote with allowance history, resume checks pending
hashes against both token calls and the debit. Rows without that history
use the original quote pins for an outstanding allowance call. Missing pins
cannot prove approval progress.
An older writer can discard this added state. Do not mix writer versions.
Hashes never submitted to the service, submissions lost before the local
write and attempts on other quotes are outside this check.

## Offline recovery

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
