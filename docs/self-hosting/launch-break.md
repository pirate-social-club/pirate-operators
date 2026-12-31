# Run the attended publishing handoff

This is a rehearsal path for the [bare server guide](../BARE-SERVER-GUIDE.md). The guide's restrictions on service keys and recognition signing still apply. The program has no authority to approve for an owner. The operator must already have authority for the existing issuer commands. Never widen a login to get past a refusal.

[Setup with one start](launch-setup.md) runs this handoff and the opening of registration before it. Use this page alone only when registration was opened by hand. A site with a Handshake main address is always installed this way, because the manual commands of step 9 have no field for its signed posting source. Before approval 1, follow [the guide](../BARE-SERVER-GUIDE.md#a-handshake-main-address-needs-the-handoff-program).

## Before you start

Use the operator tools of the release you install, unpacked and checked as in step 1 of the guide. The release must contain `harness/launch-break.ts`. An older release has to use the manual commands of step 9. The registration service must have been made with the same tools folder, because the program closes it with these tools.

Use the signed-in operator profile for both calls. An Infisical administrator inspects rights separately and handles an authorized paste if needed. Never sign in as administrator to run the program. The server administrator SSH alias is independent of the Infisical login.

Run from `$TOOLS_PARENT/operator-tools`, with the guide's `clean_env`, signed-in operator profile, core dumps disabled and private files. Use an administrator SSH alias with a verified host key. Batch access must already work without agent forwarding, passwords or new privileges. The administrator must have prepared `$HOME/server.env` for the same site and be able to run the guide's noninteractive commands. The two machine login values must already be in the operator project's bootstrap folder for the publishing prefix. Keep them out of the shell.

Complete steps 1 through 7, approval 1 and the registration plan as usual. Get the review of the registration preview before arming. Prepare the file below and check every input before opening registration. Run the check before the timed setup and before arming. It verifies the tools folder, the private inputs, preview and first rights statement. It makes a read-only SSH query using the administrator alias, server.env and sudo. Only a saved registration state of `waiting` passes. It compares the plan and its files with each other: the role plan with `prefix` and both projects, the identities with the role plan, both public keys and both signers, the journal values, the catalog evidence with the binding, the list of other catalogs, the credential, `name`, the recognition section and the binding with the request, the registration policy with the reviewed registration plan, `managedInputsTrust` in `SERVICES` with the inputs key, and `publishingOrigin` and `rpcOrigin` with `SERVICES`. It refuses `admission`, `period` and terms that the signers would refuse after approval 2. It creates no journal and does not check provider access. It also reads the package of the registration service in the folder that `REQUEST` names, but does not ask the service whether it is closed. `ready` does that.

```sh
clean_env node harness/launch-break.ts --check "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256"
```

If it fails, do not arm. It names the reason.

| Reason | What to do |
| --- | --- |
| `break_target_invalid`, `break_pin_required` | A field of the plan has another form than the table below describes |
| `break_inputs_refused` | The lines above name each wrong field or file of the plan. Correct it now: after approval 2 a changed plan is refused |
| `install_prebundle_entry_changed` | The Worker file is for the other kind of main address. Make it again: `--action prebundle-collector` for a Handshake name, `--action prebundle` for an ordinary web address |
| `install_prebundle_source_changed` | The Worker file is from another release. Make it with these tools |
| `stock_dependencies_changed`, `stock_stack_changed` | The registration service was made with other tools or in another tools folder. After approval 2 these tools could not close it. Do not arm. Tell the reviewer: the site needs a service made with these tools |
| `stock_package_changed` | `target` in `REQUEST` is not that of this package. After `site-apply`, use the `target` that it printed |
| `break_unconfirmed` | A comparison did not match, or the server does not wait for this registration. Check the SSH alias, server.env, the saved state and the files of the plan |

Only after that check and the normal arm and observation succeed, start the command in an attended terminal while the owner completes approval 2.

```sh
clean_env node harness/launch-break.ts "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256"
```

The second argument is the reviewed SHA-256 of the exact private plan file, 64 lowercase hex digits without a prefix. Obtain it independently. Keep the plan and its digest unchanged on resume. The last two arguments name the administrator’s rights statement and its independently provided digest. Do not mix this run with the manual commands or start another run for the same registration.

## Prepare the plan

Use a mode 0600 JSON object with these fields. The table names values from the guide. All fields except `pins` are strings.

| Field | Value |
| --- | --- |
| `schema` | `pirate.launch-break/1` |
| `site`, `prefix`, `review` | `SITE`, `PUBLISHING_PREFIX`, approved registration `REVIEW` including `0x` |
| `name` | The community name exactly as the owner entered it |
| `admin`, `state` | SSH alias and the absolute server `STATE` directory |
| `admission`, `period` | Issuer's `ADMISSION` and `PERIOD`. Both are names and not free texts: see [Sign the registration](../BARE-SERVER-GUIDE.md#sign-the-registration) for the characters |
| `publishingOrigin`, `rpcOrigin` | HTTPS origins without a trailing slash, path or credentials. `publishingOrigin` is `deployment.managedOrigin` in `SERVICES`, and `rpcOrigin` that of `chainRpcUrl` |
| `projectId`, `automationProject` | Distinct staging Infisical project IDs from the approved role plan |
| `accountId`, `cloudTokenId`, `bootstrapTokenId` | Cloudflare account and token identifiers only. The check sees their form only, so the reviewer compares all three by hand with the Cloudflare account |
| `clientId`, `operatorProfile` | Client ID of the machine identity, and the `INFISICAL_PROFILE` of the operator. The default name, which is the address of the account, works. Compare `clientId` by hand with `INFISICAL_CLIENT_ID` in `/services/<publishing prefix>/bootstrap` of `projectId`. The check does not log in, so it cannot see a wrong one, and the program would stop only after the deployment |
| `pins` | Exact file map below |

Every entry of `pins` contains exactly `path` and `sha256`. Use absolute paths and independently reviewed plain file hashes. For example, an entry for the release Worker file has the form `{"path":"/private/workers.json","sha256":"<reviewed hash>"}`. Never put a credential in this map.

| Entries | Guide files in the same order |
| --- | --- |
| `request`, `policy` | `REQUEST`, `ENROLLMENT_POLICY` |
| `rolePlan`, `identities` | `ROLE_PLAN`, `ROLE_IDENTITIES` |
| `serviceTrust`, `inputsTrust` | `SERVICE_TRUST`, `INPUTS_TRUST` |
| `credential` | Public credential reference and hash from step 8 |
| `services`, `binding`, `values` | `SERVICES`, final `BINDING_FILE`, `JOURNAL_VALUES` |
| `terms` | `TERMS` accepted by both the owner and reviewer |
| `tools`, `release` | `OPERATOR_TOOLS_JSON`, `RELEASE_BUILD_MANIFEST` |
| `others`, `catalog`, `workers` | Reviewed `OTHER_CATALOGS`, original `ACRCLOUD_READBACK`, release `WORKERS`. For a Handshake main address `WORKERS` comes from `--action prebundle-collector` |

The reviewer checks each file against its source, and then gives the plan's SHA-256 by a separate route. The reviewer also confirms two things no command can prove: that this catalog project and bucket belong to this site alone, and who outside has access to them. If that review has not happened, stop before arming. The command cannot make or update the plan.

Everything else follows from these files. The program takes the owner, publisher, origin and configuration from the reviewed request, and the release from its manifest. It works out the nine resources, the Worker bindings, the secret locations, the machine approvals and the receiver, and compares them with what each command wrote. A site with songs only has no `learning` section in `SERVICES`, and its package then names no Learning contract.

Generated records go to `$ORIGIN_JOURNAL/publishing-break`. The program captures the catalog and all Cloudflare writers again while it exports and signs. If a capture is refused then, is older than five minutes when it is needed, or the account has another Worker, queue or newer deployment by then, it is made again just before the deployment. The account is compared once more in the last look before the deployment. Closing registration deploys the registration service’s own Worker again at that time, so only for that Worker the time of its deployment does not count. After a change there the program stops with nothing deployed, and the same command starts again with new captures. Missing read rights, an incomplete list, a resource name that already exists or evidence older than 15 minutes stop it. The deployment plan is valid for two hours.

## Administrator statement

File 2 is private. This is its complete shape for a first look, with placeholders for the plan hash and the UTC time of inspection in milliseconds.

```json
{
  "schema": "pirate.launch-rights/1",
  "pin": "<plan SHA-256>",
  "number": 1,
  "previous": null,
  "lookedAtMs": 0,
  "role": "administrator",
  "machine": {
    "roles": ["read-this-folder"],
    "groupRoles": [],
    "additionalPrivileges": [],
    "folderGrants": [],
    "temporary": []
  },
  "canCreate": false
}
```

The administrator verifies all sources of rights for the exact automation project, staging folder and separate accounts in the plan. Only set `canCreate` true with proof that the existing operator login can create shared values there. A valid login alone proves no permission. The program checks the CLI profile and the actual machine client ID. It cannot compare the operator account ID. The operator can read the machine login from the bootstrap folder, so a stolen operator login can also act as the machine.

Allow at most 22 hours since inspection when deploying and 24 hours at a write. For an older statement, stop and obtain the next independently reviewed statement. Increment the number by one, put the previous statement’s file hash in `previous` and use a later inspection time. Keep the same plan. The numbered statements cannot clear an uncertain result.

## During the handoff

The program waits for saved registration from this enrollment and reads it from the chain and closes the registration service. If a sent registration is not in a block after 20 seconds, it closes the service first. If nothing is sent, this program does not close the service by itself, because it was opened by hand. [Setup with one start](launch-setup.md#how-long-registration-is-open) does. Closing runs beside signing, packaging and the deployment. Nothing is handed to the server before closing is confirmed. If closing fails, no further step starts and the program says “THE REGISTRATION SERVICE COULD NOT BE CLOSED”. If it stops for another reason after the registration was sent, it closes the service before it ends. Until the program reports “The registration service is closed.”, registration may be open. On interruption see “Approval 2, Install on this server”. Close registration with `node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"`. Never rearm after a send. Keep all four owner approvals separate. The program never opens an owner session.

The program logs in to Infisical once as the operator and once as the machine identity, and keeps both logins only in its own memory until it ends. It turns core dumps off for itself at its start, so a crash does not write them to disk. It logs in again after a failure or when one is about to end. If Infisical refuses a login before its end, the program logs in once more and asks once more. For the operator that only reads again what the Infisical command line has saved. If that login was withdrawn, run `infisical login`, then start the same command again. Signing, the deployment and the database commands log in by themselves. The operator can create only the exact absent approvals that follow from the reviewed plan. The machine login lists and reads back each value at version one. Without an existing write right, arrange for the administrator to be available before the group starts. Obtain the reviewer’s approval of the printed block digest before pasting. Create only the missing names at the displayed destination. Never import with overwrite enabled. The digest covers the single JSON line without the newline. Do not log the block. The program waits for exact readback. If the login, the connection or the reply fails, start the same command again. It reads the value first and sends it again only if Infisical answers that the name does not exist. If Infisical holds the value until an administrator approves it, the program stops and never sends it again: approve it there, then start the same command. If the administrator rejected it, move the file `held-` with the name of that operation, such as `held-init.json`, out of the publishing-break folder, then start the same command: it sends the value once more.

Recovery alone can need a separate three-hour approval after an uncertain dispatch. The approvals for init and seal are written together, only after the deployment was read back and compared with the package and the exact list of bindings. After deployment verification, revoke the creation token. Init and seal then have three hours, leaving at most 2 hours 44 minutes for each action. One command then proves that every table of both databases is empty, prepares them and seals. It needs both approvals, and the seal key is in memory for that whole time. The proof is saved as `state/empty-databases.json`. Staging uses the signed packet and a receiver checked against the host, inclusion witness and actual sealed packet digest.

Before staging, the program compares the limits and dates in the packet with the accepted terms, prints them, and stops if any differ. After staging, the owner may press Approve once for approval 3. Details on the page shows the same limits and dates. The receipt exists only after that press, so never wait for it before approval 3. The program then saves it. Only after authenticated activation does the second group allow attach and health for 24 hours. No action starts with less than 16 minutes left. An approval that has ended does not end the setup. The program then gives it a new end time for the same operation, commitment and token, by itself if the operator may write there. Otherwise it prints the block again: replace the saved values with it. This works on any later day. A finished seal needs no approval.

On a site with Study, Karaoke or Dance, do the guide’s batch comparison and approval 4 while the program waits. The restart of approval 4 also starts publishing, and the program then attaches and checks health with one command, which needs both approvals. If it fails, start the same program again: it uses the same approvals. It does not wait for the safe block: the registration and approval 4 only have to be in a block. If the chain has replaced such a block, or has confirmed nothing for ten minutes, the program says so, waits and goes on by itself. If it stops with `install_clock_behind_chain`, the clock of the operator’s computer is behind the chain: synchronize it, then start the same program again. It ends before “Hand over to the permanent service”. Use `registration-input.json` for the registration input. Keep approval 4, administrator removal and verification of absence of all five names, handover and opening the site in the guide. Recovery can already be absent.

The duration of every step and command is in `timing.jsonl` in the same folder. It holds names and times only.

## If a reply is lost

Keep the private journal, numbered attempts, comparisons, original package, dispatch claim and evidence. Never delete a marker. The only one to move is that of a rejected approval, as described above. Use the same invocation after review. Read-only SSH queries wait for a lost connection. They share one SSH connection, which the program closes at its end. After a kill it ends by itself within a minute. Staging always opens its own. Only `--check` stops after ten. Local work may repeat with a fresh output. If the deployment stopped before it created anything, also because Alchemy’s plan failed, start the same command again: it keeps the old files in the folder of the next attempt and deploys with new captures. It knows this because the deployment saves `state/creation-began.json` directly before the first creation. Once that file is there, recovery only reads back the deployment. If `launch-managed-login` then stops with `machine_outcome_unknown`, start the same command again, because a short failure of the network gives the same code. If it stops there again, some of the nine resources may be missing: delete nothing, create nothing by hand, keep the folder, and have the reviewer compare the account with it. If a signature was not saved, the same command signs the same saved input again, which gives the same bytes. A saved one is only verified. The same invocation continues the preparation and the seal until `state/sealed.json` exists. Sealing the same record again gives the same bytes. The program looks for a key that a killed command left at `/dev/shm/pirate-launch-signing`, at each start and at the end. It removes the key, or says what to do if the command still runs or the folder holds anything else. A stage retry must use identical bytes. The owner’s page alone sends the attachment. Operator attach and health check the resulting state.

## If the tools need a repair

The journal belongs to one plan, and the plan pins the list of the tools that began. If the program stops on a fault of the tools themselves, repaired tools can go on, but only after the step `package` is done. The reviewer checks the repaired tools and their difference to the first ones, and approves one private file:

```json
{
  "schema": "pirate.launch-break-successor/1",
  "plan": "<plan SHA-256>",
  "listSha256": "<SHA-256 of SHA256SUMS in the repaired tools>"
}
```

The deployment package and the registration service both pin the absolute path and the content of the first tools' installed packages. So nothing may run from the first tools' folder: rename it beside itself, keep it, and unpack the repaired tools at exactly the old path. Before the resume, run `ownedManagedPackageDependencies` from `harness/managed-install-dependencies.ts` there. All six fields of its `provenance` must equal `dependencies.selection` in `publishing-break/package/deployment/managed-web2-package.json`.

Then start the same command with the file and its independently provided SHA-256 at the end:

```sh
clean_env node harness/launch-break.ts "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256" "$SUCCESSOR" "$SUCCESSOR_SHA256"
```

The plan, its pins and the rights statement stay in force. A finished step is not run again, and an uncertain one is recovered as before. The program writes the use into the chain of the journal. From then on every start needs the same file, and neither the first tools nor any others can go on. A refusal before that line changes nothing in the journal.

| Reason | Meaning |
| --- | --- |
| `launch_input_digest_mismatch` | The file does not have the given SHA-256 |
| `break_successor_for_another_plan` | The file names another plan |
| `break_successor_tools_differ` | The running tools are not the ones that the file names |
| `break_successor_too_early` | The package is not done. The first tools have to go on |
| `break_successor_changed` | The journal has already taken another file |
| `break_successor_required` | The journal has taken a file, and this start names none |

`--check` takes no such file. A journal of [Setup with one start](launch-setup.md) cannot use one.
