# Following one hosted registration

Use this command for a new permissionless HTTPS community on testnet 6343.
The stock Worker can serve multiple communities. Arming gives every eligible
caller access to the registrar under the service policy and remaining limits.
The reviewed digest identifies the registration to follow. It reserves no
slot and creates no origin allowlist. Disarming affects the entire service.
Coordinate that window with every operator using the stack.

## Before starting

Use one Linux operator process at a time. Start in the same unpacked
[operator tools](operator-tools.md) directory or source checkout that
planned the package. Keep the disarmed output of `writeHostedCommunityPackage`
and its encrypted Alchemy state at stage `managed`. A package marked
`owned-committed-lock` requires the original Wizard dependencies in that
directory. A package marked `historical-retained` requires the
preserved installation verified by `verifyManagedDependencies`. Keep either
one unchanged until `observe` reports `closed`. Every action makes the same
check, including `disarm` and the `observe-inclusion` and `observe` that can
follow it. The package must contain the stock Worker
from this release, a single broadcast attempt per operation, the current
registrar revision and no funder binding. A previous custom staging wrapper,
a missing stack or an exhausted registrar needs separate provisioning.
Never copy an earlier community's approval or change the D1 history.

Use the Infisical CLI login for the site, project and environment in the
reviewed request. The command reads `PIRATE_WIZARD_STATE_PASSWORD` and
`CLOUDFLARE_API_TOKEN` from `/runner`. The token must be active and owned
by the reviewed account. `harness/cloudflare-runner-token.ts` checks it
with the provider. A local `cf` login or a shell token cannot supply this
access. See the [token permissions](cloudflare-token-permissions.md).
Only a new arm reads the registrar reference from
`/services/hosted-enrollment`. The command checks the signer against the
policy. Keep all credentials, account data and receipts outside Git. Disable
core dumps and terminal recording. Use a private canonical directory for
each operation and preserve it across interruptions.

Prepare a private, operator-owned JSON request with these four fields.

| Field | Source |
| --- | --- |
| `deployment` | Absolute path of the installed stock package directory containing `alchemy.run.ts` and `.alchemy/state`. |
| `journal` | Absolute path of a separate empty directory with mode 0700. Reuse this path on every subsequent invocation. |
| `target` | Object with `accountId`, `workerId`, `databaseId`, `projectId` for Infisical, `registrarReference` for the existing key name and `packageDigest` for the reviewed package. Use the 0x-prefixed SHA-256 of the exact canonical `managed-web2-package.json` bytes. Optional `infisicalUrl` (a plain HTTPS origin) and `infisicalEnvironment` (a lowercase slug) default to `https://app.infisical.com` and `staging`. A value given here is part of the review digest. The bootstrap receipt includes them when its request did. |
| `selection` | Object with `hostInstallationId`, `trust`, `hostPolicy` and `preparation` as described below. |

Use the host provisioning installation ID and its independently trusted
issuer record (`keyId` and `spki`). Supply the signed
`pirate.web2-runtime-binding-policy/1` envelope as `hostPolicy`.
For `preparation`, project only `profile`, `config` and `uri` from the
Wizard's retained `plan`, plus `noticeSha256` from the approved service
policy. Use the Wizard's original string encoding of the deployment block.
Do not export a whole Wizard journal, invitation, cookie or controller
signature. Keep the request at mode 0600. Confirm that the trust anchor,
service policy, package and target came from the approved installation.

## Operator sequence

Work from the product root. Stop the Wizard before an installation step
that can redeem automatically. Let the Wizard retain its own preparation.
The CLI never calls prepare, redeem or a top-up endpoint.

1. Run `node harness/enrollment-origin-cli.ts plan "$REQUEST"`. Review
   `preview.json` against the intended account, Worker version, D1, signed
   host, HTTPS origin, community, Directory deployment and installation,
   controller, publisher, configuration CID, notice, policy and revision.
   This checks the stock bundle, primary ledger, original nonce, gas budget,
   registrar permission and exact simulation at the newest block.
   Both `plan` and a new `arm-service` need a fresh newest block. Run
   [`launch-safe-block.ts setup`](launch-commands.md#safe-block-age) first.
   `enrollment_change_interrupted` means that an earlier `arm-service` or
   `disarm` was cut off. Run `disarm` with that request and review first.
   An existing signed transaction instead yields `observe-only`. Skip
   activation and proceed directly to observation.
2. Set `REVIEW` to the reviewed `review` digest from the command output.
   Run `node harness/enrollment-origin-cli.ts arm-service "$REQUEST" "$REVIEW"`.
   Arm only after Approval 1, right before Approval 2, and never leave the
   service armed over a pause. The Wizard offers Approval 2 by itself once
   the service answers that registration is open. Wait for `armed` before letting the Wizard redeem. Alchemy must plan
   only the registrar key and its end time, and leave D1 unchanged. The
   service refuses to use the key 15 minutes after arming. Disarm before
   pausing. For an ordinary web address, make a new plan in a new journal
   only after the original has been accounted for. For a Handshake main
   address (`hostnameMode` is `hns-primary`), keep the original journal.
   A request can remain in progress even when `observe` says `prepared`.
   Follow [If registration is unresolved](launch-setup.md#if-registration-is-unresolved).
   The Wizard and Worker verify the controller authorization and publisher's live
   HTTPS installation proof. They own signing and transaction submission.
3. Run `node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"`.
   The command is a single observation. Use the Wizard's authenticated
   status path for settlement and repeat observation on the same journal.
   A normal success reports `safe` and writes `registration.json` with
   the original transaction hash, nonce, inclusion and safe block evidence.
   A pending response never means that another transaction is needed.
   For a first installation, do not wait here for `safe`. Continue with
   step 4 when the registration is included.
4. Run `node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"`
   as soon as the original registration is included or whenever containment is required.
   The Wizard shows inclusion by moving from “Registering your community”
   to “Waiting for publishing”, or to “Turn on publishing” when publishing is
   already delivered. A funded installation shows “Waiting for the
   network to confirm.” instead.
   This removes the registrar key and its end time even if RPC or D1 reads are down.
   `closed` requires fresh safe evidence as well as verified removal.
   `contained` confirms removal only. It is the normal result while the
   safe block catches up. Repeat observation later or when reads recover.
   `disarm_outcome_unknown` means that the reply was lost and the service may
   still be open. Repeat the same command. It removes the key again only while
   the version that you armed still serves. It also goes on after a change
   that was cut off inside Alchemy. It then uploads a worthless value in place
   of the key first, because Alchemy deletes only a secret that it recorded.

For a first installation you can continue while the safe block catches up.
This read also works while the service is still open, so that closing can run
beside the next steps. Close it at once in any case. If a removal has started,
it must be verified before this read. If the Wizard has authenticated the original transaction,
run the following read against the same journal.

```sh
node harness/enrollment-origin-cli.ts observe-inclusion "$REQUEST" "$REVIEW"
```

Only `included` permits the [early registration export](launch-commands.md#original-registration). Use the file named in `inclusionFile`. It is `inclusion.json` unless the network moved the registration to another block.
The command checks the live version, open or closed, the sole reviewed nonce,
the primary ledger receipt and the canonical transaction and events.
It cannot arm, sign or send. A failed read leaves setup pending. Reconcile
the original registration through the authenticated Wizard status path.

Keep the gas reservation and exclusive registrar custody until settlement.
After the block becomes safe, use authenticated status again, then repeat
`observe` until it reports `closed`. Until that status read, `observe` reports
`dispatched`. The Wizard does this read. The page of a funded installation
repeats it while it waits. For an installation without funding, the Wizard
server repeats it every 30 seconds, also after the page has moved to “Turn on
publishing”, after a restart and in the permanent service. If the service does not answer, the server
waits longer between reads, up to 10 minutes. The read cannot redeem, fund or
send. The permanent site can start before that: it runs the same server and
finishes the read. Keep one of the two running until `observe` reports
`closed`. A funded installation still needs its open page. Upgrade the
enrollment service [before the Wizard](../../deploy/linux/README-web2-upgrade.md#upgrading-the-wizard-and-the-enrollment-service).
The exception is a Wizard from before `a2307612`, such as `586a9e81`: finish or
upgrade it first, because it saves the pending flag in its journal and does not
repeat the read. Keep both records. An inclusion witness
does not authorize funding, a second registration or a new nonce.

If the block that held the registration is replaced before it is safe, the
same transaction can be included again in another block. Do not arm again.
The next authenticated status read saves the new block. Until then
`observe-inclusion` reports `registration_receipt_changed`. Repeat it after
that read. It keeps the earlier witness and writes `inclusion-2.json` for the
new block. It refuses when the earlier block is still part of the chain or
when anything except the block changed. Repeat the export with the new file.

If the replacement chain does not contain the transaction, status returns to
`dispatched` with no receipt. The gas stays reserved. With
`maxBroadcastAttempts` set to 1 the service does not send the transaction
again. Keep the journal and ask the reviewer. Do not arm again and do not use
a new nonce. A receipt that was settled at a safe block never changes.

## Interrupted work

Keep the service exclusively owned through removal and review of the
original request. For an unresolved Handshake registration, close first
and [preserve the original attempt](launch-setup.md#if-registration-is-unresolved).
Keep the closed Worker unchanged, including for other sites. For other
interruptions, repeat the same action with the same arguments. If an apply intent exists the
command checks live and encrypted versions without applying a second time.
If they disagree, the result is unknown. Stop the Wizard, preserve the
journal, retain service supervision and reconcile the exact Alchemy update
before any further change. Do not delete an intent or start a second arm.
An error exits 2 and can follow a real provider effect.

A disarmed redeem fails before it reserves a nonce or budget, so it does not
block arming. A registrar deployed before this check could leave a `planned`
row, and so can a failure between reservation and signing. An exact `planned`
row can be reviewed for activation with the original nonce, but only for
an ordinary web address. For a Handshake main address, do not plan or arm
again for a `planned` row. Keep the original journal and wait for the
[reviewer's reconciliation](launch-setup.md#if-registration-is-unresolved). A
different pending registrar operation blocks activation. A signed original
can still be dispatched without the key. Removing the binding cannot cancel
a signed or dispatched transaction. For a retained original, keep the same
controller authorization and operation identity. A stuck planned or signed
row needs the original authenticated redeem flow. A status read alone cannot
send it. The CLI does not retry a broadcast, renew approvals, clear a hold,
repair inconsistent provider state or provision the stack.

## Live evidence

On 21 December 2026 (UTC) one staging installation, `pirate-v1-46f3b0c1c2f7`,
followed one first registration on testnet 6343 with this command. `plan`
returned `disarmed`, `arm-service` returned `armed`, `observe` returned `safe`
and `disarm` returned `closed`. The registration is transaction
`0x18beba78bcf73e047c0b6930015d41854da91706368ec7e24baaeb11f87554d5` in block
38179141. The run used release `586a9e81`, live account access, the retained
dependency installation and native Alchemy changes.

That run waited for `safe` before it disarmed. The following paths have no
live record in it and remain unqualified.

- `observe-inclusion`, which that release did not have
- disarm at inclusion, and the `contained` result that normally follows
- a replaced registration block and an `inclusion-2.json` witness
- every refusal, an interrupted arm or disarm, and reconciliation after a
  lost reply
- disarm while RPC or D1 reads are down
- a workstation without the retained managed installation
- an environment other than `staging`, or a chain other than 6343

The focused test uses a disposable Directory, packaged stock Worker and
persistent D1. It substitutes local Worker restarts for provider changes and
uses encrypted fixture records. It does not qualify any path in this list.
