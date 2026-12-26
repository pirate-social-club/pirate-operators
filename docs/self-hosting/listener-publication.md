# Offline listener archive check

Use the existing listener builder for development. For a candidate, run the
check below. It builds a new signed-out site, checks the release and CAR
against the pins, repacks the site and compares every archive byte. It never
uploads, resolves a name, issues a certificate or changes a record.

1. Obtain the reviewed full commit independently. Use a clean checkout of
   that revision with matching dependencies and Node 24. Keep it quiescent.
   An exported tree without Git cannot establish a clean HEAD.
2. Take the Directory community ID from the verified installation and the
   exact HTTPS origin from its verified selection. Keep a verified ordinary
   domain primary. For name-only setup use the permanent issued origin after
   verifying its binding. Never substitute the mirror, derive the origin from
   the visitor URL or infer it from a reservation. See
   [hosted origin setup](wizard-hosted-origin.md).
3. From the checkout's `apps/web`, supply those three independent values and
   a new absolute directory outside the checkout. Keep the receipt outside
   the checkout too. Use a fresh receipt path. Start outside Git hooks with
   `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`,
   `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL` and
   `LISTENER_SITE_TITLE` unset. The gate refuses inherited overrides. Both
   HTML documents must exactly match the pinned listener configuration,
   security policy and host-derived titles, even after repacking. The site
   must contain only the fixed documents, redirects, release manifest and
   the listed assets with matching sizes and digests. Use a full checkout
   without assume-unchanged or skip-worktree flags. Local and global excludes
   cannot hide extra source files from the additional untracked-file check.
   It respects project ignore files and shared `node_modules` links.

```sh
node scripts/check-listener-publication.ts \
  --source-commit "$REVIEWED_COMMIT" \
  --canonical-origin "$VERIFIED_ORIGIN" \
  --expected-community-id "$DIRECTORY_COMMUNITY_ID" \
  --out-dir "$NEW_DIRECTORY" > "$RECEIPT"
```

Stop on any nonzero exit or missing receipt. Discard the candidate from
consideration even if files exist. On success retain the receipt independently.
Compare its pins to the installation and its root CID and hashes to
`car/car.json`. Recheck `sha256sum "$NEW_DIRECTORY/car/site.car"` against
`carSha256` before any later handoff. Only those bytes were checked. An
unsigned local receipt provides no authority to publish or enable routing.

## Visitor acceptance still required

ENS needs independent evidence of current control, contenthash matching
the checked CID, native resolution and an ordinary browser opening
`https://<name>.eth.limo`. An intercepted URL or local Kubo subdomain
only exercises the read path and links.

Handshake separately needs current control and validated signed records for
`club.<tld>` through a Handshake-aware resolver. Record the actual browser,
trust path and served community and song. Check that a stale or invalid
binding fails closed. No Handshake gateway or signed route is established by
the builder, a synthetic host, a reservation or the ENS check.

For each path, confirm anonymous reads and playback, then follow the listener
links at top level with third-party cookies blocked. Check the displayed host
and community ID, the selected song or profile, and the existing session on
the app. Check wallet sign-in, Study and posting there after restart. Record
failures separately. Keep each unqualified name mode disabled.

## Listener links to the app

The listener offers links to the app only after its current public read
matches the installed community ID and HTTPS origin. During loading, on
failure, during retry and on the missing-page document it offers no sign-in.
A listener without an installed ID still allows public playback.

The destination is the configured origin at `/`. The query contains exactly
one `listenerCommunity` (the configured lowercase `0x` plus 64 hex digits)
and one `listenerOrigin` (the configured HTTPS origin, URL-encoded, including
any non-default port). The fragment follows the query and is `#/`,
`#song-<postId>` or `#profile-<authorId>`. Older songs and songs the listener
cannot render keep their song ID. No gateway query, account, grant, login
proof or session is copied. Media and publication receipts keep their own URLs.

The app uses the pair only for comparison. It checks the actual origin and
the site's public bootstrap and community on arrival and again on Sign in,
before opening the wallet. The comparison stays with internal fragment
navigation and wallet links, including a new tab or another tap on Wallet.
Losing access clears claim and resume data but keeps the comparison on
the page and its sign-in link. Either parameter requires both. A malformed,
duplicate, incomplete, unreadable or conflicting result blocks sign-in.
On retry the public page can load while sign-in waits for the current
session answer. A marked wallet waits for the comparison and session
before reading private rewards or showing controls.
Check the link and try again. Retry keeps the route and never signs in by
itself. If browser activation expires, tap Sign in again. Direct visits
without either parameter keep their usual behavior.

This catches accidental changes between cooperating clients. It cannot
authenticate a community independently. Public answers can be cached by the
service, and the site can change after a check. A gateway can change the
link, and a destination controls its own code and answers. An old listener
or a redirect removing both parameters looks like a direct visit. An old
app may ignore the pair. Check the receiving app before publishing new links
and test both mixed-version directions. Existing sessions, admission checks,
server authorization and requests already sent remain independent of the link.

## Optional ENS mirror host setup

To offer the optional additive ENS mirror in the Wizard for a verified ordinary
Web2 community (keeping the verified HTTPS domain canonical), provide a
host-signed `pirate.web2-ens-mirror-admission/1` record either at the private
`ensMirrorAdmissionFile` path in the production bootstrap configuration or at
`web2-ens-mirror-admission.json` inside `wizardDirectory` (mode `0600`).

The signed admission record must be verified by the installation trust anchor
and pin `installationId`, `canonicalOrigin`, the checked
`pirate.listener-offline-check/1` receipt (`expectedCommunityId`,
`canonicalOrigin`, `sourceCommit`, `rootCid`, `carSha256`,
`releaseManifestSha256`), an absolute `0600` private path `carFile` whose
SHA-256 matches `carSha256`, and explicit server `ensConfig` (HTTPS `rpcUrl`,
`keyLabel`, and either a canonical bare IPNS libp2p-key `expectedIpns` such as
`k51...` or `k2k4...`, or opt-in `allowCreate: true`). Unsigned local receipts
never authorize mirror publication or release bindings. If the signed host
policy has `ensMirrorAdmissionSha256`, only the file with exactly those bytes
is accepted, and a new admission needs a new signed policy. A missing or
refused file switches off only the mirror. Explicit ENS mirror
admission is refused in exclusive hosted-origin named mode.

With `ensName` in the choices, setup makes this record itself. See
[ENS name](../BARE-SERVER-GUIDE.md#ens-name). The rest of this section applies
to both ways.

The key from “Connect storage” publishes and renews the name. A host can use a
separate token file instead. While that file exists, only the file counts. A
damaged one stops publication and is never replaced by the storage key. Before
upgrading a host with an active mirror, confirm that the key in use can access
the original IPNS key and the recursively pinned root. Preserve the current key
and target. Stop the upgrade if access is unproven.

Never give a test server a token of the Filebase account that holds a live name,
not even for another bucket. Give it an account of its own. See
[a Filebase account for each site](../BARE-SERVER-GUIDE.md#a-filebase-account-for-each-site).

For a separate token, an authorized host operator projects the managed secret at
`<wizardDirectory>/ens-mirror/filebase-ipns.token` in the private directory
owned by the service user. Use a regular file owned by that user with mode
`0400` or `0600`, no links, and one bearer token of at most 1024 ASCII bytes
with an optional final LF. Keep the plaintext projection out of snapshots,
release artifacts, evidence, browser requests and admission records. Rotate
by atomic replacement. The host reopens the file on every operation. The
Wizard checks file metadata only. Actual authorization is checked on use.

Reload the ENS page in the Wizard after adding, replacing or removing the file.
If it still reports a missing key, check the path, ownership, permissions and
size. A malformed file can pass the metadata check. Publish then reports the
error and changes nothing. Correct the file and choose Publish again. Keep the
same admitted key. A scheduled renewal keeps its retry delay.

To reuse a key, set `allowCreate: false` and supply
the exact `expectedIpns`. Verify the key appears in the bucket's `key/list`.
Resolve missing or conflicting keys before retrying. Never replace a key just
because its label is unavailable.

The ENS Content record points to `ipns://<key>`, which resolves to the checked
`rootCid`. [Filebase RPC](https://filebase.com/docs/ipfs/rpc-api) documents a
48-hour default validity and a separate five-minute resolver cache. It gives
no maximum validity. Filebase describes [four-hour republication for managed
Names](https://filebase.com/blog/unveiling-names-a-dive-into-ipns-on-filebase/).
The RPC documentation makes no such promise for bucket keys.

The running Web2 service renews the same IPNS record after 24 hours with
`validity=168h`. Closing the Wizard or letting pairing expire leaves renewal
running. The host checks for overdue work on startup, backs off after failures
and drains any active refresh before closing storage.

Each renewal requires the service lease, matching signed admission, the
canonical site's active mirror entry, the original key and a recursive pin.
A conflicting target stops the refresh. The host requires a successful
publish reply and an uncached readback before recording success. It never
creates keys, uploads archives or edits ENS during renewal. After 168 hours
without confirmation (or 48 hours for pre-upgrade entries before their first
168-hour refresh), the Wizard says “This name may no longer open your page.”
Check only reads ENS and the site's mirror configuration.

A renewal that is skipped, for example while the site does not answer, records
no failure. The Wizard therefore also warns once two days have passed since the
last renewal. It also warns after three failures in a row. In both cases it says
what the owner can do and offers Publish for the same page, which renews it.

A new host can name the `rootCid` in its first signed policy. See
[ENS mirror from the first day](host-setup.md#ens-mirror-from-the-first-day).

The Wizard never modifies signed releases. On an installed host, to enable the immutable `rootCid` in
`COMMUNITY_MIRRORS_JSON` while preserving existing mirrors, derive the next
signed release inputs through `deriveWeb2EnsMirrorSuccessorInputs` (which wraps
`deriveWeb2SuccessorInputs` and checks `installationId`, `origin`, and
`originalPlan.draft.enrollment.communityId`). The Wizard treats mirror admission
as active only after a no-redirect readback of `/.well-known/pirate-client.json`
on the exact verified Web2 origin confirms `communityId`, `canonicalOrigin`,
non-fixture mode, and `mirrors` containing `rootCid`.

## Rehearsing additional entrances on an existing installation

First record the installed release, host installation ID, Directory community
ID, canonical origin, current mirror list and a published song with its audio
digest. Keep the host installation ID separate from the public registration
identifier. Check the bootstrap directly over trusted HTTPS without redirects.
Compare the community and feed with the recorded identity and song. From a
different origin, check anonymous access to bootstrap, community, feed, author,
proof and ranged audio. Expect wildcard CORS without credentials on these
public reads. A successful same-origin player alone cannot establish this.

### When media and IPNS custody must stay separate

Use a dedicated destination and a credential scoped to that destination.
Never project the media token into the IPNS file. The service cannot infer
provider permissions or detect copied values from file metadata. Require
independent confirmation of scope. For an existing key the publisher needs
key listing, recursive pin inspection, archive import when missing, name
publication and resolution. Keep key creation disabled for this rehearsal.
Confirm the exact key label and public IPNS ID and establish that no existing
entrance depends on that key.
Verify custody and the prior target independently. Preserve the prior target
and its pin for rollback. Stop on unknown ownership or a conflicting target.
Require a checked archive, independent retention and retrieval, a signed
successor preserving prior mirrors, and readback of the admitted CID.
Record uncached IPNS resolution and renewal evidence separately. An unchanged
resolution after a lost renewal reply cannot prove extension of validity.

### Handshake redirect on a host already serving HTTPS

Confirm a dedicated listener address or a reviewed routing plan for TCP 443.
The redirect uses a separate Caddy configuration. An existing
wildcard listener can prevent a second bind. Preserve the canonical service
and authoritative DNS on both transports. Compare the existing delegation,
signed zone, addresses and TLSA records before considering any change.

The operator CLI in `harness/hns-entrance-cli.ts` expects a running redirect.
Even `verify` requires local TLS file access and supplied custody evidence.
It rejects anchored custody. The reconciliation mode can publish challenges
and change records. Neither mode is a public probe. For public observations,
query the authority over UDP and TCP and independently validate the parent
DS through a Handshake trust path. Check signed A and AAAA answers or denial
and the leaf SPKI against TLSA `3 1 1` at `_443._tcp.club.<tld>.`.

With validated trust, request a disposable path and query. Expect a no-store
302 to the exact canonical root with no cookie, path or query carried over.
Verify the destination bootstrap again and open the recorded song there.
Repeat after restart. Preserve the existing entrances if any step fails.
