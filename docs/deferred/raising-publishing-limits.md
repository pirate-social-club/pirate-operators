# Raising signed publishing limits

The way to raise the [publishing limits](../self-hosting/publishing-limits.md) of a site that is already signed is the early replacement of its grant: the owner signs a permit, and a new grant with other limits takes over before the old period ends. It is not finished, and an operator cannot use it.

The checks and the change of the databases exist in `packages/release/managed-publishing-admission.ts`, with `test/web2-early-supersession.test.ts`. Three things are missing.

1. No page or command asks the owner for the permit. Only the test signs one.
2. The replacement is refused with `managed_early_supersession_host_holds_pending` once a song has been posted. It requires that no reservation of the old grant is open. The second song check of every song, the check of its own catalog entry, stays `reserved` after the song is posted, because only the first one is settled.
3. It replaces the five limits of the grant only. The two recognition quotas have a trigger, `recognition_quota_immutable`, that refuses every change.

New sites start with limits that they are not expected to reach, so this waits until a site needs it. A site with small limits can be installed again until then.
