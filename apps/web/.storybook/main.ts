import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StorybookConfig } from "storybook-solidjs-vite";
import type { PluginOption } from "vite";
import remarkGfm from "remark-gfm";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..").replaceAll(
  "\\",
  "/",
);
const STORY_FILE_PATTERN = /\.stories\.(?:js|jsx|mjs|ts|tsx)$/;
const PLANNED_TAG_PATTERN = /\btags\s*:\s*\[[^\]]*["']planned["']/;

function listLaunchAppStories(rootDir: string, relative = ""): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(resolve(rootDir, relative), {
    withFileTypes: true,
  })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...listLaunchAppStories(rootDir, rel));
    } else if (STORY_FILE_PATTERN.test(entry.name)) {
      const source = readFileSync(resolve(rootDir, rel), "utf8");
      if (!PLANNED_TAG_PATTERN.test(source)) {
        results.push(`../src/${rel}`);
      }
    }
  }
  return results;
}

const appStories =
  process.env.STORYBOOK_LAUNCH_ONLY === "1"
    ? listLaunchAppStories(resolve(appRoot, "src"))
    : ["../src/**/*.stories.@(js|jsx|mjs|ts|tsx)"];
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Narrow storybook-solidjs-vite's docgen plugin to app sources, catalog fixture
// components and the vendored design-system kit. Without this filter, Vite runs
// TypeScript 6 component-meta extraction on 150+ third-party node_modules JSX
// files (such as @kobalte/core), mutating the TS program on every file and
// triggering heap-pressure recycles during `npm run build-storybook`.
const DOCGEN_INCLUDE = [
  new RegExp(`^${escapeRegExp(appRoot)}/(?:src|test)/.*\\.(?:tsx|jsx)$`),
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

// Unified catalog on the reviewed pirate-web-solid model: the app's stories
// and the vendored design system that backs them in one place, so a token
// can be reviewed on its Foundations page and in the screens that use it.
// The vendored package keeps its own .storybook inside the tarball for
// isolated review; this is the source of truth for the product catalog.
// The addon-docs lock is the pinned proposal the storybook lane prepared;
// versions match the vendored package's own devDependencies.
const config: StorybookConfig = {
  stories: [
    ...appStories,
    "../node_modules/@pirate/web-solid-ui/src/**/*.stories.@(js|jsx|mjs|ts|tsx)",
    "../node_modules/@pirate/web-solid-ui/src/**/*.mdx",
  ],
  addons: [
    {
      name: "@storybook/addon-docs",
      options: {
        mdxPluginOptions: {
          mdxCompileOptions: {
            remarkPlugins: [remarkGfm],
          },
        },
      },
    },
    "@storybook/addon-a11y",
  ],
  staticDirs: ["../src/live/public", "./public"],
  framework: {
    name: "storybook-solidjs-vite",
    options: {
      builder: {
        viteConfigPath: ".storybook/vite.config.ts",
      },
    },
  },
  // storybook-solidjs-vite enables the experimental componentsManifest debugger
  // by default, which instantiates a second non-watch SolidComponentMetaManager
  // (two extra TS6 LanguageServices) concurrently with Vite's docgen plugin.
  // Docs and Controls read __docgenInfo from the scoped Vite plugin above.
  features: {
    componentsManifest: false,
  },
  async viteFinal(viteConfig) {
    scopeSolidComponentMetaPlugin(viteConfig.plugins);
    return viteConfig;
  },
};

export default config;
