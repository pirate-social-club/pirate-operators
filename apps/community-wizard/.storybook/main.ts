import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StorybookConfig } from "storybook-solidjs-vite";
import type { PluginOption } from "vite";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..").replaceAll(
  "\\",
  "/",
);
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Narrow storybook-solidjs-vite's docgen plugin to wizard sources and the
// vendored design-system kit, matching apps/web/.storybook/main.ts so TypeScript
// component-meta extraction does not scan third-party node_modules JSX files.
const DOCGEN_INCLUDE = [
  new RegExp(`^${escapeRegExp(appRoot)}/src/.*\\.(?:tsx|jsx)$`),
  /\/node_modules\/@pirate\/web-solid-ui\/src\/.*\.(?:tsx|jsx)$/,
];
const DOCGEN_EXCLUDE = [
  /\.stories\.(?:tsx|jsx|ts|js)$/,
  /\.(?:test|spec|browser)\.(?:tsx|jsx)$/,
  /\?/,
];

function shouldExtractDocgen(id: string): boolean {
  const normalized = id.replaceAll("\\", "/");
  if (DOCGEN_EXCLUDE.some((pattern) => pattern.test(normalized))) return false;
  return DOCGEN_INCLUDE.some((pattern) => pattern.test(normalized));
}

function scopeSolidComponentMetaPlugin(
  plugins: PluginOption[] | undefined,
): void {
  if (!Array.isArray(plugins)) return;
  for (const item of plugins) {
    if (Array.isArray(item)) {
      scopeSolidComponentMetaPlugin(item);
      continue;
    }
    if (!item || typeof item !== "object" || !("name" in item)) continue;
    if (item.name !== "storybook:solid-component-meta" || !item.transform) {
      continue;
    }
    if (typeof item.transform === "function") {
      const original = item.transform;
      item.transform = function scopedTransform(code, id, options) {
        if (!shouldExtractDocgen(id)) return null;
        return original.call(this, code, id, options);
      };
    } else if (
      typeof item.transform === "object" &&
      typeof item.transform.handler === "function"
    ) {
      const original = item.transform.handler;
      item.transform = {
        ...item.transform,
        filter: {
          ...item.transform.filter,
          id: {
            include: DOCGEN_INCLUDE,
            exclude: DOCGEN_EXCLUDE,
          },
        },
        handler(code, id, options) {
          if (!shouldExtractDocgen(id)) return null;
          return original.call(this, code, id, options);
        },
      };
    }
  }
}

// The wizard owns its screens, interactive journeys and setup-specific parts.
// Shared kit documentation lives in the web catalog.
const config: StorybookConfig = {
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  addons: ["@storybook/addon-a11y"],
  framework: {
    name: "storybook-solidjs-vite",
    options: { builder: { viteConfigPath: ".storybook/vite.config.ts" } },
  },
  features: {
    componentsManifest: false,
  },
  async viteFinal(viteConfig) {
    scopeSolidComponentMetaPlugin(viteConfig.plugins);
    return viteConfig;
  },
};

export default config;
