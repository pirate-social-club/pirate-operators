# Web Storybook coverage

The web catalog contains 525 stories. The app owns 286 and the shared kit supplies 239. The wizard has its own [setup preview and run instructions](../../../community-wizard/src/catalog/README.md).

## App stories

Counts come from the built Storybook index. The first three columns count tier tags. The last column counts individual story entries with a play function, including screens and parts. A flow file can also contain static snapshots.

| Area | Screens | Flows | Parts | With play |
| --- | ---: | ---: | ---: | ---: |
| Studying | 14 | 0 | 14 | 20 |
| Karaoke | 11 | 13 | 7 | 20 |
| Wallet | 16 | 0 | 0 | 13 |
| Shell | 31 | 15 | 10 | 26 |
| Community | 30 | 19 | 23 | 27 |
| Dance | 0 | 37 | 0 | 15 |
| Telegram | 0 | 19 | 0 | 19 |
| Live | 3 | 10 | 0 | 13 |
| Shared app components | 0 | 0 | 14 | 3 |
| Total | 105 | 113 | 68 | 156 |

Shell includes settings, profiles, song lists, handle selection and playback controls. Community covers home, feed, song detail, public pages, sign-in, song publishing, pending songs and the new post entry point. The kit adds 190 stories with play functions under Components and Patterns.

## Finding a design in Storybook

Paper groups sheets by tier. App stories group examples by feature, then tier. A sheet can cover several story families. These catalog renames preserve existing story IDs and bookmarks.

| Paper design | Storybook examples |
| --- | --- |
| Community feeds | `Community/Screens/Video feed` and `Community/Screens/Community song feed` |
| Parts for the shell | `Shell/Parts/Navigation` |
| Shared controls | Look up the component name in the link map. For example, `ActivityProgressHeader` lives under `Components/Feedback`. |
| `Flows/Live/Broadcast` | `Live/Flows/Broadcast` for the camera, broadcast and ending. `Live/Flows/Storage payment` for checkout and verification. |
| `Flows/Live/Watch` | `Live/Screens/Watch` for replay preparation, expiry and an unavailable post |
| Community setup | Open the wizard catalog. Preview screens and flows carry the prototype label. Installed screens live under `Wizard/Screens/Installed Web2`. |

The resize and recovery cases under `Dance/Flows/Regressions` reproduce past bugs. The planned marker in Paper covers Stage, JoinStage, Boost, the names store and Management. Management examples live on a separate branch.

## Post cards and engagement

Use `Community/Parts/Posts` for a published song, failed playback, a live broadcast or a replay. The examples use the public feed projection. Song cards show the published title and the available public identity. An unresolved author gets a fallback label. The projection supplies no age, artist or caption for a song. The broadcast examples check the link to the post and its Live or Replay badge. They do not play a stream.

In `Community/Screens/Song detail`, open App route with activities to see `CommunityPages` with Study and Karaoke enabled. The receipt menu is available. The feed supplies no engagement actions and the song route passes no votes, comment thread, composer or gift count. These examples use a local silent audio clip.

The planned examples preserve the design target. Text post uses the shared card. Member engagement, Visitor thread and Activity rewards use optional inputs and controls defined inside `SongDetailScreen`. These examples do not use the linked kit pills. Comment submission and Join use test callbacks. The activity count opens an example rewards sheet. The kit links for `VotePill`, `CommentPill` and `RewardPill` identify the intended controls. Use `Patterns/Engagement/VotePill` to review vote behavior.

Before wiring engagement into the app, preserve the activity links. Passing `giftCount` hides the Study, Karaoke and Dance links. Without `earnActivities`, the gift button opens nothing. The local vote control saves nothing, and the composer clears its draft before a send is confirmed.

Keep `AuthorRow`, `PostActions`, `CommentRow`, `CommentComposer` and `FeedActions` as Paper compositions until there is an equivalent reusable export. The shared card accepts a post and optional action slots. Its source link does not establish that every Paper field is available.

## Paper links

Review the design in Paper first, then the story, then the app. For the five-tab footer open Shell → Parts → Navigation → Community Footer. That story starts with no tab selected. Notifications exercises the unread state. The installed community sidebar and drawer show known communities. Paper’s default sidebar also offers Create community. Whether that action belongs inside an installed community is open. The four-tab footer and the VerticalFeed demo belong to the kit.

[The link map](../../scripts/storybook/paper-links.json) records the 39 linked exports in the Pirate file reviewed on 2026-12-20. Each entry pairs the Paper source path or kit alias with its Storybook family. Update it when linking, renaming or unlinking a definition. The other 25 definitions are design only.

The optional third field records how the export is used at the reviewed revision. This classification is maintained by hand. The check verifies every link regardless of its classification.

| Map entry | Count | Meaning |
| --- | ---: | --- |
| No qualifier | 27 | Direct app call site found in web or wizard source |
| `via ModalContent` | 1 | The kit renders `DialogContent` inside `ModalContent`. |
| `inactive` | 2 | The composer imports `Chip` and `Switch` for its live tab. Both app mounts enable only the song tab. |
| `planned` | 3 | The three engagement pills point to kit examples for the proposed design. |
| `kit-only` | 6 | Other shared controls with stories and no identified app use |

Three frequent Paper layouts also stay design only. `SetupHeader` corresponds to the header inside the wizard’s `SetupShell`. Linking the whole shell would include navigation and content. Of 77 `SetupPanel` placements, 76 belong to `Flows/Community/Address` and one to `Parts/States/StatusState`. The wizard has no standalone equivalent. `PageToolbar` has three alignments and an optional divider. Keep it separate from the linked `MobilePageHeader`.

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

Run `npm run build-storybook` followed by `npm run check:storybook:interactions` for the focused Chromium gate. It checks overlay focus and inertness, seeking, private review, song loading, activity links, playback failure, the planned comment form, cover selection and mobile and desktop broadcasting. In both themes it also checks avatar content, accessible control names and a minimum contrast of 4.5 to 1 for generated initials.

The older 332-story catalog at `9e201669` had 19 raw axe findings across 13 stories where fallback initials appeared inside profile and community buttons. The exception expired in December 2026. The current kit renders initials as decoration while retaining an accessible image name. Every axe violation fails the audit. Incomplete axe rules still require human review.

The focused gate is distinct from the supervised catalog audit. The full review matrix covers explicit and system themes, direction, locales and viewports. Stories can set their own viewport or direction. Verify source, browser and screenshot evidence before using an audit for release acceptance.

## Remaining coverage

The signed-out payment example shows a sample quote with a real contract address. Never send funds to it. The host examples render `LiveOrder` in a sample setup screen. They cover verification of a recorded purchase, a failed check and retrying a failed order lookup. The examples never open a wallet or submit a payment. Initial recovery in `PaidLiveHost` needs a separate integration check.

Paper shows viewer counts on the host and watch screens. Neither screen displays a count in the app. The watch stories use local post metadata. Playback needs a working media playlist to cover the live badge, interruptions, mute and Report. Owner videos, video moderation and study publication status still need stories.

The new post entry point does not establish coverage of the full video composer. Prioritize recording, interruption, soundtrack preview, resumption and submission. Expand wallet send and claim recovery scenarios separately. Real devices, live providers, production accounts and transactions need their own acceptance checks.
