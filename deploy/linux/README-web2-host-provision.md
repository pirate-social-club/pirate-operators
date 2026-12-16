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

1. Unprivileged provisioning renders the exact systemd system unit invoking the verified release's absolute `toolchain/node --import toolchain/node_modules/tsx/dist/loader.mjs source/deploy/linux/web2-service-boot.ts <serviceDirectory>/web2-local-installation.json` and writes it privately to `<provisionStateDirectory>/<unitName>` (mode `0600`). The unit runs as the explicit non-root operator `User=` matching the runtime UID, orders `After=network-online.target <keyAgentUnit>`, targets `WantedBy=multi-user.target`, and sets `StandardOutput=null` with `StandardError=journal`. Suppressing stdout prevents journald from capturing the fresh pairing code written by `web2-service.ts` on stdout; operators perform initial pairing during a private foreground handoff rather than reading system logs.
2. Privileged host administration (outside this CLI) installs `<provisionStateDirectory>/<unitName>` to `/etc/systemd/system/<unitName>` (mode `0644`) and enables it via `systemctl enable <unitName>`, creating `/etc/systemd/system/multi-user.target.wants/<unitName> -> /etc/systemd/system/<unitName>`.
3. Unprivileged provisioning rechecks the installed unit and canonical `multi-user.target.wants` symlink strictly read-only (`verifySystemdSystemUnitEnabled`), requiring exact full-content match, non-writable canonical directories and unit file, alphanumeric-start unit names without `..`, and either an absolute or relative symlink resolving to the canonical unit path. It reports `enablementScope: "live"` for `/etc/systemd/system` or `enablementScope: "staged"` for an explicit offline root ending with `/etc/systemd/system`, always with `systemdExecuted: false`. Staged enablement proves `systemdUnit.enabled: true` but never claims live readiness (`pendingReasons` includes `systemd_unit_staged_only`). Read-only `status` reports handoff checks only and always includes `status_read_only_reprovision_required` in `pendingReasons` so readiness is only claimed by a verified `provision` run. When the unit or symlink is not yet installed, it explicitly reports `enabled: false` (pending/disabled) without failing unless `requireEnabled: true` is set. Arbitrary directories without `/etc/systemd/system` are refused.

## Docker Socket Group

On a fresh host the control unit carries one `SupplementaryGroups=` line with the numeric group that owns `bindingPolicyBody.target.socket`. Provisioning reads that group from the socket, so it needs no extra setting. The key agent unit has no such line. `prepare` returns the chosen group as `dockerSocketGid`, so check it before signing.

The control service and the web process it starts, which is the public ingress, both hold Docker access. Access to the Docker socket is equivalent to root on the host, so treat a compromise of either process as a compromise of the host. The same applies to anything else the control service starts on the host, including the Dance renderer when the binding policy selects Dance. A child process inherits the group and cannot give it up. This is accepted for v1.

The first commitment records the group in `commitment.json`. Before that, `status` also needs the live socket. Afterwards `status` uses the recorded group and works while Docker is stopped, but `prepare` and `provision` still read the socket, so start Docker before retrying either one.

A host provisioned before this line existed keeps its original unit, hash and commitment. If its service has no access, an administrator can add a drop-in with `sudo systemctl edit <unitName>` containing the lines below, then restart the unit. The drop-in gives the same child processes the same access. Readback does not inspect drop-ins.

```ini
[Service]
SupplementaryGroups=
SupplementaryGroups=<gid>
```

A service start without access exits 1 before it takes the control lease. `systemctl status <unitName>` shows `web2_docker_socket_access_denied` and the remedy, and systemd retries every five seconds.

### Recovery

If `commitment.json` is lost after the unit was emitted, the next `prepare` or `provision` rebuilds it. It takes the group from `<provisionStateDirectory>/<unitName>`, so keep that file. A unit without a group stays without one.

If the socket's group id changes after commitment, `prepare` and `provision` refuse with `web2_provision_docker_socket_group_changed`. Restore the original group id to continue. Until then, the drop-in above can return the running service to the new group, because its empty first line clears the old one. There is no supported way to change a committed group.

### Foreground pairing and upgrade commands

A login shell does not receive the unit's group. Stop the unit first, because only one process can hold the control lease. An administrator can then run the foreground pairing start in a temporary unit that has the group. Take the command from the installed unit's `ExecStart=` line.

```sh
sudo systemctl stop <unitName>
sudo systemd-run --pty --collect --uid=<serviceUser> \
  --property=SupplementaryGroups=<gid> --property=UMask=0077 \
  --setenv=PATH=/usr/bin:/bin \
  -- <ExecStart command>
```

The user, group, path, umask and command match the installed unit. Stop the foreground process with Ctrl-C, then run `sudo systemctl start <unitName>`.

Run the upgrade CLI the same way, with its own command after `--`. This route has not been proved. Test it on a disposable host before relying on it, and confirm there that the pairing code does not reach the journal.

## Failure Analysis

| Failure mode | Detection point | Refusal code | Durable effect |
| --- | --- | --- | --- |
| Embedded private key or session secret in config | Pre-parse JSON screening | `web2_provision_secret_material_refused` | Zero writes |
| Duplicate CLI flags or malformed CLI arguments | CLI argument parser | `web2_provision_cli_duplicate_flag` or `web2_provision_cli_args_invalid` | Zero writes |
| Duplicate key reference across media, speech, or publisher roles | Role identity check | `web2_provision_role_key_ref_reused` | Zero writes |
| Missing or mismatched `requiredRoles` vs `bindingPolicyBody.graph.requiredRoles` | Role identity check | `web2_provision_required_roles_mismatch` | Zero writes |
| Mismatched `bindingDirectory`, `nativeRuntimeDirectory`, `stateRoots.configuration`, or `releaseRoot` | Graph/directory binding check | `web2_provision_binding_dir_mismatch` / `web2_provision_native_runtime_dir_mismatch` / `web2_provision_release_root_mismatch` | Zero writes |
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
| Docker socket missing, not canonical, not a socket, or owned by root's group or a group without read and write access | Docker socket check | `web2_provision_docker_socket_unavailable` / `web2_provision_docker_socket_invalid` / `web2_provision_docker_socket_group_refused` | Private directories may exist; no commitment written |
| Docker socket group differs from the committed group | Docker socket check during `prepare` or `provision` | `web2_provision_docker_socket_group_changed` | Commitment and signed material untouched |
| Existing output file on disk is corrupted or mismatches target digests | Reuse verification | `web2_provision_existing_material_mismatch` | Existing file untouched; refused fail-closed |
