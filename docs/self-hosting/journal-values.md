# Journal values and evidence digests

A fresh managed installation needs two journal values for each service and two evidence digests. The services check only their form, and compare the journal values with the ones saved at `init`. `harness/launch-journal-values.ts` makes the journal values and takes the digests from the files that prove them. `harness/launch-evidence-capture.ts` fetches those files. You never choose a value or type a reply.

[The publishing handoff](launch-break.md) runs the custody steps itself, and its action `init-seal` proves that both databases are empty. The steps below for the databases are for a setup by hand.

| Value | Where it goes | What proves it |
| --- | --- | --- |
| `epoch` | `journal` of the publishing and of the recognition settings, a different one in each | `installation.json`, through the config and the signed package it commits to |
| `restoreAnchorSha256` | Beside each `epoch` | Saved replies of the two deployed D1 databases, showing that they are empty |
| `associationEvidenceSha256` | `binding` of the recognition settings | The saved ACRCloud replies |
| `evidenceDigest` | `catalog-custody.json` | The saved ACRCloud replies and the saved Cloudflare inventory |

`accessKeySha256`, also in the binding, is not evidence. The service requires it to be `hashJson({accessKey})` of the ACRCloud access key.

## Order of the steps

| When | Step |
| --- | --- |
| Before the settings are signed | Run `init-epoch`. Capture the catalog and run `association` |
| Before `intent` | Capture the inventory, run `custody` and write its digest into `catalog-custody.json` |
| After `deploy`, before `init` | Capture the databases and run `journal`. Do not run `init` unless it succeeds |

The first step cannot prove an empty database, because the settings are signed before the databases exist. The signed anchor is only a promise until `journal` has checked it. `init` does not check it, so the reviewer must see `journal` succeed first.

## Rules for every file

The [rules for launch commands](launch-commands.md#rules-for-every-command) apply. Each file named in a command, `installation.json` and `deployment-verified.json` must be a regular private file, mode `0600`, owned by the operator, with a canonical path and no link. The commands refuse a missing, empty, linked or changing file. An output must be a new `.json` file in a private directory with mode `0700`. It is created with mode `0600` and never replaces a file. Only the capture command opens a connection.

Each result names the SHA-256 of the evidence files. The reviewer runs the same command on their own copies and compares the whole line. Keep all files for the life of the installation.

## Capture the replies

The capture command sends each read itself, follows every page of a list and records the UTC time of each read in milliseconds. It runs the same checks as the proving command, so a refused capture leaves no file.

| Command | Reads | Token in the environment |
| --- | --- | --- |
| `catalog` | The ACRCloud project, bucket and index | `ACRCLOUD_CATALOG_TOKEN` |
| `inventory` | Every Worker and queue of the Cloudflare account | `CLOUDFLARE_API_TOKEN` |
| `databases` | Both deployed D1 databases, from the primary | `CLOUDFLARE_API_TOKEN` |

Set the token only for this command, from the secret store and never as an argument. The command does not print or save it. It saves only the fields that the checks need, and of a Worker binding only the name and type. It checks the ACRCloud access key in memory and saves only its digest as `accessKeySha256`. Keep the file private.

A fourth command, `names --account <ID>`, lists the names of all Workers, queues, databases and buckets of the account. It prints them, with the time each Worker was deployed, and writes no file. The handoff uses it to see that the names of the new installation are free and that the account has not changed since the inventory.

A readback has this form. Do not edit it.

```json
{
  "schema": "pirate.provider-readback/1",
  "reads": [
    { "url": "<exact URL>", "capturedAtMs": 1, "response": {} },
    { "url": "<exact URL>", "sql": "<exact query>", "capturedAtMs": 1, "response": {} }
  ]
}
```

The proving command refuses a missing, repeated or unneeded reply, and a time in the future. It refuses any reply about a deployment that is older than `verifiedAt` in `deployment-verified.json`. In a list, every page must have `result_info`. Its `count` must equal the rows on the page and `total_count` must equal the rows of all pages together.

## Make the journal values

Run this once, before the settings are signed. It makes a different random epoch for each service and calculates both anchors.

```bash
node harness/launch-journal-values.ts init-epoch --output "$JOURNAL_VALUES"
```

Copy the `publishing` object of the file into `journal` of the publishing settings, and the `recognition` object into `journal` of the recognition settings. An anchor is `hashJson` of `{schema, service, epoch, startsFrom}`, with the schema `pirate.managed-restore-anchor/1` and `startsFrom` set to `empty-database`.

There is no definition for a restored database, because this release has no restore for the managed services. Never change the values of an existing installation, including one whose values were made in another way.

## Prove the journal values

```bash
node harness/launch-evidence-capture.ts databases --config "$CONFIG" \
  --publishing "$PUBLISHING_READBACK" --recognition "$RECOGNITION_READBACK"
node harness/launch-journal-values.ts journal --config "$CONFIG" \
  --publishing "$PUBLISHING_READBACK" --recognition "$RECOGNITION_READBACK"
```

Both commands follow `installation.json` to the config, the package and its signed settings, which hold each epoch. They require the databases of `deployment-verified.json`, replies from the primary, exactly the migrations of the package and zero rows in every table. Only then does `journal` calculate the anchors, which must equal the signed ones. If a table has a row, both refuse with `journal_values_nonempty_database`. Stop and find out who wrote it.

The databases are always remote, so the commands accept no local SQLite file. A local file would prove nothing about them.

## Association evidence

`BINDING` is the catalog binding without `associationEvidenceSha256`.

```bash
node harness/launch-evidence-capture.ts catalog --binding "$BINDING" --output "$ACRCLOUD_READBACK"
node harness/launch-journal-values.ts association --binding "$BINDING" --readback "$ACRCLOUD_READBACK"
```

The replies must show the project, its private empty bucket and one ready index that holds only this bucket. The project must supply `access_key` at capture time. The saved digest must match the binding. Capture a fresh reply if the file contains the key itself. The digest is the SHA-256 of the readback file. It is signed before the deployment, so no deploy time applies to it. ACRCloud does not report `namespace` or `identifyHost`, so compare those with the terms and the console.

## Custody evidence

Write `catalog-custody.json` with all its [fields](managed-install.md#inputs-and-custody) except `evidenceDigest`. Before capturing the inventory, set `accountId`, `installationId`, `profileHash`, `stateDir`, `custody.bindingDigest` and the single `custody.writers` entry in `CONFIG`. The inventory digest comes later. Save `OTHER_CATALOGS` as `{"otherCatalogs": []}`, or with the entries described below. Then capture the inventory, run `custody` and add the `evidenceDigest` it prints. Run `custody` again on the finished file. It then also checks the saved digest.

```bash
node harness/launch-evidence-capture.ts inventory --config "$CONFIG" --custody "$STATE_DIR/catalog-custody.json" \
  --others "$OTHER_CATALOGS" --output "$CLOUDFLARE_INVENTORY"
node harness/launch-journal-values.ts custody --config "$CONFIG" --custody "$STATE_DIR/catalog-custody.json" \
  --readback "$ACRCLOUD_READBACK" --inventory "$CLOUDFLARE_INVENTORY"
```

`profileHash` in `catalog-custody.json` must equal the one in the config. The command repeats the association check and requires the same readback file. Every shared field of the inventory must equal `catalog-custody.json`, and every writer list must be empty. It checks the installation account, installation ID, binding digest and sole writer against the config. It counts Workers with `deployed_on` explicitly set to null separately because they have no settings endpoint. It looks for the binding `ACRCLOUD_CATALOG_TOKEN` in every other Worker. Any holder other than the designated writer is refused.

The result has a `phase`, which depends on the writer Worker and its queue `<writer>-jobs`.

| In the complete lists | Result |
| --- | --- |
| Both absent | `before_deploy`. Refused with `journal_values_writer_missing_after_deploy` if `deployment-verified.json` exists |
| Both present | `deployed`. Any other producer or consumer of the queue is refused |
| Only the Worker | Refused with `journal_values_writer_worker_present_without_queue` |
| Only the queue | Refused with `journal_values_writer_queue_present_without_worker` |

One without the other is a half-finished deployment or a leftover of an earlier site. Find out which before you continue. Before `intent` of a fresh installation, the phase must be `before_deploy`. The reviewer must repeat `custody` before `deploy`, because afterwards this inventory is older than the deployment and is refused.

A Worker of another installation in the same account also holds such a token. List it in `otherCatalogs` as `{"worker", "projectId", "bucketId"}` with its own project and bucket. Cloudflare cannot show which catalog a token opens, so the reviewer must confirm each entry. The result repeats the list.

`evidenceDigest` is `hashJson` of `{schema, associationEvidenceSha256, inventorySha256}`, with the schema `pirate.catalog-custody-evidence/1` and the SHA-256 of both files.

## What the command cannot prove

It cannot tell a genuine reply from an edited one. The reviewer should capture the same reads independently. Their files have other times, and so other digests. It cannot see a person or a system outside this account that has catalog access, or a catalog token bound under another name. `externalWriters` and `otherCatalogs` stay statements that a person has to check.
