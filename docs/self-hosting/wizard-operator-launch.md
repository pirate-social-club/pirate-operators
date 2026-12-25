# Desktop tool for stopped-host delivery

`harness/wizard-operator-launch.ts` takes an owner through one setup in one new browser window on the operator's desktop. It pairs the setup, fills in the private fields and stops when Connect wallet can be pressed. From there only the owner works in that tab. At the end it opens the finished site in a second tab and posts one song after the owner has signed in.

A normal setup does not use this tool. [The guide](../BARE-SERVER-GUIDE.md#open-the-wizard) uses an ordinary browser and [one attended session](managed-install.md#one-attended-session-on-a-fresh-host), with one pairing and no restart. This tool always expects the attended service to stop after approval 2, and it pairs the same window a second time before approval 3. So it works only with [stopped-host delivery](managed-install.md#stopped-host-delivery). Choose one method before the key agent starts, and never switch.

The tool never clicks Connect wallet, an approval or anything in a wallet. It cannot enable Dance, review a recording or give a verdict. A check that passes here does not invite the owner. The reviewer gives every invitation.

## Before you start

The tool is not in the [operator tools](operator-tools.md). It runs from a source checkout of the installed release, with the packages installed at the root and in `apps/community-wizard`, and with the Wizard's Chromium.

1. `TMPDIR` must be the one path on an external volume that `validateExternalTmpdir` in `harness/wizard-driver-protocol.ts` accepts. Any other path ends as `invalid_tmpdir`. In practice the tool runs on one workstation only.
2. Chromium must start with its sandbox. The tool never runs without it.
3. If the wallet does not offer the owner's usual passkey at Connect, stop and tell the reviewer. Do not switch accounts.
4. The handoff directory is new, empty, owned by the operator and has mode `0700`.
5. The two headed tests in `test/wizard-operator-launch.test.ts` pass on this desktop: `WIZARD_OPERATOR_PAIR_HEADED=1 node --test test/wizard-operator-launch.test.ts`. They open real windows.

The tool works only with a setup that nobody has touched. It has no resume option, because a saved setup can continue an approved installation as soon as the service starts. Before ready, one refused key, one failed DNS check or one failed signing check ends the run. If the name was already saved, the tool does not accept that host again. Agree in advance whether such a host is replaced or finished by hand.

## The plan

The plan is one private JSON file with mode `0600`. The reviewer approves the SHA-256 of its bytes.

| Field | Value |
| --- | --- |
| `schema` | `pirate.wizard-launch-plan/1` |
| `communityName` | The exact community name |
| `signingOrigin` | The HTTPS origin of the signing site |
| `trust` | The host issuer's public record, with `keyId` and `spki` |
| `hostPolicy` | The signed binding policy from host provisioning |
| `preflightBundleSha256` | SHA-256 of the reviewed preflight bundle for this Wizard address |
| `song` | `title`, `lyrics` and `files`. `files` has `mix`, `vocals` and `instrumental`, each with `bytes` and `sha256` |

The site address, community, publisher and installation come only from the signed host policy. The issuer key is part of the plan, so the signature alone does not show which host signed. Before approving the hash, the reviewer compares `trust` with the issuer record installed on the host.

The publisher address must be lowercase before the host policy is signed. Host provisioning also accepts mixed case, but this tool refuses it, and a correction needs a new signed policy.

In the preflight bundle, `dns.hostname` must be the site, `signingHelper.signingOrigin` the plan's signing origin, and `wizard.origin` and `signingHelper.openerOrigin` the local Wizard address. Otherwise the run ends as `bundle_origin_mismatch`.

The mix, vocals and instrumental must each be a whole MP3 of at most 25 MiB and one hour. Renaming a file does not convert it. A new export is a different file, so it needs a new plan and a new approval. The files are checked before a window opens (`song_files_mismatch`, `song_files_not_mp3`) and again before the upload (`file_not_mp3`).

## Start

Open the SSH forward on a fixed local port and start the attended boot. Then run the command with that port.

```bash
node harness/wizard-operator-launch.ts --origin http://127.0.0.1:PORT \
  --plan /abs/private/launch-plan.json --approval PLAN_SHA256
```

Pipe one JSON object to its stdin from a secret source. Do not save it as a file.

| Field | Value |
| --- | --- |
| `setup` | `pairingCode`, `handoffDirectory`, `filebaseKey` and `elevenLabsKey` |
| `files` | Absolute paths of `mix`, `vocals` and `instrumental` |
| `preflightBundle` | Absolute path of the reviewed bundle |
| `tester` | `on_hold` |

Right after pairing, the tool compares the host's publisher with the signed policy. A different publisher stops the run before the name or a key is entered. The host shows its community and installation only after Connect, so those are checked then.

Never reload the setup tab. Some setup pages send their next step by themselves when they load. The tool reloads the tab once, for the second pairing.

## The DNS hold

The TXT value exists only after the tool has saved the domain. The answer tool below shows the hold, and `dns.json` in the handoff directory holds the record to publish. The hold can wait for seven days, as long as the domain challenge lasts.

The tool clicks Check only once, and a failed check ends the run. Before answering, confirm that the address record points only to this host, and that the TXT record can be read from the host itself. Then give the answer with a receipt of what DNS returned.

```bash
node harness/wizard-driver-handoff-cli.ts dns-ready --handoff-dir HANDOFF_DIRECTORY \
  --checkpoint CHECKPOINT --receipt RECEIPT_FILE
```

The receipt has `hostname`, `txtName`, `txtValue`, `serverIpv4` and `routingAddresses`. Take them from the DNS answer, not from the request.

## Answering

The tool prints one JSON event per line. A `hold` event names its `step`, `request` and `checkpoint`. The first command shows the question that is waiting, also after the output was lost. The second takes the answer as one JSON object on stdin.

```bash
node harness/wizard-operator-answer.ts HANDOFF_DIRECTORY
node harness/wizard-operator-answer.ts HANDOFF_DIRECTORY REQUEST CHECKPOINT
```

A `recheck` event says why an answer or check was refused. The question is asked again with a new request and checkpoint. Only `pairing_unconfirmed` ends pairing and leaves nothing but the stop question.

## Holds after the DNS hold, in order

All answers below are `true` unless another value is shown.

| Step | Answer fields | Answer only when |
| --- | --- | --- |
| `preflight`, green | `firstRecorded`, `secondRecorded`, and `evaluatedAtIso` copied from the report | Both reports are recorded |
| `preflight`, not green | `again` | The cause is fixed. The preflight then runs again |
| `connected` | `ownerConnected` | The reviewer invited Connect and the owner has finished it |
| `prepared` | `signersCompared`, `gasBalanceWei` | Both signer addresses match the launch record. Registration is not open |
| `before-install` | `enrollmentArmed`, `enrollmentId` | Approval 1 is done, registration is open for this ID, and a fresh `observe` shows nothing else changed |
| `before-delivery` | `windowLeftOpen`, `enrollmentClosed` | Approval 2 is done, the registration is safe, and `observe` says `closed` |
| `pair-again` | The new pairing code, with `--code` | Stopped-host delivery is done, the service has restarted and the forward is open again |
| `before-publishing` | `deliveryRecorded`, `agentStartedFirst`, `termsCompared` | Delivery is recorded, the key agent started first, and the limits and dates under Details match the accepted terms |
| `before-activation` | `batchCompared` | Approval 3 is done and the saved batch matches the launch plan |
| `setup-finished` | `setupFinished`, `walletWindowsClosed`, `attachPassed`, `healthPassed` | Approval 4 is done, the page says setup is finished, and `attach` and `health` have passed after it |
| `confirm-top-up` | `publisherFunded`, `siteStarted` | The publisher is funded and the main unit serves the site. The site tab opens after this |
| `signed-in` | `ownerSignedIn`, `noPromptOpen` | The owner signed in on the community page |
| `confirm-start` | `intendedOwnerSignedIn`, `publisherFunded`, `noEarlierAttempt`, and `handle` | Everything is ready for the one post |
| `after-drive` | `again`, as `true` or `false` | Only asked when Post was certainly never clicked |
| `finish` | One of the endings below | The owner agrees that the sitting is over |

At `prepared`, the answer tool prints the `controller` and `publisher` addresses. Compare both with the launch record. `gasBalanceWei` is a string. Read the balance from the chain and never ask the owner for it. An answer to `prepared` that contains `enrollmentArmed` is refused.

`enrollmentId` is a string too. The file of an earlier question, `prepared-1.json` in the handoff directory, has it. `handle` is `names_not_configured` or `handle_already_settled`. To stop at `confirm-start`, answer `{"stop": true}`.

[Plan and open registration](enrollment-origin-cli.md) only after approval 1, while `before-install` is waiting. Until then that step refuses with `registration_closed`. The page then offers approval 2 by itself, but the owner still waits for the invitation. `registration_service_outdated` means that the registration service must be upgraded first.

## Before each invitation

1. Finish the check that belongs to the hold.
2. Run [the safe-block check](launch-commands.md#safe-block-age): `setup` before Connect and before each approval, and `prompt` before the sign-in on the site. The browser tool does not check the age for an invitation. If the block is stale when the wallet page checks signing, the page repeats the check, and the run ends as `step_timeout` after 600 seconds.
3. Before approvals 1 and 2, run the answer tool once more and read `secondsLeft`. Approval 1 needs 900 seconds and approval 2 needs 600. Below 900 before approval 1, the page waits for the end of the approval and renews it by itself, and the answer tool says `approval_renewing`. Answer the same question again once the page offers approval 1.
4. Report both numbers to the reviewer, who then invites the owner or holds.

For approval 1, the answer tool shows the time while `before-install` is waiting. For approval 2, it shows it while `before-delivery` is waiting. Planning, the review and opening registration lie between the two, so with a short policy invite approval 1 as early as possible. The approval time starts when the owner connects, so prepare the signer comparison, the balance and the registration request before that.

Another failed answer at the wallet page ends the run as `signing_unavailable`. A failure in the first moment can be reported as `speech_rejected`, so read the host's own record before blaming the speech key.

## The restart before approval 3

After `before-delivery` passes, the tool locks the setup tab. A click there sends nothing until the second pairing succeeds.

[Stop the attended service](host-setup.md#9-stop-the-attended-service) with the setup command and `--stop-attended`, not with `systemctl stop`. The private boot terminal ends and the SSH forward is released. Both are expected. The browser window stays open and shows a page that cannot load.

1. Confirm that delivery is recorded and the key agent runs again.
2. Open a new private terminal for the attended boot.
3. Open the forward again on the same local port. The tool is tied to that address and refuses any other.
4. Start the attended boot and send the new code with `--code`.

At `pair-again`, `connection_lost` means the tool stopped before clicking Connect. Only in that case can the operator submit the same unused code once the forward works. Never reuse a code after any other result. For an expired or refused code, type `pair` in the attended boot terminal and press Enter. It prints a fresh 24-hour code without another restart.

If the tool cannot establish the result of the click, it reports `pairing_unconfirmed` and asks for no further code. Never request one after that. Keep `finish` open and report the stop to the reviewer. It accepts only `hard_stop`.

The tool accepts the second pairing only when the page opens at Turn on publishing with the same plan, controller and consumed registration. It cannot stop the service itself from continuing an approved installation when it starts, so do not restart the service before `before-delivery` has passed.

## Approval 3

The owner presses Approve once. That press fixes the limits and dates and asks the wallet to sign them, so the comparison comes first.

1. Open Details on the page. It shows the limits and dates that were delivered. Opening it saves and sends nothing.
2. Compare every limit and date with the accepted terms. Then answer `before-publishing`.
3. When that passes, the reviewer may invite approval 3.

`publishing_not_delivered` means that the page does not have the terms yet, and `publishing_not_valid_now` that their dates have not started or have ended. The tool keeps a digest of the compared terms. If the approved limits, dates or request differ from it, `before-activation` and `setup-finished` refuse with `publishing_terms_changed`.

## Stops that cannot clear

Only `hard_stop` remains in these cases.

| Situation | Where it stops |
| --- | --- |
| The approval ended and the host cannot renew it, or it was signed too late | `connected` or `prepared`, `approval_expired` |
| Fewer than 900 seconds remain before approval 1 and the host does not renew it | `prepared`, `approval_time_short` |
| Approval 1 is signed, but less than 600 seconds remain | `before-install`, `approval_time_short` |
| The registration is another one than `prepared` accepted, or its approval ends earlier | `before-install`, `identity_mismatch` |
| The second pairing may have used the code and its outcome is unknown | `finish`, `pairing_unconfirmed` |
| Approve is pressed for approval 3 before the restart | `before-delivery` or `pair-again`, `publishing_too_early` |
| Approve is pressed for approval 3 before `before-publishing` passes | `before-publishing`, `publishing_too_early` |
| Approved terms differ from the compared ones | `before-activation`, `publishing_terms_changed` |
| The activation is sent before it is cleared | `before-activation`, `setup_not_at_this_step` |

The community is already registered only in the cases from `before-delivery` onward. A recorded hard stop removes the browser profile, so in those cases the reviewer decides how setup will continue before that answer is given.

## Endings

| Ending | Fields |
| --- | --- |
| `hard_stop` | `ownerAgreed`, `songSettled`, `verdictSettled` and `enrollmentDisarmed` are `true`. `signedOut` is `true` or `false` |
| `song_posted` | `ownerAgreed`, `songPublished` and `signedOut` are `true`. `danceEnabled` and `verdictStored` are `false` |

Put the name in `ending`. A hard stop can be given at every question after ready, including `after-drive`. The one exception is `confirm-start`, where `stop` ends the drive first. Something that never happened counts as settled, and a service that was never opened counts as disarmed.

`song_posted` is offered whenever Post may have been clicked. That does not prove publication. If the drive event does not say `completed`, look for the song on the site before answering `songPublished`. Never post again to find out.

| Exit code | Meaning |
| --- | --- |
| 0 | A recorded ending. The profile was removed |
| 1 | Cleanup failed |
| 2 | Invalid arguments, plan or private input. Nothing was opened |
| 3 | Stopped before ready. Any profile was removed |
| 4 | Stopped after ready without an ending. The profile was kept |

After exit code 4, the profile path is in `profile.json` in the handoff directory. Nothing can attach to that profile again. Tell the reviewer, check whether registration is open, and keep the directory.
