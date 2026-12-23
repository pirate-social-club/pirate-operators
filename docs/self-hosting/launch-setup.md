# Setup with one start

The operator starts one program when the setup page is open. It does the operator’s part of steps 8 and 9 of the [bare server guide](../BARE-SERVER-GUIDE.md) and ends before approval 4. No second person has to compare digests: the program compares every record itself, and the owner sees the address, the wallet and the limits in the approvals. This path has not run on a real server yet. [Timed install](timed-install.md) has every command from an empty server to the open site.

| While the owner | The program |
| --- | --- |
| enters the name, the keys and the DNS record | checks the operator tools, the files in the settings, the login and the registration service |
| gives approval 1 | compares address, wallets and community with the settings, plans the registration and opens it |
| gives approval 2 | reads the registration, closes the service, signs, packages, deploys, prepares and seals the databases, and hands the result to the server |
| reviews the limits and gives approval 3 | attaches publishing and checks its health |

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

Start the same command again with the same files. It continues where it stopped, and never repeats a registration, a signature or a deployment. Changed settings are refused.

Registration is open from the line “Registration is open” until “The registration service is closed.” The program prints the command that closes it by hand. If there is no registration 15 minutes after opening, the program closes the service and stops. The same command then makes a new plan and opens it again when the owner is ready. If other sites use the same registration service, agree on the time with them first.

After a lost reply from a signature or the deployment, follow [the handoff page](launch-break.md#if-a-reply-is-lost). After the deployment, revoke the creation token at Cloudflare. Nothing waits for that.

`timing.jsonl` in `directory` and in `attempt-1/journal/publishing-break` holds the duration of each part.
