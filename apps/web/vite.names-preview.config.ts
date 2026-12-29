import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { alias, dedupe } from "./vite.shared.ts";

const rootDir = fileURLToPath(new URL("./src/shell/names", import.meta.url));
const outDir = fileURLToPath(new URL("./dist/names-preview", import.meta.url));

export default defineConfig({
  root: rootDir,
  base: "/",
  plugins: [tailwindcss(), solid()],
  resolve: { alias, dedupe },
  build: {
    outDir,
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        index: resolve(rootDir, "preview.html"),
      },
    },
  },
});
