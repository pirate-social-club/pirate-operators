# Linux Web2 State-Preserving Upgrade and Restore Runbook

This runbook covers the installed Linux Web2 upgrade CLI (`deploy/linux/web2-upgrade-cli.ts`), the single operator boot selector (`deploy/linux/web2-service-boot.ts`), and pre-migration backup restore (`--action restore-backup`) for same-schema and bounded append-only (`0022_dance_private_practice.sql` + `0023_dance_private_verdict_release.sql`) upgrades.

## Operator Boot Selector and Phone Configuration

Always start the installed Web2 control service through `deploy/linux/web2-service-boot.ts` pointing at the single persisted private boot entry `web2-local-installation.json` (mode `0600` inside a mode `0700` directory, exact 4 keys: `schema`, `release`, `trust`, `runtimeProfileFile`). The selector verifies the signed release inventory and runtime profile, strips ambient Node loader variables, and executes the verified release's packaged `toolchain/node`, `tsx` loader, and `web2-service.ts`.

Use the exact same private operation configuration file (`pirate.linux-web2-upgrade-operation/1`, mode `0600`) for `--action upgrade`, `--action status`, `--action rollback`, and `--action restore-backup` so `priorPolicy`, `successorPolicy`, `trust`, and `serviceConfigurationFile` remain consistent across retries and recovery.

Phone-host configuration requirements:

1. `serviceConfigurationFile` is required on `web2-first-song/1` phone-profile upgrades. Omitting it refuses pre-stop with `web2_upgrade_service_boot_entry_required` and zero journal or container mutations.
2. Never set `allowHeadlessWithoutServiceBoot: true` in a phone-host configuration. That flag is exclusively for headless deployments that have no persisted `web2-local-installation.json` boot entry.
3. Keep `fixtureTransport` absent from every phone-host graph and signed policy.
4. Keep `readback.timeoutMs` at `60000` or higher (bounded up to `120000` ms) for real upstream readiness, and supply `readback.sessionCookieFile` only as a runtime-only mode-`0600` file so session cookies are never written into persisted journals or receipts.
5. Keep `service-secrets/backend.json` (exact 17 keys), `web2-runtime-profile.json`, `web2-local-installation.json`, and all control/backup directories mode `0700`/`0600`.

## Immediate-Failure Restore Scope (`--action restore-backup`)

`--action restore-backup` is an immediate-failure recovery tool for abandoning a failed or unacceptable append-only schema upgrade after the forward-only `starting` boundary (where `--action rollback` is permanently refused with `web2_upgrade_rollback_past_start_boundary`). It is not a general rollback mechanism after sustained post-upgrade traffic.

Before writing `web2-restore-journal.json` or mutating any database, control file, or container, `--action restore-backup` verifies:

1. Exact trusted backup manifest path and SHA-256 digest bound in durable upgrade or restore receipts, plus full trial-restore SQLite integrity (`PRAGMA integrity_check` and `PRAGMA foreign_key_check`) and single-pinned application database identity.
2. Authenticated `successorPolicy` matching the backup manifest's `successorPolicyDigest`, `installationId`, `durableScope`, and `targetGeneration`. Missing or wrong `successorPolicy` refuses with zero effects (`web2_restore_successor_policy_required` or `web2_restore_successor_policy_mismatch`).
3. Full Docker state-root writer inspection. Any unregistered container with a read-write mount overlapping any state root refuses with `unregistered_state_writer` and zero effects.
4. Cross-generation queue compatibility in `stateRoots.jobs`. Because restore rewinds only `stateRoots.database`, any pending queue entries (`m:*`, `t:*`), active `_cf_ALARM` rows, or unrecognized non-empty SQLite state refuse pre-mutation, before swap, and before predecessor startup with `web2_restore_queue_state_incompatible`. Inert dead letters (`d:*` keys in `PersistentQueue`, which are never redelivered) are preserved across restore and counted in both `--action status` (`queueState.pendingMessages`, `queueState.deadMessages`) and `web2-restore-completed.json` without exposing message contents.

During restore, `maintenance-guard.json` is held across successor stop, successor preservation, atomic database swap, successor removal, and control-file restoration. Unlike ordinary forward upgrades (which still require `ExitCode === 0` when stopping gen-1), restore accepts an authenticated stopped, crashed, or OOM-killed successor container (`!Running && !Restarting && !Paused && Pid === 0`, regardless of exit code) and binds the observed successor container ID and `StartedAt`/`FinishedAt` lifetime into `web2-restore-journal.json` at Phase 1. If a restore is interrupted before the database swap begins and the exact same authenticated successor container restarts in the meantime, retrying `--action restore-backup` with the same configuration file inspects durable on-disk swap evidence (never the journal phase label alone); when provably no swap has started, it re-fences, stops the restarted successor, re-verifies writers and queue state, preserves the successor's current database and object diff afresh into a new `<restoreId>-reobserve-<N>` snapshot directory, and proceeds cleanly. Foreign container identities, mid-swap or ambiguous swap states (`web2_restore_swap_state_ambiguous`), and post-swap custody changes (`web2_restore_successor_custody_changed`) remain strictly refused. If `web2-upgrade-cli.ts` itself is killed (`SIGKILL`) mid-operation, retrying with the same configuration file serializes dead-lock reclamation via an exclusive `flock(2)` on `active-web2-service.reclaim.lock`, verifies the prior CLI PID is dead in the same PID namespace, and reclaims only a dead `web2-upgrade-cli` control lock (never reclaiming an active CLI lock or an ordinary `web2-service.ts` lock). Phase 4 removes the stopped/crashed successor and idempotently reconciles its controller resource record even if a prior crash occurred between `docker rm` and record unlink, so recovery never requires manual `docker rm` or internal record deletion. Writer exclusion, queue safety, and restored control-file digests are revalidated before starting gen-1, and recovery records (`web2-upgrade-completed.json`, `web2-upgrade.json`, `web2-initialize-receipt.json`, `web2-upgrade-journal.json`, and `web2-restore-journal.json`) are removed only after restored gen-1 passes live readback of the original baseline community, post, proof, `206` audio ranges, and optional session/profile.

## Draining Pending Queue Messages Before Restore

If `--action status` reports `queueState.compatible: false` with `pendingMessages > 0` or `pendingAlarms > 0` (for example, after a crashed gen-2 leaves a stranded queue message), restore refuses fail-closed with `web2_restore_queue_state_incompatible`. When gen-2 is able to run, start gen-2 so `PersistentQueue` delivers or dead-letters the pending entry, wait until `--action status` reports `queueState.pendingMessages: 0` and `queueState.pendingAlarms: 0` (inert `deadMessages` are preserved and do not block restore), and then run `--action restore-backup`.

## What Restore Preserves and What It Gives Up

1. Active database rewind: restore replaces `stateRoots.database` with the verified pre-migration SQLite snapshot. Any post-upgrade songs, sessions, profiles, or Dance rows written after the upgrade disappear from active D1.
2. Preserved successor snapshot: before replacing `stateRoots.database`, restore snapshots the successor database (`VACUUM INTO`), successor control files, upgrade receipts, and the R2 object-storage diff under `<maintenance>/restore-preserved/<restoreId>/` with `web2-preserved-successor.json`. There is no automatic re-apply path from that snapshot back into active D1.
3. Durable Object roots (`jobs`, `scheduler`, `readiness`): these directories are not backed up or rewound. Check `--action status` before upgrading or restoring to inspect `queueState.pendingMessages`, `queueState.deadMessages`, and `queueState.pendingAlarms` (counts only, zero payloads). Restore refuses before mutation, before swap, and before starting gen-1 if pending messages, active alarms, or unrecognized queue state exist, while preserving inert dead letters (`d:*`). `scheduler` (periodic tick state) and `readiness` (request-ID-keyed observations) remain on disk beside restored gen-1.
4. Object storage (`stateRoots.objects`): pre-upgrade R2 objects are inventoried by SHA-256 rather than copied. Objects added after the upgrade remain on disk unreferenced and are listed in `web2-restore-completed.json`. If gen-2 modified or deleted any pre-upgrade R2 object, restore refuses fail-closed with `web2_restore_pre_upgrade_object_missing_or_changed`, and no automatic object restore fallback exists.

## Backup Retention and Disk Sizing

Nothing automatically prunes backup or preserved-successor archives. Before starting an append-only upgrade on a phone host, measure `stateRoots.database` and budget free disk space on the same filesystem for:

1. The installed successor release tree (approximately 556 MB beside `b427d02b`).
2. One quiesced SQLite backup under `<maintenance>/backups/<installationId>-gen<N>-to-gen<N+1>-<shortDigest>/` per upgrade attempt (roughly the size of `stateRoots.database`).
3. One temporary `.trial-restore-*` copy during `backing_up` verification (removed immediately upon completion; stale `.staging-*` and `.trial-restore-*` directories from an interrupted `backing_up` run are automatically cleaned on retry or rollback).
4. One preserved successor snapshot under `<maintenance>/restore-preserved/<restoreId>/` if `--action restore-backup` is ever executed (roughly the size of post-upgrade `stateRoots.database`).

After a completed upgrade has soaked and been verified, the operator may archive and prune superseded backup directories under `<maintenance>/backups/` and `<maintenance>/restore-preserved/` manually once no recovery record references them.
