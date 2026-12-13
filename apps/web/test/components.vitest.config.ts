import { defineConfig } from "vitest/config";
import solid from "@solidjs/vite-plugin";
import { alias, dedupe } from "../vite.shared.ts";

const solidUiSource = "./node_modules/@pirate/web-solid-ui/src";

export default defineConfig({
  plugins: [solid({ ssr: false, dev: true })],
  resolve: { alias, dedupe },
  test: {
    maxWorkers: 4,
    fileParallelism: true,
    projects: [
      {
        extends: true,
        test: {
          name: "app-components",
          setupFiles: ["./test/solid-cleanup.ts"],
          environment: "jsdom",
          include: ["test/*.test.tsx", "test/reference-machines/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "vendored-ui",
          environment: "jsdom",
          // Native ESM imports in the worker must resolve Solid's DOM runtime
          // for Kobalte to mount its portalled menus and dialogs.
          execArgv: ["--conditions=browser", "--conditions=development"],
          setupFiles: ["./test/solid-cleanup.ts", `${solidUiSource}/test/setup.ts`],
          include: [
            `${solidUiSource}/patterns/engagement/vertical-feed/vertical-feed.test.tsx`,
            `${solidUiSource}/components/data-display/avatar/avatar.test.tsx`,
            `${solidUiSource}/patterns/engagement/community-avatar/community-avatar.test.tsx`,
          ],
          exclude: [],
        },
      },
    ],
  },
});
