import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { alias, dedupe } from "../vite.shared.ts";

export default defineConfig({
  plugins: [tailwindcss(), solid({ ssr: false })],
  resolve: { alias, dedupe },
});
