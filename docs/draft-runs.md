# Run named tests on a branch

A lane does not write its own workflow. Push the branch, then start
`.github/workflows/draft.yml` on it with a lane name and a list of tests. This is
early feedback only: `release-ready` still needs the complete run.
The branch must already contain this version of `draft.yml`.

Start one run. A new run with the same lane name cancels the older one of that name,
and no other. Give two runs that belong side by side two names.

```sh
gh workflow run draft.yml --ref "$(git branch --show-current)" -f lane=song-pins \
  -f tests='test/early-song-pins.test.ts apps/web/test/song-cover.test.ts'
```

Run some cases of a file several times. Each line has files, or one file and a filter,
a JavaScript regular expression, after ` :: `. `repeat` goes up to 20 and counts for
every line. `machines=2`, up to 4, divides a long list of root tests; each machine
costs its own setup, so one is right for most lists.

```sh
gh workflow run draft.yml --ref "$(git branch --show-current)" -f lane=song-pins -f repeat=5 \
  -f tests='test/early-song-pins.test.ts :: part of a case name
apps/web/live-e2e/song-cover.spec.ts'
```

Read the result. The summary page of the run lists each file with its cases and seconds.

```sh
gh run list --workflow draft.yml --branch "$(git branch --show-current)" --limit 3
gh run view <run id> --log-failed
```

## What a list may name

| Files | Notes |
| --- | --- |
| `test/*.test.ts`, `test/abi/*.test.ts` | Root tests, offline as in the full suites. Not the two that need Docker |
| `apps/web/test/*.test.ts`, `*.test.tsx`, `apps/web/src/shell/*.test.ts`, `apps/web/scripts/{ui,storybook}/*.test.mjs` | Web unit and component tests |
| `apps/community-wizard/test/*.test.ts` | Setup unit tests |
| `apps/web/live-e2e/*.spec.ts` | Live app in the browser |
| `apps/web/test/owner-ui.browser.ts`, `reward-wallet*.browser.ts`, `ui-dialog-focus.browser.ts` | Owner pages and wallet in the browser |
| `apps/community-wizard/test/*.browser.ts` | Setup in the browser |
| `apps/web/scripts/storybook/check-interactions.mjs`, `apps/community-wizard/test/setup-layout-stories.ts` | All stories of an app, without a filter |

Every type check and `test/managed-worker-bundle-pins.test.ts` run each time. The run
refuses a file that is not tracked on the branch. It fails when a named file or filter
runs no case. In Node tests a filter must match an outer case, not a step inside it.
Everything small shares one machine, and browser files have a second one.

A run starts with the files that failed in the last run of the same lane. GitHub keeps
that per branch, so on a new branch name the failing file first.

## Pull requests

A draft onto main and any pull request onto a `join/` branch run the type checks and
the tests near the change without a command. To add a long root test, or some of its
cases, name it in the newest commit message:

```text
Draft-Tests: test/early-song-pins.test.ts
Draft-Tests: test/web2-upgrade-stuck.test.ts :: part of a case name
```

The run is red when a named file or filter runs no case. A file that the change edits
runs whole and once; a case named in it must be among those that ran.
