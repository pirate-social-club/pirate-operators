# Linux Web2 State-Preserving Upgrade and Restore Runbook

This runbook covers the installed Linux Web2 upgrade CLI (`deploy/linux/web2-upgrade-cli.ts`), the single operator boot selector (`deploy/linux/web2-service-boot.ts`), and pre-migration backup restore (`--action restore-backup`) for same-schema upgrades and bounded reviewed schema upgrades (`0022_dance_private_practice.sql`, `0023_dance_private_verdict_release.sql`, `0024_reward_claim_expiry.sql`, and `0028_study_grader_v5.sql`, where `0024` adds `reward_offers.settled_at` and stamps existing settled rows with the migration grace timestamp, and `0028` rebuilds `study_attempts` with every saved attempt so that it also accepts Study grader v5).

### Skipping releases

An upgrade may append any unbroken tail of the reviewed migrations in one step, so an installation need not take each release in turn. The list is `REVIEWED_APPEND_ONLY_MIGRATIONS` in `deploy/linux/web2-append-only-migrations.ts`: `0022`, `0023`, `0024` and `0028` to `0032`, each with its digest, the table it changes and what it needs. The installed ledger must be an unchanged beginning of the new one. A migration may be left out only when the release does not have its feature at all, because nothing can be added before an installed migration later. Otherwise the upgrade refuses with `web2_upgrade_unreviewed_migration_append_profile`; build the release with every option, as the public ones are. A site from a public release always has every part, but a site from a custom build that left parts out may never be able to take a public release. A new migration needs one more row in that list, also for paid Live. A row that names no `feature` is required on every site. A row can name the columns that it adds to one table; any other change of an existing table needs its own reviewed check in that file and in `web2-initialization.ts`.

### Enabling Live after Study v5

For an installation whose migration ledger ends at the reviewed `0028_study_grader_v5.sql` and has no earlier Live migrations, a Live-enabled release appends `0029_live.sql`. It adds the Live tables and indexes without rebuilding existing tables. A fresh Web2 release with Study v5 and Live uses the same sequence. The operator must also enable Live in the signed policy and provision the required service settings.

For a combined Live and Quicknet testnet release, review the migration
profile `live-quicknet-after-study-v1`. It requires the existing manual
rewards, closure snapshot and claim expiry migrations and the Study v5 ledger described
above. It appends `0029_live.sql` and `0030_quicknet.sql` together. The
second migration adds two nullable columns to `reward_inventory` and creates
the empty `reward_anchor_slots` table. Check the ordered pair and schema
equivalence in the preparation output. Check the inherited Dance selection
in the offline Live plan under `migrationTransition.requiresPrivateDance`. Scope the
independent approval to this profile. A database that already has Live
appends `0030_quicknet.sql` alone, under the profile `append-0030-v1`. Quicknet
is refused before Live, because Live could then never be added. Enabling either
service still requires its own signed settings and operating checks.

Keep installations that already applied `0025` through `0027` on their existing migration history. The upgrade rejects a mixed ledger. Never rename migrations or edit the ledger to force a match. For an unchanged scheduler interval, use the verified pre-migration backup and restore procedure below to return to the earlier schema after applying `0029`.

### Upgrading an installation with paid Live

A paid installation can move to a later release only while it keeps the same Live
graph and the same origins. The successor must carry an identical signed Live
selection: paid owner, host wallet, writer URL, gateway URL, both payment readers
in the same order, and the same key and token file paths. `graph.allowedOrigins`
must also be identical, so an upgrade that needs any other new origin cannot be
combined with paid Live. The maintenance interval stays at 60 seconds and the
release must apply the same reviewed ledger through `0031_live_paid_orders.sql`.

Leave `candidate.live` out of the preparation file. The successor inherits the
selection and commits it in `target.livePolicyDigest`, which the release approval
and the controller both sign through the target digest. The signing agent also
checks the installed signed release, so a matching digest alone is not enough.
Paid Live cannot be turned on, turned off or exchanged for a fixed batch by an
upgrade, and it cannot be combined with the staged Bee client.

An upgrade does not touch the storage writer on the same server. A site whose
main address is a Handshake name keeps its writer, see
[Private Live](README-private-live.md#upgrade-of-a-prepared-primary). On any other
site, first fetch
and verify the new release ([the upgrade guide](../../docs/self-hosting/upgrade.md#download-a-release),
or a verified private release folder), then update the storage writer before
upgrading the site (using [The first time](../../docs/self-hosting/upgrade.md#the-first-time)
on a site's first upgrade, or `community-upgrade` afterwards), when no Live is
running and no replay is still being prepared: in a separate empty folder (not
the private release folder) run
`sudo tar -xf /path/to/release-primary.tar --strip-components=4 release/source/deploy/bee-writer`
(using the full path to the verified release's `release-primary.tar`, such as
`/srv/pirate-downloads/COMMIT/release-primary.tar`) and then
`sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .`
(or pass the full path to the original `writer.json`, as in
[the guide](../../docs/BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer);
on a writer's own server, pass the full path `/path/to/choices.json` where its
choices file lies). Because `bee`, `node` and
`viewer-pieces.mjs` keep the same digests, the installer replaces only
`bee-proxy.mjs` (and its own scripts beside the site) and restarts only
`pirate-writer-proxy.service`. The older site keeps working against the updated
writer until `community-upgrade` finishes. Beside the site, `community-upgrade`
refuses before stopping anything until the writer matches the new release and is
running; on a writer's own server it cannot check the writer and prints a
reminder instead, and upgrading the site first leaves already-paid Lives and
replays working while new paid Live offers refuse with “Storage isn’t ready”
until the writer is updated.

The upgrade checks the paid state before it stops the writer and again after the
stop, before the backup. It copies each database and its write-ahead log to a
private folder in the maintenance directory and opens only the copy. That needs
room for one copy at a time, and 16 MiB more.

| Refusal | What to do |
| --- | --- |
| `web2_live_paid_capture_active` | End the broadcast. |
| `web2_live_paid_replay_unsettled` | Leave the current release running until the replay is final. A replay that nothing has begun to close does not block: the new release closes it. When the message gives a time, recovery looks for a missing replay until then. Once the deadline passes, a pending replay no longer blocks the upgrade, even on older releases. The next recovery run records a missing replay as lost. Active uploads and invalid deadlines still block upgrades. |
| `web2_live_paid_quote_open` | Wait for the quote to expire, at most ten minutes. |
| `web2_live_paid_purchase_outstanding` | Go live with it and wait until that live has ended. Or the host opens Live again from about four days after the payment: the server then releases the order, which can no longer be used. Waiting alone does not release it. |
| `web2_live_paid_state_mismatch` | An order that is still open, or a feed, belongs to another identity. Restore the original key file; do not edit rows. Orders that ended, expired or were settled by a return do not count. |
| `web2_live_paid_state_unavailable` | The state could not be read reliably. Retry, then investigate. |

A paid order counts as released only when the server's own record for that exact
community, setup, order and transaction is intact in the media bucket and shows
less storage time than a replay needs. A missing, damaged or inconclusive record
leaves the order outstanding. Never write or edit one of these records by hand.

A refusal before the stop leaves the running release alone. If work began during
the stop, the journal stays at `stopped` and the writer is down: run
`--action rollback` to restart the installed release. An expired quote without a
known transaction does not block the upgrade. Its row stays in place, so a late
payment can still be found by the successor.

After an interruption, also a power cut or a reboot, run the same upgrade command
again. It takes over from the dead command, accepts an old container that had to
be killed, and starts a new container that is stopped. It never creates a missing
container after the upgrade has its receipt: that refuses with
`web2_upgrade_completed_container_not_running`.

An upgrade that has completed cannot go back while paid Live is selected:
`--action restore-backup` refuses with `web2_restore_paid_live_forward_only`. A
later archive restore would forget orders and consumed batches that stay spent on
chain. An upgrade whose new version never passed its check may go back, only to
the backup it made after its own stop. The service keeps the site closed while
the upgrade is open, so no order can be newer. A payment that arrived on chain
meanwhile is found when its sponsor or host opens the payment page again, or when
the host goes live. Before the successor has started, use `--action rollback`.

### Upgrading an installation with Rewards

The upgrade reads the prize payments before it stops the writer and again after
the stop, before the backup, from the same kind of private copy as above.

| Refusal | What to do |
| --- | --- |
| `web2_upgrade_old_reward_payment_in_flight` | A payment for the earlier wallet call was opened in the wallet and is not settled. Settle it to “confirmed” or “cancelled” on the installed release first. If the wallet refuses that call, stop and call the reviewer. Do not edit rows or pay by hand. |
| `web2_upgrade_reward_payment_state_unavailable` | The payments could not be read reliably. Retry, then investigate. |

A prepared payment that was never opened does not block the upgrade. Cancel it
afterwards with “Cancel prepared payment” and prepare it again. PayOnce payments
never block. After a refusal that follows the stop, run `--action rollback`.

### Upgrading the Wizard and the enrollment service

Upgrade the enrollment Worker first, then the Wizard. The Wizard asks the Worker's
`/readiness` before it offers approval 2. On a Worker without it, the page shows
“The registration service needs an update”, the Wizard logs
`hosted_readiness_unsupported`, and nothing is sent. Setup goes on by itself once
the Worker is upgraded.

The Worker's other replies are unchanged, so a Wizard without this check keeps
working on the new Worker, also with a registration in progress. It offers
approval 2 without checking that registration is open. For a Wizard from before
`a2307612`, see [the exception](../../docs/self-hosting/enrollment-origin-cli.md).

### The site and the hosted publishing and recognition Workers

An upgrade of the site leaves these two Workers as they are, and
[`workers-update.ts`](../../docs/self-hosting/upgrade.md#bring-the-workers-at-cloudflare-up-to-date)
updates them later. So a new site must work with the earlier Workers, and, after
a way back, an earlier site with the new Workers. There is no version
negotiation. These rules keep both orders working:

- A request, an answer and a signed receipt keep their schema name and exact
  keys. A new signed form needs a new schema name that the other side is not
  sent before it is known to accept it.
- New information goes in an optional header or a new path. A site takes a
  refusal of a new path as “not yet”, repeats it with growing pauses and changes
  nothing.
- The Worker update keeps every binding, so `/health` still reports the profile
  digest of the first installation, which the site compares. The command asks
  `/health` as the site does and takes the new code back if the answer is wrong.

From commit `58659d9e` to `e67d8898` the wire changed in two places: the
header `x-pirate-enough`, and `/v1/reservations/cancel` for a song that its site
has ended. The signed receipt kept its
schema and keys. This was read in the source. `test/ended-song-cancel.test.ts`
runs a new site against a service that refuses the cancel request. No test runs
a whole earlier release against a later one, so a change to these paths needs
this comparison again.

### Scheduler recovery

An [approved change from 300 to 60 seconds](README-web2-upgrade-prepare.md#shortening-the-installed-scheduler-interval)
updates the existing scheduler store. The scheduler preserves pending
retries, active leases and earlier deadlines. It advances a later idle
tick to within 60 seconds. An empty store or an unexpected identity
stops startup. Keep the original scheduler directory in place.

The pre-migration backup covers the database and control files. The
scheduler has separate storage. For the upgrade that changes the
interval, `restore-backup` refuses with
`web2_restore_maintenance_transition_forward_only`. Before `starting`,
the normal stopped rollback rules still apply. From `starting` onward,
resume the same signed upgrade with its original operation digest.
After startup verify the recurring alarm and the next maintenance run.
Later upgrades that keep the interval follow the ordinary restore rules.

### The page of an `.eth` name

An upgrade keeps publishing and renewing the page that the `.eth` name already shows; it does not replace it with the page of the new release.

### Changing the Docker client

Every Docker command first checks the client's SHA-256 against the signed
policy. An upgrade [approved for a new client](README-web2-upgrade-prepare.md#changing-the-docker-client)
runs all its commands, for both generations, under the new signed digest only.

1. Save the exact old and new Docker packages as files, both on the server
   and away from it, with the SHA-256 of each `/usr/bin/docker`. Store the
   second copy with the keys backup. No backup contains these packages, and
   the package archive may no longer offer them.
2. Stop the control service. Install the reviewed packages at their exact
   versions, hold them again with `apt-mark hold`, and compare the SHA-256 of
   `/usr/bin/docker` with the approved one.
3. Run `--action upgrade`. If the update restarted the Docker daemon, the
   application is stopped. Do not start the control service, which still
   expects the old client. The upgrade writes its journal at
   `starting_predecessor`, starts the old generation itself to record its
   baseline, then continues as usual. If it stops in that phase, repeat it, or
   put the old packages back and run `--action rollback`.
4. Update the client digest in the cold backup configuration, if you use one.

| Refusal | What to do |
| --- | --- |
| `web2_upgrade_docker_binary_not_rotated` | The installed client is not the approved one. Install the reviewed package. Nothing was stopped. |
| `web2_docker_binary_changed_without_transition` | The signed policy changes the client without an approved transition. Prepare it again. |
| `web2_upgrade_rollback_prior_docker_binary_required`, `web2_restore_prior_docker_binary_required` | Put the old packages back, then repeat the command. Nothing was changed. |
| `web2_restore_abort_successor_docker_binary_required` | An abort returns to the new generation. Install the new packages again. |

Rollback and restore return to a policy that accepts only the old client.
They therefore refuse until it is installed, which also undoes the security
update.

Do not begin a rollback unless you hold the old packages. Before it begins,
losing them leaves one way: finish the upgrade with the new client. Once
rollback has begun to apply its changes, the upgrade refuses to continue with
`web2_upgrade_rollback_in_progress`, and only the old client can finish the
rollback. Losing the old client at that point strands both directions, and
the site stays down until the exact old packages are found.

## Operator Boot Selector and Phone Configuration

Always start the installed Web2 control service through `deploy/linux/web2-service-boot.ts` pointing at the single persisted private boot entry `web2-local-installation.json` (mode `0600` inside a mode `0700` directory, exact 4 keys: `schema`, `release`, `trust`, `runtimeProfileFile`). The selector verifies the signed release inventory and runtime profile, strips ambient Node loader variables, and executes the verified release's packaged `toolchain/node`, `tsx` loader, and `web2-service.ts`.

Use the exact same private operation configuration file (`pirate.linux-web2-upgrade-operation/1`, mode `0600`) for `--action upgrade`, `--action status`, `--action rollback`, and `--action restore-backup` so `priorPolicy`, `successorPolicy`, `trust`, and `serviceConfigurationFile` remain consistent across retries and recovery.

Phone-host configuration requirements:

1. `serviceConfigurationFile` is required on `web2-first-song/1` phone-profile upgrades. Omitting it refuses pre-stop with `web2_upgrade_service_boot_entry_required` and zero journal or container mutations.
2. Never set `allowHeadlessWithoutServiceBoot: true` in a phone-host configuration. That flag is exclusively for headless deployments that have no persisted `web2-local-installation.json` boot entry.
3. Keep `fixtureTransport` absent from every phone-host graph and signed policy.
4. Keep `readback.timeoutMs` at `60000` or higher (bounded up to `120000` ms) for real upstream readiness, and supply `readback.sessionCookieFile` only as a runtime-only mode-`0600` file so session cookies are never written into persisted journals or receipts.
5. Keep `service-secrets/backend.json`, `web2-runtime-profile.json` and `web2-local-installation.json` at mode `0600` and control and backup directories at `0700`. Preserve the 18-key backend including `speech`. The older 17-key form lacks `speech` and requires a recognized compatible bootstrap. Do not remove a speech binding.

## Inspect local pin purchases

With the installation stopped, run the existing `--action status` command using the private operation file that includes `serviceConfigurationFile`. The `pinJournalState` field reports local Song and video purchases in four states. A prepared purchase has no recorded dispatch. A running or uncertain purchase may already have reached storage. A confirmed purchase has a locally recorded result. The check never contacts storage, so `providerPresenceChecked` is always false.

Pending removals can overlap those counts. Completed removals are excluded from active purchases. The separate `reservedHolds` count measures outstanding budget rows. One purchase can reserve multiple rows and holds may remain after a removal.

When `available` is false, the counts are unknown. The reasons `service_configuration_absent` and `journal_absent` indicate missing inputs. The reason `journal_not_quiescent` indicates SQLite sidecars or a change during inspection. Other unreadable or inconsistent state returns `journal_unavailable`. Preserve the journal and its sidecars together for recovery. This command never retries a purchase or releases a hold.

## Upgrading an Installation with Private Practice, Dance or `.pirate` Names

This covers a successor installed through the Wizard's reselection, with private practice in its signed policy, and upgraded to the next generation in place.

The control service owns `community-dance-renderer.sock` and must be stopped first, but the launcher will not start a Dance generation without a healthy renderer. So the upgrade, rollback and restore commands open the same renderer themselves, from the runtime profile that `serviceConfigurationFile` names, before they stop anything, and close it when they return. They try a slow renderer start up to five times, then refuse with `community_dance_renderer_start_attempts_exhausted` and the last limit it missed. If a renderer opens but is not healthy, they refuse with `web2_upgrade_dance_renderer_required`. A command that was killed leaves its renderer behind. Run `upgrade`, `rollback`, `restore-backup` or `abort-restore-pre-swap` again with the same configuration file, and once it holds the control lease it ends every renderer started for this installation's socket before going further, even when the upgrade had already completed. It ends none if a policy names a different socket from the one the installed control service uses. `status` only reads, and leaves renderers running. The control service also ends them, just before it opens its own. Start the control service as soon as the command returns: until then the application serves everything except Dance scoring.

A renderer is recognised by the configuration file it was started with. If a running renderer's file is missing, unreadable or malformed, and that renderer may be this installation's, the command and the control service both refuse with `community_dance_renderer_ownership_uncertain` and end nothing. Find it with `pgrep -af community-dance-renderer-main.ts`, stop it by hand once you know whose it is, and retry.

### Switch the installed agent and Telegram listener

The original provisioning issuer at `78e09402` only accepts generation 1. Before scheduling downtime, verify the issuer can produce independently approved successor records. Keep the original signed plan, bootstrap, policy, configuration and units intact. A Wizard practice template activated after installation must remain unchanged. Omit static practice from the candidate.

1. Confirm the issuer signatures, independent release approval, and the controller commitment against the registered account. Prepare a separate private agent configuration for the successor, using distinct `bootstrapFile` and `bindingPolicyFile` paths and the same dedicated agent control directory. Add the five `upgrade` fields below. Compute them from reviewed inputs independently of the writable operation journal.
2. For Wizard Telegram, supply `candidate.expectedTelegram` in both preparation passes. Set it to the independently recorded string `botId` and integer `generation` for a connected bot, or to `disconnected` set to true and the observed generation for an unconnected installation. Generation zero means a fresh installation. Include this object under `expectedTelegram` in the approved parameters and use the generated operation unchanged. After independent review, retain the SHA-256 of the exact final operation bytes including the final newline outside the service directory. Supply the retained value as `--operation-sha256` on each mutating command, including retries. Never regenerate it from an unverified file. Verify both private generation files and the active identity before stop. Keep the API origin, Wizard directory, Telegram state root and socket path unchanged. A headless operator must supply the external listener and verify custody separately.
3. Use the successor release's `web2-host-agent-cli.ts --action emit-unit` with the new configuration. Compare the emitted `gen-N-<unit>` file to the approved successor. Save the previous unit and configuration. Stop the control service before the agent because a running client pins its socket. Install the successor unit under the unchanged systemd name, reload systemd, verify with `--action verify-unit` and start the agent. Keep the control service stopped during the operation.
4. Run the upgrade with the successor CLI. The agent issues the four successor records only during the matching prepared phase. The install plan must name `web2-upgrade-admission.json` and `web2-upgrade-bound-runtime.json`. The CLI supplies the private listener while the service is stopped. Completed replay checks the local receipt before opening it. A reachable socket alone can report a disconnected bot.
5. After promotion restart the control service on the successor release. Verify bot identity and generation again and confirm the agent retains original activation authority only. On a permitted rollback or restore, stop the successor agent before restarting the old service. Restore the retained unit, configuration and bootstrap, reload, verify and start the previous agent first. Recheck the socket, service and bot after every restart. Never change records to force a rollback past `starting`.

| Agent configuration field under `upgrade` | Input to `canonicalDigest` |
| --- | --- |
| `originalPlanDigest` | Verified original plan body from `web2-original.json` |
| `priorPolicyDigest` | Full signed predecessor policy |
| `successorPolicyDigest` | Full signed successor policy |
| `successorBootstrapDigest` | Full signed successor bootstrap |
| `controllerApprovalDigest` | Commitment returned by `parseInstallationPlanCommitment` |

### Preserve installed capabilities

The successor must keep what stored records depend on. These are refused before anything stops:

| Refusal | What changed |
| --- | --- |
| `web2_upgrade_study_profile_changed` | Study or Karaoke was dropped, or the contract, `releaseHash` or speech admission that names saved lessons |
| `web2_upgrade_karaoke_operator_changed` | The key or chain that signed saved Study and Karaoke results |
| `web2_upgrade_operator_signer_mismatch` | The operator key file holds a key for another address than the one declared, or no usable key |
| `web2_upgrade_dance_policy_changed` | The Dance policy or its source, which the database keeps from first use |
| `web2_upgrade_state_root_changed` | An operator or renderer state directory, or the speech budget |
| `web2_upgrade_dance_renderer_socket_changed` | The directory of the readback key, which also holds the Dance renderer's socket |
| `web2_upgrade_pirate_names_changed` | The registered `.pirate` names identity or its key |
| `web2_upgrade_telegram_changed`, `web2_upgrade_live_changed` | An enabled feature was dropped or moved |
| `web2_prepare_private_practice_template_changed`, `web2_upgrade_private_practice_template_changed` | The successor omits or changes the prior signed template |
| `web2_private_practice_template_conflict` | A policy combines static private practice with a template |

After a completed upgrade, start the control service with the successor's release. The generation N service refuses to run with `web2_service_stale_policy_after_upgrade`. The Wizard journal keeps naming the reselection that installed generation N, and stays valid.

## Immediate-Failure Restore Scope (`--action restore-backup`)

For a Wizard installation already at configuration revision 2, do not plan on cold generation 1 recovery. Keep member traffic blocked. A recreated predecessor has a new container ID. Before accepting recovery, verify both applied activation receipts against the running container, the confirmed sidecar and the next preflight. A database restore and successful content readback alone cannot establish that continuity. Preserve the journals and signed records if verification fails.

`--action restore-backup` is an immediate-failure recovery tool for abandoning a failed or unacceptable schema upgrade after the forward-only `starting` boundary (where `--action rollback` is permanently refused with `web2_upgrade_rollback_past_start_boundary`), strictly before opening the upgraded host to members. It is not a general rollback mechanism after sustained post-upgrade traffic, and it cannot restore a cold-started generation-1 public endpoint once either generation 1's signed policy/host admission has expired or configuration revision 2 has been published on chain.

The tool does not enforce "before opening" on every site. After a completed upgrade it refuses for paid Live (`web2_restore_paid_live_forward_only`) and for an active discussion (`web2_restore_discussion_forward_only`). On any other site, `restore-backup` without `--successor-never-opened` can still be accepted after members have returned, and it then rewinds their data. A changed or missing pre-upgrade object often refuses such a late restore, but that protects the objects and is no check for member traffic. So never run it to find out whether it is allowed. To finish an interrupted restore, first confirm with `--action status` that `state` is `restoring` and that `journalPhase` is `null`, `starting` or `completed`, with the operation file of that same upgrade and its `--operation-sha256`. With any other `journalPhase`, stop: generation 1 may have worked since the backup.

Before writing `web2-restore-journal.json` or mutating any database, control file, or container, `--action restore-backup` verifies:

1. Exact trusted backup manifest path and SHA-256 digest bound in durable upgrade or restore receipts, plus full trial-restore SQLite integrity (`PRAGMA integrity_check` and `PRAGMA foreign_key_check`) and single-pinned application database identity.
2. Authenticated `successorPolicy` matching the backup manifest's `successorPolicyDigest`, `installationId`, `durableScope`, and `targetGeneration`. Missing or wrong `successorPolicy` refuses with zero effects (`web2_restore_successor_policy_required` or `web2_restore_successor_policy_mismatch`).
3. Full Docker state-root writer inspection. Any unregistered container with a read-write mount overlapping any state root refuses with `unregistered_state_writer` and zero effects.
4. Cross-generation queue compatibility in `stateRoots.jobs`. Because restore rewinds only `stateRoots.database`, any pending queue entries (`m:*`, `t:*`), active `_cf_ALARM` rows, or unrecognized non-empty SQLite state refuse pre-mutation, before swap, and before predecessor startup with `web2_restore_queue_state_incompatible`. Inert dead letters (`d:*` keys in `PersistentQueue`, which are never redelivered) are preserved across restore and counted in both `--action status` (`queueState.pendingMessages`, `queueState.deadMessages`) and `web2-restore-completed.json` without exposing message contents.

During restore, `maintenance-guard.json` is held across successor stop, successor preservation, atomic database swap, successor removal, and control-file restoration. Like a forward upgrade, which checks the databases after the stop, restore accepts an authenticated stopped, crashed, or OOM-killed successor container (`!Running && !Restarting && !Paused && Pid === 0`, regardless of exit code) and binds the observed successor container ID and `StartedAt`/`FinishedAt` lifetime into `web2-restore-journal.json` at Phase 1 (retaining an immutable `boundSuccessorIds` key-to-ID map across retries and pre-swap rewinds). If a restore is interrupted before the database swap begins and the exact same authenticated successor container restarts in the meantime, retrying `--action restore-backup` with the same configuration file inspects durable on-disk swap evidence (never the journal phase label alone); when provably no swap has started, it re-fences, preserves `boundSuccessorIds` across the rewind to `stopping_successor`, verifies the original container ID is still present before and after stopping, re-verifies writers and queue state, preserves the successor's current database and object diff afresh into a new `<restoreId>-reobserve-<N>` snapshot directory, and proceeds cleanly. Foreign container identities, mid-swap or ambiguous swap states (`web2_restore_swap_state_ambiguous`), and post-swap custody changes (`web2_restore_successor_custody_changed`) remain unconditionally refused. An absent/pruned pre-swap successor container also refuses by default with `web2_restore_successor_custody_changed`; if the operator confirms the stopped container was pruned before the database swap began, `--action restore-backup --allow-absent-pre-swap-successor` provides an evidence-bound opt-in exit that verifies durable on-disk `swapEvidence.state === "not_started"`, zero foreign or running containers, and idle queue state before re-preserving the successor database from disk and completing the restore (or `--action abort-restore-pre-swap` can recreate and restart gen-2 instead). `active-web2-service.json` is published atomically from a fsynced sibling temporary file via `link(2)` under an exclusive `flock(2)` on `active-web2-service.reclaim.lock`, preventing zero-byte lock records on process loss. If `web2-upgrade-cli.ts` itself is killed (`SIGKILL`) mid-operation, retrying with the same configuration file verifies the prior CLI PID is dead in the same PID namespace and reclaims only a dead `web2-upgrade-cli` control lock (never reclaiming an active CLI lock or an ordinary `web2-service.ts` lock). Always stop the ordinary `web2-service.ts` process cleanly through its own shutdown path and confirm `active-web2-service.json` is absent before starting any CLI action; `/usr/bin/flock` must be installed on the host. Phase 4 removes the stopped/crashed successor and idempotently reconciles its controller resource record even if a prior crash occurred between `docker rm` and record unlink, so recovery never requires manual `docker rm` or internal record deletion. Writer exclusion, queue safety, and restored control-file digests are revalidated before starting gen-1, and recovery records (`web2-upgrade-completed.json`, `web2-upgrade.json`, `web2-initialize-receipt.json`, `web2-upgrade-journal.json`, and `web2-restore-journal.json`) are removed only after restored gen-1 passes live readback of the original baseline community, post, proof, `206` audio ranges, and optional session/profile. Comments are checked after that, because generation 1 holds them while `web2-restore-journal.json` exists. If only this last check fails, the restore is complete and comments stay closed by themselves; repeating `--action restore-backup` checks them again.

While `web2-upgrade-journal.json` exists, generation 2 holds its queue, its scheduler, the Telegram alarm and the operator alarm. Only in the phases `starting_predecessor`, `prepared`, `staged`, `stopping` and `rolling_back`, when nothing but generation 1 can run, does work go on. Each asks for that file before it begins work and asks again every two seconds, so nothing reaches the chain, a provider or stored objects before the upgrade is completed. The hold survives a restart and ends when the last step of the upgrade removes the journal. `community-upgrade` adds `--successor-never-opened`: jobs in the queue are then generation 1's own from before the stop, and it takes them over. The flag has its meaning only while the journal says exactly `starting` or `completed` and this upgrade has no record of opening, also when the receipt was already written. The tool refuses the flag itself with `web2_restore_successor_was_opened` once that record exists, and after a finished upgrade. In every other journal phase it does not refuse the flag but ignores it, and an ordinary restore can go on. In `rolling_back` generation 1 may already have worked again, and such a restore would remove that work from its database. So never run `restore-backup` by hand in another phase, with or without the flag: repeat `community-upgrade`, and if it still ends with `going_back_incomplete`, stop and preserve everything. A changed or missing object, and corrupt or unrecognized queue state, always refuse. After the restore has started generation 1 again, a repeat no longer compares the objects, because generation 1 works with them.

The record of opening is `<maintenance>/backups/upgrade-opened/web2-upgrade-opened-<upgradeDigest>.json`. The upgrade writes it after its receipt and just before the cleanup that removes the journal last. A cut between the two leaves both on disk. `--action status` does not show the record: it reports `state` `completed`, or `in_progress` if a repeat wrote the record while the journal still said `starting`. In both cases, and from the receipt on, `completedOutcome` is set: `community-upgrade` then finishes the upgrade first, which needs neither the key agent nor the chain, and goes back only if that fails and the journal still says `starting`. As long as the generation 2 container exists, repeat `--action upgrade`: it starts a stopped container and finishes once that answers. If the container is missing, `--action upgrade` refuses with `web2_upgrade_completed_container_not_running`, the flag is refused, and `--action abort-restore-pre-swap` has no restore journal to work on. No supported command then finishes in either direction, although the control service has not opened the site.

Do not drop the flag to get past this. On a site without paid Live and without an active discussion the tool may accept that, as a restore after opening. Do not remove the record or change a journal or receipt either: a journal that was put back after the site had served looks the same, and the refusal protects that case. Leave the site closed and preserve the plan, maintenance, control and state directories, both releases and images, any remaining container, the exact operation file with its SHA-256, and the output of `--action status`. A maintainer of this tool must check them against the source of both releases, a second reviewer must approve any step, and the community owner must accept any loss of data. The operator's steps are in [the upgrade guide](../../docs/self-hosting/upgrade.md#if-you-have-to-stop).

## Draining Pending Queue Messages Before Restore and Pre-Swap Recovery

This section is only for a finished upgrade, when `web2-upgrade-journal.json` is gone. While that journal exists, generation 2 holds its queue, so neither starting it nor `--action abort-restore-pre-swap` drains anything and the counts never reach zero. The jobs are then generation 1's own from before the stop: complete the upgrade with `--action upgrade`, after which generation 2 does them, or, only while the journal says exactly `starting` or `completed` and there is no record of opening, go back with `--action restore-backup --successor-never-opened`, after which generation 1 does them. The same is needed after `--action abort-restore-pre-swap`: it leaves the upgrade journal and with it the hold. Repeating `community-upgrade` does one of the two.

Before restore starts (`web2-restore-journal.json` does not exist), if `--action status` reports `queueState.compatible: false` with `pendingMessages > 0` or `pendingAlarms > 0` (for example, after a crashed gen-2 leaves a stranded queue message), start gen-2 through the normal service entry so `PersistentQueue` delivers or dead-letters the pending entry, wait until `--action status` reports `queueState.pendingMessages: 0` and `queueState.pendingAlarms: 0` (inert `deadMessages` are preserved and do not block restore), and only then run `--action restore-backup`.

Do not start generation 2 manually while a restore journal exists: `web2-service-boot.ts` refuses startup with `web2_restore_in_progress`, and starting generation 2 after the database swap changes its recorded container lifetime and prevents Phase 4 removal. If a pending queue message or alarm arrived between the initial preflight and successor stop — refusing with `web2_restore_queue_state_incompatible` after `web2-restore-journal.json` was persisted at `stopping_successor` (or any pre-swap phase where durable on-disk swap evidence is still `not_started`) — run `--action abort-restore-pre-swap` with the same operation configuration file. That command verifies `swapEvidence.state === "not_started"` and intact gen-2 control files, preserves all queue payloads untouched without ever starting gen-1, releases `maintenance-guard.json`, restarts the authenticated gen-2 container so `PersistentQueue` drains or dead-letters the pending entry safely, and removes `web2-restore-journal.json` only after gen-2 is confirmed running. Once `--action status` reports `queueState.pendingMessages: 0` and `queueState.pendingAlarms: 0`, you may either remain on gen-2 or retry `--action restore-backup`. If durable on-disk swap evidence is `mid_swap` or `swapped`, `--action abort-restore-pre-swap` refuses with `web2_restore_abort_past_swap_boundary` and you must keep `maintenance-guard.json` held and complete forward/restore reconciliation without starting gen-2.

## What Restore Preserves and What It Gives Up

1. Active database rewind: restore replaces `stateRoots.database` with the verified pre-migration SQLite snapshot. Any post-upgrade songs, sessions, profiles, or Dance rows written after the upgrade disappear from active D1.
2. Preserved successor snapshot: before replacing `stateRoots.database`, restore snapshots the successor database (`VACUUM INTO`), successor control files, upgrade receipts, and the R2 object-storage diff under `<maintenance>/restore-preserved/<restoreId>/` with `web2-preserved-successor.json`. There is no automatic re-apply path from that snapshot back into active D1.
3. Durable Object roots (`jobs`, `scheduler`, `readiness`): these directories are not backed up or rewound. Check `--action status` before upgrading or restoring to inspect `queueState.pendingMessages`, `queueState.deadMessages`, and `queueState.pendingAlarms` (counts only, zero payloads). Restore refuses before mutation, before swap, and before starting gen-1 if pending messages, active alarms, or unrecognized queue state exist, while preserving inert dead letters (`d:*`). After a cut at the start of gen-1 (journal phase `starting_predecessor`), a repeated restore accepts waiting messages and alarms if the gen-1 container has already run, because they are its own; before its first start, and for unrecognized state, it still refuses. `scheduler` (periodic tick state) and `readiness` (request-ID-keyed observations) remain on disk beside restored gen-1.
4. Object storage (`stateRoots.objects`): pre-upgrade R2 objects are inventoried by SHA-256 rather than copied. Objects added after the upgrade remain on disk unreferenced and are listed in `web2-restore-completed.json`. If gen-2 modified or deleted any pre-upgrade R2 object, restore refuses fail-closed with `web2_restore_pre_upgrade_object_missing_or_changed`, and no automatic object restore fallback exists.

## Backup Retention and Disk Sizing

`web2-upgrade-cli.ts` itself prunes nothing. `community-upgrade` deletes older backups after a finished upgrade and keeps the one that `web2-upgrade-completed.json` names, see [the upgrade guide](../../docs/self-hosting/upgrade.md#what-is-deleted-afterwards). Preserved-successor archives always stay. Every upgrade is backed up, including one that keeps the same schema, because the successor still rewrites the release lineage in the database. Before starting one, measure `stateRoots.database` and budget free disk space on the same filesystem for:

1. The installed successor release tree (approximately 556 MB beside `b427d02b`).
2. One quiesced SQLite backup under `<maintenance>/backups/<installationId>-gen<N>-to-gen<N+1>-<shortDigest>/` per upgrade attempt (roughly the size of `stateRoots.database`).
3. One temporary `.trial-restore-*` copy during `backing_up` verification (removed immediately upon completion; stale `.staging-*` and `.trial-restore-*` directories from an interrupted `backing_up` run are automatically cleaned on retry or rollback).
4. One preserved successor snapshot under `<maintenance>/restore-preserved/<restoreId>/` if `--action restore-backup` is ever executed (roughly the size of post-upgrade `stateRoots.database`).

Before an upgrade writes its journal or stops anything, it prints the free and required space of each filesystem on standard error: the state, database, maintenance, plan, release and Docker folders. Folders on one filesystem are counted together. It asks for room to go back too: three times the size of `stateRoots.database` in the maintenance folder, for the backup, the newer state that a restore keeps and a trial copy; twice that size in the database folder, for the migration and the old database that a restore lays beside the new one; and 2 GiB to spare on every filesystem. If one is short, it refuses with `web2_upgrade_disk_space_insufficient` and the running generation is not touched. A retry after the stop is never refused for space. The successor's release and image are installed before this command, so leave room for them separately.

Each container that the controller creates keeps at most three log files of 50 MB. A container from an earlier release keeps its old setting until an upgrade replaces it.

Without `community-upgrade`, and for `restore-preserved`, the operator may, after a completed upgrade has soaked and been verified, archive and prune superseded backup directories under `<maintenance>/backups/` and `<maintenance>/restore-preserved/` manually once no recovery record references them.

## Owner approval page

The owner approves an upgrade on a page of the same Wizard they used for setup. After the first preparation pass, the upgrade command runs the new release's own page as the service account:

```sh
<newRelease>/toolchain/node --import <newRelease>/toolchain/node_modules/tsx/dist/loader.mjs \
  <newRelease>/source/deploy/linux/web2-upgrade-approval-cli.ts --action serve --config /abs/private/page.json
```

The configuration has mode `0600` and the schema `pirate.web2-upgrade-approval-page/1`. It names the first pass's configuration (`prepareFile`) and its SHA-256 (`prepareSha256`), the SHA-256 of the release approver's public key (`expectedTrustPublicKeySha256`, supplied by the operator), the `planDigest`, the SHA-256 of `signing-request.json` (`requestSha256`) and of `review-diff.json` (`reviewSha256`), a private `directory`, two free ports (`frontPort`, `innerPort`) and optionally how the server is reached (`ssh`). The Wizard's own ports are still in use by the live service.

Both actions first prepare the upgrade again in a temporary folder inside `directory` and refuse if the plan, request or review differs. This reads both build archives in full, so keep them on the server until the upgrade has started. The temporary folder is removed afterwards, also after a refusal. Only a killed process can leave a `check-*` folder behind. It holds no secret and can be deleted. `directory` must be separate from every folder of the installation.

The forwarding command, the address and the pairing code are in `owner-access.txt` in that directory, and never in the output. An unused code is replaced after 24 hours, or 30 minutes after ten wrong tries.

The command exits 0 when the approval is saved, 2 when it was closed first and 1 when it refused. Then `--action verify` with the same configuration checks the saved approval against the installed records, the release approver's signature and deadline, and the chain. Its output field `commitment` is the record for `controllerApprovalFile`.

The page starts with the release note, `deploy/linux/RELEASE-NOTE.txt`. Write up to six short lines in plain language and commit the file before the release is built. The build ships it with the other sources, so the release digest covers it and it needs no signature. Rewrite it for each release: without the file, or with the installed release's note unchanged, the page says that no release note was included. A note that differs from the approved release, or is too long, is refused.

A Docker client change is a separate maintenance step on the identical release: the same commit, tree, image and files. The page refuses one that arrives with any other change. It also refuses any change it has no words for, and names the setting in `change`.
