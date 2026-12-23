# Run the attended publishing handoff

This is a rehearsal path for the [bare server guide](../BARE-SERVER-GUIDE.md). The guide's restrictions on service keys and recognition signing still apply. The program has no authority to approve for an owner. The operator must already have authority for the existing issuer commands and for the five machine approvals. Never widen a login to get past a refusal.

Run from the verified operator tools directory, with the guide's `clean_env`, signed-in operator profile, core dumps disabled and private files. Use an administrator SSH alias with a verified host key. Batch access must already work without agent forwarding, passwords or new privileges. The administrator must have prepared `$HOME/server.env` for the same site and be able to run the guide's noninteractive commands. The two machine login values must already be in the operator project's bootstrap folder for the publishing prefix. Keep them out of the shell.

Complete steps 1 through 7, approval 1 and the registration plan as usual. Get the review of the registration preview before arming. Prepare the file below and check every input before opening registration. Only after the normal arm and observation succeed, start the command in an attended terminal while the owner completes approval 2.

```sh
clean_env node harness/launch-break.ts "$BREAK_PLAN" "$BREAK_PLAN_SHA256"
```

The second argument is the reviewed SHA-256 of the exact private plan file, 64 lowercase hex digits without a prefix. Obtain it independently. Use the same two arguments for a permitted resume. Do not mix this run with the manual commands or start another run for the same registration.

## Prepare the plan

Use a mode 0600 JSON object with these fields. The table names values from the guide. All fields except `pins` are strings.

| Field | Value |
| --- | --- |
| `schema` | `pirate.launch-break/1` |
| `site`, `prefix`, `review` | `SITE`, `PUBLISHING_PREFIX`, approved registration `REVIEW` including `0x` |
| `admin`, `state` | SSH alias and the absolute server `STATE` directory |
| `admission`, `period` | Issuer's `ADMISSION` and `PERIOD` |
| `publishingOrigin`, `rpcOrigin` | HTTPS origins without a trailing slash, path or credentials |
| `projectId`, `automationProject` | Distinct staging Infisical project IDs from the approved role plan |
| `accountId`, `cloudTokenId`, `bootstrapTokenId` | Cloudflare account and token identifiers only |
| `pins` | The file map below |

Every entry of `pins` contains exactly `path` and `sha256`. Use absolute paths and independently reviewed plain file hashes. For example, an entry for the release Worker file has the form `{"path":"/private/workers.json","sha256":"<reviewed hash>"}`. Never put a credential in this map.

| Entries | Guide files in the same order |
| --- | --- |
| `request`, `policy` | `REQUEST`, `ENROLLMENT_POLICY` |
| `rolePlan`, `identities` | `ROLE_PLAN`, `ROLE_IDENTITIES` |
| `serviceTrust`, `inputsTrust` | `SERVICE_TRUST`, `INPUTS_TRUST` |
| `credential` | Public credential reference and hash from step 8 |
| `services`, `binding`, `values` | `SERVICES`, final `BINDING_FILE`, `JOURNAL_VALUES` |
| `terms` | `TERMS` accepted by both the owner and reviewer |
| `others`, `catalog`, `workers` | Reviewed `OTHER_CATALOGS`, original `ACRCLOUD_READBACK`, release `WORKERS` |

Have the reviewer verify the file hashes against the accepted terms digest, trust records, approved role plan, release and dedicated catalog assignment. Keep the signed list of all outside writers. The program cannot observe outside access. Pinning the whole file map authorizes applying the guide's registration and recognition recipes to this one registration. If that review has not happened, stop before arming.

## During the handoff

The program watches only the saved registration for this enrollment. It closes registration with the same request and review, and requires the separate inclusion witness. If it stops before reporting containment, registration may still be open. Use the guide's immediate disarm procedure. Never arm again after a send.

All new operator records are under `$ORIGIN_JOURNAL/publishing-break`. Keep the entire directory private. The original install plan may contain a signature. The deployment directory is `state` under this folder. Preserve the package, original release and exact paths. The progress line numbers refer to the guide at `3af61519`.

1. Before deployment, the reviewer independently compares the four recognition digests, empty dedicated catalog and other writers, repeats custody, and checks the nine resources, deployment plan and five machine approvals. Compare the evidence in `review.json`, `empty.json`, `inventory.json`, `bootstrap.json` and `state/installation.json`. Use the canonical digest of the reviewed `review.json` at the first prompt. The command refuses a first deployment more than 15 minutes after recording the inventory review inputs. A stale review requires fresh evidence and reconciliation with the reviewer.
2. Once deployment is verified, revoke the creation token. The program creates the five approved values only in the automation folder and checks version one. A permissions failure, an existing name or an unclear reply stops the run. The administrator reconciles any partial set. Both database readbacks and the journal comparison must succeed before initialization.
3. After sealing, the reviewer compares every field of `receiver.json` against independent host records. Enter its canonical digest at the second prompt. After staging, ask the owner to select Review limits and wait. The program saves `state/delivery.json` and checks that approval 3 has not already been recorded. Compare all displayed limits and dates with the accepted terms before telling the owner to approve.
4. Leave the owner at approval 4 while the program reads the activation records and runs attach and health. Continue with the guide's batch comparison before approval 4. Use `registration-input.json` as `REGISTRATION_INPUT`. Keep the guide's remaining activation checks, machine approval removal, permanent handover and opening the site separate.

## If a reply is lost

Keep `break.jsonl`, the start records and all evidence. The program locks the directory and checks the saved sequence and file hashes. A changed input, torn record or uncertain one-time action stops it. Never delete a marker or edit a journal to make progress.

A resume can repeat containment, observations, export to fresh paths, database reads, initialization and health. Only a matching dispatch record allows recovery after an uncertain deployment. The deployment command never runs twice. A missing dispatch record, uncertain signature, approval write, seal, stage or attach requires reconciliation. Follow the guide's custody cleanup instructions if a signing command did not confirm key removal. No automatic retry grants consent or starts another owner transaction.
