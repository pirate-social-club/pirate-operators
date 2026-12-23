# Publishing limits

The publishing terms hold these numbers for the whole life of a community. They are counted from the first day of the period to its last day and never start again at zero. Signed terms cannot be raised today, so a site should start with the largest numbers, as the example in the [bare server guide](../BARE-SERVER-GUIDE.md#publishing-terms) does.

The publisher wallet protects network fees: it can spend no more than its balance, so keep little in it.

Storage is a cost of its own: the pinning provider bills the community for it. Where members may post videos, every signed-in account can post up to 20 a day, each up to 32 MiB. The program looks at the wallet first: with too little for the post it stores nothing, and the video waits until the wallet is refilled. So the balance also limits how many videos can be stored before the next refill. `pinAdds` and `pinBytes` are the only totals for the whole community, and the largest `pinBytes` is 100 TiB. Signed terms cannot be lowered later either. An owner who wants a firm end to this cost sets a limit at the provider, if its plan has one, or signs a smaller `pinBytes`. Songs stop at that number too.

| Limit | Largest | What one song uses | Enough for | What happens at the end |
| --- | --- | --- | --- | --- |
| `songs` | 100000 | 1 | 100000 songs | The song is put on hold with `funding_cap_exhausted`, before anything is spent. The page says that the community has reached its posting limit |
| `pinAdds` | 1000000 | 3: audio, lyrics and the post | 333333 songs | The same. Videos use it too |
| `pinBytes` | 109951162777600 (100 TiB) | The size of its three files, each at most 25 MiB | 1.4 million songs at the largest size | The same. Videos use it too |
| `recognitionRequests` | 1000000 | 2: its identification, and the check of its own catalog entry | 500000 songs | The song waits and is asked again. The page shows it as still being processed |
| `postFeeWei` | 10000000000000000000 (10 ETH) | At most 0.00003 ETH is reserved. What the post did not cost is given back | 333333 songs | The song is put on hold with `funding_cap_exhausted`. Videos, and hiding a video, use it too |
| `quotas.service`, `quotas.community`, recognition effects | 1000000 | 4: look, upload, look, check. Each repeated look is one more | 250000 songs | The song waits and is asked again. A recording that stops here also holds up the songs after it |
| `quotas.service`, `quotas.community`, identifications | 1000000 | 1. It is counted apart from the effects, with the same number | 1000000 songs | The song waits and is asked again |

`requestCap` limits moderation requests, at most 100. Publishing on a new site does not use it.

A larger number cannot be put into signed terms. The limits are fixed for their period, and a new period can begin only after the old one has ended. The recognition quotas are fixed in the database of the recognition service. [What happens when a quota is used up](../deferred/recognition-quota-end.md) describes that case. [Raising signed publishing limits](../deferred/raising-publishing-limits.md) says what exists for this and what is missing.

Terms that were signed with smaller numbers stay valid as they are.
