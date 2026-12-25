# Create the registration service

The registration service is one Worker with one D1 database at Cloudflare. It registers communities on MegaETH testnet, chain 6343, with one registrar account. The code calls it the hosted enrollment service. `harness/enrollment-bootstrap.ts` creates it once, closed. The [registration command](enrollment-origin-cli.md) opens and closes it later.

The guide has [the commands in order](../BARE-SERVER-GUIDE.md#registration-service). This page says what they check, what they leave behind and what to do after an interruption.

The command creates exactly two resources, the Worker and the database, at the Alchemy stage `managed`. The Worker gets four bindings: the database, the name of its profile, its configuration and the SHA-256 of that configuration. It gets no registrar key and no funder key. The command signs nothing, sends no transaction and moves no money. A closed service still has a public address and can receive requests.

## Before you start

Run it from the unpacked [operator tools](operator-tools.md) of the same release, or from a source checkout with the locked packages installed at the root and in `apps/community-wizard`. It needs Linux with `/usr/bin/flock`.

Keep that folder at the same path and unchanged until `observe` reports `closed` for every registration that uses the service. The plan records the path and a digest of every deployment package file, as `owned-committed-lock`. Every later action compares them again, also `disarm`. Never run `npm` in the unpacked tools.

A service whose package says `historical-retained` was made with an earlier release. It still needs the exact dependency folder that it was made with, and a new install cannot replace that.

Sign in with the `infisical` command. The command here reads two secrets from the folder `/runner` of the project in the request: `PIRATE_WIZARD_STATE_PASSWORD` and `CLOUDFLARE_API_TOKEN`. The token must be active and belong to the account in the request, which the command asks Cloudflare. It does not use a `cf` login or a token in the shell. See the [token permissions](cloudflare-token-permissions.md).

Keep the request, the output and the state outside Git, and never put a secret in the request or in an argument. Nobody else may create a Worker or database with this name, or use the registrar, while the command runs. The lock on the folder works on this machine only.

## The request

The reference lists [the fields and the rules for the policy](../BARE-SERVER-REFERENCE.md#registration-service-request). Two more fields are optional: `infisicalUrl`, a plain HTTPS origin, and `infisicalEnvironment`, a lowercase name. Without them the command uses `https://app.infisical.com` and `staging`.

## Reviewed registrar revision and publisher gas

Without `registrarRevision` in the request, the policy must have registrar revision `9`. For another revision, put the number in `policy.registrarRevision` and repeat it beside the policy as `registrarRevision`. It is a decimal string from 1 to 2^64 - 1 without a leading zero. `plan` saves it as `reviewed` in `plan.json`, so the review digest covers it.

This number never replaces the chain. `plan` and `create` read the registrar's permission at the safe and the newest block. Both must show the revision of the policy, room for another registration, an end time in the future, enough balance for one registration and no waiting transaction. If the permission has changed since the plan, `create` refuses with `bootstrap_permission_changed`, and a new plan and review are needed.

`policy.publisherInitialWei` and `policy.controllerInitialWei` must both be `0`. Any other amount is refused with `bootstrap_policy_invalid`. So the service never funds anybody, and somebody [sends the publisher its gas](host-setup.md#7-fund-the-publisher) by hand.

## Fresh staging

For a test installation with its own new directory contract and its own unused registrar, add `"profile": "fresh-staging"` to the request. The [rules in the reference](../BARE-SERVER-REFERENCE.md#registration-service-request) and the values in `harness/staging-enrollment.ts` then apply. The revision is always 1, and the field `registrarRevision` is not accepted.

The registrar must have nonce zero at the safe, newest and pending block. Its permission must have no registrations and more than seven days left. The command checks this again before it creates anything. An unused nonce does not show a transaction that is reserved in another database. So never reuse a registrar, a directory or an unfinished registration of another installation, and use another account as the test community's controller.

Use the [`staging` check](launch-commands.md#safe-block-age) before unattended sign-ins.

## Procedure

1. Run `node harness/enrollment-bootstrap.ts plan "$REQUEST"`. It builds the package in `deployment`, writes `plan.json` and prints `planned` and the `review` digest, which is the canonical digest of `plan.json`. It creates nothing at Cloudflare. The reviewer compares `plan.json` and `deployment/managed-web2-package.json` with the request: the names, the policy, the permission and the digests of the package and the Worker.
2. Set `REVIEW` to the approved digest, with `0x`, and run `node harness/enrollment-bootstrap.ts create "$REQUEST" "$REVIEW"`. It builds the Worker again and compares it, requires an empty state and a plan with exactly two creates, and checks the permission and the names once more. Then it writes `intent.json` and applies once.
3. Require `disarmed` and the matching `complete.json`. By then the command has compared the Worker version, its bindings, the database and its schema with the package, and has found the tables empty.
4. Copy only `deployment` and `target` from `complete.json` into the [registration request](enrollment-origin-cli.md). Keep the whole folder, because it holds the encrypted Alchemy state.

## Interrupted operation

An error has exit code 2 and can follow a real change. Keep the whole folder, even if there was no output. Repeat the same command with the same request and review.

Once `intent.json` exists, `create` only compares what is there and finishes the receipt. It never applies a second time, even if Cloudflare shows nothing.

Stop and ask the reviewer if the package is incomplete, a resource is unknown, the receipt or the permission differs, or the tables are not empty. Never remove `intent.json`, adopt a resource, replace the database or start a second stack to get past a refusal. The command needs a new database and cannot continue a registration. After the first registration, use the registration command and its journal.
