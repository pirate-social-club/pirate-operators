# Setup wizard

These are the pages on which an owner sets up a community, and the program behind them. The wizard runs on the community's own server. The owner opens it on their computer through SSH and pairs the browser once with a code.

This page is for people who change the code. To set up a community, follow the [bare server guide](../../docs/BARE-SERVER-GUIDE.md).

## Parts

| Folder | Content |
| --- | --- |
| `src` | The pages, in SolidJS. `src/web2-wizard.tsx` is the setup, `src/setup` has its screens and `src/catalog` [previews for the Storybook](src/catalog/README.md) |
| `server` | The program that answers the pages, saves the setup and calls the installation |
| `infra/migrations` | The database schema of every installed community, not only of the wizard |
| `infra`, `community` | The older setup on Cloudflare, see [below](#older-setups) |
| `test` | Unit tests, browser tests and the check of the stories |

A release carries the built pages, `server` and the migrations. `src/wizard-entry.tsx` chooses the page from the address:

| Address | Page | Started by |
| --- | --- | --- |
| `/?setup=linux-web2` | The setup, and its Settings afterwards | `deploy/linux/web2-production-bootstrap.ts` |
| `/?setup=web2-names` | The names of a community that host setup prepares | `deploy/linux/web2-paired-page.ts` |
| `/?setup=web2-upgrade` | The owner's approval of an upgrade | `deploy/linux/web2-paired-page.ts` |

The owner enters a name, a storage key, a domain and a speech key, connects a wallet and approves. `src/setup/setup-order.ts` has the order up to the wallet. After that the saved state on the server decides which page comes next.

## Rules for changes

The program listens only on `127.0.0.1` and refuses any other `Host`. A write also needs the same `Origin` and the header `x-wizard-token`. Every read and write needs the paired session (`deploy/linux/paired-operator-session.ts`): a code is valid for 24 hours and ten attempts, and a session for 30 days. Never offer an action without that check.

The setup is saved in one file, `web2-wizard-original.json`, in a private folder outside any Git repository. A second file records that the setup has begun. If the first is missing and the second is there, the program refuses to start again from nothing. Never delete either of them to get past an error.

Every answer has a `revision`, and the page sends it back with every action. The actions that register, install or publish the community, or switch on its activities, refuse an older one with `web2_revision_changed`. Others, such as saving a storage key, do not compare it.

A registration, a transaction or an installation can succeed although its answer is lost. The program saves that it is about to act before it acts. Afterwards it reads the result, and it never acts a second time by itself. Keep this order in any new action.

The browser and the program in front of the wizard share one table of time limits, `packages/community-setup/web2-request-timeout.ts`. Reads have 30 seconds, and publishing the `.eth` page has ten minutes. Change a limit only there.

A saved storage key, speech key or bot token never goes back to the browser. A page learns only that it is saved and whether the last check worked.

The runner serves only JavaScript, CSS and WOFF2 files, so the build puts images into them. The build refuses an import from `src/catalog` or from a story. Import components of the shared kit only through `src/design-system.ts`. [The README of the site](../web/README.md#shared-kit) describes the kit and which versions both apps must share.

A change of the schema is a new numbered file in `infra/migrations`. Never rename or edit a file that a release has carried. An upgrade accepts a new one only after it is listed as reviewed, as [the upgrade runbook](../../deploy/linux/README-web2-upgrade.md) explains.

## Commands

You need Node.js 24. The browser tests also need Foundry, in the version that `.github/workflows/community-wizard.yml` names, and Chromium for Playwright. In the repository root:

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix apps/community-wizard
forge build
```

In `apps/community-wizard`:

| Command | What it does |
| --- | --- |
| `npm run check` | Checks the types, runs the unit tests and builds the pages |
| `npm run test:browser` | Runs the pages in Chromium against the real program, a local chain and a local database. It needs `forge build` and the built pages |
| `npm run storybook` | Opens the Storybook on port 6177 |
| `npm run test:stories` | Builds the Storybook and checks every story with axe, and screens and flows at six widths from 390 to 1440 pixels |
| `npm run smoke:runtime` | Starts the older Cloudflare setup once. The workflow does this with production packages only |

The workflow runs all of them except the open Storybook. Many tests of `server` are in the root folder `test`, in files that start with `web2-`, `wizard-` or `community-wizard-`.

## Older setups

Two older setups are still in the code. No current release starts them, and new communities do not use them.

- `npm start` serves a setup that deploys a small status page to Cloudflare with Alchemy, not a community. It uses the port `PIRATE_WIZARD_PORT`, or 8789, and the folder `PIRATE_WIZARD_STATE_DIR`, or `~/.local/state/pirate-community-wizard`. `npm run start:operator -- --help` explains how to start it with keys from Infisical. `npm run diagnostic -- <log-id> --show-sensitive` prints one of its encrypted logs, which can contain secrets.
- `npm run start:linux -- --composition <private file> --sha256 <hash>` starts an earlier Linux setup from an installed file.

`npm run smoke:runtime` and the project `setup` of `npm run test:browser` still test the first of them.
