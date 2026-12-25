# Deploy a signing site

The owner approves in a window of a signing site, because the Wizard itself runs at a loopback HTTP address and the signing window must have an HTTPS address. A signing site is one Cloudflare Worker. It serves the page `/operator-signing` with its scripts, and `/operator-signing/manifest.json` with the digest of everything it serves, `closureSha256`. It has no database, bucket, queue, schedule or key.

`harness/operator-signing-helper-cli.ts` packages, deploys and checks such a site. Only the operator of a signing site needs it. Everybody else receives the site's origin and its `closureSha256` from them.

## Before you start

Run the command from the top of a source checkout, because the [operator tools](operator-tools.md) leave it out. Install the root packages there. Build the Wizard with `npm run build` in `apps/community-wizard`, which writes the page and its manifest to `apps/community-wizard/dist`.

`package` takes the provider packages from the folder `~/.local/state/pirate-first-song-managed-20261105/retained-dependencies`, which it checks and never changes. That folder exists on one workstation only. Without it the command refuses, and a new install cannot replace it.

`deploy` and `verify` need a signed-in `infisical` command. They read `PIRATE_WIZARD_STATE_PASSWORD` from the folder `/runner` of the project in the request, in the environment `staging`. `deploy` also reads `CLOUDFLARE_API_TOKEN` there, which must be active in the account of the request and needs only [Workers Scripts: Edit](cloudflare-token-permissions.md). The command prints neither.

## The request

A private JSON file, mode `0600`, outside Git, with exactly these fields:

| Field | Value |
| --- | --- |
| `identity.prefix` | The name of the new Worker: `pirate-` and 1 to 48 lowercase letters, digits or hyphens |
| `identity.packageProfile` | `operator-signing-only` |
| `identity.planId` | A new random 32-byte value with `0x` |
| `identity.state` | `{"store": "pirate-encrypted-local", "stack": "<the prefix>"}` |
| `assets.directory` | `apps/community-wizard/dist`, relative to the checkout and inside it |
| `assets.manifestPath` | `.vite/manifest.json` |
| `assets.manifestSha256` | SHA-256 of that file with `0x` |
| `assets.entryKey`, `assets.htmlFile` | `moss-signing.html` |
| `assets.origin` | The HTTPS address that the Worker will have, `https://<prefix>.<account name>.workers.dev` |
| `assets.contentSecurityPolicy` | The exact text of `OPERATOR_SIGNING_CONTENT_SECURITY_POLICY` in `packages/community-setup/operator-signing-preflight.ts` |
| `directory` | A private folder, mode `0700`, without a folder `deployment` in it |
| `journal` | Another private folder, neither inside `directory` nor around it |
| `target` | `accountId`, the 32-digit ID of the Cloudflare account, and `projectId`, the UUID of the Infisical project |
| `openerOrigin` | A Wizard address such as `http://127.0.0.1:4173`. Only the check of the page uses it |

## Package

```sh
node harness/operator-signing-helper-cli.ts --action package --config "$REQUEST"
```

This works offline and reads no secret. It writes `deployment` and prints a summary. Record `profileHash` for the next steps and `closureSha256` for the operators who will use the site.

## Deploy

```sh
node harness/operator-signing-helper-cli.ts --action deploy --config "$REQUEST" --expected-profile "$PROFILE_HASH"
```

The command compares the package with `profileHash` before it reads a secret. It only creates. It refuses if this package was sent before (`operator_signing_prior_intent_exists`), if the Worker name is taken (`operator_signing_worker_already_exists`) or if the address answers with anything but 404 (`operator_signing_origin_already_responds`).

Then it writes `signing-helper-intent-<profileHash>.json` to the journal and starts Alchemy once, for at most 10 minutes. Afterwards it compares the encrypted Alchemy state and the public site with the package. A new address can take a moment, so it asks up to six times, five seconds apart. At the end it writes `signing-helper-complete-<profileHash>.json`.

After `operator_signing_deploy_uncertain_preserve_intent`, or any other error once the intent file exists, do not deploy again. Run `verify`.

## Verify

```sh
node harness/operator-signing-helper-cli.ts --action verify --config "$REQUEST" --expected-profile "$PROFILE_HASH"
```

This makes the same comparisons and changes nothing at Cloudflare. If the intent file exists without its complete file, it writes the complete file after all of them have passed.

If it refuses, it writes nothing. Keep the journal and never edit or remove an intent file. If the deployment cannot be confirmed, start over with a new `prefix`, a new `planId` and new folders.

## When the page changes

Any change to `moss-signing.html` or its scripts changes `closureSha256`. `deploy` cannot change a site that exists. A changed page therefore goes to a new Worker with a new address, or to the old address only after its Worker is gone.

An installed community keeps the address of its signing site, and later approvals open it there. So keep a site running as long as a community uses it. A running community does not compare the digest.

Setup compares it before `prepare`, and the guide [repeats that check](../BARE-SERVER-GUIDE.md#step-7-name-the-community-and-connect-providers) before “Connect wallet”. If the site at an address changes, a setup that has not reached `prepare` needs the new `closureSha256` in `services.json`. A setup between `prepare` and “Connect wallet” fails the repeated check and cannot take a new value: it is refused with `inputs_changed_after_prepare`. So do not change a site while a setup is at that point.
