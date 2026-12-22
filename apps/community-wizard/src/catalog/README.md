# Community setup preview

Run `npm run storybook` from `apps/community-wizard`. Under `Wizard/Screens/Community preview (prototype)`, Setup, Options and Recovery follow the three rows of the [Community setup board](https://app.paper.design/file/01M78FZSWF8GN1VHBMDE7PQG33/PaK) in order. Storage is the exception: it now comes second, before Domains, and the board still shows it later. Identity covers community images and the Telegram bot profile. Each story name is the frame name. Open `Wizard/Flows/Community preview (prototype)` to replay the interactions. Open `Wizard/Flows/Community identity (prototype)` for the identity examples. The installed wizard is under `Wizard/Screens/Installed Web2`.

Use fixture values only. Links to provider consoles open real sites. Copied values are examples, including shortened proofs and DNS names relative to the example zone. No preview configures DNS, saves a key, asks for a signature or starts an install. Wait screens show individual snapshots. The optional fourth approval belongs to a separate installation with activities enabled.

`CommunityPreview` owns a draft for one story. The installed entry point must never import it. Keep presentation shared through `src/setup` and `src/design-system.ts`. Add a frame to `screens.ts` and the corresponding story file, then exercise any new journey in `community.stories.tsx`. Run `npm run test:stories` to check rendering, accessibility and layout at the supported widths.

The installed wizard still needs an authenticated origin for Handshake-only and ENS-only communities before enabling those paths. The preview makes no decision about the platform fee on paid usernames.
