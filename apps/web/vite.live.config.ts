import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { alias, dedupe } from "./vite.shared.ts";
import { buildNamedFiles } from "./scripts/lib/build-named-files.ts";

/** Builds early-reads.ts as a file of its own and names it first in the page,
 * so that it runs without waiting for the application. */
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
      handler(_html, { bundle }) {
        const file = Object.values(bundle ?? {}).find(
          (output) => output.type === "chunk" && output.facadeModuleId === id,
        )?.fileName;
        if (!file) throw new Error("early_reads_missing");
        return [{ tag: "script", attrs: { type: "module", async: true, src: `/${file}` }, injectTo: "head-prepend" }];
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
