# Paper designs and their stories

The designs are in Paper. Review a change there first, then in the Storybook, then in the app. Two lists in `apps/web/scripts/storybook` connect the designs with the code of both apps. The setup wizard has [a Storybook of its own](../../../community-wizard/src/catalog/README.md).

## Boards

`paper-boards.json` gives each active Paper board and part one status: `matches`, `differs`, `missing feature`, `no story yet`, `waiting for launch` or `later`. It names the stories that show the board as `Title#Export`, what the app does not have yet, and what comes after launch. Look there for the work that is left on a screen, and change it together with a story or a board.

`npm run check:storybook:boards` checks that every named story exists. It cannot see Paper, so it does not notice a board that is missing from the list or a story that no longer looks like its board.

## Linked components

`paper-links.json` connects single Paper components with the export in the code and with the story family that shows it. Change it when you link, rename or unlink a component in Paper. A third value says how the apps use the export:

| Value | Meaning |
| --- | --- |
| None | An app uses it directly |
| `via ModalContent` | An app uses it only inside `ModalContent` |
| `inactive` | Only the Live tab of the composer uses it, and no page shows that tab |
| `planned` | Only stories use it, for votes, comments and rewards on posts |
| `kit-only` | Neither app uses it |

The sidebar of the Storybook shows `inactive`, `planned` and `kit-only` beside the name. Keep the values right by hand, because the check does not look at them.

The check needs the built Storybook of both apps. Run it from `apps/web` after a change to stories, to the kit or to the links:

```sh
npm run build-storybook
npm --prefix ../community-wizard run build-storybook
npm run test:storybook:paper
npm run check:storybook:paper
```

To check one app only, add its name: `npm run check:storybook:paper -- web` or `npm run check:storybook:paper -- community-wizard`. The check confirms that each export exists and that its story family uses the same component. It says nothing about how a story looks.

## Drawn, but not in the site

| Stories | What they show |
| --- | --- |
| `Shell/Flows/NowPlayingBar (planned)` | A player that stays while you move between pages |
| `Shell/Parts/AddToHomeScreen (planned)` | How to put the site on the home screen of an iPhone, and what to do after notifications were refused |
| `Shell/Screens/Notifications (planned)` | Things to do, which the site does not list yet, above the results |
| `Shell/Parts/VerifySheet (planned)` | A human check that also takes a passport or an ID. The site has the palm check, in `Wallet/Parts/Human check` |
| `Community/Screens/Song detail` and `Community/Parts/Posts`, in part | Votes, comments, text posts and the reward button on a post. The names that start with App Route show the song page as the site has it |
| `Community/Flows/Management` | The owner's pages. The site has only the queue of dance reviews and, for whoever pays the prizes, the rows of winners |
| `Telegram/Flows/Guest trial` | A guest's lesson in Telegram, drawn as a page with made-up answers. The real one runs in the bot on the server |

Everybody can read and listen. In the planned stories a member has to join before a vote, a comment or a reply, and joining asks for the human check.

## What stories cannot show

Stories use made-up data and reach no server, wallet or provider. Real phones, live playback, payments and accounts need the browser suites in [the README of the app](../../README.md#tests) or a real community.

The stories under `Live/Flows/Storage payment` show a made-up order, but with the address of a real contract. Never send money to it.
