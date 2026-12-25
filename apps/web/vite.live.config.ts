import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { alias, dedupe } from "./vite.shared.ts";
import { buildNamedFiles } from "./scripts/lib/build-named-files.ts";

/** Pages whose address alone says that their code is needed. */
const PAGE_CODE = {
  dance: "./src/live/dance-pages.tsx",
  wallet: "./src/live/rewards.tsx",
  home: "./src/media/home-feed.tsx",
};

/** Builds early-reads.ts as a file of its own and names it first in the page,
 * so that it runs without waiting for the application. The files of those pages
 * stand on it, less the ones the application brings itself. */
function earlyReads(): Plugin {
  const id = fileURLToPath(new URL("./src/live/early-reads.ts", import.meta.url));
  return {
    name: "pirate-early-reads",
    apply: "build",
    buildStart() {
      this.emitFile({ type: "chunk", id, name: "early-reads" });
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, { bundle, chunk }) {
        const fileOf = (module: string) => Object.values(bundle ?? {}).find(
          (output) => output.type === "chunk" && output.facadeModuleId === module,
        )?.fileName;
        const file = fileOf(id);
        if (!file) throw new Error("early_reads_missing");
        /** This file and every one it cannot run without. */
        const withImports = (name: string | undefined, found = new Set<string>()): Set<string> => {
          const output = name === undefined || found.has(name) ? undefined : bundle?.[name];
          if (output?.type !== "chunk") return found;
          found.add(output.fileName);
          for (const next of output.imports) withImports(next, found);
          return found;
        };
        const own = withImports(chunk?.fileName);
        const code = Object.fromEntries(Object.entries(PAGE_CODE).map(([name, path]) => {
          const files = withImports(fileOf(fileURLToPath(new URL(path, import.meta.url))));
          return [`data-code-${name}`, [...files].filter((next) => !own.has(next)).join(" ")];
        }).filter(([, files]) => files));
        const coreFont = Object.values(bundle ?? {}).find(
          (output) =>
            output.type === "asset" &&
            /(?:^|\/)InterVariable-core-[^/]+\.woff2$/.test(output.fileName),
        )?.fileName;
        return [
          { tag: "script", attrs: { type: "module", async: true, src: `/${file}`, ...code }, injectTo: "head-prepend" },
          ...(coreFont
            ? [{
                tag: "link",
                attrs: {
                  rel: "preload",
                  as: "font",
                  type: "font/woff2",
                  crossorigin: "",
                  href: `/${coreFont}`,
                },
                injectTo: "head" as const,
              }]
            : []),
        ];
      },
    },
  };
}

export default defineConfig({
  root: "src/live",
  base: "/",
  plugins: [tailwindcss(), solid(), earlyReads(), buildNamedFiles()],
  resolve: { alias, dedupe },
  build: {
    outDir: "../../dist/live",
    emptyOutDir: true,
    target: "es2022",
    assetsDir: "app/assets",
    manifest: true,
    modulePreload: { polyfill: false },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "output",
              test: /node_modules[\\/]mediabunny[\\/]/,
            },
          ],
        },
      },
    },
  },
});
