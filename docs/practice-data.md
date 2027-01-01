# What the private practice service keeps

The service behind Study and Karaoke has a store of its own, apart from the site's database. This page lists every kind of record in it on an installed site, and when each one goes. The promise to members is on `/privacy`: their history, with the words that were heard, is held for about thirty days after the lesson or take ends.

The site's minute job asks the service for one step of the clean-up (`services/practice-cleanup.ts`). A step takes at most twenty takes and twenty lessons and finds them by index. It starts with the site, waits while an upgrade is not finished, and needs nothing from the operator. If a step fails, the operator sees it in the notifications, with the reason.

Deleted practice data cannot be brought back, so a step runs only when the site has just read the chain and its newest safe block agrees with the server's clock. While the chain is out or the clock is wrong, the data therefore stays longer than thirty days, and goes by itself afterwards. The Telegram bot's own store follows the same rule, at most twenty lessons a minute. If the clock was ahead, restart the site once it is right: the minute job has stored its next time by the wrong clock and would wait for it. After the restart it runs again and wakes the bot's clean-up.

## Karaoke

| Record | What it is for | When it goes |
| --- | --- | --- |
| `words` | The words that were heard, for the score | 30 days after the take ended |
| `history` | The member's download: lyrics, heard words, line scores | 30 days after the take ended |
| `audioRelay` | The heard words again, and how far the audio got | 30 days after the take ended |
| `feedback`, `feedbackWatermark` | Line scores shown while singing | 30 days after the take ended |
| `karaokeSingerProven` | That the site's records held the singer's proof when the ticket was last loaded, for the daily speech allowance. Written only for a proven singer | 30 days after the take ended. Never for a ticket that was not sung |
| `result` | The signed score. Public results and drawings read it | Never |
| `ticket`, `attempt`, `attemptStart` | Who sang what and when, signed. A drawing checks them again, and refuses to close when one is missing | Never |
| `manifest` | The song's lyrics and times, one for each version of a song and not for each singer | Never |
| `karaokeSpeechSequence`, `karaokeSpeechDispatch` | Which speech connections were counted against the daily allowance. No words | Never |

A take that broke off has no `history` and no `result` yet. A day after it began, the clean-up finishes it, as the singer's return would have done. Its score is signed from the words first; then the thirty days count from the moment the singing stopped. A take that cannot be finished keeps its words, and the operator is told.

## Study

| Record | What it is for | When it goes |
| --- | --- | --- |
| `studyV5PrivateBinding` | The lesson with its lyrics | 31 days after the last recording |
| `studySpeech` | The words that were heard in one recording | With its lesson |
| `studySpeechSlot` | Which recording belongs to which line | With its lesson |
| `studyV5PrivateResult` | The signed result of the lesson | With its lesson |

A lesson goes as a whole, because its result is graded from all of its recordings. The site erases its own copy thirty days after the lesson ended and can fetch the signed result until then, so this copy goes one day later. A lesson that nobody finishes ends thirty days after it began, so the site keeps its copy until day sixty. If the last recording is recovered late, the lesson ends later than it was recorded, and the site's copy can stay longer than this one. The copy of the result that a drawing uses is in the site's database, under `studyV5RewardResult`, and stays.

## Not in this clean-up

- `practiceCleanupCursor` is the clean-up's own place in a long list. It holds no practice data.
- Records with other names belong to public results on the chain, Telegram lessons or paid segments. An installed site makes none of them here, and this clean-up does not touch them.
- The count of the daily speech allowance is a store of its own. It has no words.
- An encrypted copy of the site that was made earlier still holds what the store held on that day. SQLite reuses the space of deleted records and does not overwrite it at once.
