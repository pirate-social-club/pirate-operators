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
  ],
  resolve: { alias, dedupe },
  // The runner serves only JS and CSS assets, so images (the kit brand mark)
  // are inlined.
  build: {
    assetsInlineLimit: 65536,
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
