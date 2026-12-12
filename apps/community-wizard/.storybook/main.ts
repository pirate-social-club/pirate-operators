import type { StorybookConfig } from "storybook-solidjs-vite";

// The wizard owns its screens, interactive journeys and setup-specific parts.
// Shared kit documentation lives in the web catalog.
const config: StorybookConfig = {
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  addons: ["@storybook/addon-a11y"],
  framework: {
    name: "storybook-solidjs-vite",
    options: { builder: { viteConfigPath: ".storybook/vite.config.ts" } },
  },
};

export default config;
