# Create the four operator roles for a new installation

Creation and version 1 readback of all four roles have one live staging record. The provider's refusal of a duplicate name was proven on 24 December 2026, once, on `https://app.infisical.com` in `staging`. For another Infisical site, do the probe described below before a real installation. [Live evidence](#live-evidence) lists what is proven and what is not.

Run `harness/create-install-roles.ts` once on the operator machine before preparing the installation plan and recognition profile. Assign a single operator to this run. The command creates four keys and stores them directly in Infisical. Only public identities, digests and per-role results go into local files. It cannot update or delete a secret.

| Role | Public result | Use |
| --- | --- | --- |
| `managedInputs` | Ed25519 key ID and SPKI | The host pins the public key. The operator signs the managed inputs at seal. |
| `serviceIssuer` | Separate Ed25519 key ID and SPKI | The operator signs the registration and recognition configuration. |
| `moderationSigner` | Account address | The moderation policy in the installation plan |
| `recognitionSigner` | Account address | The recognition profile |

## Before creating keys

Use a reviewed checkout with the root and Wizard dependencies available from their matching lockfiles. Use the operator's verified CLI profile on the plan's Infisical site. The plan selects the site and environment. Without those fields they are `https://app.infisical.com` and `staging`. The bootstrap launcher takes both from its own deployment plan, and they must agree. Confirm the intended project and folder, list, create and read permissions, and whether a policy can hold new names for approval. A pending request could be approved later.

The [Infisical Create reference](https://infisical.com/docs/api-reference/endpoints/secrets/create) documents `POST /api/v4/secrets/{secretName}`. It takes `projectId`, `environment`, `secretPath`, `type` and `secretValue`. A successful creation returns HTTP 200 with `secret.secretKey` and a numeric `secret.version`. The [v4 response schema](https://github.com/Infisical/infisical/blob/e8e46f64f1e4303546ece90dc64a781667319040/backend/src/server/routes/v4/secret-router.ts#L492-L552) also allows an approval response. The command refuses that response. It requires the requested name and version 1, then independently checks the stored value and version through the SDK.

The SDK's create action uses a different route and can retry. This command uses the SDK for login and reads and sends one HTTPS request per create without following redirects. The [provider's shared-name check](https://github.com/Infisical/infisical/blob/e8e46f64f1e4303546ece90dc64a781667319040/backend/src/services/secret-v2-bridge/secret-v2-bridge-service.ts#L362-L370) refuses a shared name that already exists. This check does not establish the outcome of simultaneous requests. That refusal is proven for `https://app.infisical.com`, as [Live evidence](#live-evidence) says. On another site, live use stays on hold until you verify it there with a separately reviewed, public dummy value in an isolated project. Require a successful first create, a duplicate-name refusal on the second request, and the original value at version 1 on both SDK reads. Stop if any result is missing. The API reference shows the US regional hostname. The live check must use the command’s configured hostname, without a redirect. A loopback test cannot establish the refusal. The staging run below shows that `https://app.infisical.com` accepts the create request.

The role command does not supply a helper for decoding signing keys. Before creating roles, confirm the reviewed procedure for one-use local key files described below.

## Prepare the plan

Save a private `0600` file at the absolute path `ROLE_PLAN`. Replace the placeholders with the reviewed IDs. The prefix and the two project IDs must agree with the later deployment plan. Use a new prefix, new secret names and two distinct issuer IDs. All four locations must be in the first project's existing `/services/<prefix>/bootstrap` folder or its subfolders. The automation project must be different. No role goes there.

To use another Infisical site or environment, add `siteUrl` and `environment` to the plan. `siteUrl` must be a plain HTTPS origin such as `https://eu.infisical.com`, without a trailing slash, path, query, fragment or credentials. `environment` is the lowercase slug, such as `production`. Both are part of the approved digest. A plan without them keeps its earlier digest.

```json
{
  "schema": "pirate.install-role-plan/2",
  "prefix": "pirate-example-publish",
  "projectId": "<operator-project-uuid>",
  "automationProjectId": "<automation-project-uuid>",
  "roles": {
    "managedInputs": {
      "secretPath": "/services/pirate-example-publish/bootstrap",
      "secretName": "MANAGED_INPUTS_PKCS8_BASE64",
      "keyId": "example-managed-1"
    },
    "serviceIssuer": {
      "secretPath": "/services/pirate-example-publish/bootstrap",
      "secretName": "MANAGED_SERVICE_ISSUER_PKCS8_BASE64",
      "keyId": "example-service-1"
    },
    "moderationSigner": {
      "secretPath": "/services/pirate-example-publish/bootstrap",
      "secretName": "MODERATION_SIGNER_PRIVATE_KEY"
    },
    "recognitionSigner": {
      "secretPath": "/services/pirate-example-publish/bootstrap",
      "secretName": "RECOGNITION_SIGNER_PRIVATE_KEY"
    }
  }
}
```

Review the plan and compute its canonical digest from the checkout root. Use the approved result as `ROLE_PLAN_DIGEST`.

```sh
ROLE_PLAN="${ROLE_PLAN:?}" node --input-type=module <<'NODE'
import { readPrivateJSON } from "./deploy/linux/installed-records.ts";
import { hashJson } from "./packages/community/common.ts";
console.log(hashJson(await readPrivateJSON(process.env.ROLE_PLAN)));
NODE
```

## Run once

Set `ROLE_OUTPUT` to a new, empty `0700` directory owned by the operator. Both paths must be absolute and canonical. The command rejects unlisted environment variables. Use a clean shell environment with the selected profile and the existing CLI configuration.

```sh
umask 077
ulimit -c 0
env -i PATH="$PATH" HOME="$HOME" INFISICAL_PROFILE="${OPERATOR_PROFILE:?}" \
  ${TMPDIR:+TMPDIR="$TMPDIR"} \
  ${XDG_CONFIG_HOME:+XDG_CONFIG_HOME="$XDG_CONFIG_HOME"} \
  ${XDG_DATA_HOME:+XDG_DATA_HOME="$XDG_DATA_HOME"} \
  ${XDG_RUNTIME_DIR:+XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"} \
  ${DBUS_SESSION_BUS_ADDRESS:+DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"} \
  node harness/create-install-roles.ts \
    --plan "${ROLE_PLAN:?}" --approval "${ROLE_PLAN_DIGEST:?}" --output "${ROLE_OUTPUT:?}"
```

The command checks all four names first. It creates `role-identities.json` exclusively before the first write. A successful run exits zero and reports the approved digest and the SHA-256 of that file and `role-outcome.json`. Match both hashes to the saved files. Require the same approval in both, the correct identities digest in the outcome, and `verified` for the outcome and for each role.

## Use the verified public identities

After both checksum comparisons, write each public trust object to its own private file. The signing tools require exactly `keyId` and `spki`. Give the host only the managed inputs public trust. Keep the service issuer trust operator-side for the two service records.

```sh
ROLE_OUTPUT="${ROLE_OUTPUT:?}" APPROVAL="${ROLE_PLAN_DIGEST:?}" node --input-type=module <<'NODE'
import { join } from "node:path";
import { createJSON, hash } from "./deploy/linux/backend-state.ts";
import { readPrivateText, readPrivateJSON } from "./deploy/linux/installed-records.ts";
import { exact, hashJson, insist } from "./packages/community/common.ts";
const { ROLE_OUTPUT, APPROVAL } = process.env;
const text = await readPrivateText(join(ROLE_OUTPUT, "role-identities.json"));
const ids = JSON.parse(text);
const result = await readPrivateJSON(join(ROLE_OUTPUT, "role-outcome.json"));
const roles = ["managedInputs", "serviceIssuer", "moderationSigner", "recognitionSigner"];
insist(ids.schema === "pirate.install-role-identities/1" && ids.approval === APPROVAL &&
  result.schema === "pirate.install-role-outcome/1" && result.approval === APPROVAL &&
  result.state === "verified" && result.identitiesSha256 === hash(text) &&
  roles.every(role => result.roles[role] === "verified"), "roles_not_verified");
for (const [role, name] of [["managedInputs", "inputs-trust"], ["serviceIssuer", "service-trust"]]) {
  const { trust, trustDigest } = ids.roles[role];
  exact(trust, ["keyId", "spki"]);
  insist(hashJson(trust) === trustDigest, "trust_digest_changed");
  await createJSON(ROLE_OUTPUT, name, trust);
}
NODE
```

For each invocation separately, decode the correct base64 signing key into an exclusively created `0600` PKCS8 DER file in a fresh private `0700` directory on verified memory-backed storage. Check the matching public identity. Use the service issuer once per registration or recognition signature with `--key`. Use the managed inputs signer only for `managed-machine.ts --action seal` with `--signer`. Pass only the path to the command. Remove the file and directory in a `finally` block and verify removal before the next action.

## If creation stops

If any name exists, the command refuses before writing a key. If a response, readback or local receipt fails after the claim, stop. Do not repeat the plan or overwrite a name. Preserve the plan, identities and outcome. A verified role exists, an unconfirmed role may exist, and a role marked `not-attempted` received no request. With a claim but no outcome, treat all four as uncertain until reconciled.

Record every orphan or pending request by role, project, path, name, public identity and observed status. Leave those entries in place. Recovery from a partial run requires a newly reviewed plan with four new names, new issuer IDs and a fresh output directory. Use public identities only from one fully verified run.

## Live evidence

On 21 December 2026 (UTC) one staging installation, `pirate-v1-46f3b0c1c2f7`, ran this command once on `https://app.infisical.com`. The outcome is `verified` for `managedInputs`, `serviceIssuer`, `moderationSigner` and `recognitionSigner`. The command records `verified` only after a create that returns version 1 and an SDK read that returns the same value at version 1. The installation later used the keys, and its signed registration and recognition records authenticate against the `serviceIssuer` public key.

On 24 December 2026, at 16:41 UTC, the refusal of an existing name was tried once on the same site, in `staging`, in an empty project of its own and with dummy values. The first create was accepted. The second, with the same name and another value, was answered with HTTP 400. Both reads, before and after it, gave the first value at version 1. The answer did not name the reason, but the two requests differed only in the value.

These paths still lack live evidence.

- the command's own refusal when a name already exists
- simultaneous creates of one name
- an approval response held by a project policy
- a failed or lost reply, a partial run and the recovery described above
- an environment other than `staging`, or another Infisical site
- rotation or replacement of a role key
