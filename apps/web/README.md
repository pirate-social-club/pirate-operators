# Community site

This package has the community site in SolidJS, its Storybook, and the page that an `.eth` name opens. [Browser client and community server](../../docs/community-web-client.md) holds the rules that the site follows: sessions, page addresses, languages, headers and what the `.eth` page may read. The setup pages are a [package of their own](../community-wizard/README.md).

## Start

You need Node.js 24. The tests also use the server code, so install both packages. In the repository root:

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix apps/web
npm run demo:live
```

`npm run demo:live` builds the site and serves it over HTTPS on this computer, together with the real server code, a temporary database and no chain or provider. It prints the address and a Chromium command that accepts its certificate.

All other commands on this page run in `apps/web`. The browser suites need Chromium once: `npx playwright install chromium`.

## Builds

| Command | Result |
| --- | --- |
| `npm run build:live` | The community site, in `dist/live` |
| `npm run build:listener -- --canonical-origin <origin> --expected-community-id <id>` | The `.eth` page of one community, as files and as a CAR archive, in a new folder under `dist/listener` |
| `npm run build:listener-bundle -- --source-commit <commit> --out-dir <new folder>` | The compiled `.eth` page for a release, with the program that packs it for a community. It needs a clean checkout |
| `npm run build` | The example site, in `dist/site`, `dist/car` and `dist/host` |
| `npm run build-storybook` | The Storybook, in `storybook-static` |

A release carries the site and the bundle of the `.eth` page; `harness/ci/build-release.sh` builds both twice and compares them. The installed host packs the `.eth` page for its own community. [Listener publication](../../docs/self-hosting/listener-publication.md) has the check of a finished archive.

The builds of the `.eth` page and of the example site fail when they load more than 100,000 bytes of JavaScript at the start, measured with gzip.

The example site shows made-up posts and is in no release. It has one HTML document for each post and works as a read-only mirror on an IPFS gateway. Its code is in `src/client`, `src/document`, `src/publish` and `src/fixture`, and `scripts/build.ts` builds it. `document-versions.json` freezes the digest of its document stylesheet, so a change to that markup or its classes needs a new document version.

## Source

| Folder | Content |
| --- | --- |
| `src/live` | The entry of the community site: startup, sign-in, and the routes that bring the other folders together |
| `src/shell` | Navigation, community and song pages, profiles, player, and the management pages |
| `src/media` | Posting songs and videos, the video feed, broadcasting and watching Live |
| `src/study`, `src/karaoke`, `src/dance` | The three activities |
| `src/wallet`, `src/verification` | Wallet, prizes and the human check |
| `src/telegram` | Account linking and a guest trial. The site does not load them |
| `src/listener` | The `.eth` page |
| `src/ui`, `src/styles` | Shared parts of the app, and its styles |

Some finished screens are not in the site yet. [The coverage map of the Storybook](docs/storybook-catalog/coverage-map.md) lists them.

Import components of the shared kit and their types only from `src/design-system.ts`. It names single modules, which keeps unused ones out of the first download. Import the app's own parts directly from `src/ui`, so that the kit adapter never imports its own users.

## Tests

| Command | What it tests | What it needs |
| --- | --- | --- |
| `npm run typecheck` | Types | |
| `npm test` | Logic, in Node | |
| `npm run test:components` | Components, in jsdom | |
| `npm run test:e2e:live` | The site in Chromium, mostly with a simulated API. `live-demo.spec.ts` broadcasts through the real server code | `npm run build:live` |
| `npm run test:e2e:listener` | The `.eth` page on a local IPFS gateway, next to the site and the real server code | `npm run build:live`, `ffmpeg`, and Docker with the Kubo image that `listener-e2e/harness.ts` pins, already pulled |
| `npm run test:e2e:wallet` | Wallet, prizes and dialogs, in Chromium | |
| `npm run test:e2e:owner-ui` | Player, profiles, and the unfinished posts and dances that the browser keeps, in Chromium | |
| `npm run test:e2e` | The example site on a local host and a local IPFS gateway | `npm run build` and Docker |
| `npm run check:reproducible` | Two builds of the committed source give the same example site and `.eth` bundle | |

Study and Karaoke have browser suites with a simulated speech service and no scripts of their own. The Karaoke suites also start `anvil`, from the Foundry version that `.github/workflows/karaoke.yml` names.

```sh
npx vite build --config vite.study.config.ts
npx playwright test --config playwright.study.config.ts

npx vite build --config vite.karaoke.config.ts
npm run build:live
npx playwright test --config playwright.karaoke.config.ts
npx playwright test --config playwright.learning.config.ts
```

Run the last two one after the other, because they use the same ports.

`npm run check` runs the types, both unit suites, the token, story and board checks of [the Storybook](docs/storybook-catalog/README.md), the builds of the site and the example site, and the live, wallet, owner and example-site suites. It leaves out the listener, Study and Karaoke suites, the reproducible build and the other Storybook checks. On GitHub, `web.yml`, `study.yml` and `karaoke.yml` run those too. No workflow runs the Paper link check or the full Storybook audit. [Draft runs](../../docs/draft-runs.md) start single test files on a branch.

## Shared kit

The shared components come from `pirate-web-solid` at commit `c7cb8783`. Both apps install the same archive from `vendor/` and use it through their own `src/design-system.ts`. Change a shared component in its source repository when you can. This repository holds the packaging and the patches in `vendor/patches`.

[`vendor/PROVENANCE.json`](vendor/PROVENANCE.json) lists the source, the patches in their order and the digests of the archives. To make both archives again:

```sh
scripts/vendor-solid-ui.sh <pirate-web-solid checkout> c7cb8783
```

A third argument may name the npm archive of `@kobalte/core@2.1.0`, for a build without network. The script copies the archives into `vendor/` only if they match the recorded digests. `vendor/` also has a `jsdom` archive with a font patch for the component tests, which `vendor/jsdom-test-provenance.json` describes. [Source provenance](../../docs/source-provenance.md) names the origin of code that was copied into `src`.

The changes to Kobalte keep the page behind an open dialog or menu inert, return the focus after the button that opened a dialog is gone, and stop a slider from showing a wrong position at first. When you change them, run `npm run test:components`, `npm run build-storybook`, `npm run check:storybook:interactions` and `npm run test:e2e:wallet`. When you update Kobalte, check first whether each change is still needed.

Both apps pin the same versions of Solid, its web renderer, its signals, its compiler, `@solidjs/vite-plugin` and the packages that the kit expects. Keep them the same in both lockfiles. The alias `vite-plugin-solid` is there for Storybook. `scripts/align-upstream-lock.ts <bun.lock>` compares the lockfile with that of the kit's repository. Do not use its `--write`, which replaces these pins.

Avatars without a picture show initials that are drawn with CSS, so that a button's name does not contain them. Axe does not measure such text, so `npm run check:storybook:interactions` checks that its contrast is at least 4.5 to 1.
