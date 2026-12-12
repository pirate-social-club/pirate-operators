import type { Preview } from "storybook-solidjs-vite";
import { createDecorator } from "storybook-solidjs-vite";
import "./catalog.css";

// Adapted from apps/web/.storybook/preview.tsx at 86d9a0bd.
// Screens and flows own document structure: a flow is a journey through a
// route-level view. Parts and the vendored Components and Patterns are
// fragments, so their host page owns these three document rules.
const PAGE_LEVEL_A11Y_RULES = [
  "landmark-one-main",
  "page-has-heading-one",
  "region",
];

const withDocumentA11yScope = createDecorator((Story, context) => {
  const ownsPage =
    (context.tags?.includes("screen") || context.tags?.includes("flow")) ?? false;
  const current = context.parameters.a11y ?? {};
  const config = current.config ?? {};
  const currentRules = Array.isArray(config.rules) ? config.rules : [];
  context.parameters.a11y = {
    ...current,
    // axe's document rules select from html. Scope screens and flows to the
    // document; fragments keep Storybook's body scope because their host page
    // owns them.
    ...(ownsPage ? { context: document.documentElement } : {}),
    config: {
      ...config,
      rules: [
        ...currentRules.filter((rule) => !PAGE_LEVEL_A11Y_RULES.includes(rule.id)),
        ...PAGE_LEVEL_A11Y_RULES.map((id) => ({ id, enabled: ownsPage })),
      ],
    },
  };
  return Story();
});

const preview: Preview = {
  decorators: [withDocumentA11yScope],
  parameters: {
    options: { storySort: { order: ["Wizard", ["Screens", ["Community preview", ["Setup", "Options", "Recovery"]], "Flows", "Parts"]] } },
    layout: "fullscreen",
    viewport: { defaultViewport: "desktop" },
    a11y: { test: "error" },
  },
};

export default preview;
