import { readFileSync } from "node:fs";
import { defineConfig, normalizePath } from "vite";
import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { alias, dedupe } from "./vite.shared.ts";
const catalog = normalizePath(fileURLToPath(new URL("./src/catalog/", import.meta.url)));

export default defineConfig({
  plugins: [
    tailwindcss(),
    solid(),
    {
      name: "wizard-production-boundary",
      enforce: "pre",
      load(id) {
        const file = normalizePath(id.split("?")[0]);
        if (file.startsWith(catalog) || /\.stories\.[jt]sx?$/.test(file))
          this.error("Storybook fixtures cannot be imported by the installed wizard");
      },
    },
    {
      // The font's licence travels with the font.
      name: "wizard-font-licence",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "assets/Inter-OFL.txt",
          source: readFileSync(new URL("../web/src/styles/fonts/OFL.txt", import.meta.url), "utf8"),
        });
      },
    },
  ],
  resolve: { alias, dedupe },
  // The runner serves only JS, CSS and WOFF2 assets, so images (the kit brand
  // mark) stay inlined while WOFF2 font subsets remain external files under CSP.
  build: {
    assetsInlineLimit(filePath, content) {
      return !/\.woff2(?:$|\?)/i.test(filePath) && content.byteLength < 65536;
    },
    sourcemap: false,
    manifest: true,
    rollupOptions: {
      input: {
        wizard: fileURLToPath(new URL("./index.html", import.meta.url)),
        mossSigning: fileURLToPath(new URL("./moss-signing.html", import.meta.url)),
      },
    },
  },
});
