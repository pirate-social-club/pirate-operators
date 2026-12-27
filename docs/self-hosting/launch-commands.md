# Launch check commands

Seven operator commands for a managed Web2 launch on MegaETH testnet, chain 6343.

| Command | Purpose |
| --- | --- |
| `harness/launch-safe-block.ts` | Check the current block before an owner invitation or inspect the safe head |
| `harness/launch-digest.ts` | Calculate canonical digests and `draftDigest` |
| `harness/launch-journal-values.ts` | Make the journal values, and prove [journal values and evidence digests](journal-values.md) from the files behind them |
| `harness/launch-evidence-capture.ts` | Fetch the [provider replies](journal-values.md#capture-the-replies) that prove them |
| `harness/launch-terms.ts` | Compare the accepted launch terms with the files to be signed |
| `harness/launch-registration-export.ts` | Export the original registration transaction |
| `harness/launch-approval4.ts` | Compare the saved activation batch with the launch contracts |

None of them signs, sends a transaction or takes a signing key. The age command and the export read the public chain. The export also reads the public configuration from the deployment's gateways. The capture command reads Cloudflare and ACRCloud with a token from the environment. Only the export, the capture and `init-epoch` write files.

## Rules for every command

Run from the root of a clean checkout of the reviewed commit, with Node 24 and its own dependency installs at the root and in `apps/community-wizard`. Do not copy these files into an installed release or into the checkout that builds the managed package.

Give absolute paths without links. Every input must be a regular file with one link and mode 600, owned by the account that runs the command. Take its full SHA-256 from the review record. A value calculated from the same copy just before the run proves nothing about where the copy came from.

Exit 0 is the only success. An error is one line, `{"error":"<code>"}`, on standard error. It never includes file content, a path or a provider's reply.

## Safe-block age

Check that the machine's clock is synchronized before the owner arrives. A slow clock makes a block look newer than it is. The command stops with `safe_clock_invalid` when the clock is behind the block, but it cannot detect a smaller error.

```bash
node harness/launch-safe-block.ts setup --rpc https://carrot.megaeth.com/rpc
node harness/launch-safe-block.ts connect --rpc https://carrot.megaeth.com/rpc
node harness/launch-safe-block.ts prompt --rpc https://carrot.megaeth.com/rpc
node harness/launch-safe-block.ts staging --rpc https://carrot.megaeth.com/rpc
```

For fresh setup on this release, use `setup` immediately before Connect wallet and before each setup approval. It checks chain 6343 and the current block without waiting for the safe tag to advance. The setup preflight bundle supports `rpc.confirmation` set to `included` for the same freshness check. Omitting that option retains the safe preflight. `setup` accepts a current block up to 600 seconds old.

The Wizard checks the transaction, its receipt, the block hash and the current Directory state before continuing. A lost reply requires checking the original transaction. Never repeat a send to make confirmation faster. Setup can continue before final settlement. A public site can show that registration is confirming while the safe head catches up. Registration gas stays reserved until a later status or funding read settles it. For an installation without funding, the Wizard server repeats that status read by itself while it runs. For a funded installation, the open page repeats it. Keep the original enrollment record for that check.

Use `connect` for earlier releases only. This release still needs `prompt` before the steps that [wait for a safe block](#where-setup-still-waits-for-a-safe-block). Sign-in, budget settlement and name claims retain their own checks.

| Last line | Exit | Next |
| --- | --- | --- |
| `setup_allowed` | 0 | Continue setup before `invite_before` after checking the enrollment margin |
| `setup_held` | 2 | Wait for a fresh current block and run the read again |
| `connect_allowed` | 0 | Invite Connect or Approval 1 or 2 before `invite_before`, after checking any enrollment margin |
| `connect_held` | Still running | Invite nobody. It waits for another new block |
| `prompt_allowed` | 0 | Invite before the `invite_before` time |
| `prompt_held` | 2 for `prompt`, still running for `staging` | Wait for a newer block. Only the attended command needs to be run again |
| `chain_mismatch` or `safe_clock_invalid` | 1 | Stop and ask the reviewer |
| `safe_read_failed` | 1 | Invite nobody. Run it again |

`connect` needs a new safe block under 150 seconds old. `prompt` uses the 600-second freshness limit. The service rechecks freshness when it handles the request. Check the remaining enrollment time after each wait. Require at least 900 seconds for Approval 1 and 600 seconds for Approval 2.

For [fresh staging](enrollment-bootstrap.md#fresh-staging), use `setup` before each automated setup approval and `staging` for a safe check before sign-in. It accepts the current safe block through age 600 seconds. While the block is stale it repeats only the chain and block reads every five seconds. A wrong chain, a future block or a failed read stops the command. Check the saved operation before resuming an interrupted setup. This command never submits or repeats a transaction.

### What the first installation can do early

These steps can use the current block, but only for the first installation on a generation 1 host.

| Step | Limit |
| --- | --- |
| Connect wallet, Approval 1 and Approval 2 | Until the installation is approved and registered |
| Approval 3 | Until the registration itself is safe |
| Approval 4 | The first activation only: until the registration is safe, then only to confirm the activation transaction itself until it is safe |
| [Early registration export](#original-registration) | After verified registrar removal and before Approval 4 |

A restart during this time keeps using the current block. Once the registration and the first activation are safe, restarts use the safe block again. Renewals, upgrades and later generations always use it.

The Learning and Dance contracts have [their own option](launch-contracts.md#terms-one-file-for-each-step).

### Where setup still waits for a safe block

`plan` and `arm-service` for [the registrar](enrollment-origin-cli.md) use the newest block and do not wait. Run `prompt` before the first two of these steps. `setup` does not predict them.

1. Creating or changing [the registration service](enrollment-bootstrap.md) needs a fresh safe block. This is done once, before a setup.
2. Approval 3 needs a fresh safe block if the registration became safe before the owner reached it.
3. The first transfer of network fees waits until the registration is safe. This applies only when the service funds the installation.
4. The registrar journal reaches `closed` only after the registration is safe and its budget is settled. This holds up the next registration, not the site: the permanent service [does the settling read](enrollment-origin-cli.md) as the Wizard does. For a funded installation, keep the Wizard and its page open until then.
5. The setup preflight bundle needs a fresh safe block unless it sets `rpc.confirmation` to `included`.
6. Cloud preflight and inspection need the original registration at a fresh safe block unless the config sets [`confirmation` to `included`](managed-install.md#continue-after-inclusion). `deploy` runs both. `recover`, `init`, `seal`, `attach` and `health` run the inspection again. With that setting, `attach` and the first `health` accept approval 4 in a block too. After the first successful `health`, inspection always needs safe.
7. [Contract verification](launch-contracts.md) waits for a safe block only if the terms leave out `confirmation`.
8. The public site and sign-in open once the registration is included, and the activities once approval 4 is. Prizes, payouts, paying for a livestream and background jobs, which includes publishing a posted song, wait for the safe block. Background jobs are tried again by themselves. The livestream pages say “Waiting for the network to confirm this new community. Paying opens in a few minutes.” and nobody can pay before then.

### Which page setup resumes on

Preflight, inspection and Dance verification are operator commands. The Wizard does not show that they are waiting, and it does not move when they pass. Run `prompt`, then run the same command again. Leave the setup tab open and do not reload it.

| Command that waits | Page an open Wizard stays on | After it passes |
| --- | --- | --- |
| Setup preflight | Connect your wallet | The owner connects |
| Dance contract `verify` | Connect your wallet | The owner connects |
| `deploy`, `recover`, `init` or `seal` | Waiting for publishing | Finish delivery. The page then shows Turn on publishing, with the limits under Details, and the owner gives Approval 3 |
| `attach` or `health` | Your community is live | The administrator hands over to the permanent service |

The signed host policy names both contracts, so finish Dance verification before the owner connects. The Wizard also checks the two contracts, and for a first installation that check reads the current block. It can pass while `verify` still waits, and it does not replace `verify`.

If the owner must reload during a wait, the page first shows “Picking up where setup stopped” and then returns to the page in the table.

### What the operator sees while waiting

| Page | Text | What happens |
| --- | --- | --- |
| Connect your wallet | Waiting for network confirmation… | The checked block is too old. The page checks again every five seconds |
| Waiting for a new approval | Leave this page open. Setup continues by itself at the time shown. | Fewer than 15 minutes are left on the unsigned approval. At its end the page renews it once and offers Approval 1 |
| Waiting for registration to open | Leave this page open. Setup continues by itself. | Approval 1 is done and the registrar is not armed, or its service cannot be read. With the one-start setup, approval 2 is offered as soon as its comparison has passed. The page checks again every 3 seconds with no time limit |
| The registration service needs an update | Tell the person who runs it. Setup continues by itself after the update. | The enrollment service has no usable `/readiness`. The Wizard logs `hosted_readiness_unsupported`. [Upgrade the service](../../deploy/linux/README-web2-upgrade.md#upgrading-the-wizard-and-the-enrollment-service) |
| Registering your community | Waiting for the network to confirm | The page checks the same transaction every three seconds for up to 15 minutes |
| Registering your community | Waiting for the network to confirm. | The registration is included but not safe. The page checks every three seconds with no time limit |
| Turning on Study, Karaoke and Dance | Confirming the transaction on the network | The page checks the same transaction every five seconds for up to 15 minutes |
| Setup stopped | Waiting for network confirmation. | The checked block was too old for that step. Run `setup` and `prompt`, then choose Try again |
| Setup stopped | Registration was not confirmed. | The page stopped checking. Try again continues the original registration |
| Setup stopped | The network is still confirming activation. | The page stopped checking. Try again checks the saved transaction for another 15 minutes |

“Setup stopped” gives the reason in plain words, or “Your progress is saved.” when there is none. It does not print an error code. The server’s reply still contains the code for the reviewer.

Visitors to the public site can see “The network is confirming this community’s registration. Try again shortly.” while the registration is included but not safe.

### If the authorization block is replaced

The signed installation plan keeps the number and hash of the block that was checked at Approval 2. The host compares that hash when it resumes setup and when it starts the community. The plan never changes.

If the network has replaced the block, the host looks for this plan's own registration. If the registration is on the replacement chain, setup continues without a new approval. It uses the current block until the registration is safe, then the safe block. The Wizard saves the new block of the registration at its next status read, within 30 seconds.

If the registration is not on the replacement chain, the check fails with `install_chain_reorganized`. The old approval is not used for a new registration. The failure clears only when the same transaction is included again. The rest of this section is about that case.

An open Wizard shows “Setup stopped” with “The network changed while this step was checked.” A restarted Wizard makes the same check and can fail before it opens. The host start log does not print that text. The log shows a step ending in `-enrollment` with the error `install_chain_reorganized`.

The same message can appear once if the chain moves during a read. Choose Try again once. If the message returns, stop.

1. Do not approve again, register again or delete the plan.
2. Keep `web2-original.json`, `web2-wizard-original.json`, the transaction hash, the receipt and the registrar journal.
3. Ask the reviewer to compare the replacement blocks with the registrar record.
4. If the registration was sent, keep this installation. [The registrar record](enrollment-origin-cli.md) shows whether the transaction was included again.
5. Consider a clean directory only if the registration was never consumed and no send is unresolved.

No command repairs the plan or accepts the new block. [Managed installation](managed-install.md) has the same rule for a replaced registration block.

### If the activation block is replaced

The host keeps the signed activation record from Approval 4. It names one transaction. While the Wizard is open, it checks that transaction every 30 seconds until it is safe.

If the network loses the transaction, the Wizard returns to waiting and offers the same signed transaction again. Do not approve a second one. The community waits at startup for the same transaction. When it is included again, activation completes with the same record.

If Approval 4 fails before the host has its activation record, the Wizard waits until the failure is safe and then asks for Approval 4 again. If an earlier Approval 4 already worked, the Wizard finds it on the chain and finishes with it. If the community has any other settings, the Wizard stops with `web2_activation_configuration_mismatch`.

If the transaction is included again but fails, the Wizard shows `web2_activation_transaction_reverted` and the community does not start with `web2_activation_receipt_mismatch`. No command replaces the activation record. Keep the installation and ask the reviewer.

## Digests

```bash
node harness/launch-digest.ts record --file "$FILE" --sha256 "$FILE_SHA256"
```

`fileSha256` is the checksum of the bytes. `canonicalDigest` is the stock `hashJson` value, with `0x`. Use the second wherever a record asks for a canonical digest. The file must contain exactly the object to be digested. One tool differs: `--body-digest` of `harness/managed-recognition-signer-cli.ts` takes the same value without `0x`.

After Approval 1, take `planId` and `planDigest` from `.installPlan` in the Wizard's `web2-wizard-original.json`. The plan itself is `web2-original.json` in the host's plan directory. It can contain the owner's enrollment signature, so move it only over the private route.

```bash
node harness/launch-digest.ts draft --file "$PLAN_COPY" --sha256 "$PLAN_SHA256" \
  --plan-id "$PLAN_ID" --plan-digest "$PLAN_DIGEST"
```

The command refuses a plan that does not match both values. `planDigest` has no `0x`, and the printed `draftDigest` has it. A second person runs the same command on their own copy and compares the whole line. The command does not check the plan's signature.

## Launch terms

Write one private terms record when the owner and reviewer have accepted the values. It has exactly these fields. The numbers below are examples, not launch values. `validFrom` is a time in seconds that must be in the past when you prepare the registration, or it is refused with `owner_grant_future_valid_from`. `date +%s` prints the current time.

```json
{
  "schema": "pirate.managed-launch-terms/1",
  "limits": {
    "songs": 10000000,
    "pinAdds": 30000000,
    "pinBytes": "219902325555200",
    "recognitionRequests": 20000000,
    "postFeeWei": "10000000000000000000"
  },
  "validFrom": 1797900000,
  "expiresAt": 2113260000,
  "requestCap": 25,
  "quotas": { "service": 20000000, "community": 20000000 }
}
```

```bash
node harness/launch-terms.ts record --terms "$TERMS" --terms-sha256 "$TERMS_SHA256"
```

The limits and quotas above are the largest that are accepted. A release from before `e5454a19` refuses them with `invalid_integer`. The report has a `warnings` list, with a line for each count that is enough for fewer than 1000 songs a day until the period ends, and for a `postFeeWei` that is enough for fewer than 1000 songs. [Publishing limits](publishing-limits.md) explains them.

Read the printed terms back to the reviewer and record `termsDigest`. The command checks the form of the record. It does not apply the product's maximums, which the registration command enforces when it signs.

The terms are signed in two files, so there are two comparisons. Run the first on the registration input, just before signing the registration.

```bash
node harness/launch-terms.ts registration --terms "$TERMS" --terms-sha256 "$TERMS_SHA256" \
  --terms-digest "$TERMS_DIGEST" --registration "$REGISTRATION_JSON" --registration-sha256 "$REGISTRATION_SHA256"
```

It compares the five limits, both dates and `requestCap`. The input's `grant` must contain `limits`, `validFrom` and `expiresAt` and nothing else, so the registration command cannot choose a date itself. The quotas are not in this file.

Run the second on the unsigned recognition configuration, just before signing it.

```bash
node harness/launch-terms.ts recognition --terms "$TERMS" --terms-sha256 "$TERMS_SHA256" \
  --terms-digest "$TERMS_DIGEST" --configuration "$RECOGNITION_BODY" --configuration-sha256 "$RECOGNITION_SHA256"
```

It compares both quotas. It also compares the limits, dates and `requestCap` again, this time in the signed registration inside the configuration. It does not check that registration's signature. The recognition signer does.

Any error is a stop before signing. Compare the limits and dates on the owner's page with the same record by hand.

## Original registration

Run before the activation batch is approved and after verified registrar removal. For the usual settled export, wait for `observe` to save `registration.json`. For the initial setup only, you can instead use [observe-inclusion](enrollment-origin-cli.md) and the resulting `inclusion.json`. The stock check requires the community's first configuration to be current, so the export refuses afterwards.

On the host, project the public parts of the Wizard's journal. Do not copy the whole journal, which contains signatures.

```bash
umask 077
jq -e '{schema: "pirate.public-registration-input/1", plan, deployment, enrollment}' \
  "$WIZARD_DIR/web2-wizard-original.json" > "$REGISTRATION_INPUT"
sha256sum "$REGISTRATION_INPUT"
```

Move the projection over the private route. On the operator side, set `OBSERVATION_SHA256` to the reviewed digest of the observation you are using. For the early export, add `--confirmation included` and change the observation path below to `"$ORIGIN_JOURNAL/inclusion.json"`. The printout will have `includedBlock` and `includedBlockHash`. Keep the reservation and finish the separate safe settlement on the original journal. Run only one export.

```bash
node harness/launch-registration-export.ts \
  --input "$REGISTRATION_INPUT" --input-sha256 "$INPUT_SHA256" \
  --policy "$ENROLLMENT_POLICY" --policy-sha256 "$POLICY_SHA256" \
  --observation "$ORIGIN_JOURNAL/registration.json" --observation-sha256 "$OBSERVATION_SHA256" \
  --output "$REGISTRATION_ORIGINAL"
```

The output folder must have mode 700, and the new file name must end in `.json`. An existing file is never replaced. The result is the `registrationOriginal` object that the registration command expects.

Check that the printed `rpcOrigin` is the expected endpoint, because it comes from the deployment record. `registration_export_observation_changed` can mean that the journal does not show the registration as consumed yet. Keep the setup tab open without reloading it. Wait for the journal to advance, make a new projection and run the check again. If it repeats, stop. If the command says `launch_output_unconfirmed`, keep the file and ask the reviewer.

## Activation batch

This is the owner's fourth approval. Once the page offers it, make a private copy on the host. This form refuses a file with no `transactionHash` field, instead of copying it as empty.

```bash
umask 077
jq -e 'if has("transactionHash") then {schema, transactionHash, requestDigest, batch}
  else error("transaction_hash_absent") end' "$WIZARD_DIR/web2-activation-sidecar.json" > "$BATCH_COPY"
sha256sum "$BATCH_COPY"
```

```bash
node harness/launch-approval4.ts before \
  --result "$RESULT" --result-sha256 "$RESULT_SHA256" --result-format stock \
  --plan "$PLAN" --plan-sha256 "$PLAN_SHA256" \
  --batch "$BATCH_COPY" --batch-sha256 "$BATCH_SHA256" --controller "$CONNECTED_ACCOUNT"
```

The plan is the dry run of `harness/megaeth/deploy-community-activation.ts`, made before either contract was sent. Look at the result file, then state its format.

| Format | Contracts are at | Where no field may be missing or extra |
| --- | --- | --- |
| `stock` | `.learningRecords` and `.danceVerdicts` | Every field of the file, each contract entry and the Dance source |
| `nested` | `.contracts.learningRecords` and `.contracts.danceVerdicts` | The seven top-level fields and the Dance source |

A `stock` result can come from a deployment or from a dry run repeated after the contracts were sent. The command never tries the other format. The `nested` contract entries may hold extra fields, which are ignored.

Record `requestDigest`. From then on, use `recheck` for every new copy, with the recorded value.

```bash
node harness/launch-approval4.ts recheck --request-digest "$REQUEST_DIGEST" \
  --result "$RESULT" --result-sha256 "$RESULT_SHA256" --result-format stock \
  --plan "$PLAN" --plan-sha256 "$PLAN_SHA256" \
  --batch "$NEW_COPY" --batch-sha256 "$NEW_SHA256" --controller "$CONNECTED_ACCOUNT"
```

A page reload always needs a new copy and a `recheck`. `digest_changed` is a stop, even if the new batch would pass `before`. The host saves the batch once, so a different one needs an explanation. Do not run `before` again to get past it.

### Values the command does not verify

`compareByHand` lists every value in the two calls that has no independent source here.

| Field | What is checked | Compare with |
| --- | --- | --- |
| `publisher` | Not zero, and the same in both calls | The launch plan |
| `operatorPayments` | Nothing | The launch plan |
| `configurationUri` | Starts with `ipfs://` | The content at this address. Its SHA-256, with `0x` in front, must equal `configurationSha256`. No command here fetches it |
| `configurationSha256` | Not zero | The canonical digest of the configuration below |
| `originSha256` | Not zero | `printf %s "$ORIGIN" \| sha256sum`, with `0x` in front |
| `commandId` | Not zero, and part of the rebuilt Dance call | Nothing that the owner or plan supplies. The host derives it from the other values. Record it |
| `validFromSeconds` | Above zero | The checked block time when the page prepared the batch |
| `expiresAtSeconds` | After the start | Exactly 315360000 seconds after `validFromSeconds` |

The activated configuration is the registered one with two changes. Build it from the same projection that the registration export accepted, then digest it with `launch-digest.ts record`.

```bash
jq -e --arg learning "$LEARNING_ADDRESS" \
  '.plan.config | .configurationRevision = 2 | .learningRecords = $learning' \
  "$REGISTRATION_INPUT" > "$ACTIVATED_CONFIGURATION"
```

Use the lowercase Learning address that the command printed. A matching `configurationSha256` also confirms the publisher, payment address and origin, because the configuration contains them.

### After the approval

Make another copy, then run this.

```bash
node harness/launch-approval4.ts after --batch "$SECOND_COPY" --batch-sha256 "$SECOND_SHA256" \
  --request-digest "$REQUEST_DIGEST"
```

`result_unknown` does not mean that nothing was sent. For that code, `digest_changed` or any other error, do not invite the owner again. Ask the reviewer. A saved hash is not confirmation either. The Wizard checks canonical inclusion, Directory revision 2 and both contract admissions. Confirm safe settlement separately before spending or publishing global results.

## Failures these commands are built to catch

| Area | Wrong result to prevent | Test |
| --- | --- | --- |
| All | An unreviewed, shared or linked input is used, or an error prints private text | `launch-digest.test.ts` |
| Age | An old block counts as new, a limit is off by one, or the second read is ignored | `launch-safe-block.test.ts` |
| Digests | A file checksum, another plan or a dropped image changes the digest unnoticed | `launch-digest.test.ts` |
| Terms | A different limit, date, request cap or quota is signed, or a date is filled in by the signer | `launch-terms.test.ts` |
| Export | The wrong transaction is exported, a file is written on refusal, or an original is replaced | `launch-registration-export.test.ts` |
| Batch | An empty value is read from the wrong place, or a different contract, owner or community passes | `launch-approval4.test.ts` |
| Batch | A second valid batch replaces the checked one | `launch-approval4.test.ts` |
| Batch | An unknown result is read as "not sent" | `launch-approval4.test.ts` |

## Tests

```bash
npm run typecheck
node --test test/launch-safe-block.test.ts test/launch-digest.test.ts \
  test/launch-terms.test.ts test/launch-approval4.test.ts
forge build
node --test test/launch-registration-export.test.ts
```

The safe-block test takes a real five-second wait. The export test starts its own local `anvil` and deploys the real contracts. All inputs are synthetic.
