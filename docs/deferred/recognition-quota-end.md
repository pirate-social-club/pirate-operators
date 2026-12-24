# When a recognition quota is used up

New sites are signed with a recognition quota of 20000000, enough for 10000000 songs, so none is expected to reach it. A site signed with a smaller quota can. If one does, it does not stop cleanly today.

The database of the recognition service refuses the charge with `recognition_quota_exhausted`. No program gives that error a name of its own, so it is logged as `unexpected`.

A song that reaches the end at its identification stays queued and is asked again without end. A song that reaches it at the upload or check of its catalog entry leaves a recording that is not finished. If only its own community's quota is used up, that song ends after an hour and the next ones go on. If the quota of the whole service is used up, the songs after it wait for that recording. While a song waits, the member sees a song that is still being processed, and the owner sees nothing in Status.

Still to build: a named error for the charge, a stopped state for the reservation and its recording that does not hold up other songs, one true line for the member, and the reason in Status. The refusal must come before anything is sent, as it does now, so a stopped song has cost nothing at that step.

The other limits of the [publishing terms](../self-hosting/publishing-limits.md) stop a song with `funding_cap_exhausted`, which the member sees. The owner's reason in Status is missing there too. `recognitionRequests` is the exception: its refusal reaches the recognition service as `canonical_community_unavailable`, so that song waits as well.
