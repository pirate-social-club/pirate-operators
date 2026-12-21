# Fresh managed publishing and recognition

Use one new Alchemy stack, two Workers, two D1 databases, two queues and a private media bucket per installation. This command does not update a shared stack. Preserve the old encrypted state and databases. Stopping a host does not stop its cloud writer. Removing schedules and consumers can still leave HTTP access to a catalog.

## Inputs and custody

Use a reviewed source checkout with the locked root and Wizard dependencies and Node 24.18.1 on the operator machine. The verified Web2 release includes the host receiver, Node and its loader. The host needs no separate checkout or cloud tooling. Keep all inputs and state under canonical, absolute, private paths outside the checkout and release. Use 0700 directories and 0600 files owned by the operator, with no symlinks or hard links. Do not log provider output or retain credentials in config or receipts. Run once per step under exclusive custody. Never use a build VM for live operations.

Start after one verified registration and confirmed registrar disarm. For the initial attachment only, [export the included transaction](launch-commands.md#original-registration) or use the settled registration. An included export lets the operator prepare the signed package. Cloud preflight and inspection still check the original registration at a fresh safe block before the paid resources can be deployed or accepted. During the first attachment, a scoped service check can verify inclusion while safe catches up. That check cannot authorize spending, renew a grant or satisfy cloud inspection. Finish the separate safe settlement before funded work or further use of the registrar. Supply an independently approved signed publishing registration and signed recognition configuration from the service issuer. Their construction, the provider account, catalog assignment, dedicated credential, keys and handback evidence are operator prerequisites. This CLI never issues those credentials. Verify all five budget limits, dates, trust anchors, publisher custody, registration transaction and the learning target before packaging.

1. Supply a private package file with `directory` set to a vacant destination and `inputs` matching the first argument of `managedWeb2ServicesPackage` in `harness/managed-package.ts`. Use the managed Web2 profile, one identical admission in both registries, a new prefix and reviewed migration names. Omit the signing helper. Pin the practice target by community ID if revision 2 is planned.
2. Run the package command below. Set `packageDir` to the resulting absolute `deployment` directory and retain its encrypted state there. The config follows `InstallConfig` in `harness/managed-install.ts`. Set the separate empty `stateDir`, package profile hash, signed registration digest, provider account ID and distinct reviewed IDs for the bootstrap and existing-resource tokens. Bind installation ID, service issuer trust, host activation trust, managed input trust and the publisher policy document. Use the host's generation 1 plan ID, bare `canonicalDigest` of its plan body as `planDigest` and `hashJson` of its draft as `draftDigest`.
3. Establish exclusive write custody for the actual ACRCloud project, regional bucket, namespace and index. Check all HTTP deployments, schedules, queue consumers and external principals with catalog access. A different Worker name or an empty bucket proves no exclusivity. Stop if any other writer can reach it. Record the independently reviewed assignment in `stateDir/catalog-custody.json`. Its exact fields are `schema` set to `pirate.managed-catalog-custody/1`, `accountId`, `installationId`, `profileHash`, the full signed configuration's `binding`, `writer` set to the prefix followed by `-recognition`, four empty arrays `httpWriters`, `scheduledWriters`, `queueWriters` and `externalWriters` for competing writers, and `evidenceDigest` pinning the actual evidence. In config set `custody.writers` to the singleton designated writer, `custody.bindingDigest` to the returned binding hash and `custody.inventoryDigest` to the assignment's `hashJson`. Recheck before dispatch and on resume. This is an operator attestation. Live catalog membership checks cannot discover all other credential holders.
4. Run intent and review the nine creates in `installation.json`. Preserve the returned `commitment` and cloud `planDigest`. This second digest covers the resource plan. The commitment covers the full config including the host plan digest. Use product `hashJson` for all object commitments, which hash canonical JSON without a trailing newline.

```sh
umask 077
CLI=harness/managed-install-cli.ts
node "$CLI" --action package --config "$PACKAGE_INPUT"
node "$CLI" --action intent --config "$CONFIG"
```

## Dispatch and initialization

Use an approved launcher to inject existing managed bindings in memory. The commands below are its child argv. Keep the Alchemy state password, moderation and recognition signers, ACRCloud access key, access secret and catalog token in the managed workflow. Deploy needs all of them. Later cloud steps need state access and catalog inspection. Never supply values through argv. Require the exact account and token ID, active status, a future dispatch deadline within the provider preflight window and token validity beyond the deadline plus 30 seconds. Renew the operator session independently of owner consent.

For a fresh deploy the launcher must have distinct create-capable account authorization for the reviewed resources. Set `CLOUDFLARE_ACCOUNT_ID` and inject `CLOUDFLARE_API_TOKEN` for the verified bootstrap identity. Bind `PIRATE_BOOTSTRAP_TOKEN_ID`, `PIRATE_BOOTSTRAP_PLAN_DIGEST`, `PIRATE_BOOTSTRAP_COMMITMENT` and `PIRATE_BOOTSTRAP_DEADLINE_MS` to that identity, cloud plan digest, installation commitment and Unix millisecond deadline. Do not supply M4 variables. An existing-resource token cannot authorize this step. If no bootstrap identity is available, hold here. There is no login fallback. Token verification checks identity and lifetime. The operator must establish actual creation permissions separately.

```sh
node "$CLI" --action deploy --config "$CONFIG" --commitment "$COMMITMENT"
```

For each subsequent cloud operation use the existing-resource launcher with `PIRATE_M4_SCOPE` set to `existing-only`, `PIRATE_M4_TOKEN_ID` matching `cloudTokenId`, the matching account and injected token, `PIRATE_M4_DEADLINE_MS`, `PIRATE_M4_OPERATION` equal to the action and `PIRATE_M4_TARGET_DIGEST` equal to `hashJson({accountId,prefix,profileHash,packageDir,bindingDigest,operation})`.

After an uncertain dispatch use `recover` with the same config and commitment. It reads encrypted Alchemy state and serving resources. A repeated verified deploy reports `replayed` from disk. Use recover for fresh readback. Never recreate a partial stack, edit an intent or clear conflicting state. If readback is incomplete, retain the original state, compare provider resources with the reviewed plan and hold for a separately reviewed repair.

```sh
node "$CLI" --action recover --config "$CONFIG" --commitment "$COMMITMENT"
node "$CLI" --action init --config "$CONFIG" --commitment "$COMMITMENT"
node "$CLI" --action seal --config "$CONFIG" --commitment "$COMMITMENT" --signer "$INPUTS_SIGNER_FILE"
```

Initialization requires empty fresh tables, tests native batch rollback on both installations and checks the exact registration, window, five counters and journal anchors. Repeat init on the same operation after interruption. Missing counters or a competing original require investigation. Seal uses the approved private Ed25519 PKCS8 DER input signer locally. Preserve `sealed.json` and its returned digest. The packet is signed, not encrypted. Use private authenticated transfer with pinned host identity.

## Delivery and Approval 3

Stop the verified service and agent and check exit, released leases and settled effects. Prepare the reviewed host handback JSON with `schema` set to `pirate.managed-install-handback/1`, `installationId`, `serviceStopped`, `agentStopped` and `leaseReleased` set to true after observation, and `evidenceDigest` pinning the stop evidence. The receiver checks this operator attestation. It does not stop processes.

Transfer the packet to the host. Stage the exact installation credential separately in the approved private channel without a trailing newline. Set the receiver config per `Recipient` in `harness/managed-install-host.ts`. Pin the installation, trusted input issuer, `stopped`, `handbackFile`, `handbackDigest` from `hashJson` of that file's object, the registered credential reference, generation and digest in `credential`, private `source` and the exact agent `credentialFile` and service `managedInputsFile` destinations. Set `RECEIVER_COMMITMENT` to the reviewed receiver object's `hashJson`.

On the stopped host, set `RELEASE` to the absolute path of the verified Web2 release. Run its delivery command without cloud credentials.

```sh
"$RELEASE/toolchain/node" --import "$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs" \
  "$RELEASE/source/deploy/linux/web2-managed-delivery-cli.ts" \
  --action deliver --config "$RECEIVER" --commitment "$RECEIVER_COMMITMENT" \
  --packet "$PACKET" --seal-digest "$SEAL_DIGEST"
```

Delivery checks both destinations before writing and publishes each file separately. After interruption, retry with identical inputs under the same verified handback only if each destination is absent or a private, single-link file with the exact expected bytes. A matching partial pair can be completed. The managed inputs must match the canonical signed record including its final newline.

An interruption can leave a temporary name linked to a destination. If a link remains, either file differs or ownership is uncertain, keep the service and agent stopped. Preserve all files and names for supervised reconciliation. Do not unlink, replace or retry through an alias.

Preserve the successful JSON output privately as `delivery.json` in the operator state directory. Recheck both files, configure the exact fourth agent role and start the agent before restarting its dependent service.

Use the Wizard to request the owner's native Approval 3. Only the Wizard attaches the grant. On uncertain replies reconcile the same selection there. Bring back the original host-signed `web2-publishing-activation.json` and matching `web2-publishing-activation-applied.json` from the verified running generation into the operator state directory. Verify the running container IDs and start times independently. The CLI checks the signed selection, plan and receipt plus the primary D1 attachment. It never repeats consent.

```sh
node "$CLI" --action attach --config "$CONFIG" --commitment "$COMMITMENT"
node "$CLI" --action health --config "$CONFIG" --commitment "$COMMITMENT"
```

Require success before Approval 4. Recheck after practice activation with current receipts. Scoped health verifies the community, grant, profile, selection, admission and community pin custody. Recognition enrollment and playback still need a real song.

## Interruption and resumption

Use one current reviewed checkout and one intact private journal per installation. Retire all older tools before use. They cannot participate in the directory lock. Keep the Wizard driver and standalone Web2 diagnostics in separate directories. Never use file-based `recover-readback` or standalone provisioning or health to complete an installation.

The writer requires Linux and `/usr/bin/flock` on a filesystem supporting exclusive directory locks. It holds the lock through readback and journal writes. A launcher timeout means the outcome is unknown. A surviving install child retains exclusion until it closes the directory or exits. If the journal is busy, stop the competing attempt. Neither a timeout nor release of the lock proves an external request settled.

Preserve the package, encrypted state, journal and original commitment. Use a fresh authorized operator session for the same target and action. After any possible deployment dispatch, use `recover` for live readback only. A matching saved receipt keeps its original bytes and digest. An absent intent after uncertain dispatch, incomplete readback, conflicting records or either legacy lock path (`install-lock.json` or `deploy-intent.lock`) requires separate reconciliation. Leave every entry intact. Never infer ownership from a PID or elapsed time.

Repeat `init` only against the original database pair and initialization evidence. Repeat `seal` with the approved signer path. An existing valid packet is reused. Delivery remains local to the stopped host under the same handback and exact-file checks above. Reconcile uncertain attachment in the Wizard. Renewal of operator access grants no new approval.
