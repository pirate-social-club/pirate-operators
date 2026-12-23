# Stops where the setup command cannot go on by itself

The [setup command](../self-hosting/launch-setup.md) goes on after almost every stop. These remain:

- A power cut or a full disk in the middle of a later line of `break.jsonl` leaves a torn line, and every start refuses it with `break_torn_journal`.
- A stop after `creation-began.json` and before all nine resources exist leaves a deployment that is only read back, never finished. The [handoff guide](../self-hosting/launch-break.md) says what the person does.
- A person is needed after a rejected approval, with an unknown file beside a left signing key, after somebody else changed the registration service while it was being closed, and for a new administrator statement when the old one is too old.
