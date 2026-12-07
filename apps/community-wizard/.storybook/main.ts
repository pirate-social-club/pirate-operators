import type { StorybookConfig } from "storybook-solidjs-vite";

// Wizard catalog: Community setup pages built from the shared kit, one story
// per page of Paper's "Proposed · Simple setup" and "Proposed · Connect
// Telegram" sheets.
const config: StorybookConfig = {
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  addons: ["@storybook/addon-a11y"],
  framework: {
    name: "storybook-solidjs-vite",
    options: { builder: { viteConfigPath: ".storybook/vite.config.ts" } },
  },
};

export default config;
