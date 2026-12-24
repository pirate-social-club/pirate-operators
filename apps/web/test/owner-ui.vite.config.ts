import { defineConfig, mergeConfig } from "vite";
import { resolve } from "node:path";
import live from "../vite.live.config.ts";

// These pages answer every request themselves, in place of `fetch`. The live
// page's early reads would leave before that is set up.
const plugins = live.plugins?.filter(
  (plugin) => !(plugin && "name" in plugin && plugin.name === "pirate-early-reads"),
);

export default mergeConfig(
  { ...live, plugins },
  defineConfig({
    root: "test",
    build: {
      outDir: "../../../.local/owner-ui-browser-20261111/browser-dist",
      rollupOptions: { input: resolve("test/owner-ui.fixture.html") },
    },
  }),
);
