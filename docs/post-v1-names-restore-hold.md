# Claims database restore boundary

A restored claims file can predate reservations, signed work, closures and
primary choices. The server currently has no durable reason to stop before
seeding configuration, starting workers or accepting requests. An absent file
can even look like first setup alongside an existing payment store.

One reproducible failure starts with a dynamic gas bucket A. Close claims,
restart with static bucket B, then remove the static entry and restart again.
Reopening claims spends A again. The focused test exercises this through the
claim endpoint and checks that a direct database reservation also fails.

This draft covers the claims database and claim server only. Independent
routes, profile and DNS publication, delayed first requests and reconciliation
need separate work before restore is safe. Do not restore or reopen from this
draft.
