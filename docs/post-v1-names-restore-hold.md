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
checks the original claims triggers before migration and on every restart.
A missing or changed trigger stops startup even if all tables are present.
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

Run the scoped hosted draft checks with `test/pirate-hns-restore-hold.test.ts`,
`test/pirate-hns-claim-allowance.test.ts` and
`test/pirate-hns-manage-config.test.ts` on disposable fixtures.
