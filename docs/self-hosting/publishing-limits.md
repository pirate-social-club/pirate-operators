# Publishing limits

The publishing terms hold these numbers for the whole life of a community. They are counted from the first day of the period to its last day and never start again at zero. Signed terms cannot be raised today, so a site should start with the largest numbers, as the example in the [bare server guide](../BARE-SERVER-GUIDE.md#publishing-terms) does.

The largest counts are enough for ten years at 1000 posts a day. That is 3,650,000 posts, songs and videos together, with every video hidden again later. How fast the recognition database is at that size was not measured. The largest `pinBytes` holds that many videos of the largest size, and more than half as many again.

The publisher wallet protects network fees: it can spend no more than its balance, so keep little in it.

Storage is a cost of its own: the pinning provider bills the community for it. Where members may post videos, every signed-in account can post up to 20 a day, each up to 32 MiB. The program looks at the wallet first: with too little for the post it stores nothing, and the video waits until the wallet is refilled. So the balance also limits how many videos can be stored before the next refill. `pinAdds` and `pinBytes` are the only totals for the whole community, and the largest `pinBytes` is 200 TiB. At most 200 videos of the whole community go to storage in any 24 hours. Video 201 is accepted, waits for its turn and goes on by itself. Signed terms cannot be lowered later either. An owner who wants a firm end to this cost sets a limit at the provider, if its plan has one, or signs a smaller `pinBytes`. Songs stop at that number too.

| Limit | Largest | What one song uses | Enough for | What happens at the end |
| --- | --- | --- | --- | --- |
| `songs` | 10000000 | 1 | 10000000 songs | The song is put on hold with `funding_cap_exhausted`, before anything is spent. The page says that the community has reached its posting limit |
| `pinAdds` | 30000000 | 3: audio, lyrics and the post | 10000000 songs | The same. A video uses 2, its file and its record, and 1 more when it is hidden. That is 10000000 videos, all hidden, and songs and videos share the number |
| `pinBytes` | 219902325555200 (200 TiB) | The size of its three files: audio of at most 25 MiB, lyrics of at most 1 MiB and the small post record, so at most 27 MiB | 7.7 million songs at the largest size | The same. Videos use it too |
| `recognitionRequests` | 20000000 | 2: its identification, and the check of its own catalog entry | 10000000 songs | The song waits and is asked again. The page shows it as still being processed |
| `postFeeWei` | 10000000000000000000 (10 ETH) | At most 0.00003 ETH is reserved. What the post did not cost is given back | 26 million songs at the measured cost of 0.00000038 ETH each | The song is put on hold with `funding_cap_exhausted`. Videos, and hiding a video, use it too |
| `quotas.service`, `quotas.community`, recognition effects | 20000000 | 2: upload and check. Repeats and looks at the listing cost nothing | 10000000 songs | At the community's own limit the song ends after an hour. At the service's limit it waits, and so do the songs after it |
| `quotas.service`, `quotas.community`, identifications | 20000000 | 1. It is counted apart from the effects, with the same number | 20000000 songs | The song waits and is asked again |

`requestCap` limits moderation requests, at most 100. Publishing on a new site does not use it.

## Songs in a day

The recognition service has one more limit, which is not part of the terms. It looks up at most 300 new songs of each community in any 24 hours. This bounds what a broken or taken-over site can spend there, whatever its terms and its wallet allow. A song is stored only after that service has found it ready, so the limit holds for the storage of songs too. It does not hold for videos.

A song over the limit waits and goes on by itself when an earlier one is 24 hours old. It does not end, it costs nothing while it waits, and the songs of other communities go on. The page shows it as still being processed. A song counts once, from its first lookup, also if it is not published later. Repeated lookups and checks of the same song do not count again. The same audio posted again counts as a new song.

`dailySongs` in the configuration of the recognition service sets another number, from 1 to 1000000, for every community it serves. It is not saved in the database, so each deployment of the service can raise or lower it. The configuration is signed again for that. A version of the service from before this limit refuses a configuration with `dailySongs`.

## Raising the terms

A larger number cannot be put into signed terms. The limits are fixed for their period, and a new period can begin only after the old one has ended. The recognition quotas are fixed in the database of the recognition service. [What happens when a quota is used up](../deferred/recognition-quota-end.md) describes that case. [Raising signed publishing limits](../deferred/raising-publishing-limits.md) says what exists for this and what is missing.

Terms that were signed with smaller numbers stay valid as they are.
