# Stops and limits of the setup command

The [setup command](../self-hosting/launch-setup.md) goes on after almost every stop. These remain:

- A power cut or a full disk in the middle of a later line of `break.jsonl` leaves a torn line, and every start refuses it with `break_torn_journal`.
- A stop after `creation-began.json` and before all nine resources exist leaves a deployment that is only read back, never finished. The [handoff guide](../self-hosting/launch-break.md) says what the person does.
- A person is needed after a rejected approval, with an unknown file beside a left signing key, after somebody else changed the registration service while it was being closed, and for a new administrator statement when the old one is too old.
- With a Handshake main address, a start that stopped after its request was saved can end with `registration_work_unresolved` or `registration_claim_unresolved`. No command sets that attempt aside. See [If registration is unresolved](../self-hosting/launch-setup.md#if-registration-is-unresolved).
- The operator's login of the Infisical command line cannot renew itself. With less than about 16 minutes left, or if Infisical withdrew it, the program stops or asks to paste an approval. Run `infisical login`, then start the same command again.
- A setup of an older version that stopped in the restart of approval 3, and is continued with a newer version, can refuse approval 4 with `web2_activation_companion_changed`. A newer setup has no restart of approval 3.

Its protection on the operator's computer also has limits, all of them towards programs of the same user:

- Most commands that it starts get the whole small environment of the setup, also those that need no login. Each should get only what it uses.
- After a kill, a command that it had started runs on until it ends by itself, at most 25 minutes, and holds its secrets for that time. Only the guard of the registration is meant to stay longer.
- If the address or the host key of the server changes during a run, questions still use the open SSH connection to the old one, while handing over the settings opens a new one.
- After a kill, or if the connection was just being opened at the end, the shared SSH connection can stay open for about a minute.
