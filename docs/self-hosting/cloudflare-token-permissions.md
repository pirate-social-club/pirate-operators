# Cloudflare API token permissions

A managed installation uses three Cloudflare API tokens, and a later update of its
Workers uses a fourth, short one. This page gives the
smallest set of permissions that the source needs for each one, and the calls
that need them.

The mapping comes from reading the source and the pinned provider packages.
On 28 December 2026 an enrollment runner with exactly the three permissions below
created a registrar with a private service. Opening and closing it, and the other
tokens, have no such live check yet. Do not treat this page as proof that a token
works or that it can do nothing else.

Source lines refer to commit `fcafa9354604f26d1ac0db7a95891fd1d6e44753`. Later
changes can move them, so each row also names the function.

## The three tokens

| Token | Where it is kept | Used for |
| --- | --- | --- |
| Enrollment runner | `CLOUDFLARE_API_TOKEN` under `/runner` | Create the enrollment Worker and D1 database, read them back, arm and disarm the registrar |
| Publishing bootstrap | The location in the approved deployment plan. The install config records its ID as `bootstrapTokenId` | Create the publishing and recognition stack once |
| Publishing automation | `CLOUDFLARE_API_TOKEN` under `/services/<prefix>/automation`. The install config records its ID as `cloudTokenId` | `recover`, `init`, `seal`, `attach`, `health` and the four `recognition-*` actions |

The [Worker update](#worker-update-calls) has a token of its own. None of the
three above is used for it.

The two publishing tokens must have different IDs. `managed-install-cloud.ts`
refuses the same ID for both.

## Permissions

Cloudflare calls the write level Edit in the dashboard and Write in the API.
Every permission below is an account permission, limited to the one reviewed
account.

| Account permission | Enrollment runner | Publishing bootstrap | Publishing automation |
| --- | --- | --- | --- |
| Workers Scripts | Edit | Edit | Read |
| D1 | Edit | Edit | Edit |
| Queues | None | Edit | Read |
| Workers R2 Storage | None | Edit | Read |
| Connectivity Directory | Bind, see below | None | None |
| Any zone permission, including DNS, Zone and Workers Routes | None | None | None |

The enrollment runner needs `Connectivity Directory Bind` when the registrar
checks Handshake main addresses. The package then has a `primary` part, and its
Worker binds one existing Workers VPC service for each route
(`harness/enrollment-bootstrap-alchemy.ts:102` at `02c79757e`). [Cloudflare asks for this
permission](https://developers.cloudflare.com/workers-vpc/api/#required-roles)
at every upload of such a Worker, so creating, opening and closing the registrar
all need it. Without it Cloudflare refuses the upload with error 10196. `create`
hides that error and stops after it has made the database, see
[what to do then](../BARE-SERVER-GUIDE.md#if-create-fails-halfway). A registrar
without private services does not need it.

Edit includes read. Do not add Account Settings, API Tokens, Workers KV Storage,
Workers Tail, Billing or Memberships. No reviewed call needs them.

Create all three as account-owned tokens. Every check uses
`GET /accounts/{account}/tokens/verify`, which is the endpoint for tokens that
belong to an account. That endpoint reports identity, status and dates. It does
not report permissions, so a passing check does not show that a token is
limited.

Both publishing tokens need an expiry date. The automation token must stay valid
for more than 30 seconds after the 15 minute deadline of each action. The
bootstrap token must outlast its approved deadline by the margin that
`launch-deploy.ts` checks. An expiry on the enrollment runner is recommended but
is not checked.

## Enrollment runner calls

| Call | Source | Permission |
| --- | --- | --- |
| `GET /accounts/{account}/tokens/verify` | `harness/cloudflare-runner-token.ts:149` | None beyond a valid token |
| `GET /workers/workers` | `harness/enrollment-bootstrap-alchemy.ts:93`, called from `harness/enrollment-bootstrap-readback.ts:83` | Workers Scripts Read |
| `GET /workers/subdomain` | `harness/enrollment-bootstrap-readback.ts:83` | Workers Scripts Read |
| `GET /d1/database?name=` | `harness/enrollment-bootstrap-readback.ts:84` | D1 Read |
| `GET /workers/scripts/{prefix}`, expecting 404 | `harness/enrollment-bootstrap-alchemy.ts:127`, `scriptAbsent` | Workers Scripts Read |
| Create one D1 database with its migrations and one Worker with a `workers.dev` address | `harness/enrollment-bootstrap-alchemy.ts:199`, `A.apply` | Workers Scripts Edit, D1 Edit, and Connectivity Directory Bind with a private service |
| `GET /workers/scripts/{prefix}/deployments` | `harness/enrollment-origin-provider.ts:100`, `head` | Workers Scripts Read |
| `GET /workers/workers/{id}`, `/d1/database/{id}`, script `/settings`, the Worker version with its modules, script `/subdomain` | `harness/enrollment-origin-provider.ts:110-111`, `inspect` | Workers Scripts Read, D1 Read |
| `POST /d1/database/{id}/query`, `SELECT` only | `harness/enrollment-origin-provider.ts:134`, `query` | D1 Read or Edit, see below |
| Update the Worker to add the registrar binding, and again to remove it | `harness/enrollment-origin-alchemy.ts:196`, `A.apply` | Workers Scripts Edit, D1 Read, and Connectivity Directory Bind with a private service |

The request that expects no answer at the public address
(`enrollment-bootstrap-alchemy.ts:133`, `originAbsent`) sends no token.

Arming and disarming alone would need Workers Scripts Edit, the same Bind
permission and only read access to D1. The same token also creates the
database, so it needs D1 Edit. After the
bootstrap is complete an operator can replace it with a token without D1 Edit
only if a live test shows that the query endpoint accepts D1 Read.

## Publishing bootstrap calls

| Call | Source | Permission |
| --- | --- | --- |
| `GET /accounts/{account}/tokens/verify` | `harness/launch-deploy.ts:234`, `harness/managed-install-cloud.ts:205` | None beyond a valid token |
| Create two Workers with a schedule and a `workers.dev` address | `harness/managed-install-stack.ts:145`, `A.apply` | Workers Scripts Edit |
| Create two D1 databases with their migrations | Same apply | D1 Edit |
| Create two queues and attach one Worker consumer to each | Same apply | Queues Edit |
| Create one private R2 bucket | Same apply | Workers R2 Storage Edit |
| All reads in the next section, once, to confirm the new stack | `harness/managed-install-cloud.ts:229-244`, `inspect` | Read level of the four permissions above |

The list of nine resources is fixed at `harness/managed-install-stack.ts:26-29`.
The apply refuses any other resource type.

## Publishing automation calls

| Call | Source | Permission |
| --- | --- | --- |
| `GET /accounts/{account}/tokens/verify` | `harness/managed-machine.ts:187`, `harness/managed-install-cloud.ts:205` | None beyond a valid token |
| `GET /workers/scripts/{name}/deployments` | `harness/managed-install-cloud.ts:107` | Workers Scripts Read |
| `GET /workers/workers/{id}/versions/{version}?include=modules` | `harness/managed-install-cloud.ts:113` | Workers Scripts Read |
| `GET /queues/{id}` | `harness/managed-install-cloud.ts:131` | Queues Read |
| `GET /workers/scripts/{name}/schedules` and `/subdomain` | `harness/managed-install-cloud.ts:138-139` | Workers Scripts Read |
| `GET /d1/database/{id}` | `harness/managed-install-cloud.ts:141` | D1 Read |
| `POST /d1/database/{id}/query` | `harness/managed-install-cloud.ts:143` | D1 Edit |
| `GET /r2/buckets/{name}`, `/domains/managed`, `/domains/custom` | `harness/managed-install-cloud.ts:243-244` | Workers R2 Storage Read |

These reads run for every action. `init`, `recognition-resolve` and
`recognition-adopt` also write rows through the same query endpoint. No action
with this token deploys a Worker, changes a queue or reads or writes an object
in the bucket. For these actions `managed-install-stack.ts` reads only the local
encrypted state.

## Worker update calls

`harness/workers-update.ts` brings the two publishing Workers to the code of a
later release, see [the owner's guide](upgrade.md#bring-the-workers-at-cloudflare-up-to-date).
The owner makes the token for this one use. It is asked for in the terminal and
kept nowhere. The automation token stays without the right to write a Worker,
and the bootstrap token is not used again: the command refuses the IDs of both.
It also refuses a token without an end, or with one more than 8 days away.

| Account permission | Worker update |
| --- | --- |
| Workers Scripts | Edit |
| D1 | Read |
| Queues | Read |
| Workers R2 Storage | Read |
| Any zone permission | None |

| Call | Source in `harness/` | Permission |
| --- | --- | --- |
| `GET /accounts/{account}/tokens/verify` | `workers-update.ts`, `checkToken` | None beyond a valid token |
| `GET /workers/workers`, every page, to find the two Workers by name | `workers-update.ts`, `checkRights` | Workers Scripts Read |
| `POST /workers/scripts/{prefix}-rights-check/deployments` for a Worker and a version that do not exist | `managed-worker-update.mjs`, `rightsCheck` | Workers Scripts Edit |
| Deployments, schedules, address, secret names, domains, Worker record and versions of the two Workers | `managed-worker-update.mjs`, `observe` | Workers Scripts Read |
| `GET /queues`, `/queues/{id}` and its consumers | `observe` | Queues Read |
| `GET /d1/database/{id}` and `POST /d1/database/{id}/query` with one fixed `SELECT` | `observe` | D1 Read |
| `GET /r2/buckets/{name}`, `/domains/managed`, `/domains/custom` | `observe` | Workers R2 Storage Read |
| `POST /workers/workers/{id}/versions` and `POST /workers/scripts/{name}/deployments` | `managed-worker-update.mjs`, `run` | Workers Scripts Edit |

`guard` in `managed-worker-update.mjs` lets no other request leave the program.
The rights check relies on Cloudflare answering 403 without the right to write,
and 404 or 400 with it. That order has not been seen live. If it is wrong, the
first upload is refused instead, and nothing serves new code. Cloudflare's
reference lists D1 Read for the query. If it is refused, the command asks for D1
Edit by name.

## Calls made by the provider package

The three `A.apply` calls go through the pinned `@alchemy.run/cloudflare`
`2.0.0-beta.85`. For the resources above, its source uses these operations:

- Workers: read script settings, upload the script, read and set the
  `workers.dev` address, read and set schedules, list scripts and deployments,
  read the account subdomain, and delete a script secret on disarm.
- D1: list, create and update databases, and run migration queries.
- Queues: list, create and read queues, and list and create consumers.
- R2: read and create the bucket, and read its lifecycle, CORS, custom domain
  and managed domain settings.

The operations for custom domains, zones and routes are skipped, because the
stacks set no domain or route. A change of the pinned version needs a new
review.

## DNS and the TXT check

No token needs a DNS or zone permission. The Wizard proves control of a hostname
by reading a TXT record through public DNS resolution
(`apps/community-wizard/server/web2-dns-setup.ts:248`, `resolveTxt`). The
operator creates that record at their own DNS provider. No code in `harness/` or
`deploy/` calls the Cloudflare DNS or zone API, and `deploy/` makes no Cloudflare
API call at all.

If the hostname is hosted at Cloudflare, make the record by hand or with a
separate token. Do not add DNS permissions to any of these.

## Other commands in `harness/`

These older or diagnostic commands also use a Cloudflare token. They are not
part of a managed installation, and none of the three tokens should be widened
for them.

| Source | Call |
| --- | --- |
| `harness/worker-modules.ts:97-98` | Download a Worker script |
| `harness/community-diagnose.ts:45-46` | Read Worker settings |
| `harness/curated-state.ts:54-55` | Query a D1 database |
| `harness/study-operator-readonly-adapter.ts:57`, `:100`, `:194-195` | Read Worker settings, download the Worker script and read the script list |
| `harness/managed-update.ts:188-193`, `:204-224` | Download the Worker script and query D1 before an update. It deploys nothing |
| `harness/operator-signing-helper-cli.ts:156` | Check that a Worker name is free, before a deployment at `:211` |
| `harness/managed-inventory.ts:5-8` and its callers | Run the `cf` command to list Workers, databases and queues or query D1 |
| `harness/community-release.ts`, `creator-service.ts`, `managed-service.ts`, `study-operator-execution.ts` | Deploy earlier staging stacks through the provider package |

## Capturing setup evidence

For the [journal checks](journal-values.md), supply the publishing automation
token to `harness/launch-evidence-capture.ts`. Its `databases` and `inventory`
commands read the same account. They need no extra permissions. The `catalog`
command uses a separate provider token.

| Command | Call | Source | Permission |
| --- | --- | --- | --- |
| `databases` | `GET /d1/database/{id}` and `POST /d1/database/{id}/query` for read-only queries | `harness/launch-journal-values.ts:110-115` | D1 Read or Edit, pending a live check |
| `inventory` | List every page of `GET /workers/workers` and read `GET /workers/scripts/{name}/settings` for deployed Workers | `harness/launch-journal-values.ts:266-276` | Workers Scripts Read |
| `inventory` | List every page of `GET /queues` | `harness/launch-journal-values.ts:278` | Queues Read |
| `names` | List every page of `GET /workers/workers`, `GET /queues`, `GET /d1/database` and `GET /r2/buckets`. Return the names, and when each Worker was deployed | `harness/launch-evidence-capture.ts`, `captureNames` | Workers Scripts Read, Queues Read, D1 Read, Workers R2 Storage Read |

## What a live check must still establish

Use an isolated account with no production resources. Record each result without
the token value.

1. Each token completes every action in its section with exactly the permissions
   above.
2. The D1 query endpoint accepts or refuses D1 Read for a `SELECT`.
3. Creating a queue consumer needs only Queues Edit and Workers Scripts Edit, and
   binding the bucket to a Worker needs nothing beyond the listed permissions.
4. The automation token is refused when it tries to upload a Worker, change a
   queue or change the bucket.
5. The enrollment runner is refused for queues and R2, and all three are refused
   for DNS records.

6. The Worker update completes with exactly its four permissions, and the rights
   check gets 403 from a token with Workers Scripts Read only.

If a permission turns out to be missing, stop and review it. Do not add a broad
permission to get past an error.
