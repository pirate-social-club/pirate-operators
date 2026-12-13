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
