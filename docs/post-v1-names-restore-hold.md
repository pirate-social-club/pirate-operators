# Claims database restore boundary

A restored claims file can predate reservations, signed work, closures and
primary choices. Before this change the server had no durable reason to stop
before seeding configuration, starting workers or accepting requests. An
absent file could look like first setup alongside an existing payment store.

One reproducible failure starts with a dynamic gas bucket A. Close claims,
restart with static bucket B, then remove the static entry and restart again.
Reopening claims used to spend A again. The focused test exercises this
through the claim endpoint and checks that a direct reservation also fails.

## Startup and upgrades

A new installation gets a random generation and a copy of the immutable
claims scope. A normal upgrade of a complete, bound legacy database preserves
its enrollments, closures, choices, reservations and signed work. The server
checks the shipped claims tables, indexes and triggers before migration
and on every restart. A missing or changed definition stops startup.
The separate migration commits its version, generation and write guards
together. Reopening requires the same scope, intact migration and active
state. Do not delete metadata, reset the version, create an empty replacement
file or change configuration to recover from a refusal.

A missing claims file alongside a configured surviving policy, plan, payment
or auction database stops startup. The check uses each store's actual
filename. For programmatic options, policy and auction paths are trimmed,
while plan and payment filenames retain literal spaces. If every trace
of an installation is missing, the server cannot distinguish that loss
from first setup. An intact older active snapshot can also look valid
in isolation.

Replacing a stored gas choice with another effective static bucket permanently
retires the masked bucket, even for a closed TLD. Retirement applies across
TLDs sharing that bucket. Removing the override or selecting the old bucket
again cannot fund new reservations. Configure a fresh bucket with the original
fee caps. Active recovery still uses existing reservations.

The retirement table uses the bucket as its only key. An intact active
installation from the earlier draft upgrades this table atomically on
startup, preserving the generation and all prior retirements. A held or
installing database stays closed and receives no automatic upgrade.

## Primary publication

Version 3 guards wallet snapshots, wallet revision counters and primary
quotes against inserts, replacement, updates and deletion while held or
installing. A bound database without an installation marker and active
versions 1 and 2 can upgrade with either no publication objects or all
three tables and the quote index. A partial set could indicate lost
withdrawals or revision history, so startup refuses it. An older file
with every publication object removed is indistinguishable from one
that never had them. Keep the complete database together.

On upgrade, each existing wallet snapshot without a counter gets revision
one. Existing counters, selections and withdrawn quotes survive. After
upgrade a missing counter stops startup. Re-linking a wallet advances the
revision when the set changes and leaves a withdrawn choice withdrawn.
The guards, initialization, any retirement table upgrade and the new
version commit together. A failed migration can be retried from the
intact prior version.

## Offline boundary

Stop all writers and readers before replacing files or changing installation
state. Runtime SQL cannot replace, update or delete the installation row.
Only a future offline migration can change it. Both installing and held
states refuse server startup and ordinary read handles. The pause-only
reader can return enrolled labels from a held generation for a verified
scope. It grants no refresh or publication authority.

This draft provides no restore or lift command. It does not reconcile
in-flight work, seal a backup inventory, protect independent route dispatch,
invalidate delayed first requests, clear earlier publication decisions or
qualify cached profile and DNS behavior. It cannot stop an already dispatched
transaction or detect replacement of an open file. Do not restore or reopen
from this draft.

Run the scoped hosted draft checks on disposable fixtures with
`test/pirate-hns-restore-hold.test.ts`, `test/pirate-hns-primary-proof.test.ts`,
`test/pirate-hns-v5-part2.test.ts`, `test/pirate-hns-zone-multi-tld.test.ts`,
`test/pirate-hns-claim-allowance.test.ts` and `test/pirate-hns-manage-config.test.ts`.
