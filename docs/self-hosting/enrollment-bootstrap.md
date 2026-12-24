# Bootstrap a disarmed enrollment service

One staging installation has completed `plan` and `create` live. The
[live evidence](#live-evidence) section says what that run covers and what is
still unqualified. The executable uses real account, custody and RPC access.
Even `plan` makes reads. Only the integration test uses simulated transport.

Use this once for a fresh stock enrollment service feeding the
[registration command](enrollment-origin-cli.md). The only permitted Alchemy
changes are creation of `HostedDatabase` and `HostedService` at stage
`managed`. The service has four bindings, namely D1, the hosted profile,
the configuration and its SHA-256. It receives no registrar or funder key.
The bootstrap never signs, registers, arms, funds or calls a community
endpoint. Funding the publisher is a separate reviewed step. A disarmed
Worker is still public and can receive requests.

## Before a separately authorized run

Use the [operator tools](operator-tools.md) from the same release on
Linux with `flock`. Verify the archive and keep the unpacked directory at
the same path. The builder installs the locked dependencies with `npm ci`
at the product root and in `apps/community-wizard`. When building from
source, use Node 24 and do this immediately before the first plan. Never
run npm inside the unpacked tools.

The Wizard installation must include npm's own
`node_modules/.package-lock.json`. A new plan records the installation as
`owned-committed-lock`, including the path, lock and manifest digests and
a digest over every selected package file. The digests detect changes
after planning. Check the archive or the source locks before planning.

Keep this directory and its dependencies unchanged until `observe`
reports `closed` for every registration using the package. That can be
some time after disarm. Every action checks the same pins, including
`disarm` and the later observations.

A package already recorded as `historical-retained` keeps its original check
by `verifyManagedDependencies` and still needs that preserved installation.
Its files and digest are not rewritten. A fresh install cannot replace it, and
new plans no longer select it. Preserve the original stack directories.

Use the Infisical CLI login for the site, project and environment in the
reviewed request. The command reads `PIRATE_WIZARD_STATE_PASSWORD` and
`CLOUDFLARE_API_TOKEN` from `/runner`. The token must be active and owned
by the reviewed account. `harness/cloudflare-runner-token.ts` checks it
with the provider. A local `cf` login or a shell token cannot supply this
access. See the [token permissions](cloudflare-token-permissions.md).

Disable core dumps and terminal recording. Without a
`TMPDIR` the command makes a private folder in `/tmp` and removes it at the end.
Keep all requests, output and state outside Git. Never supply credentials in a
request, endpoint or command argument.

Reserve the prefix and its D1 name exclusively across operators, including
other machines. Hold the registrar idle across stacks. Directory locks
serialize local callers only. Inventory checks cannot reserve provider
names during a concurrent write. Before a live attempt, independently
qualify the pinned SDK's create behavior on name conflicts, account
pagination and identity fields, the encrypted store, primary D1 readback
and the public route. Stop if exclusive control or create-only semantics
cannot be established.

Prepare an operator-owned JSON file at mode 0600. Set `REQUEST` to its
absolute canonical path. Supply these fields. Only fresh staging adds a profile.
An ordinary request can add a [reviewed registrar revision](#reviewed-registrar-revision-and-publisher-gas).

| Field | Required value |
| --- | --- |
| `directory` | Absolute canonical path to a new empty operator-owned directory at mode 0700. `plan` refuses with `bootstrap_directory_missing_or_not_private` before anything begins if it is not there or open to others. Keep the request outside it. |
| `prefix` | Fresh `pirate-` stack and Worker name. D1 uses the same name with `-hosted-db` appended. |
| `accountId` | Reviewed account ID in lowercase hexadecimal. |
| `projectId` | Infisical project UUID. |
| `infisicalUrl` | Optional. Plain HTTPS origin of the Infisical site. The default is `https://app.infisical.com`. |
| `infisicalEnvironment` | Optional. Lowercase environment slug. The default is `staging`. |
| `registrarReference` | Existing key name for the later registration command. Bootstrap records this reference without reading its value. |
| `policy` | Exact reviewed `pirate.hosted-enrollment-policy/1` document, with decimal strings for the deployment block and registrar revision. |
| `rpcUrl` | Reviewed public HTTPS endpoint for MegaETH testnet 6343. |
| `configurationGateway` | Reviewed public HTTPS gateway base ending in a slash. |

Review the Directory deployment, registrar and public funder addresses,
pilot, notice, limits and service origin. The origin must match the prefix
and the account's Workers subdomain. The default request selects revision 9, one
broadcast attempt and zero initial amounts for both roles. The recorded
revision and prior capacity report are historical observations. The command
checks the Directory code, permission, remaining capacity, expiry, balance,
fee bound and nonce at fresh safe and latest blocks. A changed permission
requires a new review. Never copy or edit an earlier package to match it.

## Reviewed registrar revision and publisher gas

Without the optional field `registrarRevision`, a request must use registrar revision 9. To use another value, put it in `policy.registrarRevision` and repeat it beside the policy in the request. It is a decimal string from 1 to 2^64 - 1 without a leading zero.

`plan` saves the supplied value as `reviewed` in `plan.json`, so the `review` digest covers it. The reviewer compares it before approving. `create` refuses with `bootstrap_review_changed` if the request, the policy or the saved value differ. A default request saves no `reviewed` field.

A reviewed revision does not replace the chain check. Read the Directory's registrar permission first. `plan` and `create` still require the live revision to equal the policy at the safe and the latest block.

Fresh staging does not accept the field. It keeps revision 1.

In v1 `policy.publisherInitialWei` must be `0`, and so must `policy.controllerInitialWei`. The bootstrap refuses any other amount with `bootstrap_policy_invalid`, and the paired launch tools refuse it with `funding_required`. The operator funds the publisher by hand, with a separate transfer to its public address, before the first song.

## Fresh staging

For an independent testnet installation add `"profile": "fresh-staging"` to the request. Use a new Directory V3 and a dedicated idle registrar on chain 6343. Use a fresh `pirate-stage-` prefix, set `policy.pilotId` to that exact prefix and use a dedicated `STAGING_` registrar reference. The later binding step resolves it under `/services/hosted-enrollment` in the staging project. Keep the disposable controller separate from this service role.

Copy the values in `harness/staging-enrollment.ts` into the policy before computing its hash. Revision 1 requires seven days (604800 seconds) for both the invite maximum and the challenge. Use a 600-second safe block age limit, a zero priority fee, one broadcast attempt and zero initial funding for both accounts. The registrar must have nonce zero at safe, latest and pending. The new grant must have no registrations and more than seven days remaining. The bootstrap rechecks these conditions before creating resources.

Keep the provider registration and signing steps separate. An unused chain nonce cannot rule out a reserved transaction in another database. Never reuse a registrar, directory or pending enrollment from a different installation. Use the [staging freshness command](launch-commands.md) for unattended checks.

## Procedure

1. From the product root run `node harness/enrollment-bootstrap.ts plan "$REQUEST"`.
   Check the returned `review` against the canonical SHA-256 of `plan.json`
   and inspect `deployment/managed-web2-package.json`. Confirm both names
   are free, the stage is `managed`, the dependency selection is
   `owned-committed-lock`, and the policy, permission, package and Worker
   digests match the review. The plan ID binds the entire request and stage.
   The plan installs local files only.
2. Set `REVIEW` to the approved 0x-prefixed review digest. In a new process
   run `node harness/enrollment-bootstrap.ts create "$REQUEST" "$REVIEW"`.
   The command checks the stock build again and requires an empty encrypted
   stack with exactly two creates. It rechecks permission and inventory
   before durably writing `intent.json` and submitting the single apply.
3. Require `disarmed` and a matching `complete.json`. Check the Worker
   version, encrypted record digests, database ID and package digest.
   Successful readback joins the stock provider inspection to authenticated
   state, the exact migration ledger, schema and empty primary journals.
   Keep the complete directory and its original state protection available.
4. Copy only `deployment` and `target` from that receipt into the
   [registration request](enrollment-origin-cli.md). Provide a separate
   fresh journal and the signed host selection there. Run the registration
   command's `plan` and require a disarmed result for the intended host.
   Its review is separate. Bootstrap grants no service-wide activation
   authority and reserves no registration capacity.

## Interrupted operation

An error exits 2. Preserve the whole directory even if no output arrived.
With intact package and plan, repeat the same command with the same request
and review. Once `intent.json` exists, `create` only reconciles the original
effect and can finish the receipt after complete matching readback. It
cannot reapply even if the provider appears empty. A partial local package,
missing output, unidentified resource, conflicting receipt, changed
permission, new history or ambiguous provider response requires independent
reconciliation. Stop and preserve the evidence. Never remove an intent,
adopt a resource, replace a database or start a second stack to bypass a
failure. After handoff use the registration journal for subsequent work.
The bootstrap requires fresh D1 and cannot resume a registration.

## Live evidence

On 21 December 2026 (UTC) one staging installation, `pirate-v1-46f3b0c1c2f7`,
ran this procedure on testnet 6343. `plan` returned `planned`. `create`
returned `disarmed` with a matching `complete.json`. The run used the default
request at registrar revision 9 and the `historical-retained` dependencies on
the workstation that holds them. The [registration command](enrollment-origin-cli.md#live-evidence)
then used the resulting service.

These paths still lack live evidence.

- a workstation without the retained managed installation
- the `fresh-staging` profile, or any registrar revision other than 9
- an environment other than `staging`, or a chain other than 6343
- every refusal, an interrupted `create`, reconciliation after a lost reply,
  and removal of a created service
- provider behavior on name conflicts and concurrent writes
- the minimum permissions of the Cloudflare token

## Offline evidence

With the public test dependencies, Anvil and an existing private
`MANAGED_SERVICES_EVIDENCE_DIRECTORY`, run
`node --test --test-concurrency=1 test/enrollment-bootstrap.test.ts`.
The test writes `bootstrap-*/evidence.json` alongside the operation and
registration journals. It uses a local Directory, the stock writer and
verifier with this checkout's locked Wizard install, real stack
collection and Alchemy migrations on disposable D1. Simulated inventory,
native plan metadata, encrypted fixture records and provider responses
exercise refusal and lost-reply recovery through the registration plan.
`test/enrollment-bootstrap-dependencies.test.ts` covers dependency selection
and refusal with an empty HOME and a small synthetic install.
Neither test qualifies the retained installation, native apply, real
provider, real custody or the installed Wizard journey.
