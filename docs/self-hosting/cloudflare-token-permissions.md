# Cloudflare API token permissions

An installation uses three Cloudflare API tokens, and an update of its Workers uses a fourth, short one. The guide has [the permissions of the three](../BARE-SERVER-GUIDE.md#cloudflare-tokens), and the upgrade page has [those of the fourth](upgrade.md#bring-the-workers-at-cloudflare-up-to-date). This page is for a reviewer. It shows what each permission is needed for and what the programs check about a token.

| Token | Where it is kept | Used for |
| --- | --- | --- |
| Registration | `CLOUDFLARE_API_TOKEN` in the folder `/runner` | Create the registration service, read it, open and close it |
| Creation | `CLOUDFLARE_CREATE_TOKEN` in `/services/<publishing prefix>/bootstrap`. The install config has its ID as `bootstrapTokenId` | Create the publishing and recognition Workers once |
| Automation | `CLOUDFLARE_API_TOKEN` in `/services/<publishing prefix>/automation`. The install config has its ID as `cloudTokenId` | Every later action of `managed-machine.ts`, and the [captured evidence](journal-values.md) |
| Worker update | Nowhere. `workers-update.ts` asks for it in the terminal | Bring the two Workers to the code of a later release |

All are account-owned tokens, limited to the one reviewed account. Edit includes Read. None needs a permission for DNS, zones, Workers Routes, Account Settings, API Tokens, Workers KV Storage, Workers Tail, Billing or Memberships.

## What the programs check

Before it uses a token, every program except the evidence capture asks `GET /accounts/{account}/tokens/verify`. The answer has the ID, the status and the dates of a token, but not its permissions. So a passing check does not show that a token is limited. Only `workers-update.ts` tests its permissions, before it changes anything.

The creation and automation tokens must have different IDs and an end date. The automation token must stay valid for more than 30 seconds after the 15 minutes of an action. The creation token must stay valid for more than ten and a half minutes after the 15 minutes of the deployment. The registration token can be without an end date.

`workers-update.ts` refuses the IDs of the creation and automation tokens, a token without an end date, one that lasts more than 8 days, and one that ends within 15 minutes.

## Registration token

| Permission | Needed for | Source in `harness/` |
| --- | --- | --- |
| Workers Scripts: Edit | Create the Worker with its `workers.dev` address, then add and remove the registrar key and its end time. Also read the list of Workers, the account's `workers.dev` name, and the deployments, settings, versions and address of the Worker | `enrollment-bootstrap-alchemy.ts`, `enrollment-bootstrap-readback.ts`, `enrollment-origin-alchemy.ts`, `enrollment-origin-provider.ts` |
| D1: Edit | Create the database with its schema, find it by name, read it and query it with `SELECT` | The same files |

Before the creation, one request asks whether the public address already answers. It carries no token.

[The command for a signing site](operator-signing-helper-cli.md) also takes its token from `/runner` of its own project. It needs only Workers Scripts: Edit.

## Creation token

| Permission | Needed for |
| --- | --- |
| Workers Scripts: Edit | Two Workers, each with a schedule and a `workers.dev` address |
| D1: Edit | Two databases with their migrations |
| Queues: Edit | Two queues, each with one Worker as consumer |
| Workers R2 Storage: Edit | One private bucket |

`managed-install-stack.ts` fixes the list of these nine resources and refuses any other. After the creation, `managed-install-cloud.ts` reads them once with the same token.

## Automation token

Every action reads the new installation in `managed-install-cloud.ts` and compares it with the package.

| Permission | Needed for |
| --- | --- |
| Workers Scripts: Read | Deployments, version with modules, schedules and address of both Workers. For the evidence also the list of all Workers and the binding names of each |
| D1: Edit | Queries of both databases. `init`, `recognition-resolve` and `recognition-adopt` also write rows. For the evidence also the list of all databases |
| Queues: Read | Both queues with their producers and consumers. For the evidence also the list of all queues |
| Workers R2 Storage: Read | The bucket and its public domains. For the evidence also the list of all buckets |

No action with this token deploys a Worker or changes a queue, and none reads or writes an object in the bucket.

## Worker update token

| Permission | Needed for |
| --- | --- |
| Workers Scripts: Edit | Upload a version of each Worker and deploy it. Read deployments, versions, schedules, address, secret names and domains |
| D1: Read | The database record, and one fixed `SELECT` for the list of migrations |
| Queues: Read | The queues and their consumers |
| Workers R2 Storage: Read | The bucket and its public domains |

`guard` in `managed-worker-update.mjs` lets no other request leave the program. To test the right to write, the command sends a deployment for a Worker and a version that do not exist. Cloudflare should answer 403 without the right, and 404 or 400 with it. If the query needs more than D1: Read, the command asks for D1: Edit by name.

## The provider package

Creating a service and opening or closing registration go through the pinned `@alchemy.run/cloudflare` package. `apps/managed-moderation/alchemy.run.ts` gives it no custom domain, zone or route. A change of the pinned version needs a new review of these tables.

## DNS

No token needs a DNS or zone permission. The Wizard proves control of a hostname by reading a TXT record through ordinary DNS (`apps/community-wizard/server/web2-dns-setup.ts`). The operator makes that record at their own DNS provider. The programs on the server send nothing to the Cloudflare API.

If a permission turns out to be missing, stop and tell the reviewer. Do not add a broad permission to get past an error.
