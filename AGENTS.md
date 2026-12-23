# Operators experiment

This is a standalone, public, local-first experiment. The workspace_owner
confirmed D1 through D6 and authorized public repository creation on 2026-11-03.
The initial coordinator bootstrap publishes main after local checks. Later
changes use named branches and pull requests under the workspace lifecycle.

For fresh installations, the [November 30 community address requirements](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md#community-address-requirements) govern the Wizard, registrar and naming work. An operator can bring only HNS or only ENS. Specify how the installed app authenticates its origin before enabling either path.

The workspace_owner's November 14 delivery decision selects a single Linux
profile and the [Web2 release plan](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md).
Web2 and HNS communities use the same on-chain identity, publications and
discovery policy. The Web2 foundation contracts, PR58 repair, and separate publication-consent design are merged source. Naming registry/gateway completion does not block Web2. Preserve the frozen attachment interface before dependent integration.

The first-song pilot omits learning-results and V4 sign-in configuration and
uses plain origin-bound sign-in. Learning publication, Dance and names remain
disabled in that profile. Separate login from publication consent before the
expanded Dance release. Songs, canonical Dance-to-song references and shared
aggregation are in the expanded Web2 scope. HNS can be attached later without
recreating community or content identity. Backup/restore and automated upgrades
remain deferred; storage and disposal limitations must be explicit.

Pirate-hosted enrollment and capped top-ups preserve community publisher and
controller authority. The plan selects 30-day Web2 address verification with
service-side rechecks, not daily on-chain renewal per community. This is an
approved implementation direction, not a qualified deployment.

Alchemy.run continues to own provisioning for existing or selected managed
Cloudflare services: Workers, D1, R2, jobs and bindings. Use cf for diagnostics
and account inspection without independently changing Alchemy-owned resources.
This does not make Cloudflare the selected community-hosting target. Infisical
is the service-secret source. Do not introduce Wrangler configuration.
The first delivery is operator setup through first-song publication; sponsored
customer name buying is later work. This direction authorizes documentation
and the admitted implementation lanes, not an unscoped deployment or key action.
No production deployment, provider credentials, funded operations or mainnet
activity belongs to the local skeleton. Fixture private keys are public test
keys and must never be funded outside a disposable local chain.

The current application-contract target is MegaETH testnet 6343; local tests
use anvil. Use dedicated test keys only under an explicitly admitted testnet
task. No new Pirate contract deployment belongs on another EVM application
chain. External Megapot's Base deployment is a provider dependency, not our
deployment target. Local fork inspection remains distinct from public writes.
The creator-wallet design has its own Sui/Ika and Aeneid testnet scope; this
instruction does not authorize that integration, new credentials or transactions.
Refuse mainnet chain IDs and public local fixture keys. Public-chain scripts
are manual opt-in, use test tokens only and never run in default CI. Mainnet
activity and managed production-key exports remain excluded.

Spaces support is deferred beyond the decentralized-community MVP. The wizard may show Spaces only as disabled Coming soon information; do not implement or provision Spaces or generalize the directory for it as an MVP gate. Nostr is not product scope.

Keep provider simulations explicit and run the actual handlers, cryptography,
WebSockets, storage and pool locally. The local protocol subset must be named;
do not claim full revision 5 or M1 conformance from the skeleton.

Never write personal names. Preserve copied source provenance. Keep each
operational script under 400 lines where practical.

Before publishing code changes, run type checks for affected packages and
meaningful behavioral or artifact checks appropriate to the change. Record the
checked revision, commands and outcomes, including failed, unrun or incomplete
checks and remaining acceptance work. Run npm run check locally when broader
evidence is needed; do not queue a duplicate full local suite by default. Before
merging, require the complete current-base CI caller, all six suites and
release-ready on the exact candidate. Green hosted CI does not resolve a known
local failure or qualify an unrun deployment path.

## Integrated delivery

Use the linked Web2 release plan for current scope and the authoritative task
record for owners and next actions. First-song is an intermediate milestone.
For each activity or reward slice, identify the real UI action, mounted handler,
storage or queue effect and readback before calling the feature integrated.
An adapter probe or a disabled runtime capability is not normal-route acceptance.
Prefer completing the next missing join over creating another framework or
expanding future automation.

Use the accepted centralized implementation and Paper designs as behavioral and
visual references. Inspect them before inventing interactions or asking the
workspace_owner to redesign a settled flow. Preserve source provenance and the
clean-break boundary; references are not runtime dependencies. Keep native MOSS
confirmation and strict request checks without restoring a Pirate approval page.

Automate authorization, private-to-public consent boundaries, canonical song
references, accounting, replay, duplicate effects and interrupted-operation
recovery. Use bounded manual acceptance for real passkeys, camera/microphone,
audio/playback and visual parity. Prepare a reachable candidate, exact short
steps, expected results and evidence capture before requesting the operator's
time; keep the session available for the agreed test window. Recheck changed
joins while reusing unchanged accepted stages within their recorded scope.

Scope, CI and evidence rules apply together: manual acceptance does not replace
required CI, and green CI does not qualify real providers or the combined hosted
journey. Do not create extra fixtures, infrastructure or broad reruns merely to
replace a short manual observation that is actually needed.

## Testing behavior

Never write unit tests after you write code. Highly prefer E2E or integration
tests as the sole testing mechanism. Use them to verify complex features work.
At the end of those tests, produce a verifiable and repeatable artifact.

If you must test a system in isolation, first write down all the ways it could
fail, then write the code. Keep an isolated test only when it protects an
observable behavior, invariant or public contract against a credible regression
that existing E2E or integration tests do not catch.

A test that breaks under a behavior-preserving refactor is asserting
implementation, not behavior. Do not add it. Do not add assertion-free coverage
probes, source/import/string greps, mocks that implement the asserted behavior,
expected values generated by the code under test, tests that only keep a
test-only export or wrapper alive, or near-duplicates of a stronger test.
Artifact identity, cryptographic vectors and independent reproducibility checks
protect release contracts; do not confuse them with source-format assertions.

Never delete or weaken a failing test to make the suite pass. Fix the code, or
ask. Before deleting a test, read it and its production owner, identify the
retained behavioral coverage, and record any uncertainty.

## Required CI and merge path

A draft pull request runs only draft.yml: every type check, plus the tests near
the change. Its release-ready check stays red. Marking it ready for review runs
the full suites, as does every later push to it and every push to main.

The CI caller owns PR and main-push verification. Its release-ready check must
succeed after Local, Web, Study, Karaoke, Wizard and Creator all succeed. The
six suite workflows are reusable; manual suite runs provide diagnostics and
do not replace the required PR gate. Keep concurrency in the caller so reused
suites cannot cancel one another.

Main uses the reviewed .github/main-ruleset.json policy: require a pull request,
current-base qualification and release-ready from GitHub Actions, with no bypass
actors, force pushes or branch deletion. Apply a changed policy only after
independent review and fresh exact-head CI, and read back the effective rules.
Advance main through the reviewed PR, never a direct push.
