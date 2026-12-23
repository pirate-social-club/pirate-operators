# Run the attended publishing handoff

This is a rehearsal path for the [bare server guide](../BARE-SERVER-GUIDE.md). The guide's restrictions on service keys and recognition signing still apply. The program has no authority to approve for an owner. The operator must already have authority for the existing issuer commands. Never widen a login to get past a refusal.

## Keep two verified folders

Keep the tested release and its original operator tools together. The release builder packs a second operator archive from the separately approved commit containing the #416 merge. Review the two commits independently. Verify each archive by its own independently delivered SHA-256 before unpacking, and check the complete checksum list in each folder as in step 1 of the guide. Never unpack over the tested folder.

| Folder | Use |
| --- | --- |
| `$TOOLS_PARENT/operator-tools` | Tools of the tested release. Keep this as the working directory. Use its Node executable and all original setup commands here, including plan, arm, disarm, the second health check and opening the site. |
| `$BREAK_TOOLS_PARENT/operator-tools` | Newer packed tools for the break only. Use its absolute entry point below. Leave this folder out of PATH. |

The break uses the newer driver, account listing and client ID check. It runs the existing registration, package, deployment and machine commands from the tested folder. Registration and deployment both record absolute dependency paths. Keep both folders unchanged for the whole handoff.

Use the signed-in operator profile for both calls. An Infisical administrator inspects rights separately and handles an authorized paste if needed. Never sign in as administrator to run the program. The server administrator SSH alias is independent of the Infisical login.

Run from `$TOOLS_PARENT/operator-tools`, with the guide's `clean_env`, signed-in operator profile, core dumps disabled and private files. Use an administrator SSH alias with a verified host key. Batch access must already work without agent forwarding, passwords or new privileges. The administrator must have prepared `$HOME/server.env` for the same site and be able to run the guide's noninteractive commands. The two machine login values must already be in the operator project's bootstrap folder for the publishing prefix. Keep them out of the shell.

Complete steps 1 through 7, approval 1 and the registration plan as usual. Get the review of the registration preview before arming. Prepare the file below and check every input before opening registration. Run the check before the timed setup and before arming. It verifies both installed folders, the private inputs, preview and first rights statement. It makes a read-only SSH query using the administrator alias, server.env and sudo. Only a saved registration state of `waiting` passes. It creates no journal and does not check provider access.

```sh
clean_env node "$BREAK_TOOLS_PARENT/operator-tools/harness/launch-break.ts" --check "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256"
```

Only after that check and the normal arm and observation succeed, start the command in an attended terminal while the owner completes approval 2.

```sh
clean_env node "$BREAK_TOOLS_PARENT/operator-tools/harness/launch-break.ts" "$BREAK_PLAN" "$BREAK_PLAN_SHA256" "$LOOK" "$LOOK_SHA256"
```

The second argument is the reviewed SHA-256 of the exact private plan file, 64 lowercase hex digits without a prefix. Obtain it independently. Keep the plan and its digest unchanged on resume. The last two arguments name the administrator’s rights statement and its independently provided digest. Do not mix this run with the manual commands or start another run for the same registration.

## Prepare the plan

Use a mode 0600 JSON object with these fields. The table names values from the guide. All fields except `pins` and `rules` are strings.

| Field | Value |
| --- | --- |
| `schema` | `pirate.launch-break/1` |
| `site`, `prefix`, `review` | `SITE`, `PUBLISHING_PREFIX`, approved registration `REVIEW` including `0x` |
| `admin`, `state` | SSH alias and the absolute server `STATE` directory |
| `admission`, `period` | Issuer's `ADMISSION` and `PERIOD` |
| `publishingOrigin`, `rpcOrigin` | HTTPS origins without a trailing slash, path or credentials |
| `projectId`, `automationProject` | Distinct staging Infisical project IDs from the approved role plan |
| `accountId`, `cloudTokenId`, `bootstrapTokenId` | Cloudflare account and token identifiers only |
| `pins`, `rules` | Exact file map and reviewed rules below |

Every entry of `pins` contains exactly `path` and `sha256`. Use absolute paths and independently reviewed plain file hashes. For example, an entry for the release Worker file has the form `{"path":"/private/workers.json","sha256":"<reviewed hash>"}`. Never put a credential in this map.

| Entries | Guide files in the same order |
| --- | --- |
| `request`, `policy` | `REQUEST`, `ENROLLMENT_POLICY` |
| `rolePlan`, `identities` | `ROLE_PLAN`, `ROLE_IDENTITIES` |
| `serviceTrust`, `inputsTrust` | `SERVICE_TRUST`, `INPUTS_TRUST` |
| `credential` | Public credential reference and hash from step 8 |
| `services`, `binding`, `values` | `SERVICES`, final `BINDING_FILE`, `JOURNAL_VALUES` |
| `terms` | `TERMS` accepted by both the owner and reviewer |
| `tools`, `testedTools` | Private copies of `operator-tools.json` from the newer break archive and the original tested archive, respectively |
| `release` | The tested server’s `release-build-manifest.json` |
| `others`, `catalog`, `workers` | Reviewed `OTHER_CATALOGS`, original `ACRCLOUD_READBACK`, release `WORKERS` |

Have the reviewer verify the file hashes against the accepted terms digest, trust records, approved role plan, release and dedicated catalog assignment. Keep the signed list of all outside writers. The program cannot observe outside access. Pinning the whole file map authorizes applying the guide's registration and recognition recipes to this one registration. If that review has not happened, stop before arming.

## Seal the rules before approval 2

The reviewer supplies the plan digest by a separate route. The command cannot make or update the plan. Use the complete synthetic structure in [the integration test](../../test/launch-break.test.ts) to check the shape. Never use fixture identities. The exact lists, migration names and source labels are in [the comparisons](../../harness/launch-break-rules.ts). Review the release and each fixed value independently before using those lists.

| Field in `rules` | Required source |
| --- | --- |
| `tools` | Newer break archive report’s `sourceHead`, `sourceTree` and `listSha256` |
| `release` | Tested release manifest’s `sourceHead`, `sourceTree`, `artifactDigest` and `sourceDigest`. Both release digests include `0x`. The original tools report must match the release commit and tree. |
| `folders` | Absolute expanded paths `tested` and `handoff` to the two operator-tools directories above, in that order |
| `workers` | Text hashes of the tested `alchemy` stack source and the `publishing` and `recognition` Worker modules before configuration, including `0x` |
| `name`, `origin`, `communityId`, `owner`, `publisher`, `policy` | Reviewed site and registration preview, controller wallet and full admission policy from the pinned request |
| `learning`, `termsDigest` | Exact learning contract from the pinned services file and canonical digest of accepted terms |
| `fixed` | Guide CONFIG with all trust, policy, ID and path fields and confirmation `included`. Omit only `profileHash`, `registrationDigest`, `planId`, `planDigest`, `draftDigest` and `custody`. |
| `catalog` | Exact binding and canonical bindingDigest, sole recognition writer, complete others document, exclusive true, tracks zero, seenAtMs from the original bucket read, list of access roles and maxAgeMs 900000 |
| `cloud`, `bindings`, `migrations` | All nine exact create resources under the stack, sorted binding names for each Worker, four migration names |
| `bootstrap` | Guide bootstrap plan including schema, operation, config path, target and all seven locations in secrets. Omit commitment, planDigest, validUntilMs and target.profileHash. |
| `receiver` | Full receiver with the exact service-auth reference, generation one and credential hash. Omit planDigest, registrationHash and sealDigest. |
| `runtime` | Every source label from the reviewed recipe. No substitutions or expressions. |
| `machine`, `accounts` | Exact [machine policy](../../harness/launch-break-approvals.ts), clientId, identityId, operatorAccount and operatorProfile. Use identifiers only. |

Use `$ORIGIN_JOURNAL/publishing-break` as the working directory for generated records. The reviewed paths below it are `package/deployment`, `state` and `config.json`. The package ID is drawn once. Signed host data must match the pinned host trust, release and request. The program checks every registration and package input, verifies both signatures, reloads the package and compares its configured Worker bytes. It checks the captured catalog, rechecks emptiness, validates fresh writer evidence and lists account resources. Missing read rights, incomplete lists, any existing name or evidence older than 15 minutes stop deployment. The stock no-adoption checks remain in force. The bootstrap window is two hours.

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

The administrator verifies all sources of rights for the exact automation project, staging folder and separate accounts in file 1. Only set `canCreate` true with proof that the existing operator login can create shared values there. A valid login alone proves no permission. The catalog access list is a reviewer statement. No provider check proves who has outside access. The program checks the CLI profile and the actual machine client ID. It cannot compare the operator account ID. The operator can read the machine login from the bootstrap folder, so a stolen operator login can also act as the machine.

Allow at most 22 hours since inspection when deploying and 24 hours at a write. For an older statement, stop and obtain the next independently reviewed statement. Increment the number by one, put the previous statement’s file hash in `previous` and use a later inspection time. Keep the same plan. The numbered statements cannot clear an uncertain result.

## During the handoff

The program waits for saved registration from this enrollment. Until containment is confirmed, registration may be open. On interruption see “Approval 2, Install on this server”. Close registration from the tested release folder with `node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"`. Never rearm after a send. Keep all four owner approvals separate. The program never opens an owner session.

The operator can create only the exact absent approvals under the reviewed rules. The machine login lists and reads back each value at version one. Without an existing write right, arrange for the administrator to be available before the group starts. Obtain t5gz approval of the printed block digest before pasting. Create only the missing names at the displayed destination. Never import with overwrite enabled. The digest covers the single JSON line without the newline. Do not log the block. The program waits for exact readback. A held request or unclear response requires reconciliation, with no second write. A loss between a clear refusal and saving its record also requires a person.

Recovery alone can need a separate three-hour approval after an uncertain dispatch. After deployment verification, revoke the creation token. Init and seal then have three hours, leaving at most 2 hours 44 minutes for the first paste. The database journal must pass before initialization. Staging uses the signed packet and a receiver checked against the host, inclusion witness and actual sealed packet digest.

The owner may select Review limits. The command saves the delivery receipt and notes if approval 3 already arrived. Compare all displayed limits with accepted terms. Only after authenticated activation does the second group allow attach and health for 24 hours. Less than 16 minutes left stops an action before it starts. Never replace or renew expired approvals.

The program ends before approval 4. Continue at the guide’s batch comparison. Use `registration-input.json` for the registration input. Keep approval 4, the second health check with the same unexpired grant, administrator removal and verification of absence of all five names, handover and opening the site in the guide. Recovery can already be absent.

## If a reply is lost

Keep the private journal, numbered attempts, comparisons, original package, dispatch claim and evidence. Never delete a marker. Use the same invocation after review. Read-only SSH queries tolerate ten consecutive connection errors. Local work may repeat with a fresh output. A new inventory attempt is allowed only before an exclusive bootstrap dispatch claim exists. After that, recovery only reads back the deployment. A signature or seal can be verified from its saved output. Missing output requires a person. Check key cleanup separately on a lost reply. A stage retry must use identical bytes. The owner’s page alone sends the attachment. Operator attach and health check the resulting state.

### Missing issuer output

This is the sole exception to keeping the manual procedure separate. A lost reply alone never permits a second signature. The issuer custodian and reviewer first check whether the original command finished, whether its processes stopped and its temporary key was removed. Look for the original verified file. Only if they establish that no signature was made may the custodian complete the original operation under the guide’s authority. If uncertain, hold. Never replace a file. The paths below are relative to `$ORIGIN_JOURNAL/publishing-break`.

| Guide command in step 9 | Input and required output |
| --- | --- |
| `clean_env node harness/launch-key-custody.ts registration` with all arguments in “Sign the registration” | Use `registration.json` for `REGISTRATION_JSON` and `signed-registration.json` for `SIGNED_REGISTRATION`. |
| `clean_env node harness/launch-key-custody.ts recognition` with all arguments in “Sign the recognition settings” | Use the verified registration and `recognition.json` for `RECOGNITION_BODY`. Set `SIGNED_RECOGNITION` to `signed-recognition.json`. |
| `clean_env node harness/launch-key-custody.ts seal "${CUSTODY_PINS[@]}" "${MACHINE_ARGS[@]}"` in “Initialize and seal” | Keep `config.json`, the same commitment and unexpired seal authorization. The output is `state/sealed.json`. |

Use absolute paths in those variables. After the correct file is restored, start the same handoff call again. The program checks the saved signature and contents before continuing.
