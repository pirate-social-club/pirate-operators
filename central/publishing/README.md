# Shared publishing

Mount only `createPublishing(...).fetch` on the publishing origin. The other
two methods are private calls. Use the existing managed runtime with one
publishing database and its pinned journal epoch and restore anchor. Supply
the public publishing issuer and primary approval trust anchors independently
of the database. Give the registration reader access to the shared communities
and registrar journals. It only reads them. Keep publishing tables out of the
registrar journal, whose schema is checked exactly.

The registration join uses `central/migrations/0001_communities.sql` (SHA-256
`5e6820a554ece029fa1d9747dbb178e0d2d8422d008425919790e72be0fa6937`),
`packages/community/schema/hosted-enrollment.sql` and `primaryMigration`.
The service checks the exact settings against the claimed enrollment, its
original policy and the consumed registration transaction. The saved
preparation digest selects Handshake mode. That mode also needs the latest
signed primary approval for the same origin and installation. Publishing
never consumes or resets the daily settings allowance.

For activity sites, supply the private `verifiedLearning` lookup to
`createPublishing`. The activity service must retain the Learning address
from validated receipts for the same chain, Directory, community and
installation used by host settings, recognition and primary verification.
Return those four fields and `learningRecords` from that trusted record.
Never source the target from a request, unsigned settings or the current
Directory value. An absent lookup or result permits revision 1 only.
The managed reader checks the exact revision 2 successor and the admitted
LearningResultsV5 contract against this independent address.

Registration does not issue a publishing grant. The trusted provisioning
caller must supply the existing issuer-signed `ManagedPublishingRegistration`
to `provision` after settlement. It binds the deployment, transaction, grant,
custody and installation credential. Apply the existing managed migrations
0001 through 0004 and the admission and window rotation migrations once to
the publishing database. New sites then use the same running handler.
Revocation uses `revokeManagedPublishingAdmission` in this database. It
preserves reconciliation of previously attached selections.

Use `createSigningPage` on a separate HTTPS origin with only the reviewed
Wizard signing closure, its independent digest, static assets and the public
publishing origin. The Wizard still exchanges the typed request and result
through its paired window and checks the channel and opener. The page has
no grant or database input. The private `authorize` call checks the returned
v2 owner authorization, request digest, controller and attached grant against
the current chain view. Pass the returned gate to the existing budget and
dispatch checks. The public owner release routes keep their existing signed
service request and canonical content checks.

## Offline proof

Run in a disposable copy with the sibling `central/registration.ts`,
`central/network.ts` and `central/migrations` present, Node 24.15 or newer
in the 24 series, Anvil 1.9, private TMPDIR and both lockfiles cached.
Run the following together under the workspace `bin/heavy-job`.

```sh
set -eu
npm ci --offline --ignore-scripts --no-fund --no-audit
npm ci --prefix apps/community-wizard --offline --ignore-scripts --no-fund --no-audit
npm run build --prefix apps/community-wizard --offline
node_modules/.bin/tsc -p central/publishing
node --test --test-reporter=tap --test-concurrency=1 central/publishing/*.test.ts > proof.tap
```

The tests use disposable Anvil and persistent Miniflare D1. HTTPS installation
readback, the private verifier observation, wallet interaction and asset
transport are simulated locally. The proof covers scoped admission, signed
owner results and song reservations. It does not exercise a live wallet,
provider purchase, song upload or deployment. Wiring trusted provisioning,
the isolated signing origin and the shared service entry points remains
with the integrator.
