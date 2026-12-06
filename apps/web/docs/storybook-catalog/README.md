# App-owned Storybook catalog

This app owns its catalog, configuration and audits. Stories import the same production components the app imports; the app never depends on story files. Fixtures supply presentation state and simulated boundary responses without replacing component markup, and screen stories should render the real route with data mocked at the data boundary so the catalog stays representative of production.

## Sidebar: feature-first

The sidebar groups by feature, because that is how a reviewer reaches for it: one place per feature, no duplicates. Under each feature the tiers order themselves:

    Studying / Screens / Route
    Studying / Parts  / Surface

The design system's shared tiers follow the features, since those are not tied to one feature:

    Foundations / Components / Patterns

## Tiers live in tags, enforced by script

The sidebar position carries no discipline; the metadata does. Every story file declares exactly one tier tag, and `npm run check:ui:stories` fails the build on violations:

- `screen`: a route-level view or a shell a router renders. A screen owns the page structure, so it must not disable the three page-level axe rules (`landmark-one-main`, `page-has-heading-one` and `region`); if it needs them off, it is a fragment and belongs to part.
- `flow`: a multi-step journey through a route-level view. Like a screen it owns the page structure, and the same three axe rules apply to it and may not be disabled. A flow-tagged file carries an interactive play through the happy path plus a failure state. The script can only check that one exported story has a play function; whether both paths are covered is for review.
- `part`: a feature-scoped component below screen level. Parts are fragments: the host page owns the three page-level axe rules, so the preview turns them off for parts.

A screen or flow also may not switch the accessibility addon off: no `a11y.disable`, no `a11y.test: "off"` and no `globals.a11y.manual`. Each of these makes the addon skip the story, so every axe rule would go unchecked. Only a part may opt out. In a screen or flow, write `parameters`, `globals` and `a11y` in place as object literals, without spreads, shorthands, variables or computed keys other than strings: the script cannot rule out an opt-out hidden in any other spelling, so it reports one. It reads only the story file, so settings imported from another module are invisible to it.

The script also reads each file's title from its default export and holds it to the sidebar order in `.storybook/preview.tsx`. An app story reads Feature/Tier/Name, its tier (Screens, Flows or Parts) agrees with its tag, and its feature is listed in the order. A feature that is not listed sinks below the design system in the sidebar, so add it to the order with its first story. A shared story under Foundations, Components or Patterns sits in one of the groups listed there and is always tagged `part`. A file whose default export carries no string title fails, and so does a preview whose order the script cannot read.

Pick the tier by asking what the story is, then name the feature, then the component: `Parts/Bookings/SlotPicker` becomes `Bookings/Parts/SlotPicker` in the sidebar. Keep `a11y: { test: "error" }`; violations are failures, not opt-outs.

## Review modes

The toolbars review everything the lock requires: theme (dark, light, system), direction (auto, LTR, RTL) and document locale (English, Arabic, Chinese, pseudo). Locale is a document-language and direction smoke check, not proof of translated product copy. A component is not locked until every state has a story reviewed in both themes and both directions. The vendored package's Foundations pages document the token sheet: colors, typography, spacing and sizing, radius and elevation, icons and motion.

## Existing tooling

From `apps/web`:

```sh
npm run storybook                # dev catalog on port 6176
npm run build-storybook          # static build
npm run check:storybook:imports  # production reachability audit
npm run check:ui:tokens          # raw-hex conformance over app source
npm run check:ui:stories         # tier-tag conformance over app stories
npm run audit:storybook          # exact-source-bound browser audit
```

The import checker traverses imports from actual client/live entrypoints and follows explicitly admitted fixture helpers; it rejects unreachable substitutes. The token checker fails on raw hex outside the named exemptions recorded in its script. Static reachability does not establish a mounted export or rendered parity; the browser audit and the behavior contract suite carry that load.
