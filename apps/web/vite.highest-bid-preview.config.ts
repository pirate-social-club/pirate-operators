import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { alias, dedupe } from "./vite.shared.ts";

const webDir = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
  root: webDir, base: "/", plugins: [tailwindcss(), solid()], resolve: { alias, dedupe },
  build: {
    outDir: fileURLToPath(new URL("./dist/highest-bid-preview", import.meta.url)),
    emptyOutDir: true, target: "es2022", assetsDir: "assets",
    rollupOptions: { input: resolve(webDir, "highest-bid-preview.html") },
  },
});
