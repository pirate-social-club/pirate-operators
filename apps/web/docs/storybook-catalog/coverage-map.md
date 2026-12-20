# Web Storybook coverage

The web catalog contains 513 stories. The app owns 274 and the shared kit supplies 239. The wizard has its own [setup preview and run instructions](../../../community-wizard/src/catalog/README.md).

## App stories

Counts come from the built Storybook index. The first three columns count tier tags. The last column counts individual story entries with a play function, including screens and parts. A flow file can also contain static snapshots.

| Area | Screens | Flows | Parts | With play |
| --- | ---: | ---: | ---: | ---: |
| Studying | 14 | 0 | 14 | 20 |
| Karaoke | 11 | 13 | 7 | 20 |
| Wallet | 16 | 0 | 0 | 13 |
| Shell | 31 | 15 | 10 | 26 |
| Community | 29 | 19 | 19 | 20 |
| Dance | 0 | 37 | 0 | 15 |
| Telegram | 0 | 19 | 0 | 19 |
| Live | 0 | 6 | 0 | 6 |
| Shared app components | 0 | 0 | 14 | 3 |
| Total | 101 | 109 | 64 | 142 |

Shell includes settings, profiles, song lists, handle selection and playback controls. Community covers home, feed, song detail, public pages, sign-in, song publishing, pending songs and the new post entry point. The kit adds 190 stories with play functions under Components and Patterns.

## Paper links

Review the design in Paper first, then the story, then the app. For the five-tab footer open Shell → Parts → Navigation → Community Footer. That story starts with no tab selected. Notifications exercises the unread state. The installed community sidebar and drawer show known communities. Paper’s default sidebar also offers Create community. Whether that action belongs inside an installed community is open. The four-tab footer and the VerticalFeed demo belong to the kit. The kit’s VotePill, CommentPill and RewardPill also differ from the controls in song detail.

[The link map](../../scripts/storybook/paper-links.json) records the 39 linked exports in the Pirate file reviewed on 2026-12-20. Each entry pairs the Paper source path or kit alias with its Storybook family. Update it when linking, renaming or unlinking a definition. The other 25 definitions are design only.

With dependencies installed in both apps, run these commands from `apps/web` after changes to the stories or kit.

```sh
npm run build-storybook
npm --prefix ../community-wizard run build-storybook
npm run test:storybook:paper
npm run check:storybook:paper
```

To review one build, pass the catalog and its output directory. From `apps/web` use `npm run check:storybook:paper -- web storybook-static`. From `apps/community-wizard` use `node ../web/scripts/storybook/check-paper-links.mjs community-wizard dist/storybook`. Each uses the local TypeScript installation.

The check uses the two local indexes and TypeScript to confirm each export exists and its story family uses the same component. It follows re-exports and ignores docs-only entries. It runs offline. It cannot detect an unrecorded edit in Paper, prove that a screen uses a kit control or assess visual fidelity. Check narrow and wide layouts for clipped text, unintended wrapping and overflow.

## Accessibility and browser checks

Run `npm run build-storybook` followed by `npm run check:storybook:interactions` for the focused Chromium gate. It checks overlay focus and inertness, seeking, private review, song loading and commenting, cover selection and mobile and desktop broadcasting. In both themes it also checks avatar content, accessible control names and a minimum contrast of 4.5 to 1 for generated initials.

The older 332-story catalog at `9e201669` had 19 raw axe findings across 13 stories where fallback initials appeared inside profile and community buttons. The exception expired in December 2026. The current kit renders initials as decoration while retaining an accessible image name. Every axe violation fails the audit. Incomplete axe rules still require human review.

The focused gate is distinct from the supervised catalog audit. The full review matrix covers explicit and system themes, direction, locales and viewports. Stories can set their own viewport or direction. Verify source, browser and screenshot evidence before using an audit for release acceptance.

## Remaining coverage

The new post entry point does not establish coverage of the full video composer. Prioritize recording, interruption, soundtrack preview, resumption and submission. Expand wallet send and claim recovery scenarios separately. Real devices, live providers, production accounts and transactions need their own acceptance checks.
