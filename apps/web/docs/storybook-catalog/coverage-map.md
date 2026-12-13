# Web Storybook coverage

The catalog built from `76cebbdd` contains 500 stories. The app owns 261 and the shared kit supplies 239. The wizard has its own [setup preview and run instructions](../../../community-wizard/src/catalog/README.md).

## App stories

Counts come from the built Storybook index. The first three columns count tier tags. The last column counts individual story entries with a play function, including screens and parts. A flow file can also contain static snapshots.

| Area | Screens | Flows | Parts | With play |
| --- | ---: | ---: | ---: | ---: |
| Studying | 14 | 0 | 14 | 20 |
| Karaoke | 11 | 13 | 7 | 20 |
| Wallet | 16 | 0 | 0 | 13 |
| Shell | 28 | 15 | 4 | 20 |
| Community | 29 | 19 | 17 | 18 |
| Dance | 0 | 37 | 0 | 15 |
| Telegram | 0 | 19 | 0 | 19 |
| Live | 0 | 6 | 0 | 6 |
| Shared app components | 0 | 0 | 12 | 2 |
| Total | 98 | 109 | 54 | 133 |

Shell includes settings, profiles, song lists, handle selection and playback controls. Community covers home, feed, song detail, public pages, sign-in, song publishing, pending songs and the new post entry point. The kit adds 190 stories with play functions under Components and Patterns.

## Accessibility and browser checks

Run `npm run build-storybook` followed by `npm run check:storybook:interactions` for the focused Chromium gate. It checks overlay focus and inertness, seeking, private review, song loading and commenting, cover selection and mobile and desktop broadcasting. In both themes it also checks avatar content, accessible control names and a minimum contrast of 4.5 to 1 for generated initials.

The older 332-story catalog at `9e201669` had 19 raw axe findings across 13 stories where fallback initials appeared inside profile and community buttons. The exception expired in December 2026. The current kit renders initials as decoration while retaining an accessible image name. Every axe violation fails the audit. Incomplete axe rules still require human review.

The focused gate is distinct from the supervised catalog audit. The full review matrix covers explicit and system themes, direction, locales and viewports. Stories can set their own viewport or direction. Verify source, browser and screenshot evidence before using an audit for release acceptance.

## Remaining coverage

The new post entry point does not establish coverage of the full video composer. Prioritize recording, interruption, soundtrack preview, resumption and submission. Expand wallet send and claim recovery scenarios separately. Real devices, live providers, production accounts and transactions need their own acceptance checks.
