# Shared Web2 and Handshake ingress on Linux

## Failure matrix

| Condition | Required result |
| --- | --- |
| No redirect in the signed policy | Preserve the original ingress object, target digest and Caddyfile bytes. The standalone entrance remains separate. |
| Added, removed or edited redirect after signing | Reject the record or the changed installation target. Never read a second redirect policy from the environment. |
| Missing field, unknown option, alias, loop, wildcard, IP literal, invalid DNS label, wrong public port or Caddy substitution | Reject before rendering or signing. Only the Web2 origin supplies the destination. |
| Public HTTP or HTTPS moved from 80 or 443, or either listener missing | Reject the selection, or start Web2 without the redirect. Confirm both TCP listeners belong to the child. |
| Unprivileged port floor above 80 | Setup refuses a new selection with `hns_unprivileged_ports_required`. At a start, report `hns_redirect_disabled` and start Web2 alone with the unit's `CAP_NET_BIND_SERVICE`. Never change the floor. |
| Caddy exits early, or anything else fails after it began with both names | Prove that the child is gone, then start Web2 without the redirect exactly once. A refused authority check or uncertain custody starts nothing. |
| Redirect directory equals, contains or sits inside a protected path, including through an alias | Reject before signing and recheck the available roots at boot. |
| Valid mixed-case Host or wrong authority | Accept DNS case differences only. Preserve the exact port and SNI checks. Only Web2 upgrades from HTTP. |
| Path traversal, path alias, symlink, hard link, exposed private key permissions or container access to the redirect key | Refuse the unsafe selection. Keep private material out of retained configuration and evidence. |
| Wrong certificate file digest, CA, expired or premature leaf, inadequate remaining life, extra name, wrong SAN, wrong SPKI or mismatched key | Refuse before signing. At a start, never serve it: report `hns_redirect_disabled` and start Web2 without the redirect. A second SPKI cannot authorize different certificate bytes. |
| Missing, unreadable, exposed or damaged leaf, key or redirect directory at a start, or a failed redirect readback | Report `hns_redirect_disabled` and start Web2 without the redirect. Keep the signed configuration file. Try the redirect again at the next start. |
| Proof changes during startup, lost authority, different retained configuration, binary or upstream trust | Refuse before spawn. Preserve the original file and lease journal. Existing child cleanup rules apply after spawn. |
| Unknown, absent or IP SNI, IP Host, mismatched SNI and Host in either direction | Refuse at handshake or HTTP. Neither a redirect nor an application response is acceptable. |
| Cleartext Handshake request or TLS 1.2 with Handshake SNI | No redirect and no application access. Do not automate certificates for the redirect name. |
| Handshake request carrying path, query, credentials, cookies, forwarded headers or a private route | Serve only a no-store 302 to the literal Web2 root. No cookie, input echo or upstream request. |
| Web2 private route, forged forwarding headers or untrusted upstream | Preserve the private route refusal, header filtering, exact Host and verified loopback HTTPS. Never fall back to the redirect. |
| Port 80 or 443 held by another program | Report `ingress_port_in_use`, not a fault of the name. Web2 alone is tried once and needs the same port. |
| Restart or uncertain child ownership | Reprove the same inputs, reuse persistent Web2 state and start at most one owned ingress child. Never start a separate redirect as recovery. |
| Expiry or rotation while running | Require external monitoring and a reviewed cutover. Startup validation cannot enforce live expiry or authorize pin replacement. |

## Selection and authority

For a fresh Web2 host, add exactly one `hnsRedirect` object to
`bindingPolicyBody.ingress` before preparing signatures. Omit the property to
keep the original profile. The following fragment uses placeholder digests.

```json
{
  "hnsRedirect": {
    "hnsHostname": "club.hns-test",
    "tlsCertFile": "/srv/ingress/redirect/leaf.pem",
    "tlsKeyFile": "/srv/ingress/redirect/leaf.key",
    "tlsCertSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "allowedSpkiSha256": ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]
  }
}
```

Use public ACME, a bare canonical Web2 HTTPS origin, `httpPort: 80` and
`httpsPort: 443`. The canonical ingress port must also be 443. Both names
reach one wildcard HTTPS listener. Review every exposed interface and keep the
standalone entrance stopped.

Public startup requires the non-root service UID and
`net.ipv4.ip_unprivileged_port_start <= 80` in its network namespace.
Check with `cat /proc/sys/net/ipv4/ip_unprivileged_port_start`. Confirm
`getcap "$PIRATE_CADDY_BINARY"` succeeds with no output for the exact
executable. The service can hold `CAP_NET_BIND_SERVICE` for a start without the
redirect. The launcher starts the shared Caddy through `/usr/bin/setpriv`,
which clears the inheritable and ambient sets and sets `no_new_privs`, and then checks that `CapInh`,
`CapPrm`, `CapEff` and `CapAmb` are all zero. It does not inspect file
attributes or change any sysctl.
Lowering the threshold affects every process in that namespace. Review
namespace isolation before admitting the host. Loopback fixtures keep their
private CA and leased ports.

The redirect name must be a distinct, lowercase two-label Handshake name.
The Web2 hostname must pass the Wizard DNS syntax checks. IP literals cannot
select either site. The install draft still has to match the signed Web2 origin.
Only Web2 serves the application, sign-in and publication. The redirect grants
no name ownership, Directory identity, login or publication rights. Verify
control, signed addresses, parent DS and TLSA independently as described in
[listener publication](listener-publication.md#handshake-redirect-on-a-host-already-serving-https).

Use canonical absolute paths with ASCII letters, digits, slash, dot,
underscore, plus, hyphen or `@`. Keep the files separate from Caddy storage.
Use service-owned private directories and a single unencrypted RSA, EC or
Ed25519 PEM key with mode 0600. Put both TLS files in dedicated directories
separate from service, provision, control, Wizard, pairing, signing, channel,
Caddy configuration and data, runtime, Docker, maintenance, resource, graph
and feature state trees including Telegram.
Neither directory may contain a protected path or sit under a protected tree.
Provisioning checks aliases before creating directories. Boot rechecks the
paths available to the installed service. Keep bind mounts and untrusted
writers out of these trees. Path checks cannot detect every mount alias.

The certificate must be a single service-owned PEM leaf with only the
selected DNS SAN, a matching common name if present and at least one hour of
remaining validity. If extended key usage is present, include server authentication.
Do not allow group or other writes. Pin SHA-256 of the
exact PEM file bytes and one or two distinct SHA-256 values over DER SPKI,
all in lowercase hex. Compare the active SPKI with independently authenticated
TLSA `3 1 1`. The signed list alone cannot prove DNSSEC or freshness.

## What starts

`web2-host-provision.ts` checks the selection before retaining a signing
commitment. The TLS commitment includes the redirect and the issuer signs
the whole binding policy. Provisioning retains that signed record in
`service-secrets/backend.json`. The installed `web2-service-boot.ts` selects
the verified release and runtime profile. The service loads the production
backend, where `web2-production-bootstrap.ts` verifies the signature and checks
origin, canonical port, file isolation and leaf proof before setup.

`web2-runtime-binding.ts` validates the policy and includes the parsed ingress
in `web2TargetDigest` alongside the target and runtime directory. The host
agent and `web2-local-installation.ts` use that same digest. The installation
retains the exact Caddyfile, waits for authenticated upstream readiness and
calls `startPublicIngress` under the existing operation lease. The signed
selection and the retained file must agree on restart.

The shared Caddyfile commits to the full parsed ingress through a digest.
The launcher passes the verified certificate, key, upstream CA, configuration
and binary as Linux descriptors 3 through 7. This requires accessible
`/proc/self/fd`. The shared profile limits each redirect TLS file and the
configuration to 64 KiB, the upstream CA to 1 MiB and the binary to 256 MiB.
Start only through the owning service. A standalone Caddyfile
invocation lacks the verified descriptors. Path replacement cannot switch the
open files. Protect the service account and immutable inputs against in-place
writes. Keep Caddy administration, configuration persistence and file watching
disabled.

The Web2 site selects the configured ACME issuer. Caddy skips certificate
automation for the name covered by the loaded manual leaf. Automatic HTTP
redirects are disabled for the pair. Only the canonical HTTP host upgrades to
HTTPS. DNS case differences are accepted. An explicit port must match the
listener. The manual site requires TLS 1.3 and strict SNI agreement. Startup
probes the leaf and redirect over loopback and checks both TCP listeners
against the child's socket descriptors in procfs. Public startup also checks
the child UID. Child exit cancels the probe. The start with the redirect and
the start of Web2 alone each have 30 seconds. Public reachability still needs independent verification.

## Renewal and rollback plan

Keep Web2 ACME storage persistent. Monitor the served Web2 chain, manual
leaf expiry, DNSSEC signatures, delegation and TLSA separately. Alert early
enough for approval, propagation, a restart and rollback before the one-hour
startup cutoff. An expired or damaged manual leaf disables only the redirect at
the next start. Web2 starts from a second retained file,
`<configurationFile>.web2-only-<selection digest>`, and the service journal gets
one JSON line with `"event":"hns_redirect_disabled"` and a fixed reason. Alert on
that line. The host inspection shows the same under `names.hnsRedirect`. An upgrade that keeps the installed redirect reports the same line and continues, also when it resumes after an interruption. A redirect that differs from the installed one still needs a sound leaf before any stop.
There is no running expiry watchdog, automatic Handshake renewal, hot reload
or supported in-place pin change in this slice.

Before enabling this on a public installation, qualify a signed successor and
rollback procedure that preserves community identity and state. The existing
target digest and retained Caddyfile prevent an ordinary restart from accepting
a changed policy. Even same-key reissuance changes the file digest. Never
overwrite a live file, edit a retained record or discard the original to rotate.

1. Stage a new key and leaf at distinct private paths. Verify custody, SAN,
   validity, key match and both digests independently. Retain the original
   signed configuration and still-valid private material for rollback.
2. For a key change, independently authorize overlapping old and new TLSA
   records. Verify both over UDP and TCP and through the validated parent
   chain. Wait out prior cache lifetimes before switching the served key.
3. Require reviewed successor signatures, a new target commitment, verified
   configuration and a controlled stop before switching. Confirm the old
   child is absent. Verify both names, isolation, Web2 bootstrap identity and
   a known song after start and again after restart.
4. On failure, stop the candidate and restore only an authorized, still-valid
   original with matching DNS evidence. Keep both pins during the rollback
   window. Retire the old TLSA and key only after cache expiry and readback.
   A compromised key requires separate incident handling.

## Local evidence

Use Node 24, OpenSSL, an owned private `TMPDIR`, the pinned Caddy 2.11.9
binary and its executable digest from `harness/ci/install-caddy.sh`. Run the
provisioning test as a non-root user with a writable test parent under `/run`.

```sh
npm run typecheck
node --test --test-concurrency=1 test/linux-shared-ingress.test.ts test/linux-public-ingress.test.ts test/hns-redirect-entrance.test.ts test/web2-host-{provision,agent,issuer}.test.ts
```

The loopback test reports the path to `shared-ingress.json` with both child
identities, fingerprints, Web2 CA hashes and configuration digest. The public
candidate is adapted offline into `adapted-public.json`. The test runs its
port-80 routes on a leased loopback port. Provisioning uses a disposable
signed backend and a stub executable. Keep fixture directories private and
dispose of them after collecting the non-secret evidence.

One test starts on ports 80 and 443 in a private network namespace, with a port
floor of 80 and of 1024. It is skipped where a user cannot create one.

Still verify the actual non-root unit in an isolated network namespace.
Confirm one child owns TCP ports 80 and 443 and that only Web2 requests
issuance. Repeat after restart. Public DNS, browser behavior, live ACME,
renewal and a production cutover require separate evidence.
