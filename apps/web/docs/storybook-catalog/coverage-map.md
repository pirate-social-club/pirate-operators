# Web Storybook coverage

The web catalog contains 927 stories: 688 app stories across 53 story files and 239 shared kit stories across 61 files. Of the 688 app stories, 586 across 44 files cover the launch surface and 102 across 9 files carry the `planned` tag for unmounted post-v1 features. Run `npm run storybook` for the full catalog (filterable by the `planned` tag in the sidebar) or `npm run storybook:launch` (`STORYBOOK_LAUNCH_ONLY=1`) to omit planned story files. The wizard has its own Storybook in `apps/community-wizard` (`npm run storybook`, 172 stories across 15 files).

## App stories

Counts come from the story source AST (`scripts/ui/story-conformance.mjs` and `scripts/storybook/check-paper-boards.mjs`). The first three columns count tier tags (`screen`, `flow`, `part`), and the last column counts stories in files also tagged `planned`. A flow file can also contain static snapshots.

| Area | Files | Screens | Flows | Parts | Planned |
| --- | ---: | ---: | ---: | ---: | ---: |
| Studying | 2 | 15 | 0 | 15 | 0 |
| Karaoke | 3 | 13 | 14 | 7 | 0 |
| Wallet | 4 | 36 | 18 | 26 | 0 |
| Shell | 13 | 51 | 22 | 34 | 37 |
| Community | 15 | 72 | 104 | 26 | 46 |
| Dance | 5 | 0 | 57 | 0 | 0 |
| Telegram | 1 | 0 | 19 | 0 | 19 |
| Live | 5 | 40 | 66 | 7 | 0 |
| Shared app components | 5 | 0 | 0 | 46 | 0 |
| Total | 53 | 227 | 300 | 161 | 102 |

Shell includes settings, owner videos, profiles, song lists, handle selection, playback controls, and the planned `NowPlayingBar`, `AddToHomeScreen`, `VerifySheet`, `Notifications`, and `Leaderboard` stories. Community covers home, feed, song detail, public pages, sign-in, song publishing, pending songs, the new post entry point, and the planned `Management`, `Independent connections`, and `Check trivia` stories. The shared kit adds 239 stories under Foundations, Components, and Patterns.

## Finding a design in Storybook

Paper groups sheets by tier. App stories group examples by feature, then tier. A sheet can cover several story families. These catalog renames preserve existing story IDs and bookmarks.

| Paper design | Storybook examples |
| --- | --- |
| Community feeds | `Community/Screens/Video feed` and `Community/Screens/Community song feed` |
| Parts for the shell | `Shell/Parts/Navigation` |
| `Parts/Songs/NowPlayingBar` | `Shell/Flows/NowPlayingBar (planned)` |
| Shared controls | Look up the component name in the link map. For example, `ActivityProgressHeader` lives under `Components/Feedback`. |
| `Flows/Live/Broadcast` | `Live/Flows/Broadcast` for the camera, broadcast and ending. `Live/Flows/Storage payment` for checkout and verification. |
| `Flows/Live/Watch` | `Live/Screens/Watch` for replay preparation, expiry, an unavailable post and manual retry recovery |
| Community setup | Open the wizard catalog. Setup screens live under `Wizard/Screens/Setup`. |

The resize and recovery cases under `Dance/Flows/Regressions` reproduce past bugs. The planned marker in Paper covers Stage, JoinStage, Boost, the names store, and Management. Management examples live under `Community/Flows/Management` and carry the `planned` tag.

## Post cards and engagement

Use `Community/Parts/Posts` for a published song, failed playback, a live broadcast or a replay. The examples use the public feed projection. Song cards show the published title and the available public identity. An unresolved author gets a fallback label. The projection supplies no age, artist or caption for a song. The broadcast examples check the link to the post and its Live or Replay badge. They do not play a stream.

In `Community/Screens/Song detail`, open App route with activities to see `CommunityPages` with Study and Karaoke enabled. The receipt menu is available. The feed supplies no engagement actions and the song route passes no votes, comment thread, composer or gift count. These examples use a local silent audio clip.

The planned song and community examples use the linked kit controls. `VotePill` lets a member change or clear a vote. `CommentPill` opens the thread. `RewardPill` counts activities and opens the rewards sheet. The published song route keeps its own activity links. Text post uses the shared card.

Anyone can read or listen. Upvotes, downvotes, comments and replies require joining after proving you're human. In Visitor thread, select an action and choose Continue to simulate signing in with an existing handle. Join after proving you're human opens the same sheet for a signed-in visitor. The sheet is the planned `VerifySheet` display component, which follows Paper `Parts/Verification/VerifySheet` with a desktop dialog and a phone bottom sheet and has its own stories under Shell. A story-only timer simulates the check. Closing or cancelling leaves the post unchanged. Under Shell, the planned Notifications stories show the to-do rows, result rows and states, and AddToHomeScreen shows the iPhone steps and the refused-permission sheet. All are display only; the live page still says Nothing yet. Joining applies the selected vote once or focuses the selected field.

These fixtures run in the catalog only. The app still needs server-side membership checks, public handles, write endpoints and failure recovery. Keep drafts in the open tab until a send succeeds. Handle selection has its own stories. The reward claim route is a separate flow.

Keep `AuthorRow`, `PostActions`, `CommentRow`, `CommentComposer` and `FeedActions` as Paper compositions until there is an equivalent reusable export. The shared card accepts a post and optional action slots. Its source link does not establish that every Paper field is available.

## Listening while browsing

Play uses the filled `IconPlay` from the shared kit. Review the sizes and colours in `Components/Media/MediaControlButton`. In Paper, `SongTile` and `NowPlayingBar` use the same media button. Video overlays use the same icon on their own backgrounds. In code, the song tile, playback controls and planned bar use `PlayPauseButton` for the icon, loading state and accessible label. Pause retains its outline.

In `Shell/Flows/NowPlayingBar (planned)`, Keep listening starts 42 seconds into a silent local track. Open Harbor Lights to vote, comment and view activity rewards while Signal at Dawn continues playing. On phones the player sits above the comment box in place of the tabs. Return from For You shows the previous song paused on Notifications. Select its cover or title to return to its own controls. Close stops playback and removes the bar. On desktop, drag the timeline to preview a time and release to seek. The tile and player share the same timeline. Pause cancels a pending start. In Retry playback, the first request fails locally. The next press plays the silent recording.

In Scroll through a community, scroll past Signal at Dawn. The bar takes over when the song’s Play or Pause button leaves the viewport. Scroll back to use the card again. The same handoff works in a long comment thread. Tapping the bar title there returns to the song controls. Back restores your reading position. The bar closes when the song ends. No other track starts.

The library, community feed, For You and the player title open the planned member view of `SongDetailScreen`. Select the community name to visit its feed. The same audio session follows the song. Votes, comments, replies and drafts stay with each song until the story reloads. Replies appear below the parent in time order. Cancel returns to the original comment draft. The bar, artist credit and page transitions are examples. Wallet, Profile and activity destinations are placeholders. The app still needs coverage for real route changes, window scrolling, recording and activity handoffs.

## Paper links

Review the design in Paper first, then the story, then the app. For the five-tab footer open Shell → Parts → Navigation → Community Footer. That story starts with no tab selected. Notifications exercises the unread state. The installed community sidebar and drawer show known communities. Neither offers to create a community: creation happens in the setup wizard. The four-tab footer and the VerticalFeed demo belong to the kit.

[The link map](../../scripts/storybook/paper-links.json) records the 40 linked exports in the Pirate file reviewed on 2026-12-21. Each entry pairs the Paper source path or kit alias with its Storybook family. Update it when linking, renaming or unlinking a definition. The remaining 27 definitions have no production link, including the proposed player and VerifySheet.

The optional third field records how the export is used at the reviewed revision. The Storybook sidebar reads it to label library samples, planned controls and controls on an inactive tab. Maintain the classification by hand. The check verifies every link regardless of its classification.

| Map entry | Count | Meaning |
| --- | ---: | --- |
| No qualifier | 28 | Direct app call site found in web or wizard source |
| `via ModalContent` | 1 | The kit renders `DialogContent` inside `ModalContent`. |
| `inactive` | 2 | The composer imports `Chip` and `Switch` for its live tab. Both app mounts enable only the song tab. |
| `planned` | 3 | The three engagement pills have kit examples and planned feed and song interactions. |
| `kit-only` | 6 | Other shared controls with stories and no identified app use |

### Phone headers

Open `Patterns/Navigation/MobilePageHeader` in Paper and Compact Header under Shell → Parts → Navigation in Storybook. The story checks that tapping the community title and Back invokes separate actions.

| Paper layout | Where to use it |
| --- | --- |
| `MobilePageHeader` default | A fixed page title with a 44px action target |
| `MobilePageHeader` compact | Use the kit’s `density="compact"` for a fixed, filled header with a 56px row, a divider, a 16px title and a 40px back button. The 39 small, divided `PageToolbar` layouts share this geometry. Check the parent inset and fill before substituting a fixed header. Other toolbar layouts stay separate. |
| `MobilePageHeader` task | The 30 inline headers in full-screen flows have an 18px title, a 44px target and a transparent surface. This layout has no kit equivalent. |

The text post panel and Live watch each draw their own header. Upload video uses the taller default kit header with a divider. Align that screen with the borderless task header in `Flows/Posts/Video` when updating the app.

The phone `AppHeader` matches Paper’s borderless placement in both the app shell and Phone Header in Storybook, keeping an opaque page-coloured surface (`bg-background`) behind the fixed controls so scrolling content stays readable without a bottom divider.

### Buttons and library examples

Paper and the kit use `shadow-sm` for primary, secondary and destructive buttons. All 830 direct Paper buttons inherit the component’s shadow rule. The 77 Community setup matches were checked against the wizard prototype. The installed wizard also has custom controls. The 123 Paper buttons with 14px labels retain that choice. Check caller styling before assuming the kit’s standard 16px label will fit.

Keep the five `shadow={false}` settings on `SheetContent`. They control the sheets on CommunityPage, Management, AppShellChrome and both YourProfiles examples.

`PillButton`, `PrefixInput`, `CopyField`, `AlertDialogContent` and `Chip` appear only on Paper library sheets. `OptionCard` appears eight times in community creation. The eight screen uses of `Select` belong to the planned Stage and Join Stage flows. Rewards and the wizard use native selects. The inactive label on `Switch` describes the kit control. Dance review has its own switches.

`SetupHeader` corresponds to the header inside the wizard’s `SetupShell`. Linking the whole shell would include navigation and content. Of 77 `SetupPanel` placements, 76 belong to `Flows/Community/Address` and one to `Parts/States/StatusState`. The wizard has no standalone equivalent.

### Checking links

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

The signed-out payment example shows a sample quote with a real contract address. Never send funds to it. The host examples render `LiveOrder`, which has the whole screen on a phone and is a dialog on a computer. They cover verification of a recorded purchase, a failed check and retrying a failed order lookup. The examples never open a wallet or submit a payment. The checkout browser tests cover recovery in `PaidLiveHost` and a forced encoder refusal. The broadcast examples show how to leave after a refusal or device takeover. The host mount supplies the purchase link. The examples use a sample transaction. A confirmed End before any media arrives still needs a server recovery path.

The viewer count and Add a cause action in Paper are planned. The host and watch screens have no viewer count in the app. The watch stories use local post metadata, including recovery from an unavailable read. Playback needs a working media playlist to cover the live badge, interruptions, mute and Report. `Shell/Parts/Owner videos` covers on-demand video loading, load-failure retry, withdrawal confirmation and failure recovery, 401 session expiry and empty state; video moderation and study publication status still need stories.

The new post entry point does not establish coverage of the full video composer. Prioritize recording, interruption, soundtrack preview, resumption and submission. `Wallet/Screens/Portfolio` covers claim failure retry, HTTP 410 expiry, subject conflict, opening recovery and post-load refresh failure recovery, and `Wallet/Flows/Send` covers recipient validation, quoted fee review, lost-prepare recovery, unresolved reconciliation, expired authorization, palm-gated sends and schema-mismatch reload recovery over local doubles. Real devices, live providers, production accounts and transactions need their own acceptance checks.
