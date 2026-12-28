# Upgrades that cannot finish or go back by themselves

In these cases both services stay stopped, or the site does not answer, until a person acts. The boot unit keeps trying where it still exists, and the journal gives the reason.

- The power fails after the upgrade tool has written `completed` and before it records that the new version may open, and the new container is then lost or never answers: the command ends with `upgrade_cleanup_unfinished`, and only `restore-backup --successor-never-opened` by hand brings the old version back.
- The power fails after that record and before the tool removes its journal, and the new container is then lost: nothing goes on by itself, in either direction. `upgrade` never creates a missing container after its receipt, and `restore-backup --successor-never-opened` refuses with `web2_restore_successor_was_opened`, although nobody has reached the site. The command ends with `upgrade_cleanup_unfinished`, or with `going_back_incomplete` if the journal still says `starting`. If the container exists but never answers, it is the same until it does. The refusal is right, because the tool cannot tell this from a site that has served and got its old journal back. [What to keep and who must review it](../self-hosting/upgrade.md#if-you-have-to-stop) is in the upgrade guide. Closing this gap needs a change of the last steps in the tool.
- A `rollback` keeps failing: the command ends with `going_back_incomplete` and the journal phase `rolling_back`. The old version may have run again by then, so no restore by hand may follow. The tool does not refuse one on every site. Repeat the command only, and otherwise keep everything for a review.
- The tool refuses `rollback` or `restore-backup` for good, or the new site or its key agent fails for good after the stage `forward`: the command repeats the same step or has already removed its boot unit, and never goes back by itself.
- The power stays off until the signed time of the versions has passed: neither key agent starts, because the old one's time never ends later than the new one's.
- The old version is from before 22 December 2026 (4c872183), the power fails while the new key agent runs, and that agent then never starts again: the old agent does not take over the lock that it left.
- A site from before the first public release answers `/api/feed` with 503 `public_index_checkpoint_changed`, and `--action upgrade` refuses it: the command needs a working feed from the old version.
  Repair it once by hand first: stop the application, delete all rows of `chain_scan_state` and `public_post_revisions` in the community's database, start it again and wait until `/api/feed` answers 200. Both tables are read again from the chain.

Two smaller gaps in the clean-up after an upgrade cost time, but not the site:

- A repeat with the commit after a finished clean-up downloads the whole release again before it answers `done`.
- If a release has no room, the clean-up before it also drops another release that is prepared but not begun, and the owner must approve that one again.
