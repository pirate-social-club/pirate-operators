# Linux Web2 Fresh-Host Provisioning Runbook

This runbook covers the standalone Linux Web2 fresh-host provisioning library (`deploy/linux/web2-host-provision.ts`) and CLI (`deploy/linux/web2-host-provision-cli.ts`). The tool prepares and materializes fresh-host runtime and boot configuration (`service-secrets/backend.json`, `web2-runtime-profile.json`, and `web2-local-installation.json`) by composing `backend-production-web2.ts`, `deploy/linux/web2-production-bootstrap.ts`, `deploy/linux/bootstrap-local-target.ts`, and `deploy/linux/managed-key-channel.ts`.

## Scope and Boundaries

Fresh-host provisioning verifies host role identities, private directory custody, TLS and runtime bindings, issuer identity versus prior commitment separation, signing start/end pair integrity, external signature collection with durable resumable state, temporary managed key agent shutdown confirmation, reuse of valid existing material, ten-year owner validity window defaults, and systemd system unit emission and read-only enablement verification.

The provisioning tool never manufactures signatures, never generates or embeds private signing keys, never runs Docker or staging operations, never executes `systemctl` or privileged commands, and never performs live chain or release signing actions. External issuer signatures for the bootstrap release (`pirate.linux-web2-bootstrap-release/1`) and runtime binding policy (`pirate.web2-runtime-binding-policy/1`) must be supplied from outside the CLI as mode-`0600` signed record files.

## CLI Usage

```sh
node deploy/linux/web2-host-provision-cli.ts \
  --config /absolute/path/to/host-provision.json \
  --action <prepare|provision|status|verify-shutdown> \
  [--attempt <attempt-id>] \
  [--bootstrap-signature /absolute/path/to/bootstrap-signed.json] \
  [--binding-policy-signature /absolute/path/to/binding-policy-signed.json] \
  [--temp-agent-socket /absolute/path/to/agent.sock] \
  [--temp-agent-pid <pid>] \
  [--temp-agent-start-ticks <ticks>]
```

All paths must be absolute and canonical. Duplicate flags (`web2_provision_cli_duplicate_flag`) and action-incompatible flags (`web2_provision_cli_incompatible_option`) are refused. Top-level CLI errors are redacted to a safe error code JSON line on stderr so untrusted paths or bodies are never emitted. Private configuration and signature files must reside inside mode-`0700` directories owned by the current operator UID and have mode `0600` with link count 1.

## Concrete Provisioning Workflow

On a fresh host with a `systemd` section, complete [Before the first prepare](#before-the-first-prepare) before step 1.

```sh
# 1. Prepare unsigned signing requests under a valid attempt ID (safeId: [a-zA-Z0-9_-]{1,128})
node deploy/linux/web2-host-provision-cli.ts \
  --config /var/lib/pirate/host-provision.json \
  --action prepare \
  --attempt attempt-20261215-01

# 2. Sign request-bootstrap.json and request-binding-policy.json externally
#    with the host issuer key (outside this CLI) into mode-0600 files.

# 3. Provision using the same --attempt ID (reuses verified material on retry;
#    reports readiness.ready=false until the admin enables the system unit)
node deploy/linux/web2-host-provision-cli.ts \
  --config /var/lib/pirate/host-provision.json \
  --action provision \
  --attempt attempt-20261215-01 \
  --bootstrap-signature /var/lib/pirate/signed-bootstrap.json \
  --binding-policy-signature /var/lib/pirate/signed-binding-policy.json

# 4. Administrator installs and enables the privately emitted system unit:
#    sudo install -m 0644 /var/lib/pirate/provision-state/pirate-web2.service /etc/systemd/system/pirate-web2.service
#    sudo systemctl enable pirate-web2.service

# 5. Re-run provision (reuses all verified material and stable receipt) to prove
#    readiness.ready=true once live /etc/systemd/system enablement is in place;
#    use status for read-only handoff inspection only.
node deploy/linux/web2-host-provision-cli.ts \
  --config /var/lib/pirate/host-provision.json \
  --action provision

node deploy/linux/web2-host-provision-cli.ts \
  --config /var/lib/pirate/host-provision.json \
  --action status

# Optional standalone shutdown check (must agree with configured socket/pid/startTicks):
node deploy/linux/web2-host-provision-cli.ts \
  --config /var/lib/pirate/host-provision.json \
  --action verify-shutdown \
  --temp-agent-pid <pid> \
  --temp-agent-start-ticks <ticks>
```

## Configuration Reference (`pirate.linux-web2-host-provision/1`)

The private mode-`0600` config JSON specifies: `schema`, `installationId`, `issuerDigest` (must equal `canonicalPublicKeyIdentity(trust)`), optional `priorCommitment` (must differ from `issuerDigest`), `trust`, `managedInputsTrust`, `roles` (`requiredRoles`, `media`, `speech`, `publisherCustody`), `directories` (`serviceDirectory`, `controlDirectory`, `wizardDirectory`, `pairingNonceDirectory`, `bindingDirectory`, `nativeRuntimeDirectory`, `web2SigningDirectory`, `provisionStateDirectory`), `keyAuthenticationFile`, `keyAgentSocket`, `managedInputsFile`, `rpcTransportUrl`, `signingOrigin`, `dns`, `tls` (`upstreamCaFile`/`Sha256`, `canonicalIngressCaFile`/`Sha256`, `canonicalIngressPort`, `ingressExecutable`/`Sha256`, optional `serverCertFile`/`serverKeyFile`), `runtime` (`frontPort`, `innerPort`), optional `ensMirrorAdmissionFile`, `wizard`, `bootstrapBody`, `bindingPolicyBody` (including six required `graph.stateRoots` and `target.installationId`), optional `systemd` (`unitName`, `systemDirectory`, `serviceUser`, optional `keyAgentUnit`, optional `requireEnabled`), and optional `temporaryAgent` (`socket`, optional `pid`, optional `startTicks`).

For Quicknet, the publisher in `roles.publisherCustody` must match the Karaoke issuer address in the active private practice policy or its template. This applies even when the policy defers custody to the managed registration. The operator has a separate role. A missing or mismatched issuer causes `web2_quicknet_publication_authority_conflict` before provisioning creates directories or signing requests. Check the intended public identities before preparing the host. This check alone grants no draw authority.

Use the same canonical path below `/run/` for `directories.nativeRuntimeDirectory` and `bindingPolicyBody.nativeRuntimeDirectory`. Include it in the target's writable roots and mount it read-write at that exact path in the application container. Shipment import and provisioning check for a single matching bind with no overlapping mount destinations. These checks validate the declared target. Verify the running container separately. The emitted unit recreates this mode `0700` directory under the service UID at each start, as described in [Native Runtime Directory and Start Order](#native-runtime-directory-and-start-order). Create it yourself for provisioning and the first attended boot, which both run before the unit does. Do not place it below `/run/user/`, which belongs to login sessions. Keep persistent data elsewhere. Check these bindings before signing because changing the path changes the commitment.

## Boot Chain Composition

At provisioning time, `web2-host-provision.ts` validates `service-secrets/backend.json` with `validateProductionWeb2BootstrapConfiguration` (`web2-production-bootstrap.ts`), validates the paired loopback ports and nonce directory contract (`bootstrap-local-target.ts`), verifies the installed release boot entry with `resolveWeb2ServiceBootCommand` (`web2-service-boot.ts`), and composes `startManagedKeyAgent`/`createManagedKeyClient` (`managed-key-channel.ts`) for temporary agent verification. At runtime boot, `web2-service-boot.ts` spawns the verified release's `web2-service.ts`, which dynamically imports `<releaseRoot>/source/backend.ts` (verbatim copy of `backend-production-web2.ts`) and calls `startPairedOperator` (`bootstrap-local-target.ts`).

1. `prepare` validates configuration, role identities, private directories (including `stateRoots`, `bindingDirectory`, `nativeRuntimeDirectory`, and release-root boundaries), TLS and runtime bindings, owner validity window units, and issuer versus commitment separation. It persists `policyIssuedAt` once in `commitment.json`, writes canonical unsigned signing requests for any missing signatures, and records immutable `signing-start` events under a fresh attempt directory.
2. `provision` runs the same preflight checks, audits every signing `start`/`end` pair against the expected issuer, commitment, and candidate digests, recovers interrupted `signed-before-end` attempts safely, preserves failed attempts immutably, reuses valid already-verified signatures untouched, ingests and verifies externally supplied signed records, confirms temporary managed key agent shutdown bound to the configured socket, validates the assembled configuration against `validateProductionWeb2BootstrapConfiguration`, `linuxCreateRuntimeProfileFrom`, and `resolveWeb2ServiceBootCommand`, writes or reuses `service-secrets/backend.json`, `web2-runtime-profile.json`, `web2-local-installation.json`, and a strictly stable `provision-receipt-<commitmentDigest>.json`, and returns per-run diagnostics separately.
3. `status` performs a strictly read-only inspection of durable attempts, signing start/end pairs, reusable material, and systemd unit enablement status without creating directories or modifying files.
4. `verify-shutdown` confirms that the configured temporary managed key agent socket is unreachable and, if a PID is provided, that the original process identity is no longer alive.

## Owner Validity Window (Seconds vs Milliseconds)

`Web2RuntimeBindingPolicy` and `Web2HostAdmission` store `issuedAt` and `expiresAt` in Unix epoch milliseconds. Provisioning exports `TEN_YEAR_OWNER_WINDOW_SECONDS = 10 * 365 * 86_400` and `TEN_YEAR_OWNER_WINDOW_MS = TEN_YEAR_OWNER_WINDOW_SECONDS * 1_000`. When `expiresAt` is omitted, it defaults to `issuedAt + TEN_YEAR_OWNER_WINDOW_MS`. Second-scaled timestamps (values below `1_000_000_000_000`) are rejected fail-closed with `web2_provision_owner_window_units_invalid`. When `issuedAt` is omitted, the first `prepare` or `provision` call persists it once in `commitment.json` so subsequent runs compute the exact same commitment digest.

## Systemd System Unit Two-Step Handoff (No User Linger)

Unprivileged operator provisioning owns mode-`0700` and mode-`0600` files under its runtime UID and cannot write directly to `/etc/systemd/system`. Systemd setup therefore uses an explicit unprivileged/privileged split without user services or `loginctl enable-linger`:

1. Unprivileged provisioning renders the exact systemd system unit invoking the verified release's absolute `toolchain/node --import toolchain/node_modules/tsx/dist/loader.mjs source/deploy/linux/web2-service-boot.ts <serviceDirectory>/web2-local-installation.json` and writes it privately to `<provisionStateDirectory>/<unitName>` (mode `0600`). The unit runs as the explicit non-root operator `User=` matching the runtime UID, orders `After=network-online.target docker.socket docker.service <keyAgentUnit>`, targets `WantedBy=multi-user.target`, and sets `StandardOutput=null` with `StandardError=journal`. Suppressing stdout prevents journald from capturing the fresh pairing code written by `web2-service.ts` on stdout; operators perform initial pairing from the attended boot described below rather than reading system logs.
2. Privileged host administration (outside this CLI) installs `<provisionStateDirectory>/<unitName>` to `/etc/systemd/system/<unitName>` (mode `0644`) and enables it via `systemctl enable <unitName>`, creating `/etc/systemd/system/multi-user.target.wants/<unitName> -> /etc/systemd/system/<unitName>`.
3. Unprivileged provisioning rechecks the installed unit and canonical `multi-user.target.wants` symlink strictly read-only (`verifySystemdSystemUnitEnabled`), requiring exact full-content match, non-writable canonical directories and unit file, alphanumeric-start unit names without `..`, and either an absolute or relative symlink resolving to the canonical unit path. It reports `enablementScope: "live"` for `/etc/systemd/system` or `enablementScope: "staged"` for an explicit offline root ending with `/etc/systemd/system`, always with `systemdExecuted: false`. Staged enablement proves `systemdUnit.enabled: true` but never claims live readiness (`pendingReasons` includes `systemd_unit_staged_only`). Read-only `status` reports handoff checks only and always includes `status_read_only_reprovision_required` in `pendingReasons` so readiness is only claimed by a verified `provision` run. When the unit or symlink is not yet installed, it explicitly reports `enabled: false` (pending/disabled) without failing unless `requireEnabled: true` is set. Arbitrary directories without `/etc/systemd/system` are refused.

## Native Runtime Directory and Start Order

`/run` is empty after a reboot. On a fresh host the control unit therefore carries these lines, where the name is `nativeRuntimeDirectory` relative to `/run`:

```ini
RuntimeDirectory=<name>
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
```

Systemd creates the directory as root before it starts the service, owned by the unit's `User=`. The service still checks that the path is canonical, owned by its UID and private. `RuntimeDirectoryPreserve=yes` matters because application containers survive a service stop with this directory mounted. Path parts may contain only letters, digits, `.`, `_` and `-`, and may not start with `.` or `-`. Anything else is refused with `web2_provision_systemd_runtime_directory_invalid` before a commitment is recorded.

The same unit has `After=` and `Wants=` for `docker.socket`, `docker.service` and the key agent unit. A missing Docker unit name is ignored. There is deliberately no `Requires=`, `BindsTo=` or `PartOf=`, so restarting Docker or the key agent does not stop the service. The key agent unit needs neither Docker nor this directory and is unchanged.

A host committed before these lines existed keeps its original unit, hash and commitment. An administrator can add the same behavior with `sudo systemctl edit <unitName>`:

```ini
[Unit]
After=docker.socket docker.service
Wants=docker.socket docker.service

[Service]
RuntimeDirectory=<name>
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
```

Readback does not inspect drop-ins. If `commitment.json` is lost, the emitted unit in `provisionStateDirectory` decides which form is rebuilt.

## Key Agent Restart

The running control service follows a restarted key agent by itself. Do not restart the service for it. On its next request the service requires the new socket to be a socket owned by its UID with no group or other access, inside the same private directory as before. The agent must then prove the channel key, the installation and the issuer in one authenticated exchange that carries no secret. Only then is the real request sent.

A request made while no agent is listening fails, and a later one succeeds. A socket that fails any check is refused with `key_agent_changed` or a channel error, and is checked again on the next request. The agent itself must be from a release that supports this exchange. The upgrade CLI does not follow a restarted agent.

A stopping agent refuses new requests at once and lets those in progress finish for up to 30 seconds. Then it aborts them, so that nothing more is signed or written, and allows 10 seconds for a write that has already begun. It releases its lock only when no request is running. Otherwise it exits with `key_agent_stop_incomplete` and leaves the lock, which the next start takes over.

If the agent dies, its replacement can reclaim its own lease after proving that the previous process is gone. With the lease held, it replaces a leftover socket only if the service user owns it, a connection is refused and the socket is unchanged on a second check. If the agent reports `web2_agent_socket_exists`, keep the file and inspect the owner and listener before retrying.

## Docker Socket Group

On a fresh host the control unit carries one `SupplementaryGroups=` line with the numeric group that owns `bindingPolicyBody.target.socket`. Provisioning reads that group from the socket, so it needs no extra setting. The key agent unit has no such line. `prepare` returns the chosen group as `dockerSocketGid`, so check it before signing.

The control service and the web process it starts, which is the public ingress, both hold Docker access. Access to the Docker socket is equivalent to root on the host, so treat a compromise of either process as a compromise of the host. The same applies to anything else the control service starts on the host, including the Dance renderer when the binding policy selects Dance. A child process inherits the group and cannot give it up.

The Dance renderer also runs a media decoder on uploaded recordings. Account for that process when deciding which workloads to place on this host.

### Before the first prepare

Docker must be installed and running, and the configured socket must be usable. A successful `docker` command does not show this, because it may use a different path and may run as root. Check the configured path itself, as the operator who will run `prepare`. This check changes nothing.

```sh
DOCKER_SOCKET=$(jq -er .bindingPolicyBody.target.socket <host-provision-config>)
test "$(realpath -e "$DOCKER_SOCKET")" = "$DOCKER_SOCKET" && echo docker_socket_canonical
stat -c '%F gid=%g group=%G mode=%a' "$DOCKER_SOCKET"
```

Require `docker_socket_canonical`, the type `socket`, a nonzero gid and mode 660. Also confirm with the host administrator that this path belongs to the intended Docker daemon. Neither this check nor provisioning can tell one daemon's socket from another's.

Provisioning reads the socket's path, type, mode and group, and never connects to it. The read comes before the unit is installed, because the group is part of the committed unit. This applies when the configuration has a `systemd` section.

| Host state | `prepare` and `provision` | `status` |
| --- | --- | --- |
| Fresh, with no commitment and no emitted unit | Socket required | Socket required |
| Committed with a group | Socket required, with the same group | Socket not read |
| Committed before the unit had a group | Socket not read | Socket not read |

### If the check fails or provisioning refuses

| Result | Refusal code | Remedy |
| --- | --- | --- |
| Socket missing | `web2_provision_docker_socket_unavailable` | Start Docker. If the socket is still missing, treat the path as wrong |
| Path is a link, passes through one, or is not a socket | `web2_provision_docker_socket_invalid` | Correct the path as below |
| Root's group (gid 0), or a group without read and write permission | `web2_provision_docker_socket_group_refused` | Correct Docker's socket as below |

For a wrong path, set `bindingPolicyBody.target.socket` to the real path of the intended daemon's socket. Where `/var/run` links to `/run`, that means a path under `/run`. Do this only before the first `prepare` has recorded a commitment. The path is part of the signed policy, so on a committed host a wrong path is a stop.

The host administrator must correct the socket group in Docker's own configuration, outside the scope of this guide.

### Existing hosts and denied access

A host provisioned before this line existed keeps its original unit, hash and commitment. If its service has no access, an administrator can add a drop-in with `sudo systemctl edit <unitName>` containing the lines below. The drop-in gives the same child processes the same access. Readback does not inspect drop-ins.

```ini
[Service]
SupplementaryGroups=
SupplementaryGroups=<gid>
```

The drop-in takes effect at the next start. A service that was refused for lack of access holds no control lease, so it can simply be restarted. A service that is still running must first be stopped through the host runbook's stop procedure. Do not use `systemctl stop` or `systemctl restart` on it. Systemd's usual 90-second limit can kill a service that needs longer, and a killed service leaves its lease behind.

A service start without access exits 1 before it takes the control lease. `systemctl status <unitName>` is expected to show `web2_docker_socket_access_denied` and the remedy, and systemd retries every five seconds.

### Recovery

If `commitment.json` is lost after the unit was emitted, the next `prepare` or `provision` rebuilds it. It takes the group from `<provisionStateDirectory>/<unitName>`, so keep that file. A unit without a group stays without one.

The committed group cannot be changed. If the socket group changes, stop. The provisioner reports `web2_provision_docker_socket_group_changed` when the new group would otherwise be usable.

## Service HOME

The control service must receive exactly the `HOME` in its signed `bindingPolicyBody.target.environment`. The whole value must match, so even a trailing slash is a difference. A start with any other value exits 1 with `web2_service_home_mismatch`. Do not change the signed policy to make it match.

Neither the emitted unit nor the attended command below sets `HOME`. In the rehearsal, both units received the service account's home directory until a drop-in set the signed value. Before starting either unit, the host administrator places the same file at both of these paths, owned by root with mode `0644`:

- `/etc/systemd/system/<unitName>.d/home.conf`
- `/etc/systemd/system/pirate-web2-attended.service.d/home.conf`

```ini
[Service]
Environment=HOME=<signed-home>
```

Replace `<signed-home>` with the exact signed value. In the rehearsal it was the installation's signed state root. Once both files are in place, run `sudo systemctl daemon-reload` once, before either start. Do not add this file to the key agent unit.

After every start, confirm that both Node processes, the launcher and the service it starts, have a `HOME` equal to the signed value. Record only whether each one matched. If a comparison is missing or false, stop. Provisioning readback does not inspect drop-ins, so it cannot confirm this.

When its input has a Wizard origin, the provisioning preflight adds one `paired_service` row. It passes only if the running service reports that it compared the two values at this start and they matched. An older service reports nothing, and neither does a service whose signed target has no `HOME`. In both cases the row is `REFUSE_MISSING_EVIDENCE`, and restarting does not change it.

## Attended Boot for Pairing

[Set up a new host](../../docs/self-hosting/host-setup.md) starts this service without a terminal, and stops it. Prefer that. The command below does the same by hand. Never add `--pty`, `--pipe` or `--scope`: the service handles only `SIGINT` and `SIGTERM`, so a lost SSH connection would then end it with `SIGHUP` and leave its lease behind.

systemd runs the service in its own control group, which also holds Caddy. If the main process ends unexpectedly, `KillMode=control-group` makes systemd end everything else in that group, so no old public listener stays open. The lease stays as evidence.

The rehearsal on release `9e4ab587` used an earlier form of this command that was attached to a terminal. It reached Connect wallet with the key agent running and the installed control unit inactive. Reaching that page did not show that `HOME` was right, because that release does not compare it before pairing. With the two drop-ins in place, both the boot process and the control service received the signed HOME before and after pairing. The temporary unit supplies the Docker group for this boot. An ordinary login shell does not inherit the installed unit's groups.

Confirm all of these first.

1. Provisioning has completed, and `<service>/web2-local-installation.json` exists.
2. The installed control unit is inactive. Only one process can hold the control lease. If the unit is enabled, a reboot starts it.
3. The key agent unit is active.
4. The configured Docker socket is a local Unix socket on this host, and Docker is running.
5. The check in [Before the first prepare](#before-the-first-prepare) shows that the socket's group is named `docker`. If the group has another name, stop, because this command does not cover that case.
6. No earlier output file is reused. The setup code appears only in the new file, which only the service account and root can read. A service that renews an unused code requires exactly this file: regular, owned by the service account, mode `0600`, with one link.
7. The administrator is already authorized for `sudo` without a prompt. `sudo -n` fails instead of asking for a password.
8. Both `home.conf` files in [Service HOME](#service-home) are in place with the signed value, and systemd has been reloaded since they were added.

Replace `<service-user>` with the unit's non-root `User=`, `<release>` with the installed release root and `<service>` with `serviceDirectory`.

```sh
sudo -n install -d -m 0700 /var/lib/pirate-web2-attended
OUTPUT=$(sudo -n mktemp /var/lib/pirate-web2-attended/session-XXXXXXXX)
sudo -n chown <service-user>: "$OUTPUT"
sudo -n systemd-run --service-type=exec \
  --unit=pirate-web2-attended \
  --uid=<service-user> \
  --property=SupplementaryGroups=docker \
  --property=UMask=0077 \
  --property=LimitCORE=0 \
  --property=KillMode=control-group \
  --property=AmbientCapabilities=CAP_NET_BIND_SERVICE \
  --property=CapabilityBoundingSet=CAP_NET_BIND_SERVICE \
  --property=StandardInput=null \
  --property=StandardOutput=file:"$OUTPUT" \
  --property=StandardError=journal \
  --setenv=PATH=/usr/bin:/bin \
  --setenv=PIRATE_WEB2_ATTENDED=1 \
  <release>/toolchain/node \
  --import <release>/toolchain/node_modules/tsx/dist/loader.mjs \
  <release>/source/deploy/linux/web2-service-boot.ts \
  <service>/web2-local-installation.json
```

systemd does not restart this unit. `PIRATE_WEB2_ATTENDED=1` lets the service try a slow Dance renderer start up to five times instead of ending.

Read the code with `sudo tail -n 1 "$OUTPUT"`. Remove the file after the service has stopped.

Processes that this boot starts inherit the Docker group, as they do under the installed unit. The command changes no group membership, socket permission or installed unit. If it reports `web2_docker_socket_access_denied`, recheck the socket's group and do not widen access.

This section covers starting the service only. Do not use `systemctl stop` for this unit, for the reason given above. Follow the host runbook's stop procedure.

## Failure Analysis

| Failure mode | Detection point | Refusal code | Durable effect |
| --- | --- | --- | --- |
| Embedded private key or session secret in config | Pre-parse JSON screening | `web2_provision_secret_material_refused` | Zero writes |
| Duplicate CLI flags or malformed CLI arguments | CLI argument parser | `web2_provision_cli_duplicate_flag` or `web2_provision_cli_args_invalid` | Zero writes |
| Duplicate key reference across media, speech, or publisher roles | Role identity check | `web2_provision_role_key_ref_reused` | Zero writes |
| Missing or mismatched `requiredRoles` vs `bindingPolicyBody.graph.requiredRoles` | Role identity check | `web2_provision_required_roles_mismatch` | Zero writes |
| Mismatched `bindingDirectory`, `nativeRuntimeDirectory`, `stateRoots.configuration`, or `releaseRoot` | Graph/directory binding check | `web2_provision_binding_dir_mismatch` / `web2_provision_native_runtime_dir_mismatch` / `web2_provision_release_root_mismatch` | Zero writes |
| Native runtime name that a unit file cannot carry safely | Systemd validation | `web2_provision_systemd_runtime_directory_invalid` | No commitment recorded |
| Native runtime outside `/run/` | Boot path check | `private_run_parent_required` | Zero writes |
| Missing, read-only, misdirected, overlapping or unapproved runtime bind | Application target preflight | `web2_provision_native_runtime_mount_invalid` | Zero writes |
| Non-canonical, symlinked, or non-`0700` private directory | `privateDirectory` check | `backend_private_directory_required` or `backend_path_not_canonical` | Zero writes |
| Key agent, signing, wizard, pairing, state, or stateRoot directory overlap | Directory isolation check | `web2_provision_directory_overlap_refused` | Zero writes |
| TLS CA file, required `graph.tls` cert/key, or ingress executable missing or SHA-256 mismatch | TLS material binding | `web2_provision_graph_tls_required` or `web2_provision_tls_digest_mismatch` | Zero writes |
| Loopback `frontPort` collides with `innerPort` or ingress port | Runtime material binding | `web2_provision_runtime_port_conflict` | Zero writes |
| Second-scaled `issuedAt` or `expiresAt` instead of epoch milliseconds | Owner window check | `web2_provision_owner_window_units_invalid` | Zero writes |
| `issuerDigest` does not match `canonicalPublicKeyIdentity(trust)` | Issuer identity check | `web2_provision_issuer_digest_mismatch` | Zero writes |
| `priorCommitment` equals `issuerDigest` (conflation) | Issuer vs commitment check | `web2_provision_issuer_commitment_conflated` | Zero writes |
| Durable prior commitment differs from current `commitmentDigest` | Commitment continuity check | `web2_provision_prior_commitment_mismatch` | Zero writes |
| Orphan `signing-end`, mismatched issuer/commitment/candidate, or `endedAt < startedAt` | Signing pair audit | `web2_provision_signing_pair_invalid` | Zero writes |
| Missing external signature during `provision` (never manufactured) | Signature collection | `web2_provision_signature_required` | Failed `signing-end` recorded; attempt preserved |
| Invalid signature, wrong issuer, or signed body drift | Signature verification | `web2_provision_signature_invalid` | Failed `signing-end` recorded; attempt preserved |
| CLI `--temp-agent-*` overrides disagree with configured `temporaryAgent` identity | Shutdown binding check | `web2_provision_temporary_agent_socket_mismatch` / `web2_provision_temporary_agent_identity_mismatch` | Zero writes |
| Temporary managed key agent socket still accepts connections or PID still alive | Shutdown confirmation | `web2_provision_temporary_agent_still_running` | Finalization refused; receipt not written |
| Systemd user-unit/linger path, root user, unsafe argv, missing `web2-service-boot.ts`, or non-`/etc/systemd/system` root | Systemd validation | `web2_provision_systemd_*` / `web2_provision_boot_selector_missing` | Zero writes |
| Docker socket missing | Docker socket check | `web2_provision_docker_socket_unavailable` | Private directories may exist; no new commitment written |
| Docker socket path not canonical, or not a socket | Docker socket check | `web2_provision_docker_socket_invalid` | Private directories may exist; no new commitment written |
| Docker socket owned by root's group, or by a group without read and write access | Docker socket check | `web2_provision_docker_socket_group_refused` | Private directories may exist; no new commitment written |
| Docker socket group differs from the committed group | Docker socket check during `prepare` or `provision` | `web2_provision_docker_socket_group_changed` | Commitment and signed material untouched |
| Service received a `HOME` other than the signed one | Service start, before pairing | `web2_service_home_mismatch` | Service exits 1; no control lease taken |
| Existing output file on disk is corrupted or mismatches target digests | Reuse verification | `web2_provision_existing_material_mismatch` | Existing file untouched; refused fail-closed |
