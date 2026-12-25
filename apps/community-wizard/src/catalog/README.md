# Previews of the community setup

Run `npm run storybook` in `apps/community-wizard`. The pages of the installed wizard are under `Wizard/Screens/Installed Web2` and in the other groups whose names do not say "prototype" or "proposed".

This folder holds the previews of the board "Community setup" in Paper:

- `Wizard/Screens/Community preview (prototype)` has one story for each frame, with the name of the frame. Setup, Options and Recovery are the three rows of the board. Storage comes second here, as in the installed wizard, while the board still shows it later. Identity has the pictures of a community and the profile of its Telegram bot, which are not on the board yet.
- `Wizard/Flows/Community preview (prototype)` plays parts of the setup.
- `Wizard/Flows/Community identity (prototype)` plays the choice of pictures.

The previews use made-up values. They change no DNS record, save no key, ask for no signature and install nothing. A waiting page shows one moment. Links to providers open the real sites, and the DNS records and proofs that you can copy are examples. The setup in the previews has three approvals, like a site with songs only. The story `activate-approve` shows the fourth, which a site with activities also needs.

`CommunityPreview` keeps the answers for one story. The installed wizard must never import it, and the build fails if it does. Markup that both need belongs in `src/setup`, and the kit comes through `src/design-system.ts`. To add a frame, add its name to `screens.ts` and a story to the file of its row, and play a new path in `community.stories.tsx`. Then run `npm run test:stories`, which checks that every story runs, passes axe and fits the screen.
