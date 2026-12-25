# Accepted limits and later work

These are limits of the first version that were accepted on purpose, and work that is unfinished. Nothing here is a step of an installation.

## Accepted limits

Publishing and song recognition:

- [Raising signed publishing limits](raising-publishing-limits.md)
- [When a recognition quota is used up](recognition-quota-end.md)
- [Stalls that remain in recognition](recognition-remaining-stalls.md)
- [Answers that recognition does not tell apart](recognition-answer-gaps.md)
- [Files left in the recognition catalog](left-catalog-files.md)
- [Early listing and early pins](early-listing-limits.md)

Live, payments and prizes:

- [Lives that an old page left open](live-without-heartbeats.md)
- [Gaps in wallet payments](wallet-payments-after-launch.md)
- [A prize that was paid after the copy was made](prize-paid-after-copy.md)

Setup and upgrades:

- [Stops and limits of the setup command](setup-stops.md)
- [Upgrades that cannot finish or go back by themselves](upgrade-recovery.md)

### New videos per day

A community sends at most 200 new videos a day to its owner's storage, first come, first served. One account can post 20, so ten accounts can use up a day and everybody else's videos wait. There is no share per member.

### Automatic restart of the application

- A `docker stop` leaves no trace if the container is already down, if the restart is already past that check, or if Docker has restarted or dropped the event since. The application is then started. For maintenance stop the web unit first.
- An upgrade journal or maintenance guard written while a restart is past its own check, or a service stop just after the start command was sent, does not take that start back. The control lease keeps the upgrade tools from this, so only a tool or person that ignores the lease can meet it.

### While the chain is slow to confirm

- The community owner cannot remove a member's profile picture until the chain confirms again. Songs and clips can be removed.
- A broadcast its host has abandoned stays live, shown as interrupted, until the chain confirms again. Only then does the scheduler end it.
- A check of the public page that began before a configuration changed can put the old answer back, for at most 90 seconds from its start.
- The files of a clip removed meanwhile stay pinned on IPFS until the chain confirms again. This site stops showing it at once.

### Reports

There is no list of reports inside the community. Report opens the community's own page for them, and shows only where that page is set.

## Unfinished work

- [Starting without a web hostname](../self-hosting/wizard-hosted-origin.md): what exists, and what is missing.
