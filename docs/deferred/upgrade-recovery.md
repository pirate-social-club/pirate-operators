# Upgrades that cannot finish or go back by themselves

In these cases both services stay stopped, or the site does not answer, until a person acts. The boot unit keeps trying where it still exists, and the journal gives the reason.

- The power fails after the upgrade tool has written `completed` and before it removes its journal, and the new container is then lost or never answers: the command ends with `upgrade_cleanup_unfinished`, and only `restore-backup --successor-never-opened` by hand brings the old version back.
- The tool refuses `rollback` or `restore-backup` for good, or the new site or its key agent fails for good after the stage `forward`: the command repeats the same step or has already removed its boot unit, and never goes back by itself.
