# Karaoke results and operator payments

This page specifies a Karaoke take: the ticket, the timing, the line scores and the signed result. It also specifies how a community can pay a separate operator for this work, line by line, through the contract `OperatorPayments`.

Three parties appear below. The community issues tickets. The operator is the service that listens, scores and signs the result. The browser plays the song and sends the sound. Code comments refer to the section numbers.

A digest on this page is the SHA-256 of a value as canonical JSON, which has sorted keys and no spaces. The quote, the ticket, the start of a take and the result are signed records with `kind`, `body`, `signer` and `signature`. The signature is EIP-712 for `Envelope { string kind, bytes32 bodyHash }`, where `bodyHash` is the digest of the body. Its domain is `PirateOperatorsLocal`, version `0`, with a chain ID and no contract.

## 1. Two modes

An installed community runs the operator itself and pays nobody. Its operator has the setting `SERVICE_MODE=internal`, and its site has `KARAOKE_SERVICE_MODE=internal`. Its configuration names no `OperatorPayments` contract, and the price in its quote is 0.

The paid mode is for an operator that is not part of the community. No setup selects it. Only local runs and tests use it, so sections 3, 4, 5.4 and 8 do not apply to an installed community.

## 2. Quote

The operator signs a quote with its terms. The type is `OperatorQuote` in `packages/protocol/payments.ts`.

| Field | Content |
| --- | --- |
| `serviceMode` | `internal`, or not there in the paid mode |
| `operator`, `recipient` | The address that signs, and the one that is paid. They are the same today |
| `chainId`, `payments`, `token` | Where and in which token payment is made. An installed community names the test token from its setup here, but nothing moves it |
| `admissionPrice`, `segmentPrice` | Prices in the smallest unit of the token |
| `scoringPolicy` | `karaoke-scoring/5` |
| `maxSegmentMs` | The longest segment, 10,000 ms |
| `maxUnpaidRun` | After 2 unpaid segments in a row the operator ends the take |
| `validFrom`, `validUntil` | When the quote may be used |

`quoteId` is the digest of the quote. A ticket names its quote, and the quote cannot change during a take. Before the community issues a ticket, it checks the signature, the operator, the chain, the mode, the token, the contract and the dates.

## 3. Purchases

### 3.1 The contract

`OperatorPayments` holds the deposit of each community and records which purchase it paid for each unit of work. In the contract, a community is the address that calls it.

| Function | What it does |
| --- | --- |
| `setSigner(signer)` | Names the key that signs the community's purchases. Purchases signed with the key before it can no longer be redeemed |
| `deposit(community, token, amount)` | Adds to a deposit. Anybody may do this |
| `withdraw(token, amount, to)` | Takes money out at once, also if signed purchases are still open |
| `redeem(purchase, signature)` | Pays one purchase. Anybody may call it, and the signed recipient gets the money |
| `redeemBatch(purchases, signatures)` | Pays up to 50 purchases. One that fails does not stop the others |
| `closeTicket(community, ticketId)` | Called by the operator. No later purchase for this ticket that names this operator is paid |
| `redemption(community, unit)` | The digest of the purchase that was paid for a unit, or zero |

A purchase is paid only if the time is inside its signed interval, the interval is at most one hour, the ticket is not closed for this operator, the unit is not paid yet, the signature is from the current signer, and the deposit is large enough. The contract then stores the digest, pays the recipient and emits `Purchased`.

A signed purchase is a promise that the community can break: it can withdraw its deposit or change its signer. An operator should therefore count only what the contract has paid.

### 3.2 What the community signs

The community signs EIP-712 data in the domain `Pirate Operator Payments`, version `1`, with the chain ID and the address of the contract:

```text
Purchase {
  address community
  bytes32 unit        // keccak256 of the unit key
  bytes32 ticketId    // zero for an admission job
  bytes32 quoteId
  address operator
  address recipient
  address token
  uint256 amount
  uint64  validAfter
  uint64  expiresAt
}
```

The unit key is the text `segment:<ticketId>:<segmentId>:<take>` or `admission:<jobId>`. Because a unit is paid only once, repeating a request can never pay twice. The community signs one purchase per unit, keeps it, and returns the same one to every later request.

### 3.3 What the operator checks

Before the operator redeems a purchase, it checks that:

1. operator, recipient, token, quote and amount are those of its own quote;
2. the interval is at most one hour and has not ended;
3. for a segment, it holds the ticket, and the ticket names the same community, quote and operator. A purchase that comes over a connection must be for the ticket of that connection;
4. the signature is from the signer that the contract names for the community;
5. the contract has not paid the unit, and the deposit is large enough.

The unit counts as paid only when `redemption(community, unit)` is the digest of exactly this purchase. If the contract holds another digest, somebody else was paid for the unit, and the operator answers `already_paid`.

## 4. Admission jobs

Only local runs and tests use these. The community pays `admissionPrice` once for a new song, and the operator returns signed records about its audio, title, lyrics and cover. The records are made up: no real check takes place. `jobId` is the digest of the song, so a repeated request returns the same records and needs no payment. An installed community does not use this. It asks a recognition service about each song before it publishes it, and the [song manifest](contracts/community-posts.md#song-manifest) names that check.

## 5. A Karaoke take

### 5.1 Lines and segments

The manifest of a song has the schema `pirate.karaoke.manifest/1`. It lists the lines with the times of their words, and segments that hold one or more whole lines. Scores are given for lines, and payment is made for segments. A line that is sung three times is three lines. A manifest has 1 to 500 lines, each line is in exactly one segment, and no segment is longer than `maxSegmentMs`. `validateManifest` in `packages/protocol/payments.ts` checks this.

A published line that takes too long is shortened or divided first, in `packages/karaoke/long-lines.ts`. The automatic timing stretches a word over the silence behind it. So each word of such a line ends after 3 seconds at the latest, or after 0.4 seconds for each letter if that is longer. If the line is still too long, it is divided at its longest pause, or at the gap between words that is nearest to its middle, until every part fits. The ID of a part is the digest of this object:

```text
{ schema: "pirate.karaoke.line-part/1", lineId, lineVersion, firstWord, words }
```

`lineId` and `lineVersion` are those of the published line, `firstWord` is the position of the first word of the part, and `words` is the number of its words. A line that fits is never changed.

### 5.2 Ticket

A ticket allows one take of one song by one member. It is signed by the community. The type is `Ticket` in `packages/protocol/index.ts`.

| Field | Content |
| --- | --- |
| `ticketId` | The digest of the community, the member's wallet, the song and a number that goes up with each ticket |
| `communityId`, `participant` | The community and the member's wallet |
| `songHash`, `manifestSha256` | The song key and the digest of the manifest |
| `sessionKey` | The address that must sign `connect:<ticketId>` to open the connection. The site keeps this key and gives the browser only the signature |
| `operator`, `quoteId`, `community` | The operator, its quote, and the community's address in `OperatorPayments` |
| `mode` | `performance` |
| `maxPaidSegments` | The number of segments in the manifest |
| `maxDurationMs` | The end of the last segment plus 5 seconds |
| `issuedAt`, `expiresAt` | The ticket is valid for the length of the song plus 120 seconds |

A member has one open ticket at a time. A request for the same song returns it again. A ticket for another song is released when its take has a result, when it has expired, or, on an installed community, when its song was withdrawn.

### 5.3 Timing

The first `ready` message of a take carries a signed `{ ticketId, attemptId, startedAt }`. `attemptId` is the digest of `ticketId`. When the browser connects again, it gets the same one. The position in the song is the time since `startedAt`. This clock never stops, even if the sound does.

A take ends at the first of these events:

| Event | Status |
| --- | --- |
| The browser sends `finish` | `completed` |
| The song is over and the browser is connected. On an installed community it may also have disconnected after the end of the song | `completed` |
| The song is over and the browser is not connected | `abandoned` |
| The browser has been away for 30 seconds | `abandoned` |
| The ticket expires, or `maxDurationMs` is over | `expired` |
| `maxUnpaidRun` segments in a row were not paid, in the paid mode only | `payment_missing` |

An installed community waits 2 more seconds at the end of the song for the last sound.

`endedAt` is the time of that event. `performanceEndedAt` is the time at which the singing stopped: it is the same, or the time of the disconnect if the browser did not return. On an installed community it is never later than the end of the song. A line counts as reached if it begins before `performanceEndedAt`.

Ten seconds after the take ended, but on an installed community not later than ten seconds after the song, the operator builds the result and signs it once. It never changes afterwards. Heard words that arrive in these ten seconds still count.

Only the newest connection of a ticket is live. Older ones are closed with code 4409, and what they send is ignored.

In the paid mode the operator first closes the ticket on the chain. Then it reads, at the block of that transaction, which segments were paid. A purchase that somebody else redeemed before that block counts too.

### 5.4 Purchases during a take

This happens only in the paid mode. The browser asks the community for the purchase of each segment and passes it to the operator. With its first request it sends the signed start of the take.

The community returns a purchase that it has already signed, whatever the time is. It signs a new one only if the ticket is open, `take` is 0, and the request comes between 15 seconds before the segment begins and its end. It signs at most `maxPaidSegments` purchases for a ticket. `validAfter` is 5 minutes before `issuedAt`, because clocks differ, and `expiresAt` is that of the ticket.

### 5.5 Result

The result is `KaraokeResultBody` in `packages/protocol/payments.ts`, signed by the operator. Each line has one status:

| Status | Meaning | In `rewardScoreBps` |
| --- | --- | --- |
| `assessed` | Words were heard. `scoreBps` is 0 to 10,000 | Its score |
| `silent` | The sound was checked, and nothing was heard | 0 |
| `unmeasured` | The sound did not arrive, or the speech service failed | Left out |
| `unattempted` | The take ended before the line began | 0 |
| `unpaid` | Its segment was not paid. Paid mode only | 0 |

Only an `assessed` line has a score. For the others `scoreBps` is `null`, so that nobody reads a missing score as a bad one.

`rewardScoreBps` is the sum of the scores divided by the number of lines without the `unmeasured` ones, rounded down. It is `null` if no line is left. `summary` and `presentation` are for display. They average only the lines in which words were heard, so they can be higher.

`linesHash`, `billingHash` and `summaryHash` are the digests of these parts. `billing` has one entry for each segment with its payment. On an installed community it is empty, `closedAtBlock` is 0 and `paidAmount` is `"0"`.

The operator keeps the results. [What the private practice service keeps](practice-data.md) says for how long, and what else it stores.

### 5.6 Messages

The connection is a WebSocket. Sound travels in binary frames (`packages/karaoke/binary-codec.ts`), everything else as JSON:

| Direction | Message |
| --- | --- |
| Operator to browser | `ready`, with the start of the take, whether it is resumed, and the last sound frame that arrived; `line_scores`, the scores so far |
| Browser to operator | `finish`, which ends the take; `audio_pause` and `audio_seek` for the sound |
| Browser to operator, paid mode | `purchase`, with a signed purchase |
| Operator to browser, paid mode | `paid`, with the segment |
| Operator to browser | `error`, with a code |

In local runs and tests, `words` and `provider_failed` stand in for the speech service. An installed community refuses them.

## 6. Checking a result

`verifyKaraokeResult` checks a result against the manifest and the quote. The community does this before it uses a result:

1. The digests of the manifest and the quote are those in the result.
2. The times are in order, and the take is not longer than the song.
3. The list has exactly the lines of the manifest, in the same order and with the same versions.
4. Exactly the lines that begin after `performanceEndedAt` are `unattempted`, and exactly the `assessed` lines have a score.
5. The hashes, the counts and `rewardScoreBps` are right. In the paid mode, `billing` has every segment once, no line of a paid segment is `unpaid`, and the lines of an unpaid segment are `unpaid` or `unattempted`.

For a prize drawing, an installed community counts a take that is `completed`, that received sound and that has at least one `assessed` line. The score does not matter (`services/web2-song-rewards.ts`).

## 7. What the community keeps

Everything is in one table of keys and values. For each member's wallet one record holds the open ticket and the amount used so far. For each unit one record holds the signed purchase.

All that must change together is in one record and is changed with one conditional write. An interrupted request can therefore simply be repeated: it finds the same ticket and the same purchase. A new purchase is one insert that also checks the number of purchases for the ticket.

In the paid mode a wallet may use 100,000 units of the token in total. A new ticket counts with its highest possible price. When the ticket is released, that is replaced with what the contract really paid.

## 8. How the operator sends transactions

`services/operator-tx.ts` sends every transaction of the operator, so that a crash or a silent server never pays twice and never leaves a nonce open.

- The work is stored before anything is sent. Its kind and its reference name it, so the same work is stored once.
- It gets a nonce once. The nonce, the transaction and the link between them are stored in one step.
- The signed transaction is stored before it is sent. After a crash the same bytes are sent again, and no second transaction is signed for that nonce.
- A transaction is followed until its nonce is used on the chain, even if its purchase is already settled or has expired. It may then fail, but it frees the nonces behind it.

The same code sends learning results to `LearningRecords` and to `LearningResultsV2`, `LearningResultsV3` and `LearningResultsV4`. No installed community uses these contracts, and its operator sends no transactions.
