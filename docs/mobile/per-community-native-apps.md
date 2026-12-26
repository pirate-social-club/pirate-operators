# Per-community native iOS and Android apps

Status: internal Songs-only prototype architecture and scaffold contract, anchored at `5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9`. Public App Store and Google Play release, member sign-in, posting, video feed, Live, push notifications, and rewards remain gated on follow-on work documented below.

## Architecture decision

Each community receives standalone native iOS (SwiftUI, URLSession, AVPlayer) and Android (Jetpack Compose, native HTTP, Media3) projects generated offline from one maintained pair of template repositories and a versioned per-community input file (`community-app.json`).

Both platforms share one versioned wire contract, identical JSON decoding and refusal rules, and one byte-identical test vector file (`mobile/fixtures/wire-vectors.json`) copied verbatim into both generated projects. No shared Rust or Kotlin Multiplatform FFI bridge is introduced before real cross-platform audio DSP or protocol drift justifies maintaining two additional platform build bridges.

## Prototype scope (signed-out Songs listener)

The internal prototype requires zero changes to the community server at `5f686caf7`. Every generated app pins the verified installation's HTTPS `canonicalOrigin`, Directory `communityId`, and `sourceCommit` inside `community-app-config.json`.

For an ordinary Web2 community, `canonicalOrigin` is the community's verified HTTPS domain. For an HNS-only or ENS-only community, `canonicalOrigin` is the community's permanent service-issued HTTPS origin after independent installation verification (see `docs/self-hosting/wizard-hosted-origin.md` and `docs/self-hosting/listener-publication.md`). Native iOS and Android do not resolve Handshake TLDs or `.eth` names natively, and unverified aliases are not accepted in `community-app.json`.

The mobile input (`pirate.community-app-input/1`) stays strictly separate from the signed exact-key `Web2CommunityConfig` (`pirate.community-config/4`) in `packages/community/web2-config-manifest.ts`. No signing certificates, API keys, or store credentials enter `community-app.json` or generated output trees.

### Runtime wire rules

1. First paint fetches `/.well-known/pirate-client.json` and `/api/public/community` concurrently without cookies or credentials, with redirects refused (`3xx` treated as error). Neither `/api/capabilities` nor a duplicate `/api/feed` request runs during first paint.
2. Both responses must match the pinned `canonicalOrigin` and `communityId`. Bootstrap must declare schema `pirate.community-client-config/1`, `apiBase` equal to `/api`, protocol version `1`, and `fixture !== true`.
3. `/api/public/community` already carries the newest songs (`posts`) and optional `older` cursor. The app fetches `/api/feed` only on manual refresh or when `posts` is absent from `/api/public/community`.
4. Pagination reads `/api/public/songs?after=<cursor>`, validates schema `pirate.community-songs/1` and matching `communityId`, deduplicates by `postId`, refuses repeated or cyclic cursors, and treats HTTP 503 (`public_index_catching_up`) as retryable without marking the end of the catalog.
5. Song rows accept post schemas `pirate.community-post/1` through `pirate.community-post/4`. If any row or nested manifest specifies a conflicting optional `communityId` or `canonicalOrigin`, the entire feed is refused even when that row is otherwise unusable. Otherwise malformed or unsupported rows are dropped individually.
6. Audio URLs must resolve to the exact pinned HTTPS origin and `/api/public/posts/<postId>/audio` with no query, fragment, userinfo, or backslash. Artwork is accepted only at `/api/public/posts/<postId>/artwork`, and community avatar and cover images only at `/api/public/community/avatar.jpg` and `/api/public/community/cover.jpg`.
7. Authors are loaded separately in batches of at most 32 unique IDs via `/api/public/authors?ids=...`, rejecting duplicate or unrequested author IDs and unsafe media refs, while failing open so songs remain playable when author profiles are unavailable.
8. Linked songs resolve via `/api/public/posts/<postId>`, verifying exact `postId` match. HTTP 404 removes a withdrawn song and immediately stops playback if active.
9. One shared player instance persists across list, detail, and back navigation. Player HTTP requests enforce the pinned origin and no redirects, avoid per-row HEAD probes and speculative offline downloads, and handle 404 or 416 range failures by stopping playback cleanly.

## Android listening and design preview

The Android listener presents public songs in a vertical Home feed. Your songs searches the loaded catalog and filters device-local saves. Community has Feed, Songs and About tabs. The expanded player uses the same private Media3 playback service as the notification. The app does not autoplay on page changes. Opening a song or sharing it uses its verified community post ID.

Practice on Android reads the client configuration again and requests `/api/capabilities/opening` only when the listener opens the activity sheet. The app constructs a Study, Karaoke or Dance route from the pinned origin and verified post ID. It respects song exclusions and the Dance community ID. When the site advertises Rewards, a separate link opens `/wallet`. The app pauses playback when the browser opens. The site owns login, permission prompts, submissions and reward history. No account data returns to the APK. Dismissal cannot create a completion or award a streak.

Bookmarks store only post IDs, keyed by canonical origin and community ID. If an ID falls off the current page, Saved fetches it through the existing linked-song endpoint, at most eight IDs at a time. Confirmation that a post was withdrawn removes the saved ID. A transient error leaves it available for retry.

The separate [offline Android preview](../../mobile/preview/android/README.md) uses this same library and player with local samples. Its activity practice, notification examples and illustrative rewards are excluded from all generated community apps.

## Generator and operator launch flow

Follow the [Android launch guide](../../mobile/README.md) for the trial APK, artwork, signed download, update page and recovery instructions. The Play bundle is optional. The [native launch guide](community-app-launch-guide.md) explains how to package the kit and prepare an iOS project.

For a local two-platform example, run these commands from a repository checkout.

```sh
node mobile/scripts/scaffold-community-app.ts generate \
  --input mobile/fixtures/communities/alpha/community-app.json \
  --out-dir /path/to/new-output-dir

node mobile/scripts/scaffold-community-app.ts verify \
  --out-dir /path/to/new-output-dir
```

The generator writes into a fresh exclusive output directory, substitutes only explicit `{{PIRATE_*}}` tokens in designated build and branding files (never mutating `.swift` or `.kt` source logic), copies validated square PNG icons (1024–4096 px) and `wire-vectors.json`, and emits `scaffold-receipt.json` with SHA-256 digests of every output file.

The Android launcher uses a local, external PKCS12 keystore. Save the original artwork, latest complete release directory and an independent key backup. An operator handles store listings, tests and submissions under their own developer account.

## Follow-on gates before public store release

### Video-first Home and Live

Communities with `publicVideo: true` show a video-first Home on the web using `/api/media/feed` and `/api/media/<id>/playback`, while Live uses `/api/live/posts`, `/api/public/live/<postId>`, and HLS playlists under `/api/public/live/<postId>/live.m3u8`. Both are excluded from this Songs-only prototype and require UGC moderation gates below before shipping in native builds.

### Member sign-in and MOSS handoff

`@megaeth-labs/wallet-sdk` (1.0.8) renders a hosted iframe to `https://account.megaeth.com` with `Permissions-Policy` passkey delegation and has no confirmed native iOS or Android SDK here. Native sign-in must keep MOSS in the system browser on the community's canonical HTTPS origin (`ASWebAuthenticationSession` HTTPS callbacks on iOS and Chrome Custom Tabs with verified Android App Links), completing the existing `/api/auth/challenge` and `/api/auth/verify` SIWE flow and returning only a single-use short-lived code and `state` bound to PKCE S256, registered callback, client, community, origin, initiating account, and requested scope.

Because `services/community-application.ts` currently excludes `/.well-known/*` from static assets, enabling native auth requires explicit server routes for `/.well-known/apple-app-site-association`, `/.well-known/assetlinks.json`, the dedicated `/mobile/auth` browser entry, and a separate non-cookie mobile token grant (short-lived scoped access plus rotating refresh tokens with reuse detection, key-bound via DPoP and stored in Keychain / Android Keystore-backed encrypted storage).

Enabling authenticated writes further requires equivalent server-side mobile grant rechecks across Dance (`services/dance-private-session.ts`), Study (`services/study-v5-http.ts`), and Karaoke (`services/karaoke-request-session.ts`), which currently recheck the browser cookie and original session row during execution. Keep browser cookies and CSRF unchanged and preserve native MOSS confirmation for each distinct signing action rather than creating a general-purpose signing endpoint.

### Push notifications

`GET /api/notifications` (`services/community-notifications.ts`) computes current state on demand and includes controller-only alerts; it is not a push queue. Native push requires explicit opt-in, device-token revocation on logout, per-community APNs `.p8` and FCM credentials, deduplication, minimal lock-screen payloads, and authorized readback.

### App Store and Google Play compliance gates

1. Distinct publisher and distinct value (Apple 4.2, 4.2.6, 4.3; Play repetitive content): each community publishes under its own developer account with original branding, distribution rights, and live content. Where a standalone store listing is unwarranted, operators should use the existing installable web app (`/api/public/community/app.webmanifest`).
2. Crypto, prizes, and paid Live (Apple 3.1.5, 5.3; Play blockchain and contest policies): exclude Wallet, sending, prizes, Megapot, Very (`veros://`), and paid Live from the first store build, including deep links and web detours. Intersect build-time allowed features with verified runtime capabilities.
3. User-generated content (Apple 1.2; Play UGC): before exposing public videos, Dance submissions, or Live streams, ship in-app author and content reporting (including guest reporting if guests view UGC), immediate user blocking across feeds, links, and playback, handling of optional video/Live author IDs, operator moderation review and takedown SLAs, and published terms/contact. The optional `reportUrl` intentionally omits post and viewer context and does not satisfy in-app UGC reporting by itself.
4. Account deletion (Apple 5.1.1; Play account deletion): first MOSS login creates a `community_accounts` record (`packages/community/accounts.ts`). Before enabling sign-in or account creation in any store build (including browser handoff), ship in-app account deletion, a web deletion request route, data retention disclosures, and explicit limits for already-published immutable on-chain or IPFS material.
