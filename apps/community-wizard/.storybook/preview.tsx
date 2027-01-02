import type { Preview } from "storybook-solidjs-vite";
import { createDecorator } from "storybook-solidjs-vite";
import "../src/setup/setup.css";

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

type DirectionMode = "auto" | "ltr" | "rtl";
type WizardLocale = "en" | "ar";

const withWizardDocument = createDecorator((Story, context) => {
  const directionMode =
    (context.globals.direction as DirectionMode | undefined) ?? "auto";
  const locale = (context.globals.locale as WizardLocale | undefined) ?? "en";
  const direction =
    directionMode === "auto" ? (locale === "ar" ? "rtl" : "ltr") : directionMode;
  const root = document.documentElement;
  root.dir = direction;
  root.lang = locale;
  return Story();
});

const preview: Preview = {
  decorators: [withDocumentA11yScope, withWizardDocument],
  globalTypes: {
    direction: {
      name: "Direction",
      description: "Global text direction",
      defaultValue: "auto",
      toolbar: {
        icon: "transfer",
        items: [
          { value: "auto", title: "Auto" },
          { value: "ltr", title: "LTR" },
          { value: "rtl", title: "RTL" },
        ],
      },
    },
    locale: {
      name: "Locale",
      description: "Document language and direction smoke check",
      defaultValue: "en",
      toolbar: {
        icon: "globe",
        items: [
          { value: "en", title: "English" },
          { value: "ar", title: "Arabic" },
        ],
      },
    },
  },
  initialGlobals: {
    direction: "auto",
    locale: "en",
  },
  parameters: {
    options: {
      storySort: {
        order: [
          "Wizard",
          [
            "Screens",
            [
              "Setup",
              "Setup code",
              "Server progress",
              "ENS name",
              "Handshake name",
              "Handshake server approval",
              "Telegram",
              "Speech",
              "Settings",
              "Setup problems",
            ],
            "Flows",
            ["Community setup", "Independent connections"],
            "Parts",
            ["Setup", "Names in host setup", "Upgrade approval"],
          ],
        ],
      },
    },
    layout: "fullscreen",
    a11y: { test: "error" },
  },
};

export default preview;
