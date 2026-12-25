# Browser client and community server

These are the rules between the site in `apps/web` and the community server: sessions, what other sites may read, the Karaoke socket, page addresses, languages, response headers and the page at an `.eth` name. [The README of `apps/web`](../apps/web/README.md) covers builds and tests. [Community addresses](../README.md#community-addresses) says which names a community can have.

A community has one canonical HTTPS origin. Sign-in, sessions and writes work only there. Public content never waits for a sign-in. The page at an `.eth` name is read-only and links to the canonical origin for everything else.

## 1. Sessions and sign-in

The site and its API share one origin, with the API under `/api`. Sign-in and sessions are in `packages/community/accounts.ts`, and the request checks in `packages/community/common.ts`.

### Sign-in

`POST /api/auth/challenge` takes a wallet address and answers with a Sign-In with Ethereum message (EIP-4361). Its `domain` is the host of the canonical origin, its `uri` is that origin and its chain is 6343. It works once and for five minutes. The member signs it in the MOSS wallet. `POST /api/auth/verify` checks the signature, makes the account at the first sign-in and sets the session cookie.

The message says that signing in does not join the community, create a creator wallet or authorize spending. Keep consent to publish out of it: an installed site refuses a sign-in text that carries such a consent, with 403 `learning_sign_in_unavailable`.

### The session

```text
__Host-community_session=<64 hex characters>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000
```

The value is 32 random bytes, new at every sign-in. The server keeps only its SHA-256, together with the community, the origin, the account, the wallet that signed in, a CSRF token and the time when the session ends.

A session ends 30 days after the sign-in, and nothing extends it. The member then signs in again.

`GET /api/session` gives the member's wallet address, public author ID, CSRF token and what this member can do here. Without a valid session it answers 401 `session_required`. `POST /api/logout` deletes the session on the server, which ends it in every tab, and clears the cookie.

### Checks on every write by a member

| Check | Refusal |
| --- | --- |
| The request goes to the canonical origin | 403 `wrong_community_host` or `wrong_host` |
| `Origin` is exactly the canonical origin | 403 `wrong_origin` |
| `Sec-Fetch-Site`, when it is sent, is `same-origin` | 403 `cross_site_write` |
| The session is valid | 401 `session_required` |
| The header `x-csrf-token` holds the token of this session | 403 `csrf_required` |
| A JSON body is sent as `application/json` | 415 `json_required` |
| A JSON body is no larger than the address allows, 64 KiB if it sets no limit of its own | 413 `body_too_large` |

The two sign-in addresses make the same checks, without a session and its token. `SameSite=Lax` is a second layer, not the defense against other sites.

### The payer of one Live

Somebody who pays for one Live needs no account. An ordinary wallet proves itself for one invitation or payment link and gets the cookie `__Host-live_payer`, with `SameSite=Strict` and for one day. It is good for that link only, and its writes pass the same checks. No account, profile or notification is made. The code is `services/live-payer.ts`.

### What the browser keeps

No session value, token or key goes into `localStorage`, `sessionStorage`, IndexedDB or the Cache API. The site keeps only conveniences and unfinished work there: the wallet address that signed in last, which notifications were seen, what the wallet was asked to send or pay, and songs, videos and dance recordings that are not posted yet.

### What other sites can read

These answers carry `Access-Control-Allow-Origin: *`:

| Address | Methods |
| --- | --- |
| `/.well-known/pirate-client.json`, `/api/public/community`, `/api/public/songs`, `/api/public/authors`, `/api/feed`, `/api/live/posts` | `GET` |
| `/api/public/community/avatar.jpg`, `/api/public/community/cover.jpg` | `GET`, `HEAD` |
| `/api/public/posts/<postId>` and its `/audio`, `/proof` and `/artwork`, without a query | `GET`, `HEAD` |
| `/api/public/study-reference/<postId>/<lineId>`, the recording of a line for lessons in Telegram | `GET` |

No answer carries `Access-Control-Allow-Credentials`, so another site can never use a member's session. `/api/session`, `/api/capabilities`, `/api/profile/*`, `/api/notifications` and all writes send no such header at all.

A published `.eth` page stays as it was made, because an upgrade renews it and does not replace it. It uses all of these addresses except `/api/live/posts` and the recordings of lines, and it plays a song only from exactly `/api/public/posts/<postId>/audio`. Keep them, and the fields that it reads, as they are. `test/older-song-pages.test.ts` writes them out.

## 2. The Karaoke socket

While a member sings, the page sends the microphone to the server through a WebSocket. The server side is `services/karaoke-community.ts`, `services/karaoke.ts` and `services/karaoke-audio.ts`. The browser side is `packages/karaoke/operator-audio-client.ts`.

1. The page asks `POST /api/karaoke/tickets` for a take of one song. After a reload, `GET /api/karaoke/attempt` gives the take that is still open. Both need the session and the header `x-study-account` with the member's wallet address. The answer has the signed `ticket`, the `socketUrl` and a `proof`.
2. The page opens `socketUrl` with `ticketId` and `proof` in the query. This is `/attempt` on the site's own origin, unless the installation names another. The server refuses an expired ticket, a wrong proof and a take that has ended.
3. The server sends `ready`. It names the take and, as `audioSequence`, the last audio frame that it accepted. Only now does the page send audio.

The server makes a key for each ticket and keeps it. The proof is the signature of that key over `connect:<ticketId>`, so it is the same for every connection of that ticket. Whoever has the proof can connect until the take ends or the ticket expires, even after a logout. A ticket lasts two minutes longer than the song's words. The proof opens that one take and nothing else. The server does not look at `Origin` here.

An audio frame is binary: a header of 28 bytes, then mono PCM of 16 bits at 16,000 Hz. `packages/karaoke/binary-codec.ts` describes the header. Each frame has a higher sequence number than the one before and says which part of the song it covers. The page also sends `audio_pause`, `audio_seek` and `finish` as JSON, and gets `line_scores` and `error`. It cannot send recognized words: only the server's own connection to the speech service produces them.

Only the newest connection of a take counts. The server closes an older one with code 4409, and that page stops. When a running connection breaks in another way, the page connects again, up to five times. It goes on with the next sequence number and never sends audio twice. Lines in a gap stay unscored. A take that nobody returns to within 30 seconds ends.

[Karaoke results and operator payments](operator-payments.md) has the timing, the scores and the signed result of a take. It also describes the paid mode, which sends purchases over the same socket and which no installed site uses.

## 3. Pages and their addresses

The site is one HTML document that the browser fills. No post has an HTML page of its own, so a messenger that previews a shared link finds only the title “Community”.

| Address | Page |
| --- | --- |
| `/#/` | Home. `/#video-<id>` opens it on one video |
| `/#/community`, `/#/songs` | The community, and all of its songs |
| `/#song-<postId>`, `/#profile-<authorId>` | One song, one member |
| `/#/account`, `/#/notifications`, `/#/settings`, `/#/publish` | The member's own pages |
| `/?study=<postId>`, `/?sing=<postId>`, `/?dance=<postId>` | Study, Karaoke and Dance with one song |
| `/dance/<communityId>/…` | A song or post to dance to, one review, and the owner's queue of reviews |
| `/posts/<slug>/` | One Live or its replay |
| `/#/live-invite/<handle>`, `/#/live-payment/<handle>` | The pages of a Live's payer |
| `/wallet`, `/operator/rewards` | A member's wallet and prizes, and the page of the operator who pays them |

The rules are in `apps/web/src/shell/routing.ts`. Published `.eth` pages link to `/#/`, `/#song-<postId>` and `/#profile-<authorId>`, so these three must keep working.

`apps/web` can also write one HTML document for each post, with preview tags, but only from example data and in no release. Those documents refer to a stylesheet whose bytes are frozen, because they would outlive a release. A change to their markup or classes needs a new document version in `document-versions.json`.

## 4. Languages

Three settings stay apart:

- The language of the interface.
- The language of what a member or a community has written. Such text takes its own direction, with `dir="auto"` or `<bdi>`, and not that of the interface.
- The language of a song and of each lyric line. It is published with the song, and Study passes it to speech recognition. The interface never changes it.

The server answers with codes and plain values, and the page turns them into text. Keep codes, amounts and signed texts the same in every language.

The site is in English. Many status and error texts also exist in Arabic, and the page shows them only for `?lang=ar` in the address. It does not read the browser's languages and does not keep the choice, because most of the page would stay English. The rule is in `apps/web/src/live-status-locale.ts`. The `.eth` page takes its language and direction from the community's answer, which says English today, and marks each song with the song's language.

## 5. Startup and size

The build puts `apps/web/src/live/early-reads.ts` into the page as its first script. While the application still loads, it asks for `/api/session`, `/.well-known/pirate-client.json`, `/api/public/community` and `/api/capabilities/opening`, and for what the address needs, such as the video feed.

- Public content does not wait for the session. Only the answers 401 and 403 mean that nobody is signed in. If the session cannot be read, a member who is already on the page stays as they were, and the server still checks every request.
- The page shows a community only if the client configuration names the origin that the page runs on, and if the community's answer has the same ID.
- `/api/capabilities` says what the site offers. If it fails, everything that depends on it stays off, and public content still appears.
- The wallet code, the composer, Study, Karaoke, Dance and Live load when they are needed.
- When the account changes, what was asked for the earlier account is dropped.

The `.eth` page and the example site of section 3 may load 100,000 bytes of JavaScript before the first use, measured with gzip. Their builds fail above that. The build of the community site has no limit.

## 6. Configuration, files, headers and the `.eth` page

### Client configuration

`/.well-known/pirate-client.json` has the schema `pirate.community-client-config/1`.

| Field | Content |
| --- | --- |
| `communityId`, `canonicalOrigin` | The community and its one origin |
| `apiBase` | `/api` |
| `protocolVersions` | `[1]` |
| `defaultLanguage`, `supportedLanguages` | `en` and `["en"]` |
| `mirrors` | The CIDs of the community's `.eth` pages |
| `publicVideo` | `true` when members post videos, which makes Home their feed. Otherwise the field is missing and Home is the community's page |

It helps a page to start and proves nothing. The configuration that counts is at `/.well-known/pirate-community.json`. The [directory contract](contracts/community-directory.md#configuration) records its SHA-256 on the chain.

### Files and caching

The name of each built file under `/app/assets/` contains a hash. Browsers may keep these files for a year, and the video pieces of a Live too, because neither ever changes. Almost everything else is sent with `no-store`.

The server has only the files of the running release. A hashed name from another release gets 404 and never the page. After an upgrade, a tab that was open before therefore offers “Reload page” when it needs a file that it had not loaded. Any other path without a file gets the page if the browser asks for HTML, and 404 if not.

### Response headers

`headers()` in `services/community-application.ts` sets the headers of the page and its files.

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | Everything comes from the site itself, with these additions. Connections: `https://*.megaeth.com`, the Karaoke socket and the gateway of Live. Sound and video: `blob:`, `https://gateway.pinata.cloud` and the gateway of Live. Pictures: `data:` and `blob:`. Workers: `blob:`. Frames: `https://*.megaeth.com`, for the wallet. Inline styles are allowed, inline scripts are not. No page may frame the site |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin` |
| `Permissions-Policy` | Passkeys for the site and for `https://account.megaeth.com` |

The site sends no `Strict-Transport-Security`.

### The `.eth` page

It is a static page on IPFS for one fixed canonical origin. `apps/web/src/listener` is its source.

- It first reads the client configuration, the community and the feed, and stops if the origin or the community ID is not the one that it was built for.
- It reads without credentials and refuses redirects. It never asks for `/api/session` or `/api/capabilities`.
- It plays songs. Everything else is a link to the canonical origin, which carries a song or author ID and never the path or query of the page.
- A `meta` element carries its security policy. Connections, sound and pictures come only from the page itself and from the canonical origin.
- Members' pictures stay on their profile page at the canonical origin.

The page needs an origin of its own, such as `https://<name>.eth.limo`. [Listener publication](self-hosting/listener-publication.md) covers the check of an archive, publishing and renewal. The guide says [how an owner sets the name up](BARE-SERVER-GUIDE.md#ens-name).
