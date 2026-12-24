# Setup with one start

The operator starts one program before the setup page is opened. It does the operator’s part of steps 8 and 9 of the [bare server guide](../BARE-SERVER-GUIDE.md) and ends when publishing is healthy. No second person has to compare digests: the program compares every record itself, and the owner sees the address, the wallet and the limits in the approvals. It has completed two installs on a test server, the second on 24 December 2026 in 470 seconds from pairing to the first healthy answer, with a program that answered for the owner. [Timed install](timed-install.md) has every command from an empty server to the open site.

| While the owner | The program |
| --- | --- |
| is not there yet | checks the operator tools, the files in the settings, the login and the registration service, and says when the page can be opened |
| enters the name, the keys and the DNS record | waits |
| gives approval 1 | plans the registration, compares address, wallets and community with the settings, and opens it. One process plans and opens: it opens only when the program names the plan it compared, and ends without opening if the program stops or a minute passes. While it opens, the program tells the server that the comparison passed, and the page offers approval 2 |
| gives approval 2 | closes the service, reads the registration, signs, packages, deploys, prepares and seals the databases, and hands the result to the server |
| reviews the limits and gives approval 3, then approval 4 unless the site has songs only | waits for the restart of the last approval, attaches publishing and checks its health |

## Check first

Before the setup page is opened, run the same command with `--check`. It reads the settings, every file that they name, the administrator statement, the environment and the operator tools. It asks no server and writes nothing. It names all that is wrong at once, such as `pins.terms has another SHA-256 than the settings say`, and never shows a value.

```sh
clean_env node harness/launch-setup.ts --check "$SETTINGS" "$LOOK"
```

The setup makes the same check itself, before it opens registration, and stops with `setup_inputs_refused`. A wrong setting can then still be corrected.

## Start

Use the operator tools, the signed-in profile, the SSH alias and the environment described in [the publishing handoff](launch-break.md#before-you-start). Make `directory` first, as a new private folder with mode 0700.

```sh
clean_env node harness/launch-setup.ts "$SETTINGS" "$LOOK"
```

`SETTINGS` is a private JSON file. It has the fields of [the handoff plan](launch-break.md#prepare-the-plan) with these differences.

| Field | Value |
| --- | --- |
| `schema` | `pirate.launch-setup/1` |
| `directory` | Absolute path of the new private folder for all records |
| `approved` | `origin`, `controller`, `publisher` and `communityKey` as approved in step 6 of the guide |
| `pins` | As in the plan, with `complete` for `complete.json` from step 4, and without `request` and `credential` |
| `review`, `name` | Leave out. The program takes them from the plan and the Wizard |

`LOOK` is the [administrator statement](launch-break.md#administrator-statement). Its `pin` is the SHA-256 of `SETTINGS`.

One thing no program can check: whether the song catalog belongs to this site alone, and who else has access to it. The owner confirms that when the catalog account is made.

## If it stops

The last line but one holds the reason as a code. When a command that the program started refused, a line above it names that command and its own code, such as `launch-deploy refused: bootstrap_readback_unconfirmed`. `break_child_refused` means that the command gave no reason that is safe to show. A code that ends in `_differs` names the part of a comparison that did not match, and the newest `refusal-….json` in the journal has the digests.

Start the same command again with the same files. It continues where it stopped, and never sends a registration twice or deploys twice. A signature that was not saved is made again from the same input. If it stopped before registration was opened, it makes a new plan in the next folder, such as `attempt-2`. Changed settings are refused.

If the network is lost, the program waits and goes on when it is back.

## How long registration is open

While registration is open, the service at Cloudflare holds the registrar key. It is open from the line “Opening registration” until “The registration service is closed.” Everything the program can compare is compared before that. Afterwards the service closes in each of these cases.

| What happens | When it closes |
| --- | --- |
| The registration is in a block | As soon as that is read from the chain |
| The registration is sent, but not in a block after 20 seconds | At once |
| Nothing is sent | The program starts to close 11 minutes after opening, so that it is closed after 15 |
| The program stops with an error | Before it ends |
| The program is killed, or its terminal is closed | A second process closes it within a few minutes. Its log is `attempt-1/guard.log` |
| The connection of the operator’s computer is lost | As soon as the connection is back |
| The operator’s computer is off or asleep | The service stops using the key 15 minutes after opening |

The last limit is inside the service. Opening writes an end time beside the key, and the service neither prepares nor sends a registration after it. The key itself stays in the service until it is closed, so start the same command again when the computer is back: it closes the service first.

Only a registration service that was created with this release has this limit. The tools of this release refuse an older one. Close it with the tools that opened it, and create a new service.

The page offers approval 2 for up to 3 minutes after the comparison, also while registration is still opening. If the opening then fails, the site may already be installed. Start the same command again: it compares and opens again, and the site registers without another signature.

If nothing was sent, the same command makes a new plan in the next folder, `attempt-2`, and opens registration again when the owner is ready. If something was sent, it waits for that result and never sends another. If the owner closed the setup page, ask them to open it again. If other sites use the same registration service, agree on the time with them first.

If the line “THE REGISTRATION SERVICE COULD NOT BE CLOSED” appears, run the printed `disarm` command until it answers `contained` or `closed`. It may be repeated, also after a change that was cut off. `arm_outcome_unknown_do_not_retry` means that opening never finished and the service holds no key. After `disarm_outcome_unknown_do_not_retry` something else changed the service: do not repeat it, and get help before the next registration.

If the program stops with `enrollment_change_interrupted` before approval 1, an earlier opening or closing was cut off. Go on with the setup that opened the service: start its command again, or run `disarm` with its request and review. Then start this one again.

After a lost reply from the deployment, follow [the handoff page](launch-break.md#if-a-reply-is-lost). After the deployment, revoke the creation token at Cloudflare. Nothing waits for that.

`timing.jsonl` in `directory` and in the last `attempt-…/journal/publishing-break` holds the duration of each part.
