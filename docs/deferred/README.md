# Deferred design shelf

These documents describe retained future work, inactive contract foundations, or isolated test spikes. They are not first-song pilot requirements and do not authorize deployment, funding, credentials, mainnet activity, or new provider integration.

## Creator wallet and registered-IP integration

- [Creator wallet and song registration](creator-wallet.md)
- [Creator wallet funding and wizard setup](creator-wallet-payments.md)
- [Managed community creator connection](creator-connection-first-song.md)

The owner-only first-song pilot does not use creator wallets, DATA registration, Ika activation, or royalties. These documents are retained for the later registered-IP product only.

## Optional HNS ingress

- [HNS community ingress](hns-community-ingress.md)

HNS is optional later attachment work. It is not required for Web2 registration, discovery, gas eligibility, or the first invited pilot.

## Publishing limits

- [Raising signed publishing limits](raising-publishing-limits.md)
- [When a recognition quota is used up](recognition-quota-end.md)
- [Stops and limits of the setup command](setup-stops.md)

New sites start with the largest limits. The early replacement of a signed grant is the way to raise them later, and is not finished.

## Learning publication and learner history

- [Learner-held language history](learner-history.md)
- [Compact public learning results, version 2](learning-results-v2.md)
- [LearningRecords on-chain encoding](learning-records-contract.md)
- [Compact Karaoke testnet implementation](learning-results-testnet.md)
- [Learning results V4 sign-in](learning-results-v4-sign-in.md)
- [Learning publication policy V4 review](learning-policy-v4-review.md)
- [V4 testnet rollout](learning-v4-rollout.md)

The first-song profile disables learning-results publication and uses plain origin-bound sign-in. V4/V5 material is retained because expanded Web2 activities need separate publication consent; it is not active pilot scope.

## Rewards and assurance research

- [Daily manual reward pilot](manual-rewards-pilot.md)
- [Sponsored reward registration and recovery](reward-pool.md)
- [Megapot fork verification](megapot-fork.md)
- [Reward-pool settlement boundary](megapot-boundary.md)
- [Very credential diagnostic](very-probe.md)
- [Very reward scope](very-reward-scope.md)
- [Very assurance limits](very-assurance.md)

These are testnet research and expanded-release inputs. They establish no live drawing, conversion, production payout route, unique-human guarantee, or pilot prerequisite.

## Media and storage research

- [Supplemental song alignment](song-alignment.md)
- [Portable storage boundary](storage-provider-boundary.md)
- [Wallet payments: known gaps for after launch](wallet-payments-after-launch.md)
- [A prize that was paid after the copy was made](prize-paid-after-copy.md)
- [Recognition: stalls that remain](recognition-remaining-stalls.md)
- [Lives that an old page left open](live-without-heartbeats.md)
- [Early listing and early pins: accepted limits](early-listing-limits.md)
- [Files left in the recognition catalog](left-catalog-files.md)
- [Recognition: answers that are not told apart](recognition-answer-gaps.md)
- [Upgrades that cannot finish or go back by themselves](upgrade-recovery.md)

A community sends at most 200 new videos a day to its owner's storage, first come, first served. One account can post 20, so ten accounts can use up a day and everybody else's videos wait. There is no share per member. This is accepted for launch.

These are supporting design inputs, not deployed service commitments.

## Automatic restart of the application

- A `docker stop` leaves no trace if the container is already down, if the restart is already past that check, or if Docker has restarted or dropped the event since. The application is then started. For maintenance stop the web unit first.
- An upgrade journal or maintenance guard written while a restart is past its own check, or a service stop just after the start command was sent, does not take that start back. The control lease keeps the upgrade tools from this, so only a tool or person that ignores the lease can meet it.

## While the chain is slow to confirm

These are left for after launch.

- The community owner cannot remove a member's profile picture until the chain confirms again. Songs and clips can be removed.
- A broadcast its host has abandoned stays live, shown as interrupted, until the chain confirms again: only then does the scheduler end it.
- A check of the public page that began before a configuration changed can put the old answer back, for at most 90 seconds from its start.
- The files of a clip removed meanwhile stay pinned on IPFS until the chain confirms again. This site stops showing it at once.

## Reports

A list of reports inside the community comes after launch. Until then Report opens the community's own page for them, and shows only where that page is set.

## Deferred Linux delivery acceptance

- [Linux community delivery acceptance](linux-community-delivery-acceptance.md)

This broader Compose/backup/upgrade checklist is retained for the later full Linux delivery profile. The November 14 first-song pilot supersedes it as current pilot scope.
