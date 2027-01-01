# Pirate operators

Standalone, public, pre-launch software for independently run Pirate
communities. Its contracts run on a test network, but two features use real
networks: see "Keys, chains and money". Commit no secrets, server addresses,
private domains or machine-specific evidence. `CLAUDE.md` only loads this file.

Start with [README.md](README.md) for layout and local checks, and
[docs/README.md](docs/README.md) for current documents. The
[release plan](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md) sets
scope, but its status notes are dated: check them against source. The
[bare server guide](docs/BARE-SERVER-GUIDE.md) covers installation, and
[deploy/linux](deploy/linux/README-web2-upgrade.md) covers upgrades. The task
record, not this file, holds owners, live state and next actions.

## Product scope

One Linux profile serves a community over HTTPS at a Web2 hostname. Study,
Karaoke, Dance, Live, Rewards, Telegram and `.pirate` name claims are opt-in; an
unselected feature stays off at the server and in the UI. Sign-in is plain and
origin-bound; keep it separate from consent to publish. `/api/learning/*` stays
off. Once selected, Study, Karaoke and Dance serve results by wallet to anyone,
without a session: `/api/public/study/results`, `/api/public/karaoke/results`
and `/api/public/dance/verdicts`.

The community's Handshake and `.eth` names launch with v1, by the
workspace_owner's decision of 2026-12-23. A Web2-only operator may still run
without names, and an operator must be able to bring only HNS or only ENS, under
the
[community address requirements](docs/self-hosting/checkpoint-1-pilot-delivery-20261114.md#community-address-requirements).
Running without a Web2 hostname is unfinished. Specify how the installed app
authenticates its origin before enabling either path. Every address type uses
the same on-chain identity, publications and discovery policy, so adding a name
must not recreate community or content identity. Preserve the frozen attachment
interface.

Pirate-hosted enrollment and capped top-ups preserve community publisher and
controller authority.

An operator runs each upgrade and the community owner approves it; none is
automatic. The backup made during an upgrade is only for immediate recovery
before members return. General backup, restore and moving to another host are
not supported. State storage, recovery and disposal limits explicitly.

Spaces is deferred: the Wizard may show it only as disabled "Coming soon"
information. Do not implement or provision it, or generalize the directory for
it. Sponsored customer name buying is later work. Nostr is not product scope.

## Services and secrets

Alchemy.run owns provisioning for existing or selected managed Cloudflare
services: Workers, D1, R2, jobs and bindings. Use `cf` for diagnostics and
account inspection without independently changing Alchemy-owned resources. This
does not make Cloudflare the community-hosting target. Do not introduce Wrangler
configuration. Infisical is the service-secret source.

## Keys, chains and money

This file authorizes documentation and admitted implementation work, not an
unscoped deployment or key action. It authorizes no production deployment,
provider credentials, funded operations or mainnet activity. Fixture private
keys are public test keys and must never be funded outside a disposable local
chain.

The application-contract target is MegaETH testnet 6343; local tests use anvil.
Use dedicated test keys only under an explicitly admitted testnet task. No new
Pirate contract deployment belongs on another EVM application chain. External
Megapot's Base deployment is a provider dependency, not our deployment target.
Local fork inspection remains distinct from public writes. The creator-wallet
design has its own Sui/Ika and Aeneid testnet scope; this file does not
authorize that integration, new credentials or transactions.

Refuse mainnet chain IDs and public local fixture keys. Public-chain scripts are
manual opt-in, use test tokens only and never run in default CI. Mainnet
activity and managed production-key exports remain excluded.

Two features need a real network, and a person pays from their own wallet. Paid
Live requires Gnosis, chain 100, where the payer spends real xBZZ and xDAI. A
`.eth` name is read on Ethereum, chain 1, where its owner pays a fee to set the
Content record. Keep those exact chain checks and never treat these funds as
test tokens. This gives an agent no permission to transact, sign or fund there.

## Writing changes

Work on a named branch in your own worktree. Finish the next missing step of a
real user journey before adding a framework or future automation. Call an
activity or reward integrated only when you can name its real UI action, mounted
handler, storage or queue effect and readback. An adapter probe or a disabled
capability is not normal-route acceptance.

Never write personal names; identify people by role. Preserve copied source
provenance in `PROVENANCE.json` and the other provenance records. Keep each
operational script under 400 lines where practical.

Inspect the accepted centralized implementation and Paper designs before
inventing interactions or asking the workspace_owner to redesign a settled flow.
They are references, not runtime dependencies.
Owners, reward payers and members each approve in the native MOSS confirmation.
Keep it and strict request checks, and do not restore a Pirate approval page.

Keep provider simulations explicit and run the actual handlers, cryptography,
WebSockets, storage and pool locally. Name the local protocol subset; do not
claim full revision 5 or M1 conformance.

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

Automate authorization, private-to-public consent boundaries, canonical song
references, accounting, replay, duplicate effects and interrupted-operation
recovery. Use bounded manual acceptance for real passkeys, camera/microphone,
audio/playback and visual parity. Before asking for the operator's time, prepare
a reachable candidate, exact short steps, expected results and evidence capture,
and keep the session available for the agreed test window. Recheck changed joins
and reuse unchanged accepted stages within their recorded scope. Do not create
extra fixtures, infrastructure or broad reruns merely to replace a short manual
observation that is actually needed.

## Checks before publishing

Before publishing code changes, run type checks for affected packages and
meaningful behavioral or artifact checks appropriate to the change. Record the
checked revision, commands and outcomes, including failed, unrun or incomplete
checks and remaining acceptance work. Prefer an early draft pull request for the
quick checks; GitHub runs the full suites once it is ready for review. Run `npm run check` locally when broader evidence is
needed; do not queue a duplicate full local suite by default.

Manual acceptance does not replace required CI. Green CI does not resolve a
known local failure, qualify an unrun deployment path, or qualify real providers
or the combined hosted journey.

## Required CI and merge path

Advance main through a reviewed pull request, never a direct push. Before
merging, require the complete current-base CI caller, all six suites and
`release-ready` on the exact candidate.

A draft pull request runs only draft.yml: every type check of the product, plus
the tests near the change. Its release-ready check stays red. Marking it ready for review runs
the full suites, as does every later push to it and every push to main.
Run named tests on a branch [with draft.yml](docs/draft-runs.md), not a new workflow.

The caller, `.github/workflows/ci.yml`, owns pull request and main-push
verification. `release-ready` needs Local, Web, Study, Karaoke, Wizard
and the `image-runtime-ca` job to succeed. The creator spike is not part of it: it
runs by hand, or when its own folder changes. Manual suite runs are diagnostics and
do not replace the required gate. Keep concurrency in the caller so reused suites cannot cancel one another.

Main uses the reviewed `.github/main-ruleset.json` policy: require a pull
request, current-base qualification and `release-ready` from GitHub Actions,
with no bypass actors, force pushes or branch deletion. Apply a changed policy
only after independent review and fresh exact-head CI, and read back the
effective rules.
