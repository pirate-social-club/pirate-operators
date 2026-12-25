# Linux Web2 Fresh-Host Dedicated Ed25519 Issuer Runbook

This runbook covers the dedicated nonfunded fresh-host Ed25519 issuer library (`deploy/linux/web2-host-issuer.ts`) and CLI (`deploy/linux/web2-host-issuer-cli.ts`). It provides offline external signing for the Linux Web2 fresh-host provisioning flow (`deploy/linux/web2-host-provision.ts`) without live network activity, funded keys, Docker, or systemd privileges. The actions `prepare`, `provision` and `status` named below belong to [that flow](README-web2-host-provision.md).

## Scope and Boundaries

The issuer manages a dedicated Ed25519 keypair stored as an exact 48-byte DER PKCS8 file inside a canonical mode-`0700` directory (`issuer-ed25519.pkcs8.der`, mode `0600`, exclusive create) alongside public trust metadata (`issuer-public.json`, mode `0600`). Private key bytes are never returned, logged, or copied outside the issuer directory, and private buffers are zeroed directly in `finally`.

Initialization requires at least one `--exclude-root` path and verifies canonical disjointness (blocking trailing-slash and symlink-alias bypasses) before creating the directory or generating any key. Repeat `--exclude-root` for every captured host directory, state root, release tree, and key-agent location so the issuer directory stays strictly outside host-captured storage.

Signing admits a prepared provisioning attempt only when the caller supplies the provisioning configuration file, the exact prepared `--attempt` ID, an independently reviewed `--commitment` digest, and explicit external output paths outside every provisioning root and outside `issuerDir`. Before writing either output file, `sign` validates `status`, `commitment.json` (active millisecond owner window), policy generation `1`, trust anchor, directory isolation against all provisioning roots, exact request and envelope keys, open start pairs, and `verifyWeb2BootstrapRelease`.

## Mapping Public Output Into Provisioning Config

The `public` command emits JSON containing `trust.keyId`, `trust.spki` (canonical base64 DER Ed25519 SPKI), and `issuerDigest` (the SHA-256 hex digest of the canonical DER SPKI bytes). Copy `trust` (`{ "keyId": "...", "spki": "..." }`) into the `trust` field of the `pirate.linux-web2-host-provision/1` configuration file and copy `issuerDigest` into its top-level `issuerDigest` field before running `prepare`.

## CLI Usage

The paths below are illustrative examples. Substitute your host's actual absolute canonical paths, repeat `--exclude-root` for every captured host location, and create an operator-owned mode-`0700` external output directory before calling `sign`.

```sh
# 1. Initialize a dedicated issuer outside all captured host locations
node deploy/linux/web2-host-issuer-cli.ts \
  --action init \
  --issuer-dir /var/lib/pirate-issuer \
  --key-id host-issuer-01 \
  --exclude-root /var/lib/pirate/host \
  --exclude-root /var/lib/pirate/release

# 2. Export public trust (keyId, spki) and issuerDigest for the provisioning config
node deploy/linux/web2-host-issuer-cli.ts \
  --action public \
  --issuer-dir /var/lib/pirate-issuer

# 3. Create an operator-owned mode-0700 output directory outside all provisioning roots
install -d -m 0700 /var/lib/pirate-signed-out

# 4. Sign the prepared provisioning attempt using the reviewed COMMITMENT from prepare
node deploy/linux/web2-host-issuer-cli.ts \
  --action sign \
  --issuer-dir /var/lib/pirate-issuer \
  --provision-config /var/lib/pirate/host/host-provision.json \
  --attempt attempt-20261215-01 \
  --commitment "${COMMITMENT:?set the reviewed digest from prepare}" \
  --bootstrap-out /var/lib/pirate-signed-out/bootstrap-signed.json \
  --binding-policy-out /var/lib/pirate-signed-out/binding-policy-signed.json
```

All paths must be absolute, canonical, and without trailing slashes. Duplicate flags (except repeatable `--exclude-root` on `init`) and action-incompatible flags are refused. Top-level CLI errors are redacted to a safe error code JSON line on stderr so private material, untrusted paths, or request bodies are never emitted.

## Partial Retry and Interrupted Output Recovery

If `provision` accepts `bootstrap` on attempt 1 and refuses `binding-policy`, running `prepare` for attempt 2 writes only `request-binding-policy.json` and `start-binding-policy.json` because `status.reusableSignatures` already includes `bootstrap`. Running `sign` on attempt 2 verifies `bootstrap` reuse from `status`, validates the existing external `--bootstrap-out` file (exact 4-key signed envelope matching trust and raw body), never re-signs `bootstrap`, and signs only `binding-policy`.

If `sign` itself is interrupted after writing `--bootstrap-out` and before writing `--binding-policy-out`, re-running the exact same `sign` command validates and reuses `--bootstrap-out` (`"reused"`) and writes only `--binding-policy-out` (`"created"`). Any tampered or mismatched existing output file fails closed without overwriting.

## Failure Analysis

| Failure mode | Detection point | Refusal code | Durable effect |
| --- | --- | --- | --- |
| Missing `--exclude-root` at `init` | Init root guard | `web2_issuer_exclude_roots_required` or `web2_issuer_cli_args_invalid` | Zero writes |
| Non-canonical, symlinked, trailing-slash, or non-`0700` issuer directory | `absPath` / `assertExactIssuerDir` | `web2_issuer_path_invalid`, `backend_private_directory_required`, or `web2_issuer_directory_mode_invalid` | Zero writes |
| Re-initializing an existing issuer directory | Exclusive key/public write | `web2_issuer_already_initialized` | Existing key untouched |
| Issuer directory overlaps an excluded root (or symlink alias) at `init` or any provisioning root at `sign` | Canonical root isolation check | `web2_issuer_directory_overlap_refused` | Zero writes |
| Output file overlaps any provisioning root, `issuerDir`, or duplicate output paths | Output path validation | `web2_issuer_output_location_invalid` | Zero writes |
| Private key mode is not `0600`, length is not 48 bytes, or does not derive stored SPKI | Key custody check | `web2_issuer_key_mode_invalid` or `web2_issuer_keypair_mismatch` | Zero writes |
| Non-canonical SPKI or tampered `issuer-public.json` | Public metadata validation | `web2_issuer_public_invalid` | Zero writes |
| Provisioning config trust or `status.issuerDigest` mismatches issuer trust/digest | Trust check | `web2_issuer_trust_mismatch` | Zero writes |
| Policy generation is not `1` or millisecond window is not active (`issuedAt <= now < expiresAt`) | Policy/window admission | `web2_issuer_policy_generation_invalid` or `web2_issuer_window_inactive` | Zero writes |
| Independent `--commitment` equals `issuerDigest` or disagrees with `status`/`commitment.json` | Commitment check | `web2_issuer_commitment_conflated` or `web2_issuer_commitment_mismatch` | Zero writes |
| Missing open `start-<kind>.json` (not in `status.reusableSignatures`), attempt already closed, or interrupted `signed-<kind>.json` awaiting reconciliation | Open start pair check | `web2_issuer_open_start_required`, `web2_issuer_attempt_already_closed`, or `web2_issuer_attempt_reconcile_required` | Zero writes |
| Request file has extra keys, is a signed wrapper, or mismatches raw body/digest | Strict request validation | `web2_issuer_request_body_invalid` | Neither output written |
| Immutable release tree fails `verifyWeb2BootstrapRelease` | Pre-write release verification | Upstream release assertion | Neither output written |
| Existing output file has extra envelope keys, wrong issuer/body, or wrong mode | Safe reuse check | `web2_issuer_output_mismatch` | Existing file untouched |
| Duplicate or action-incompatible CLI flags | CLI parser | `web2_issuer_cli_duplicate_flag` or `web2_issuer_cli_incompatible_option` | Zero writes |
