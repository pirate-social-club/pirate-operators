import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { alias, dedupe } from "./vite.shared.ts";

const rootDir = fileURLToPath(new URL("./src/shell/names", import.meta.url));
const outDir = fileURLToPath(new URL("./dist/member-preview", import.meta.url));

export default defineConfig({
  root: rootDir,
  base: "/",
  plugins: [tailwindcss(), solid()],
  resolve: { alias, dedupe },
  build: {
    outDir,
    emptyOutDir: true,
    target: "es2022",
    assetsDir: "assets",
    rollupOptions: {
      input: resolve(rootDir, "member-preview.html"),
    },
  },
});
