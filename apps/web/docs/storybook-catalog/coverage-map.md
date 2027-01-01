# Storybook coverage map

Use the [catalog guide](README.md) to start either catalog or add a story. Use Paper to find the intended design, Storybook to exercise a state and the running app to verify the actual journey. The paths below use story titles. Sidebar labels can differ, especially where a family mixes app and proposed states.

## Find a screen

| Looking for | Open | What to try |
| --- | --- | --- |
| Setup | `Wizard/Flows/Community setup` in the Wizard catalog | Revisit Name, Retry Domain Check and Connect Handshake use local drafts and scripted responses. Verify persistence and DNS separately. |
| Setup pages | `Wizard/Screens/Setup`, `Wizard/Screens/Handshake name`, `Wizard/Screens/ENS name` | Inspect individual steps. `Wizard/Parts/Setup` includes `SetupField`. The header belongs to `SetupShell`. |
| Feeds | `Community/Screens/Video feed` and `Community/Screens/Community song feed` | Compare the video and song views. Use `Community/Parts/Posts` for public song links, failed playback and live or replay badges. The cards do not stream a broadcast. Text post is proposed. |
| Navigation | `Shell/Parts/Navigation` | Community Footer starts with no selection. Notifications selects the unread tab. Sidebar and Community Drawer link to known communities. Creation belongs in the Wizard. |
| Notifications | `Shell/Screens/Notifications (planned)` | Try loading, empty and failed reads. The [app](../../src/live/notifications.tsx) uses `NotificationsContent` for claims, comment replies, dance reviews and failed videos. The app supplies no to-dos. Installation prompts and the unreviewed dance row are examples only. |
| Management | `Dance/Flows/Review queue` and `Wallet/Screens/Reward operator` | Try a failed save and the Winners rows. These are the parts of Management the app uses. The wider `Community/Flows/Management` journey is a preview. |

## Song actions and comments

Open App Route under `Community/Screens/Song detail` for Study, Karaoke, Rewards and the return from lottery terms. Song Leader shows the entry to a song leaderboard. See Song under `Shell/Screens/Leaderboard` for its rows. A community-wide entry point remains unconfirmed.

The [song page](../../src/shell/song-page.tsx) mounts `SongActions` and `SongThread`. `VotePill` changes or clears a vote. `CommentPill` starts composing. The page uses `RewardGift` for activities. The kit’s `RewardPill` remains proposed. Check engagement on the song page separately from the public feed card.

In [Community/Screens/Song comments](../../src/shell/song-thread.stories.tsx), the app page and discussion client read fixture responses. The fixture refuses writes and never completes verification. The [app client](../../src/shell/song-discussion-client.ts) sends changes and checks receipts. The [discussion state](../../src/shell/song-discussion.ts) keeps drafts by song and account in the current tab. Use the running app to verify a saved vote, comment or reply and read it back.

| Story | What to check |
| --- | --- |
| Comment And Reply | The composer and refresh control are available. Numbered headings are normally for screen readers. |
| Reply After Hidden Root Same Person | A separated reply names its target by number when the handle alone is ambiguous. The cited heading becomes visible. |
| Not Joined and Signed In Not Verified | A visitor sees Join to comment. A signed-in visitor can draft before the check. |
| Blocked, Verification Unavailable and Comments Unavailable | Distinguish restricted actions from a failed read with Retry. |

The [song verification flow](../../src/shell/song-verification.tsx) mounts `VerifySheet` for palm checks. The method picker and passport cases under `Shell/Parts/VerifySheet (planned)` are proposals. The planned Member engagement, Visitor thread and Join after proving you’re human examples in Song detail use [PlannedSong](../../test/song-engagement.tsx). Their local checks cover cancelling a reply, returning focus after closing verification and applying a vote once after joining.

## Listening while browsing

Use `Shell/Parts/Playback controls` for play, pause, buffering and seeking with local state. The app uses `SongPlaybackProvider`, `PlayPauseButton` and `TrackTimeline`. The [app wrapper](../../src/ui/icon-play.tsx) fills the play icon by default. Compare Paused in the app’s playback controls with `Components/Media/MediaControlButton`, which uses the kit’s outlined play icon directly.

[Shell/Flows/NowPlayingBar (planned)](../../src/shell/player/now-playing-bar.stories.tsx) adds a story-only floating bar, local navigation and simulated discussion to the app player. It uses a silent recording. Check real audio and route changes in the app.

| Story | Interaction |
| --- | --- |
| Keep listening | Open another song while the first plays. Pause during a pending start to cancel it. Drag the desktop timeline and release to seek. |
| Scroll through a community | Scroll until the playing card’s button leaves view. The bar takes over. Select its title to find the song and use Back to restore the reading position. |
| Return from For You | Opening video pauses the song and hides the bar. Return to Notifications and select the paused track to find its controls. |
| Retry playback | Retry the first failed request. Seek to the end to dismiss the bar and return focus to the page. |

## Posting, broadcasts and payments

- For song upload and processing, follow `Community/Flows/Song composer`, `Community/Parts/Pending songs` and `Community/Screens/Posted song`. Try a failed upload, editing after failure and a song published before the feed updates.
- [Community/Flows/Video post](../../src/media/video-post.stories.tsx) renders the app composer. Choose a song and start point, record on a phone or select a file on desktop, then review. Compare Keep Then Discard, stopped uploads before and after data leaves, storage limits and posting outcomes. The fixture draws the camera image and generates audio. It never records a device or posts to a server. `Shell/Parts/Owner videos` covers retry, withdrawal, session expiry and the empty list.
- Try camera loss, reconnection, chat and ending under `Live/Flows/Broadcast`. [Live/Screens/Watch](../../src/media/live-watch.stories.tsx) covers sound, interrupted playback, chat, replay seeking, expiry and retry after a failed read. The simulated player and local chat cannot verify a real stream.
- `Live/Flows/Storage payment` covers host invitations, wrong account or network, approval, purchase verification and recovery after reload. The example contract address is real. Never send funds to it. Wallet responses are simulated.
- `Wallet/Screens/Portfolio` covers claim retry, expiry, subject conflict and refresh failure. `Wallet/Flows/Send` covers recipient validation, fees, lost preparation, unresolved transfers, expired authorization and palm checks. Real providers, devices and transactions require separate acceptance.

## Count indexed stories

From `apps/web`, build both catalogs at the same revision with their dependencies installed. Skip the builds if both indexes are already current.

```sh
npm run build-storybook
npm --prefix ../community-wizard run build-storybook
```

Run this from the same directory. The import path identifies the kit because some web app stories also sit under Components. Docs pages are excluded. Kit stories can lack tier tags. The `play-fn` column overlaps the tiers and counts declared interactions, regardless of whether they ran or passed.

```sh
node --input-type=commonjs <<'NODE'
const stories = file => Object.values(require(file).entries).filter(e => e.type === 'story')
const web = stories('./storybook-static/index.json')
const wizard = stories('../community-wizard/dist/storybook/index.json')
const kit = e => e.importPath.includes('@pirate/web-solid-ui/')
function count(rows) {
  const tagged = tag => rows.filter(e => e.tags.includes(tag)).length
  return { stories: rows.length, screen: tagged('screen'), flow: tagged('flow'),
    part: tagged('part'), 'play-fn': tagged('play-fn') }
}
console.table({
  'web app': count(web.filter(e => !kit(e))),
  'web kit': count(web.filter(kit)),
  'web total': count(web),
  Wizard: count(wizard)
})
NODE
```

## Maintain Paper references

[The board list](../../scripts/storybook/paper-boards.json) associates a board ID and status with individual `Title#Export` references. Use the named export, for example `Community/Screens/Song comments#CommentAndReply`. Update affected references when moving or renaming stories. `npm run check:storybook:boards` reads source without a build. A valid reference or a `matches` status alone gives no visual evidence.

[The component map](../../scripts/storybook/paper-links.json) records the source path or kit alias and family for each linked export. The original inventory came from the Pirate file review on 2026-12-21. Update it when linking, renaming or unlinking a component. Check the call site before changing a use label. An unqualified entry denotes direct use, `via ModalContent` and `via filledByDefault` mark indirect use, `inactive` marks an unused path, `planned` marks a proposal and `kit-only` marks a library example.

From `apps/web` with both builds, run the following offline checks.

```sh
npm run test:storybook:paper
npm run check:storybook:paper
```

For a single catalog, append `-- web storybook-static` or `-- community-wizard ../community-wizard/dist/storybook` to the second command. It follows TypeScript re-exports and checks that the indexed family references the same value. It cannot detect an unrecorded Paper edit, verify a use label or prove a screen mounts that export.

Treat `AuthorRow`, `PostActions`, `CommentRow`, `CommentComposer` and `FeedActions` as Paper compositions until a reusable app export exists. Link only what the export renders.

For visual review, compare narrow and wide layouts for clipping, wrapping and overflow. In Compact Header under `Shell/Parts/Navigation`, check the separate title and Back actions. The compact `MobilePageHeader` uses a filled 56px row, divider and 40px back target. The default has a 44px action target. Check the parent inset and fill before substituting either for a borderless task header. Check caller overrides for button labels and sheet shadows.

## Browser checks

After building web, run `npm run check:storybook:interactions` from `apps/web`. The focused Chromium check covers selected stories including overlay focus and inertness, playback recovery, private review, simulated joining, video discard and sideways live chat. It checks Arabic examples for horizontal overflow and selected avatars in light and dark for accessible controls and initials contrast of at least 4.5 to 1.

The fallback initials findings at `9e201669` concerned decorative text inside profile and community buttons. The exception expired in December 2026. Keep the accessible image name when hiding decorative initials. Axe violations fail the audit. Review incomplete checks manually. The supervised `audit:storybook` run requires the exact source and browser inputs. Its full matrix covers explicit and system themes, directions, document locales and viewports. Check story overrides, browser results and screenshots before drawing conclusions about layout or release readiness.
