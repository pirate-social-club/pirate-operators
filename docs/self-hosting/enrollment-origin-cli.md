# Open, follow and close registration

`harness/enrollment-origin-cli.ts` opens the [registration service](enrollment-bootstrap.md) for one new community on testnet 6343, follows that registration and closes the service again. [Setup with one start](launch-setup.md) runs it for you, and the guide has [the commands by hand](../BARE-SERVER-GUIDE.md#approval-2-install-on-this-server). This page says what the command checks, what its answers mean and what to do after an interruption.

One service can serve many communities. While it is open, every eligible caller can register within the service policy and its remaining limits. The reviewed digest only names the registration that this journal follows. It reserves no place and is no list of allowed sites. Closing also affects everyone, so agree on the time with every operator who uses the service.

The command never prepares, redeems or funds a registration, and it never signs or sends a transaction. The Wizard and the service do that.

## Before you start

Run one command at a time, on Linux, from the same [operator tools](operator-tools.md) folder or checkout that planned the package. Keep the folder `deployment` of the bootstrap, with its Alchemy state, and the dependencies as [the bootstrap page](enrollment-bootstrap.md#before-you-start) says, until `observe` reports `closed`. Every action checks them again, also `disarm`. The package must hold the Worker of this release, unchanged.

The login and the two secrets in `/runner` are the same as for the bootstrap. Only opening also reads the registrar key, from the folder `/services/hosted-enrollment`, under the name in `registrarReference`. The key must belong to the registrar in the policy.

Make a private folder for each registration and keep it, because it is the journal. Keep the request, the journal and all output outside Git.

The reference lists [the fields of the request](../BARE-SERVER-REFERENCE.md#registration-request). `target` can also have `infisicalUrl` and `infisicalEnvironment`. `complete.json` includes them if the bootstrap request did, and they are part of the review digest. In `preparation`, keep the deployment block as the text that the Wizard wrote.

## Actions

| Action | What it does | Normal answer |
| --- | --- | --- |
| `ready` | Before approval 1. Checks the package, the login and the service. Its request has only `deployment` and `target` | `disarmed` |
| `plan` | Compares the signed host policy, the prepared registration, the service and the chain, and writes `preview.json`. Prints `review` | `disarmed` |
| `arm-service` | Gives the service the registrar key and an end time 15 minutes later | `armed` |
| `observe` | Looks once at the registration | `prepared` before it is sent, `safe` or `closed` at the end |
| `disarm` | Removes the key and the end time | `contained` or `closed` |
| `observe-inclusion` | Confirms the registration in a block that is not safe yet | `included` |

`plan` takes only the request. `arm-service`, `observe`, `disarm` and `observe-inclusion` also take the reviewed digest.

```sh
node harness/enrollment-origin-cli.ts plan "$REQUEST"
node harness/enrollment-origin-cli.ts arm-service "$REQUEST" "$REVIEW"
```

`plan-and-arm` is for the setup program. It prints the plan, waits up to one minute for the digest on its input and then opens the service.

`plan` and `arm-service` need a fresh newest block, so run [`launch-safe-block.ts setup`](launch-commands.md#safe-block-age) first. The reviewer compares `preview.json` with the intended account, Worker version, database, host, address, community, directory, controller, publisher, configuration, notice, policy and revision.

Open the service only after approval 1, right before approval 2, and never leave it open over a pause. The Wizard offers approval 2 by itself once the service answers that registration is open. The service refuses to use the key after the 15 minutes. To go on later, close it and make a new plan in a new journal.

Close the service as soon as the registration is in a block, and at any time when it must stop. Closing works even if the chain or the database cannot be read.

## What the answers mean

| Answer | Meaning |
| --- | --- |
| `observe-only` | The transaction of this registration is already signed. Do not open the service. Go on with `observe` |
| `dispatched` | It was sent. The service has not yet seen it in a safe block |
| `confirming` | It is in a block that is not safe yet, or the safe block could not be read |
| `safe` | The registration is safe, but no removal of the key is recorded. `registration.json` has the transaction, nonce, block and safe block |
| `contained` | The key is removed. The registration is not yet confirmed as safe. This is normal right after closing |
| `closed` | The key is removed and the registration is safe |
| `enrollment_change_interrupted` | An earlier `arm-service` or `disarm` was cut off. Run `disarm` with that request and digest first |
| `disarm_outcome_unknown` | The reply was lost and the service may still be open. Run the same `disarm` again |

An answer that is still waiting never means that another transaction is needed.

## Continue after inclusion

For the first installation of a community you need not wait for `safe`. Close the service, then run this with the same journal. It also works while the service is still open, but not while a removal has begun and is not verified.

```sh
node harness/enrollment-origin-cli.ts observe-inclusion "$REQUEST" "$REVIEW"
```

Only `included` permits the [early registration export](launch-commands.md#original-registration). Use the file named in `inclusionFile`, normally `inclusion.json`. The command compares the serving Worker version, the only reviewed nonce, the receipt in the service's database, and the transaction and its events on the chain. An inclusion does not permit funding, a second registration or a new nonce.

## The settling read

The gas of a registration stays reserved until the service has seen the registration in a safe block. That happens only when the Wizard asks for the status with the owner's signature. Until then `observe` reports `dispatched` or `confirming`, and the next registration with this registrar has to wait.

The Wizard server asks every 30 seconds, during setup, after a restart and in the permanent service. If the service does not answer, it waits longer between reads, up to 10 minutes. The read cannot redeem, fund or send. For a funded installation the open page does it instead. Keep one of them running and repeat `observe` until it reports `closed`.

The exception is a Wizard from before `a2307612`, such as `586a9e81`. It does not repeat this read after setup has moved on. Finish its setup, or upgrade the site, before you upgrade the registration service. In every other case [the registration service comes first](../../deploy/linux/README-web2-upgrade.md#upgrading-the-wizard-and-the-enrollment-service).

## If the block is replaced

If the block with the registration is replaced before it is safe, the same transaction can be included again in another block. Do not open the service again. The Wizard's next status read saves the new block. Until then `observe-inclusion` reports `registration_receipt_changed`. Repeat it afterwards. It keeps the earlier file and writes `inclusion-2.json` for the new block. It refuses if the earlier block is still part of the chain, or if anything except the block has changed. Repeat the export with the new file.

If the new chain does not contain the transaction, the status goes back to `dispatched` without a receipt and the gas stays reserved. The policy allows one broadcast, so the service does not send it again. Keep the journal and ask the reviewer. Do not open the service again and do not use a new nonce.

## Interrupted work

An error has exit code 2 and can follow a real change. Repeat only the same action with the same values. Never delete a file of the journal.

`arm-service` writes `arm-intent.json` right before its one change. After that a repeated `arm-service` only looks, and never opens the service twice. If the result is `arm_outcome_unknown_do_not_retry`, run `disarm`. If that gives the same answer, the opening never took effect and the service holds no key. `disarm` also repairs a change that broke off inside Alchemy: it first puts a worthless value in place of the key and then removes that, because Alchemy deletes only a secret that it recorded.

If `disarm` answers `disarm_outcome_unknown_do_not_retry`, somebody else has changed the service. Keep the journal, make sure that nobody changes the service, and ask the reviewer.

A closed service refuses a registration before it reserves a nonce or gas, so that does not block opening. A failure between the reservation and the signature leaves a `planned` registration. It can be planned and opened again with its original nonce, and the Wizard then finishes it. Another unfinished registration of the same registrar blocks opening with `other_registration_pending`. Removing the key does not cancel a transaction that is already signed or sent.
