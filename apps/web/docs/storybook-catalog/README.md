# Storybook of the community site

This app owns its Storybook, its settings and its checks. A story imports the component that the app imports, and the app never imports a story. Made-up data goes in at the edge, as state or as a simulated answer. It does not replace markup. A screen story should render the real route with such data, so that the Storybook shows what the app shows.

[The coverage map](coverage-map.md) says how the stories belong to the Paper designs and which of them the site does not have yet.

## Sidebar

The sidebar groups stories by feature, with one place for each, and orders the tiers under it:

    Studying / Screens / Route
    Studying / Parts / Surface

The shared tiers of the design system follow the features, because they belong to no single one:

    Foundations / Components / Patterns

## Tiers

Every story file has exactly one of these tags, and `npm run check:ui:stories` fails if one breaks the rules:

- `screen` is a whole page, or the shell that a router fills. It owns the structure of the page, so it must not switch off the three page rules of axe: `landmark-one-main`, `page-has-heading-one` and `region`. If it needs them off, it is a part.
- `flow` is a journey through a page in several steps. The same three rules apply. A flow plays the good case and at least one failure. The script only checks that one story has a play function; a reviewer checks the rest.
- `part` is a component of one feature, below a page. The page around it owns those three rules, so the preview switches them off here.

A screen or flow must not switch off the accessibility check: no `a11y.disable`, no `a11y.test: "off"` and no `globals.a11y.manual`. Each of them skips every rule for that story. Only a part may do this. In a screen or flow, write `parameters`, `globals` and `a11y` in place as object literals, without spreads, shorthands, variables or computed keys other than strings. The script cannot see through any other form and reports it. It reads only the story file, so it does not notice settings that come from another module. Keep `a11y: { test: "error" }` in the preview: a violation is a failure.

The script also reads the title and compares it with the order in `.storybook/preview.tsx`. The title of an app story is Feature/Tier/Name. The tier, `Screens`, `Flows` or `Parts`, must agree with the tag, and the feature must be in the order, so add a new feature there with its first story. A shared story under Foundations, Components or Patterns belongs to one of the groups listed there and is always a `part`. A title that the script cannot read is a failure.

To place a story, ask first what it is, then which feature it belongs to, then what the component is called.

## Review

The toolbar sets the theme, the direction and the language of the document. The site is dark only, so review its stories in dark. The light theme is there for the shared kit. Look at every state from left to right and from right to left. The language setting changes only the language and direction of the document. It does not show whether a text is translated.

The Foundations pages come from the kit and show its colors, type, spacing, radius, elevation, icons and motion.

## Commands

From `apps/web`:

```sh
npm run storybook                     # on port 6176
npm run build-storybook               # into storybook-static
npm run check:ui:stories              # tags and titles
npm run check:ui:tokens               # no hex colors in the source
npm run check:storybook:imports       # stories show what the app imports
npm run check:storybook:boards        # stories named for the Paper boards exist
npm run check:storybook:interactions  # chosen stories in Chromium, needs the build
npm run check:storybook:paper         # linked Paper components, needs both builds
```

The import check follows the imports from the entries of the community site and of the example site. It refuses a story that shows something neither of them reaches, unless its list names the module as test support or planned work. It also refuses an import of the kit that does not go through `src/design-system.ts`. It reads code only, so it cannot tell that a component is really on a page.

The token check refuses hex colors outside the files that its script names, with a reason for each.

The interaction check opens a fixed list of stories in Chromium. It fails if a story's play function fails, if axe reports a violation or if an Arabic story is wider than the screen, and it tries dialogs, menus, seeking, playback errors and joining itself. A new story is not in it until you add it to `scripts/storybook/check-interactions.mjs`.

`npm run audit:storybook` opens the whole Storybook, or the stories given with `--stories`, at a phone and a desktop width, and writes screenshots and a report into a new folder. `--matrix` adds themes, directions and languages, with `accessibility`, `locales`, `system`, `smoke` or `full`. It needs a running Storybook on this computer and these options: `--base-url`, `--out`, `--source-ref` with the full commit, `--source-seal` with the SHA-256 of a list of the source files, `--browser-executable` with an absolute path, and `--browser-sha256`. The report repeats the commit and the seal; it does not check them.
