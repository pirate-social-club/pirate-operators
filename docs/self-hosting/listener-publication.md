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

For each path, confirm anonymous reads and playback, then click through at
top level to the verified HTTPS app. Expect `/#/` or `/#song-<postId>` with
no mirror query, login proof or session transfer. With third-party cookies
blocked, verify the same community and song, wallet, sign-in, Study and
posting on that app after restart. Record failures separately. Keep each
unqualified name mode disabled.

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
never authorize mirror publication or release bindings, and explicit ENS mirror
admission is refused in exclusive hosted-origin named mode.

The operator confirms the ENS name and archive in the Wizard. The host uses
the saved bucket token through `mediaStorage.useToken` for that publication
and subsequent refreshes. To reuse a key, set `allowCreate: false` and supply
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
168-hour refresh), the Wizard shows “Refresh overdue”. Check again only
reads ENS and the site's mirror configuration.

The Wizard never modifies signed releases. To enable the immutable `rootCid` in
`COMMUNITY_MIRRORS_JSON` while preserving existing mirrors, derive the next
signed release inputs through `deriveWeb2EnsMirrorSuccessorInputs` (which wraps
`deriveWeb2SuccessorInputs` and checks `installationId`, `origin`, and
`originalPlan.draft.enrollment.communityId`). The Wizard treats mirror admission
as active only after a no-redirect readback of `/.well-known/pirate-client.json`
on the exact verified Web2 origin confirms `communityId`, `canonicalOrigin`,
non-fixture mode, and `mirrors` containing `rootCid`.
