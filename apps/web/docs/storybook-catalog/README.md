# Storybook catalogs

Start in the catalog that owns the screen. With dependencies installed, run `npm run storybook` from the corresponding directory.

| Directory | Port | Where to look |
| --- | --- | --- |
| `apps/web` | 6176 | Open a feature such as Community, then Screens, Flows or Parts. Foundations, Components and Patterns follow the features. |
| `apps/community-wizard` | 6177 | Open Wizard for setup journeys, individual pages and setup controls. |

The [coverage map](coverage-map.md) lists useful interactions, explains which examples use simulated data and shows how to count stories from both builds. Check the running app before treating a story as launch behavior. A family can include both mounted controls and proposed states.

The sidebar marks examples within mixed families. For instance, VerifySheet uses the palm scan in the app and labels the proposed ID screens separately. The five-tab navigation belongs to the app. The four-tab version belongs to the kit. Labels change how entries appear in the sidebar. Search, Paper references and bookmarks still use the original titles and IDs.

## Add a web story

1. Find the component the app actually mounts. Add a distinct state to its existing family where possible. Use the same responsive story at narrow and wide widths unless the interaction changes.
2. Put new `*.stories.tsx` files beside the source under `src/`. Render the production route or component. Supply local data and simulate service or device responses at the boundary. Describe what the fixture replaces. Keep story and test helpers out of production imports.
3. Give the default export a literal `Feature/Tier/Name` title and exactly one tier tag. Register a new feature or shared group in [the sidebar order](../../.storybook/preview.tsx). Shared web stories such as `Components/Feedback/ActivityProgressHeader` use `part`. The web catalog also imports the vendored kit.
4. Give each state a stable named export. Keep existing IDs and bookmarks when moving a family. See the pinned `id` in [Community song feed](../../src/shell/community-home.stories.tsx). Update [Paper references](coverage-map.md#maintain-paper-references) and check consumers of the story ID before renaming an export.

| Tier | Tag | What to exercise |
| --- | --- | --- |
| Screens | `screen` | A route or shell with its own page structure |
| Flows | `flow` | A multi-step journey through a page. Exercise success and failure with `play`. The checker requires at least one play function per flow file. Review both paths. |
| Parts | `part` | A fragment that relies on its host page for document structure |

Keep `a11y.test` set to `"error"`. For screens and flows, the preview runs `landmark-one-main`, `page-has-heading-one` and `region` on the document. Only fragments leave those rules to the host.

Screens and flows must keep the addon active. Avoid `a11y.disable`, `a11y.test` set to `"off"` and `globals.a11y.manual`. Write `parameters`, `globals` and `a11y` as inline object literals with explicit keys. The checker reads the story file alone and rejects spreads, shorthand, variables and dynamic keys there.

## Check layout and language separately

Start with the product default, dark. Explicit light and system themes, forced LTR and RTL, and document locales including Chinese and pseudo are regression checks. Auto direction follows the document locale. Changing the document language alone gives no evidence that product text changed.

For a Canvas story without a play function, choose Arabic copy (partial) under App copy. Try Saving Step under `Community/Parts/Pending songs`. The saving message switches to Arabic while the surrounding fixture stays English. This option affects words read at mount. It leaves imports and later requests in the story’s original language. Story copy restores the story’s own language. An explicit language in the URL takes precedence. Docs and stories with play functions keep their own copy so their interaction checks run in the language they expect.

Search for Arabic in the web sidebar. Try Opening Arabic under `Community/Flows/Sign in` for the dialog and Cancel button, or Visitor Arabic under `Community/Screens/Community song feed` for the post menu. Only some strings have Arabic copy. Leave English play checks on their original language.

To add an Arabic case for a component that reads the app language, follow [OpeningArabic](../../src/live/sign-in-sheet.stories.tsx). Import `inArabic` from [the story language helper](../../test/story-language.ts) and set `beforeEach: inArabic` on that export alone. It sets `lang=ar` on the preview URL and returns a cleanup function that restores the previous URL. If combining hooks, return cleanup for each one. Never persist the language or set it for the whole family.

Assert the translated text or accessible name and the direction of the localized element. Switch back to the English case and check that its URL and copy return. For a component that accepts a locale directly, see [PlaybackFailureArabic](../../src/shell/post-parts.stories.tsx). It checks an Arabic error inside an LTR document.

## Check a change

Run these from `apps/web`.

```sh
npm run check:ui:stories
npm run check:ui:tokens
npm run check:storybook:imports
npm run check:storybook:boards
```

These check titles, tags and accessibility settings, raw hex outside the token exemptions, import boundaries and recorded board references. The import check follows the client and live entry points and allows specific fixture helpers. Reaching a production JSX module alone cannot establish which component rendered. See [browser checks](coverage-map.md#browser-checks) for interaction and accessibility evidence.
