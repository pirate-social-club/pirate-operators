import type { Preview } from "storybook-solidjs-vite";
import { createDecorator } from "storybook-solidjs-vite";

import { directionOf } from "../src/locale.ts";

import "./catalog.css";

// Catalog composition from the reviewed pirate-web-solid unified catalog
// model: one place reviews a token on its Foundations page and in every
// screen that uses it, in dark and light, LTR and RTL. Tier order follows
// the recorded hierarchy: Flows (multi-step journeys), Screens (route-level
// views and shells), Parts (feature-scoped components), then the design
// system's Foundations, Components and Patterns.
type ThemeMode = "dark" | "light" | "system";
type DirectionMode = "auto" | "ltr" | "rtl";
type StorybookLocale = "en" | "ar" | "zh" | "pseudo";

const STORYBOOK_LANGUAGE_TAG: Record<StorybookLocale, string> = {
  en: "en",
  ar: "ar",
  zh: "zh-CN",
  pseudo: "en-XA",
};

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
        ...currentRules.filter((rule: { id: string }) => !PAGE_LEVEL_A11Y_RULES.includes(rule.id)),
        ...PAGE_LEVEL_A11Y_RULES.map((id) => ({ id, enabled: ownsPage })),
      ],
    },
  };
  return Story();
});

// Solid reads the language on mount. Remount only when the copy mode changes.
const arabicPreviews = new WeakSet<AbortSignal>();

const withAppDocument = createDecorator((Story, context) => {
  const mode = (context.globals.theme as ThemeMode | undefined) ?? "dark";
  const directionMode = context.globals.direction as DirectionMode;
  const locale = (context.globals.locale as StorybookLocale | undefined) ?? "en";
  const root = document.documentElement;
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  const useDark = mode === "dark" || (mode === "system" && prefersDark);
  const direction =
    directionMode === "auto" ? directionOf(locale) : directionMode;

  root.classList.toggle("light", !useDark);
  root.dataset.theme = useDark ? "dark" : "light";
  root.dir = direction;
  root.lang = STORYBOOK_LANGUAGE_TAG[locale] ?? "en";
  root.dataset.documentVersion = "2";

  // An incoming story can be imported before the current story unmounts.
  // Limit the URL override to rendering so imports cannot cache this locale.
  if (!arabicPreviews.has(context.abortSignal) || new URLSearchParams(location.search).has("lang")) {
    return Story();
  }
  const before = location.href;
  const url = new URL(before);
  url.search += (url.search ? "&" : "") + "lang=ar";
  history.replaceState(history.state, "", url);
  try {
    return Story();
  } finally {
    if (location.href === url.href) history.replaceState(history.state, "", before);
  }
});

const preview: Preview = {
  decorators: [withDocumentA11yScope, withAppDocument],
  beforeEach(context) {
    // Play assertions own their copy. Docs can share a URL across canvases.
    if (context.viewMode !== "story" || context.playFunction) return;
    const enabled = context.globals.appCopy === "ar";
    const signal = context.abortSignal;
    if (enabled === arabicPreviews.has(signal)) return;
    context.forceRemount = true;
    if (enabled) arabicPreviews.add(signal);
    else arabicPreviews.delete(signal);
  },
  globalTypes: {
    theme: {
      name: "Theme",
      description: "Product theme and contrast checks",
      defaultValue: "dark",
      toolbar: {
        icon: "mirror",
        items: [
          { value: "dark", title: "Dark (product)" },
          { value: "light", title: "Light (check)" },
          { value: "system", title: "System (check)" },
        ],
      },
    },
    direction: {
      name: "Direction",
      description: "Document direction for layout checks",
      defaultValue: "auto",
      toolbar: {
        icon: "transfer",
        items: [
          { value: "auto", title: "Auto (language)" },
          { value: "ltr", title: "Force LTR" },
          { value: "rtl", title: "Force RTL" },
        ],
      },
    },
    locale: {
      name: "Document language",
      description: "Set document language for layout checks only. App copy stays unchanged.",
      defaultValue: "en",
      toolbar: {
        icon: "globe",
        items: [
          { value: "en", title: "English layout" },
          { value: "ar", title: "Arabic layout" },
          { value: "zh", title: "Chinese layout" },
          { value: "pseudo", title: "Pseudo layout" },
        ],
      },
    },
    appCopy: {
      name: "App copy",
      description: "Preview available Arabic copy in Canvas stories without play functions. Other text stays unchanged.",
      toolbar: {
        items: [
          { value: "story", title: "Story copy" },
          { value: "ar", title: "Arabic copy (partial)", right: "Stories without play" },
        ],
      },
    },
  },
  initialGlobals: {
    appCopy: "story",
    theme: "dark",
    direction: "auto",
    locale: "en",
  },
  parameters: {
    layout: "fullscreen",
    a11y: { test: "error" },
    options: {
      storySort: {
        // Feature-first: one place per feature, tiers ordered inside it.
        // The design system's shared tiers follow. Tier discipline lives
        // in story tags enforced by scripts/ui/story-conformance.mjs, which
        // also reads this list: a title outside it fails the check.
        order: [
          "Studying", ["Screens", "Flows", "Parts"],
          "Karaoke", ["Screens", "Flows", "Parts"],
          "Wallet", ["Screens", "Flows", "Parts"],
          "Shell", ["Screens", "Flows", "Parts"],
          "Community", ["Screens", "Flows", "Parts"],
          "Dance", ["Screens", "Flows", "Parts"],
          "Telegram", ["Screens", "Flows", "Parts"],
          "Live", ["Screens", "Flows", "Parts"],
          "Foundations",
          ["Color", "Typography", "Spacing & Sizing", "Radius & Elevation", "Icons", "Motion"],
          "Components",
          ["Actions", "Forms", "Overlays", "Disclosure", "Feedback", "Data Display", "Media"],
          "Patterns",
          ["Forms", "Overlays", "Feedback", "Identity", "Engagement", "Layout", "Navigation"],
          "*",
        ],
      },
    },
  },
};

export default preview;
