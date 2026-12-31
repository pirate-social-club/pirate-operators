# Setup with one start

The operator starts one program before the setup page is opened. It does the operator’s part of steps 8 and 9 of the [bare server guide](../BARE-SERVER-GUIDE.md) and ends when publishing is healthy. No second person has to compare digests: the program compares every record itself, and the owner sees the address, the wallet and the limits in the approvals. It has completed two installs on a test server, the second on 24 December 2026 in 470 seconds from pairing to the first healthy answer, with a program that answered for the owner. [Timed install](timed-install.md) has every command from an empty server to the open site.

This program cannot open registration for a site with a Handshake main address. Open it by hand and use [the publishing handoff](launch-break.md), as [the guide](../BARE-SERVER-GUIDE.md#a-handshake-main-address-needs-the-handoff-program) describes.

| While the owner | The program |
| --- | --- |
| is not there yet | checks the operator tools, the files in the settings, the login and the registration service, and says when the page can be opened |
| enters the name, the keys and the DNS record | waits |
| gives approval 1 | plans the registration, compares address, wallets and community with the settings, and opens it. One process plans and opens: it opens only when the program names the plan it compared, and ends without opening if the program stops or a minute passes |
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

After `registration_work_unresolved` or `registration_claim_unresolved`, do not start it again. Follow [If registration is unresolved](#if-registration-is-unresolved). For other stops, follow any instruction to close registration first. Then start the same command with the same files. It continues where it stopped, and never sends a registration twice or deploys twice. A signature that was not saved is made again from the same input. Changed settings are refused.

If it stopped after approval 1 and before registration was opened, the main address decides. With an ordinary web address, it makes a new plan in the next folder, such as `attempt-2`. With a Handshake name as the main address (`hostnameMode` is `hns-primary`), it does so only while the attempt has no `request.json`. Once that file exists, it stops with `registration_work_unresolved`, even if nothing was opened.

If the network is lost, the program waits and goes on when it is back.

## If registration is unresolved

| Code | What it means |
| --- | --- |
| `registration_work_unresolved` | No signed registration is known, but a request may still be in progress. Or the records of an earlier attempt do not show that it can be set aside |
| `registration_claim_unresolved` | The registration service holds the community and installation IDs for this request, but has no registration operation for them |

A request that the service accepted before it was closed can still claim the registration until the end time of that opening, 15 minutes after `arm-service` started. Closing the service, an empty answer or an earlier `prepared` does not prove that it has ended. So with a Handshake main address the program does not replace such an attempt. A person can do it by hand, in this order only.

After `disarm` answers `contained`, wait until 20 minutes after the last `arm-service` command ended, then run `observe` with the old `REQUEST` and `REVIEW`: only if it says `prepared` may you correct the list with `site-apply` if needed and open once more with a new journal and a new `plan`; after any other answer do not open again and ask the reviewer.

The program runs `arm-service` itself. Count the 20 minutes from its line “The registration service is closed.”, or from the `contained` of a `disarm` by hand. Both come later than the end of `arm-service`. `ATTEMPT` is the folder of the attempt that was opened, such as `attempt-1` in `directory`.

```sh
REQUEST="$ATTEMPT/request.json"
REVIEW="$(jq -er .review "$ATTEMPT/review.json")"
node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"
```

Run it also if the program has already closed the service. It then changes nothing and answers `contained` again. After an opening that was never confirmed it gives another answer, and the reviewer decides. When the 20 minutes have passed:

```sh
node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"
```

After `prepared`, [the reference](../BARE-SERVER-REFERENCE.md#open-registration-again-for-a-primary-handshake-site) has the commands for the list and the new opening. Write the new request and journal outside `directory`. From then on the work goes on by hand, with step 8 of the [guide](../BARE-SERVER-GUIDE.md#approval-2-install-on-this-server) and not with this program. In every other case, the following steps apply.

1. Stop. If the launcher reported that it could not close registration, follow the printed `disarm` instruction [below](#how-long-registration-is-open) first. In an intact attempt folder, the launcher writes `opened.json` before trying to open registration. Without that file it did not try to open in this attempt. If the file exists, confirm “The registration service is closed.” or check `journal/publishing-break/closed.json` in the same attempt. If `opened` is `false` in that record, the opening was never confirmed. If the records are incomplete or disagree, keep the attempt on hold.
2. Keep the whole `directory` as it is, with every attempt and journal. Do not delete, move or add a file, such as `unused.json`. Do not go round the stop with a new `directory`, or with a new request or journal by hand, except in the order above.
3. Tell the reviewer the code and the name of the attempt folder, and ask for reconciliation of the original request. Keep the files and the output of commands private.
4. Keep the closed registration service unchanged until `observe` has said `prepared` in the order above, or until the reviewer finishes checking the original. Do not reopen or update it, even for another site. The launcher and `observe` compare the Worker with the version left after closing. A mismatch stops the check with `enrollment_worker_changed`.

If registration was opened in that attempt, the reviewer can have the original looked up with [`observe`](enrollment-origin-cli.md#operator-sequence), using `request.json` and the review in `review.json` of that same attempt. It sends no registration, and may add its own evidence to the journal. `signed`, `dispatched`, `confirming`, `safe` or `closed` means that a signed original is recorded. `signed` does not prove that it was sent. `prepared` settles something only in the order above, after the 20 minutes. `unprepared`, `planned`, `claim-unresolved` and a refusal settle nothing.

Once a signed original is recorded, and the reviewer agrees, start the same command again with the same files. If the last attempt is the one that was opened, and it has no `unused.json`, the program follows exactly that original and does not open registration again. Otherwise it stops again.

No command clears the held IDs or a gas reservation, sets such an attempt aside, or finishes a request without a signed original. If reconciliation finds none, and `observe` did not say `prepared` in the order above, this setup stays stopped.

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

If a signed registration is recorded, the same command follows that original, waits for its result and never sends another. If none is recorded, the main address decides. With an ordinary web address, the same command makes a new plan in the next folder, such as `attempt-2`, and opens registration again when the owner is ready. With a Handshake main address, it makes no new plan after an opening, also if the opening was never confirmed. It stops, and [If registration is unresolved](#if-registration-is-unresolved) applies. If the owner closed the setup page, ask them to open it again. If other sites use the same registration service, agree on the time with them first.

If the line “THE REGISTRATION SERVICE COULD NOT BE CLOSED” appears, run the printed `disarm` command until it answers `contained` or `closed`. It may be repeated, also after a change that was cut off. `arm_outcome_unknown_do_not_retry` means that opening never finished and the service holds no key. After `disarm_outcome_unknown_do_not_retry` something else changed the service: do not repeat it, and get help before the next registration.

If the program stops with `enrollment_change_interrupted` before approval 1, an earlier opening or closing was cut off. Go on with the setup that opened the service: start its command again, or run `disarm` with its request and review. Then start this one again.

After a lost reply from the deployment, follow [the handoff page](launch-break.md#if-a-reply-is-lost). After the deployment, revoke the creation token at Cloudflare. Nothing waits for that.

`timing.jsonl` in `directory` and in the last `attempt-…/journal/publishing-break` holds the duration of each part.
