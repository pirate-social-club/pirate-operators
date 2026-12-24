# Attended launch window

`harness/wizard-operator-launch.ts` runs one launch sitting in one fresh browser window on the operator's desktop. It pairs the setup, fills the private fields and stops with Connect wallet enabled. After that the owner alone works the setup tab. At the end it opens the finished site in a second tab and posts one song after the owner signs in.

It never clicks Connect wallet, an approval or anything in a wallet. It has no code that can enable Dance, review a recording or give a verdict.

Passing a check in this tool never invites the owner. It only permits the reviewer to consider an invitation. The reviewer gives every invitation.

## When to use this tool

Use this tool only with [stopped-host delivery](managed-install.md#stopped-host-delivery). It always expects the attended service to stop after Approval 2, and it pairs the same window a second time before Approval 3.

It does not work with [one attended session](managed-install.md#one-attended-session-on-a-fresh-host). For that method the owner uses an ordinary browser as described in [From a bare server to a working community site](../BARE-SERVER-GUIDE.md). There is one pairing, and nothing stops or restarts between Approval 2 and Approval 4.

Choose one method before the key agent starts. Never switch or combine them on the same installation.

## Before the sitting

The tool works only with a fresh setup. It has no resume option, because a saved setup can continue an approved installation as soon as the service starts. Before ready, one refused key, one failed DNS check or one failed signing check ends the run. If the name was already saved, this command will not accept that host again. Agree in advance whether such a host is replaced or finished by hand.

Check these on the launch desktop.

1. `npm ci` has been run at the root and in `apps/community-wizard`, and the Wizard app's Chromium is installed.
2. `TMPDIR` is the exact external path that `validateExternalTmpdir` in `harness/wizard-driver-protocol.ts` requires. Any other path ends as `invalid_tmpdir`.
3. Chromium can start with its sandbox. The tool never runs without it.
4. Password saving is off in the fresh profile. If the wallet does not offer the owner's usual passkey at Connect, stop and tell the reviewer. Do not switch accounts.
5. The handoff directory is new, empty, owned by the operator and has mode `0700`.

## The plan

The plan is one private JSON file with mode `0600`. The reviewer approves the SHA-256 of its bytes.

| Field | Value |
| --- | --- |
| `schema` | `pirate.wizard-launch-plan/1` |
| `communityName` | The exact community name |
| `signingOrigin` | The HTTPS origin of the signing helper |
| `trust` | The host issuer's public record, with `keyId` and `spki` |
| `hostPolicy` | The signed binding policy from host provisioning |
| `preflightBundleSha256` | SHA-256 of the reviewed preflight bundle for this Wizard address |
| `song` | `title`, `lyrics` and `files`. `files` has `mix`, `vocals` and `instrumental`, each with `bytes` and `sha256` |

The site address, community, publisher and installation come only from the signed host policy. The tool has no default or fallback for them.

The issuer key is part of the plan, so the signature alone does not show which host signed. Before approving the hash, the reviewer compares `trust` with the issuer record installed on the host.

The publisher address must be lowercase before the host policy is signed. Host provisioning also accepts mixed case, but this tool refuses it. Check this before the signature, because a correction needs a new signed policy.

The preflight bundle must describe this launch. Its `dns.hostname` must be the site, its `signingHelper.signingOrigin` must be the plan's signing origin, and its `wizard.origin` and `signingHelper.openerOrigin` must be the local Wizard address. Otherwise the run ends as `bundle_origin_mismatch`.

The mix, vocals and instrumental must each be an MP3 of at most 25 MiB and one hour. No other format is accepted, and renaming a file does not convert it. Export all three as MP3 before their sizes and hashes go into the plan. A new export is a different file, so it needs a new plan and a new approval.

The bundle and the three song files are checked before a window opens. A missing or different song file ends as `song_files_mismatch`. A pinned file that is not a whole MP3 ends as `song_files_not_mp3`. The drive checks the files again before it uploads and then reports `file_not_mp3`.

## Start

Use the operator checkout named in the launch order. The browser tool loads the provisioning evaluator from that checkout. It must match the installed release. Open the SSH forward on a fixed local port and start the attended boot. Then run the command with that port.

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

Never reload the setup tab. Some setup pages send their next step by themselves when they load. The tool reloads the tab once, for the second pairing, behind its own guard.

## The DNS hold

The TXT value exists only after the tool has saved the domain. The answer tool below shows the hold, and `dns.json` in the handoff directory holds the record to publish.

The hold can wait as long as the domain challenge lasts, which is seven days. The paired session lasts 30. This is a technical limit and not a deadline for the owner.

The tool clicks Check only once, and a failed check ends the run. Before answering, confirm both of these.

1. The address record points only to this host.
2. The TXT record can be read from the host itself, not only from the desktop.

Then use the stock command with a receipt of what DNS returned.

```bash
node harness/wizard-driver-handoff-cli.ts dns-ready --handoff-dir HANDOFF_DIRECTORY \
  --checkpoint CHECKPOINT --receipt RECEIPT_FILE
```

The receipt has `hostname`, `txtName`, `txtValue`, `serverIpv4` and `routingAddresses`. Take them from the DNS answer, not from the request.

## A stale safe block at the wallet page

The wallet page checks signing as soon as it opens. If the service answers that the safe block is stale, the page repeats the check by itself until a newer block arrives.

The tool allows one repeat per stale reply and reads the setup state before each repeat. It waits up to 600 seconds for Connect wallet. If the block stays stale, the run ends as `step_timeout`.

No other request may be repeated. Any other failed answer ends the run as `signing_unavailable`. A failure in the first moment can be reported as `speech_rejected`, so read the host's own record before blaming the speech key.

## Answering

The tool prints one JSON event per line. A `hold` event names its `step`, `request` and `checkpoint`. This command shows the question that is waiting, also after the output was lost.

```bash
node harness/wizard-operator-answer.ts HANDOFF_DIRECTORY
```

Give the answer as one JSON object on stdin.

```bash
node harness/wizard-operator-answer.ts HANDOFF_DIRECTORY REQUEST CHECKPOINT
```

A `recheck` event says why an answer or check was refused. The question is asked again with a new request and checkpoint unless the outcome is `pairing_unconfirmed`. That ends pairing and leaves only the stop question.

## Holds after the DNS hold, in order

All answers below are `true` unless another value is shown.

| Step | Answer fields | Answer only when |
| --- | --- | --- |
| `preflight`, green | `firstRecorded`, `secondRecorded`, and `evaluatedAtIso` copied from the report | Both reports are recorded |
| `preflight`, not green | `again` | The cause is fixed. The preflight then runs again |
| `connected` | `ownerConnected` | The reviewer invited Connect and the owner has finished it |
| `prepared` | `signersCompared`, `gasBalanceWei` | Both signer addresses match the launch record. Enrollment is not armed |
| `before-install` | `enrollmentArmed`, `enrollmentId` | Approval 1 is done, enrollment is armed for this ID, and a fresh `observe` shows nothing else changed |
| `before-delivery` | `windowLeftOpen`, `enrollmentClosed` | Approval 2 is done, the registration is safe, and enrollment is disarmed and observed as closed |
| `pair-again` | The new pairing code, with `--code` | Stopped-host delivery is done, the service has restarted and the forward is open again |
| `before-publishing` | `deliveryRecorded`, `agentStartedFirst`, `termsCompared` | Delivery is recorded, the key agent started first, and the limits and dates under Details match the accepted terms |
| `before-activation` | `batchCompared` | Approval 3 is done and the saved batch matches the launch plan |
| `setup-finished` | `setupFinished`, `walletWindowsClosed`, `attachPassed`, `healthPassed` | Approval 4 is done, the page says setup is finished, and `attach` and `health` have passed after it |
| `confirm-top-up` | `publisherFunded`, `siteStarted` | The publisher is funded and the main unit serves the site. The site tab opens after this |
| `signed-in` | `ownerSignedIn`, `noPromptOpen` | The owner signed in on the community page |
| `confirm-start` | `intendedOwnerSignedIn`, `publisherFunded`, `noEarlierAttempt`, and `handle` | Everything is ready for the one post |
| `after-drive` | `again`, as `true` or `false` | Only asked when Post was certainly never clicked |
| `finish` | One of the endings below | The owner agrees that the sitting is over |

At `prepared`, the answer tool prints the `controller` and `publisher` addresses. Compare both with the launch record. The page shows the community name, its address and the connected wallet, which is the `controller`.

`enrollmentId` and `gasBalanceWei` are strings. The enrollment ID is in the file of an earlier question, `prepared-1.json`, in the handoff directory. Read the balance from the chain. Never ask the owner for it. `handle` is `names_not_configured` or `handle_already_settled`. To stop at `confirm-start`, answer `{"stop": true}`.

Plan and arm only after Approval 1, while `before-install` is waiting. An answer to `prepared` that contains `enrollmentArmed` is refused. Until arming, the owner's page shows “Waiting for registration to open”, and `before-install` refuses with `registration_closed`. The page reads the change within 15 seconds and then offers Approval 2 by itself, but the owner still waits for the invitation. `registration_service_outdated` means that the enrollment service must be upgraded first.

While enrollment is armed, `observe` reports `prepared`. Only the reply to `arm-service` reports `armed`. If disarming answers `disarm_outcome_unknown` or `origin_unconfirmed_preserve_journal`, the service may still be open: repeat the same command until it answers `contained` or `closed`. After `disarm_outcome_unknown_do_not_retry` do not repeat it, and tell the reviewer.

## Before Connect, Approvals 1 through 4 and site sign-in

1. Finish the check that belongs to the hold.
2. Use the separate safe-block check in the launch order. Run `connect` for Connect and Approvals 1 and 2, then `prompt` for Approvals 3 and 4 and site sign-in. The browser tool does not check the age for an invitation.
3. Before Approvals 1 and 2, run the answer tool once more and read `secondsLeft`. Approval 1 needs 900 seconds and Approval 2 needs 600. Below 900 before Approval 1, the page waits for the end of the approval and renews it by itself, and the answer tool says `approval_renewing`. Answer the same question again once the page offers Approval 1. The wait in item 2 uses up this time, so an earlier reading does not count.
4. Report both numbers to the reviewer, who then invites the owner or holds.

For Approval 1, the answer tool shows the time while the next question, `before-install`, is waiting. For Approval 2, it shows it while `before-delivery` is waiting.

With a policy of 30 days there is time for a pause after Approval 1. With a short one, invite Approval 1 as early as possible. Planning, review and arming now follow it, and `before-install` still needs 600 seconds after them. If Approval 1 is invited with only 900 seconds left, just 300 remain for all of that. In the recorded runs `plan` took 51 seconds and `arm-service` up to 142, without the review between them.

The approval time starts when the owner connects. Before Connect is invited, have everything ready for the signer comparison, the balance read, the safe-block check and arming, so that they can be done without delay.

## The restart before Approval 3

This restart belongs to stopped-host delivery. Do not follow this section in a single attended session.

After `before-delivery` passes, the tool locks the setup tab. A click there sends nothing until the second pairing succeeds.

Stop the attended service by the host runbook, not with `systemctl stop`. When the service stops, the private boot terminal ends and the SSH forward is released. Both are expected. The browser window stays open and shows a page that cannot load.

1. Confirm that delivery is recorded and the key agent runs again.
2. Open a new private terminal for the attended boot.
3. Open the forward again on the same local port. The tool is tied to that address and refuses any other.
4. Start the attended boot and send the new code with `--code`.

At `pair-again`, `connection_lost` means the tool stopped before clicking Connect. Only in that case can the operator submit the same unused code once the forward works. Never reuse a code after any other result. For an expired or refused code, type `pair` in the attended boot terminal and press Enter. It prints a fresh 24-hour code without another restart. Never request a code after `pairing_unconfirmed`.

If the tool cannot establish the result of the click, `pairing_unconfirmed` closes the remaining write permissions. The tool asks for no further code. Keep `finish` open and report the stop to the reviewer. It accepts only `hard_stop`.

The tool accepts the second pairing only when the page opens at Turn on publishing with the same plan, controller and consumed registration. That keeps an unfinished installation from being taken for a finished one. It cannot stop the service itself from continuing an approved installation when it starts, so do not restart the service before `before-delivery` has passed.

## Approval 3

The owner presses Approve once. That press fixes the limits and dates and asks the wallet to sign them, so the comparison comes first.

1. Open Details on the page. It shows the limits and dates that were delivered. Opening it saves and sends nothing.
2. Compare every limit and date with the accepted terms. Then answer `before-publishing`.
3. When that passes, the reviewer may invite Approval 3.

`publishing_not_delivered` means that the page does not have the terms yet, and `publishing_not_valid_now` that their dates have not started or have ended.

The page stops before the signature if the saved terms differ from the ones it showed. The tool keeps a digest of the terms at step 2. If the approved limits, dates or request differ from it, `before-activation` and `setup-finished` refuse with `publishing_terms_changed`.

## Stops that cannot clear

Only `hard_stop` remains in these cases. After `pairing_unconfirmed`, `finish` replaces `pair-again`.

| Situation | Where it stops |
| --- | --- |
| The approval ended and the host cannot renew it, or it was signed too late | `connected` or `prepared`, `approval_expired` |
| Fewer than 900 seconds remain before Approval 1 and the host does not renew it | `prepared`, `approval_time_short` |
| Approval 1 is signed, but less than 600 seconds remain | `before-install`, `approval_time_short` |
| The enrollment is another one than `prepared` accepted, or its approval ends earlier | `before-install`, `identity_mismatch` |
| The second pairing may have used the code and its outcome is unknown | `finish`, `pairing_unconfirmed` |
| Approve is pressed for Approval 3 before the restart | `before-delivery` or `pair-again`, `publishing_too_early` |
| Approve is pressed for Approval 3 before `before-publishing` passes | `before-publishing`, `publishing_too_early` |
| Approved terms differ from the compared ones | `before-activation`, `publishing_terms_changed` |
| The activation is sent before it is cleared | `before-activation`, `setup_not_at_this_step` |

The community is already registered only in the cases from `before-delivery` onward. A recorded hard stop removes the browser profile, so in those cases the reviewer decides how setup will continue before that answer is given.

## Endings

| Ending | Fields |
| --- | --- |
| `hard_stop` | `ownerAgreed`, `songSettled`, `verdictSettled` and `enrollmentDisarmed` are `true`. `signedOut` is `true` or `false` |
| `song_posted` | `ownerAgreed`, `songPublished` and `signedOut` are `true`. `danceEnabled` and `verdictStored` are `false` |

Put the name in `ending`. A hard stop can be given at every question after ready, including `after-drive`. The one exception is `confirm-start`, where `stop` ends the drive first. Something that never happened counts as settled, and a service that was never armed counts as disarmed.

`song_posted` is offered whenever Post may have been clicked. That does not prove publication. If the drive event does not say `completed`, check the song in the launch record before answering `songPublished`. Never post again to find out.

## When it stops

| Exit code | Meaning |
| --- | --- |
| 0 | A recorded ending. The profile was removed |
| 1 | Cleanup failed |
| 2 | Invalid arguments, plan or private input. Nothing was opened |
| 3 | Stopped before ready. Any profile was removed |
| 4 | Stopped after ready without an ending. The profile was kept |

After exit code 4, the profile path is in `profile.json` in the handoff directory. Nothing can attach to that profile again. Tell the reviewer, check whether enrollment is armed, and keep the directory.

## Tests

The default tests use simulated pages and no outside network.

```bash
node --test test/wizard-operator-*.test.ts
```

The loopback tests use real headless Chromium with synthetic pages. This entry needs no environment variable of its own, so the lab's ordinary test action can run it. It is outside the default test folders, and it keeps the headed tests off.

```bash
node --test test/lab/wizard-operator-launch-browser.ts
```

The headed tests open real windows on the launch desktop, with its `TMPDIR`. Never run them on the lab.

```bash
WIZARD_OPERATOR_PAIR_HEADED=1 node --test test/wizard-operator-*.test.ts
```

This command runs four headed tests. The two in `wizard-operator-launch.test.ts` must pass on the launch desktop before the sitting. Record all four results for the exact revision, or state which were not run. This guide does not claim that any of them has passed.

None of these tests proves the live site's controls, a real wallet, a passkey or the real host.
