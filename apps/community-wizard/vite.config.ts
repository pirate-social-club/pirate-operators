import { defineConfig } from "vite";
import {fileURLToPath} from "node:url";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { alias, dedupe } from "./vite.shared.ts";
export default defineConfig({
  plugins: [tailwindcss(), solid()],
  resolve: { alias, dedupe },
  // The runner serves only JS and CSS assets, so images (the kit brand mark)
  // are inlined.
  build: { assetsInlineLimit: 65536, sourcemap: false,manifest:true,rollupOptions:{input:{wizard:fileURLToPath(new URL("./index.html",import.meta.url)),mossSigning:fileURLToPath(new URL("./moss-signing.html",import.meta.url))}} },
});
