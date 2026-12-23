# Launch contract sends

`harness/launch-contracts.ts` sends `LearningResultsV5`, verifies its receipt and deployed code, then sends `DanceVerdictsV2` and proves both. It works only on chain `6343` with the standard CREATE2 factory. Each step gets one review, one claim, one signature and one broadcast.

Nothing here approves a live run. Each send needs its own approval from an independent reviewer, recorded outside this tool. An operation digest is not an approval and cannot replace that review. The tool cannot tell who ran `review`, so a review digest made by the operator alone is not an approval either.

If anything is uncertain, hold and report. Do not send.

## Files to review

Every file is JSON with mode `0600`. Addresses and hashes are lowercase. Amounts in wei and `gas` are decimal strings.

### Inputs, fixed for both steps

Any change to this file after Learning is claimed blocks Dance.

| Field | Meaning |
| --- | --- |
| `schema`, `chainId` | `pirate.launch-contract-inputs/2` and `6343` |
| `sourceCommit` | Full commit of the checkout that runs the command. The reviewer compares it, because the code cannot |
| `runtimeTemplates` | `learning` and `dance` template hashes. They must equal those in this checkout. The reviewer also compares them with the installed release |
| `genesisHash`, `communityId`, `saltVersion` | Block 0, the launch community and the plan's salt version |
| `sender` | Public address of the contract deployer |
| `signerKey` | Where the deployer key is stored: `projectId`, `environment`, `secretPath` and `secretName`. Never the key. The reviewer checks that the environment is the intended one |
| `infisicalUrl` | Optional. The Infisical site that holds the signer key, as a plain HTTPS origin with no path or trailing slash. Omit it for `https://app.infisical.com`. A bad value stops every action with `launch_contract_signer_site` |
| `stateDirectory` | An existing private directory, mode `0700`, for this launch only |
| `directory`, `posts`, `capturePolicy` | Each has `address` and `runtimeHash`. See the [shared contract record](shared-contracts.md) |
| `feeOracle` | `address`, `proxyRuntimeHash`, `implementation` and `implementationRuntimeHash` |

The file holds the community ID, not the community key. First confirm separately that the ID comes from the launch key.

### Terms, one file for each step

By default each proof waits for the safe head. A first setup does not need that. Put `"confirmation": "included"` in the terms of both steps, with no top-up. The command then uses the current head, checks the receipt’s block and the selected head again, and reports `included`. Keep the default for funding. Never treat an inclusion result as evidence that a budget has settled.

Both terms files can be written and reviewed before the first send. With `included`, Dance can be prepared as soon as Learning is included, so the two sends follow each other directly.

The terms of each step decide how that step reads the chain. If Dance’s terms leave out `confirmation`, Dance reads Learning at the safe block. Until that block covers Learning, `prepare` stops with `launch_contract_learning_not_verified`. Wait, then run the same `prepare` again. Nothing was claimed or sent.

The network can replace an included block. An `included` Learning proof also writes `included-learning.json`. With that file, Dance accepts the same transaction and contract in another block. `verified-learning.json` stays unchanged, and the final result names the block that Learning is in when Dance is verified. A proof under terms without `confirmation` also writes `settled-learning.json`, and after that only the settled proof is accepted.

Dance stores its own block number. In another block it has another runtime, so it is no longer the contract in the result. Run `verify` for Dance once more just before the fourth approval. It asks only whether the same block is still on the chain and does not wait for a safe block. `launch_contract_record_changed`, or any state other than `verified`, means that it is not: stop and report it. The setup page makes the same comparison before it asks the owner, and refuses with `web2_activation_contracts_not_deployed`.

If the code stays after the block that is read has passed Learning's block, run `verify` for Learning. `launch_contract_record_changed` means that the chain no longer matches the saved proof, for example because the transaction is now in another block. Report it. Do not edit the proof or send Learning again.

| Field | Meaning |
| --- | --- |
| `schema`, `step` | `pirate.launch-contract-terms/1`, then `learning` or `dance` |
| `confirmation` | Optional. The one accepted value is `included` |
| `rpcUrl` | HTTPS address with no path or `/rpc`. It is printed, so a login or query is refused |
| `maxSafeAgeSeconds` | Highest age of the checked head, up to 900 |
| `approvalWindowSeconds` | Life of one prepared operation, from 60 to 2592000 (30 days). Both the review and the send must fit in it. The nonce, balances and chain age are read again at the send |
| `walletBalanceCapWei` | Highest balance the deployer may hold during this step |
| `gas`, `maxFeePerGasWei`, `maxPriorityFeePerGasWei` | Exact limits in the signed transaction |
| `dataFeeReserveWei` | Highest accepted quote for the data and operator fees |
| `danceReserveWei` | For Learning, the amount kept for Dance. For Dance, `0` |
| `reviewedTopUpWei` | For Dance, an approved top-up since Learning, or `0`. For Learning, `0` |

Learning is refused unless the balance covers its own maximum cost and `danceReserveWei`.

The signed transaction limits the execution fee to `gas` times `maxFeePerGasWei`. It does not limit the data and operator fees. Those are quoted before the send and the actual charge can differ, so only the deployer's balance limits the total cost. `maximumWei` in the review is therefore the reviewed estimate, not a guarantee.

If an RPC fails, write new terms with another address. `verify` accepts new terms for the same step at any time.

## Invocation

Run from the root of a clean checkout of the reviewed commit, with Node 24, installed dependencies and compiled contracts. Set these first. Paths are absolute and these digests have no `0x`.

```bash
FIXED=(--inputs "$INPUTS" --inputs-sha256 "$INPUTS_SHA256")
PLAN=(--plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256")
LEARNING=(--step learning "${FIXED[@]}" --terms "$LEARNING_TERMS" --terms-sha256 "$LEARNING_TERMS_SHA256" "${PLAN[@]}")
```

1. Print the stock dry run, then run the printed command. It sends nothing. The reviewer approves the SHA-256 of `stock-plan.json`. Use this one plan for both steps.

   ```bash
   node harness/launch-contracts.ts --action stock-command "${FIXED[@]}" \
     --terms "$LEARNING_TERMS" --terms-sha256 "$LEARNING_TERMS_SHA256"
   ```

2. The operator prepares Learning. This saves one exact public transaction.

   ```bash
   node harness/launch-contracts.ts --action prepare "${LEARNING[@]}"
   ```

3. The reviewer reads the chain again and compares every printed value with the launch record.

   ```bash
   node harness/launch-contracts.ts --action review --operation "$OPERATION_DIGEST" "${LEARNING[@]}"
   ```

4. After the reviewer approves that review digest, the operator sends once, before the operation expires.

   ```bash
   node harness/launch-contracts.ts --action send --approve "$REVIEW_DIGEST" "${LEARNING[@]}"
   ```

5. Verify until the state is `verified`. `waiting` means that the selected head has yet to cover the receipt.

   ```bash
   node harness/launch-contracts.ts --action verify "${LEARNING[@]}"
   ```

6. Write and review Dance's terms, then repeat steps 2 to 5 with them.

   ```bash
   DANCE=(--step dance "${FIXED[@]}" --terms "$DANCE_TERMS" --terms-sha256 "$DANCE_TERMS_SHA256" "${PLAN[@]}")
   node harness/launch-contracts.ts --action prepare "${DANCE[@]}"
   node harness/launch-contracts.ts --action review --operation "$OPERATION_DIGEST" "${DANCE[@]}"
   node harness/launch-contracts.ts --action send --approve "$REVIEW_DIGEST" "${DANCE[@]}"
   node harness/launch-contracts.ts --action verify "${DANCE[@]}"
   ```

`prepare` and `review` print the next command. A printed `send` command is not an approval. `prepare` and `review` can be repeated until the step is claimed.

Verifying Dance writes `launch-contracts-result.json` in the stock format and prints its path and SHA-256. Keep that digest for the check before the activation approval.

## Signer

Only `send` opens the signer. It uses the operator's existing Infisical CLI login through `openInfisicalCli` in `harness/launch-deploy.ts`. It reads the one secret named in `signerKey` at the site in `infisicalUrl` and writes nothing to the provider. There is no option for a key, a key file or another source.

Before the signer is opened, the approved review must match its stored operation in every field. Its review time must be inside the approval window. Its observed base fee, gas estimate, data fee and checked block must be possible under the reviewed limits.

The secret is a `0x` private key of 64 lowercase hex digits. Its address must equal `sender` before the claim is made. The signer accepts only the reviewed unsigned hash, once. The key and the signed transaction stay in memory and are never printed or saved.

## When it stops

The whole state is read before the signer is opened, again just before the claim, and again after signing. Any difference stops the step:

1. The nonce and balance must be exactly the prepared ones. One extra wei stops the step, although it would not change the transaction.
2. The fee oracle must be exactly the one in the inputs. If the chain replaces it after Learning, Dance stops, and correcting the inputs does not help, because they are fixed for both steps.
3. The approval must not have expired, and the checked block must not be too old. This is the current block for `included` terms and the safe block otherwise. Both use the code `launch_contract_safe_stale`.

Before the claim, a stop uses nothing up. Prepare and review again. After the claim, the same stop is a final hold. Nothing keeps time in reserve for signing, so do not start `send` close to the expiry.

After the claim, the step can never be sent again. Do not delete a record or use another state directory.

| `state` from `send` | Meaning |
| --- | --- |
| `sent` | The RPC returned the expected hash and the receipt was saved. This is not proof. Run `verify` |
| `unknown` | The broadcast was tried, but its reply was unclear or its receipt was not saved. Final hold |
| `not-sent` | This command did not broadcast. A valid signature existed unless `reason` is `signing_failed`. Final hold |

Every result except `sent` has `held: true`, and the command exits with an error. With `receipt_not_saved`, the RPC did return the expected hash, so the transaction may well be on chain.

For `not-sent`, `reason` separates a failed or malformed read (`read_failed_after_signing`) from a real change (`state_changed_after_signing`). `detail` gives the exact fixed code.

A final hold stays, even if the original transaction is later found to have succeeded. `verify` then prints the proof with `held: true`, but saves no proof or result, and Dance stays blocked. A crash before the result of `send` was saved is also a hold.

`verify` only reads. If there is no receipt, `original` says whether the node knows the hash, whether the deployer's nonce is used at the checked block, and whether the target has code. The field is named `nonceUsedAtSafe` for both kinds of terms. `dispatch` and `attempted` show what this command recorded. If `attempted` is false, this command did not broadcast.

No recovery is built or approved. Report a hold to the reviewer with that output. Any later decision must treat the first signature as still usable.

| Other result | Meaning |
| --- | --- |
| `reverted` | The step is over. Report it |
| `launch_contract_review_changed` | The review does not match its operation. Report it and do not make a new one until it is explained |
| `launch_contract_simulated_block` | Dance would store another block number than the one it runs in. Report it, because its check after the send would fail |
| `launch_contract_target_occupied` | Someone may have deployed the same code first, because anyone can call the factory. Report it |
| `launch_contract_unreviewed_funds` | The deployer has more than Learning's execution fee and Dance's terms explain |
| `launch_contract_rpc_unavailable` | The RPC failed or returned an error, including a failed gas estimate |
| `launch_contract_rpc_reply` | The RPC answered, but the reply was malformed. Every action uses this code |
| `launch_contract_record_unreadable` | A saved record cannot be read. Report it and do not repair it |
| `launch_contract_hash_not_recorded` | The claim exists, but no signed hash was saved. Final hold |

## Not covered

The command does not send the capture policy or replace the contract pair read from the installed release. `verify` requires `isAdmitted` to be false, so it stops after the activation approval. The later check that it is true belongs to that approval's own procedure.

The claim belongs to the state directory. The code cannot detect a second directory with a changed inputs file, so the reviewer must refuse one.

Dance stores `block.number` (`contracts/dance/DanceVerdictAuthorityV2.sol:137`). The simulation must give the number of the block it runs at, and the deployed value must equal the receipt's block. One earlier testnet deployment matched this rule. It does not prove how every RPC or a later chain version numbers its blocks.

## How a send can fail

This list was written before the tests and code. Every refusal happens before the claim unless it says otherwise. The `included` option came later. For terms that use it, items 8, 10, 14, 37 and 39 use the current block in place of the safe block, and item 15 does not apply.

### Reviewed files

1. A file differs from its approved digest, cannot be read or has the wrong fields.
2. The inputs name another chain, a public fixture sender or another template. The RPC address could carry a token. The Infisical site is not a plain HTTPS origin.
3. The plan is an executed result, nests its contracts under `.contracts`, or says the capture policy is missing.
4. The plan names another community, directory, posts contract or policy than the inputs.
5. The calldata does not go to the standard factory, carries value, or does not produce the planned address.
6. The plan contains the community key.
7. The terms belong to the other step.

### Chain state before a step

8. The chain ID or genesis is wrong, or the safe block is stale or replaced, at the start or end of the reads.
9. The factory, directory, posts, capture policy or fee oracle has changed.
10. The sender has code, or its latest, pending and safe nonces differ.
11. The base fee, gas estimate or data fee quote is above the reviewed ceiling.
12. The balance is above the cap, or covers Learning but not Dance as well.
13. The target address already has code.
14. The init code gives another runtime, Dance's fixed values are wrong, or its simulated block is not the safe block.
15. State is read from the latest block instead of the safe block.
16. A malformed RPC reply is reported as a change, or differently by each action.

### Between the steps

17. Fresh gas, fees or RPC address for Dance break Learning's proof. A later base fee changes the price that Learning paid.
18. A changed fixed value is accepted after Learning.
19. Money arrives after Learning without being reviewed. Only Learning's execution fee is subtracted, so a transfer up to its data and operator fee is not seen. The balance cap still applies.

### Review and approval

20. A send is tried without a review, or with the operation digest in place of the review digest.
21. A review names an operation that does not exist, belongs to another step, has expired or no longer matches the chain.
22. A saved review or operation was changed afterwards, also when the review has a matching new digest.
23. A review shows impossible observed values, or a time outside its approval window.
24. A read-only action sends a transaction or opens the signer.
25. The nonce or balance changes between the review and the send.
26. A step is reviewed again after it was claimed.

### Signer

27. The key cannot be read, is malformed, is a public fixture key or belongs to another address.
28. The wrong secret location is read.
29. State changes or the approval expires while the key is read.
30. The signer signs another transaction or signs twice.
31. A key, a provider's error text or a signed transaction is printed or saved.

### After the claim

32. Two sends start together. Only one may claim and only one may broadcast.
33. The signer fails or changes a field. The step is held and nothing is sent.
34. A read fails or state changes after signing, even by one extra wei. The step is held, and the two reasons differ.
35. The broadcast reply is lost. The hash is kept, a second send is refused, and the hold stays after the original is found.
36. The dispatch receipt cannot be saved, or the failed save leaves a file. The step is held, the command exits with an error, and `verify` stays held.

### Read-back

37. The receipt is missing, not yet safe, reverted, or belongs to another transaction.
38. Learning has another runtime or community. Dance must stay blocked.
39. Dance is prepared before Learning is proven at a safe block, or with a nonce that does not follow Learning's.
40. Dance points to another Learning contract, or its deployment block differs from the receipt.
41. Either contract is already admitted.
42. A saved proof differs from a later read. For Dance this includes the same transaction in another block.

## Tests

```bash
npm run typecheck
node --test test/launch-contracts.test.ts test/launch-contracts-holds.test.ts
forge build
node --test test/launch-contracts-local.test.ts
```

The first two files use a simulated chain. The third runs the real contracts, stock dry run and factory code on a private local `anvil`, with stand-in code for the fee oracle. Every key is made in memory for the test. No test uses a real secret store or a public chain.
