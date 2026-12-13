import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { alias, dedupe } from "./vite.shared.ts";

export default defineConfig({
  base: "/",
  plugins: [tailwindcss(), solid()],
  resolve: { alias, dedupe },
  build: {
    outDir: "dist/listener-client",
    emptyOutDir: true,
    manifest: true,
    assetsDir: "app/assets",
    modulePreload: false,
    target: "es2022",
    rolldownOptions: {
      // This module contains only re-exports. Omit unused UI modules from the public release.
      treeshake: {
        moduleSideEffects: (id) => !id.endsWith("/src/design-system.ts"),
      },
      input: {
        entry: "src/listener/entry.tsx",
      },
    },
  },
});
