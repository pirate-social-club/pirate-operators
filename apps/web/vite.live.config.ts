import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { alias, dedupe } from "./vite.shared.ts";
import { buildNamedFiles } from "./scripts/lib/build-named-files.ts";

/** Pages whose code is fetched ahead of its use, most of them because their
 * address alone says that it is needed. */
const PAGE_CODE = {
  composer: "./src/live/composer-feature.tsx",
  dance: "./src/live/dance-pages.tsx",
  wallet: "./src/live/rewards.tsx",
  home: "./src/media/home-feed.tsx",
  signin: "./src/live/sign-in-sheet.tsx",
  community: "./src/shell/community-feed-page.tsx",
  songs: "./src/shell/songs-page.tsx",
  song: "./src/shell/song-page.tsx",
  notifications: "./src/shell/live-notifications-page.tsx",
  profile: "./src/shell/profiles/profile-pages.tsx",
};

/** Exports available from src/design-system-home.ts so Wave 1 never pulls the
 * off-Home UI primitives in src/design-system.ts. */
const HOME_UI_SYMBOLS = new Set([
  "AppHeader",
  "Avatar",
  "Button",
  "CommunityAvatar",
  "IconArrowLeft",
  "IconBell",
  "IconBroadcast",
  "IconButton",
  "IconChatCircleDots",
  "IconCheck",
  "IconDotsThree",
  "IconGearSix",
  "IconGift",
  "IconHouse",
  "IconList",
  "IconMicrophoneStage",
  "IconMusicNote",
  "IconPlay",
  "IconPlaylist",
  "IconShareNetwork",
  "IconUploadSimple",
  "IconVideoCamera",
  "IconWallet",
  "IconWarningCircle",
  "IconX",
  "MobilePageHeader",
  "Skeleton",
  "Spinner",
  "Toaster",
  "Type",
  "buttonVariants",
  "cn",
  "createMediaQuery",
  "toast",
]);

const APP_SHARED = [
  "/apps/web/src/live/api.ts",
  "/apps/web/src/ui/error-state.tsx",
  "/apps/web/src/shell/routing.ts",
  "/apps/web/src/shell/reference/profile-avatar.tsx",
  "/apps/web/src/shell/playback-access.ts",
  "/apps/web/src/shell/fallback-name.ts",
  "/packages/community-media/contracts.ts",
  "/apps/web/src/ui/readable-error.ts",
  "/apps/web/src/live/session-recheck.ts",
  "/apps/web/src/live/chain-wait.ts",
  "/apps/web/src/ui/list-skeleton.tsx",
  "/apps/web/src/live/early-read.ts",
];

const HOME_SHARED = [
  "/apps/web/src/media/client.ts",
  "/packages/community/public-report.ts",
  "/apps/web/src/shell/reference/community-share.ts",
  "/apps/web/src/media/post-labels.tsx",
  "/apps/web/src/media/video-moderation.tsx",
];

/** Redirects Wave-1 symbols imported through design-system.ts to
 * design-system-home.ts during the live build so off-Home kit modules stay in
 * lazy chunks without rewriting every caller. */
function splitDesignSystem(): Plugin {
  return {
    name: "pirate-split-design-system",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      if (
        !code.includes("design-system.ts") ||
        id.endsWith("/design-system.ts") ||
        id.endsWith("/design-system-home.ts")
      )
        return null;
      let changed = false;
      const next = code.replace(
        /import\s*\{([^}]+)\}\s*from\s*(["'])([^"']*\/design-system\.ts)\2\s*;?/g,
        (full, rawSpecs: string, quote: string, specPath: string) => {
          const homeSpecs: string[] = [];
          const extraSpecs: string[] = [];
          for (const part of rawSpecs.split(",")) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            const noType = trimmed.replace(/^type\s+/, "");
            const imported = noType.split(/\s+as\s+/)[0]!.trim();
            if (HOME_UI_SYMBOLS.has(imported)) homeSpecs.push(trimmed);
            else extraSpecs.push(trimmed);
          }
          if (!homeSpecs.length) return full;
          changed = true;
          const homePath = specPath.replace(
            /design-system\.ts$/,
            "design-system-home.ts",
          );
          const lines = [
            `import { ${homeSpecs.join(", ")} } from ${quote}${homePath}${quote};`,
          ];
          if (extraSpecs.length)
            lines.push(
              `import { ${extraSpecs.join(", ")} } from ${quote}${specPath}${quote};`,
            );
          return lines.join("\n");
        },
      );
      return changed ? { code: next, map: null } : null;
    },
  };
}

/** Builds early-reads.ts as a file of its own and names it first in the page,
 * so that it runs without waiting for the application. The files of those pages
 * stand on it, less the ones the application brings itself. */
function earlyReads(): Plugin {
  const id = fileURLToPath(new URL("./src/live/early-reads.ts", import.meta.url));
  const service = fileURLToPath(new URL("./src/live/member-service.ts", import.meta.url)) + "?early";
  return {
    name: "pirate-early-reads",
    apply: "build",
    enforce: "pre",
    // Bundle the same policy into the async script. Sharing a chunk here
    // would make its first requests wait for another module to arrive.
    resolveId(source, importer) {
      if (importer === id && source === "./member-service.ts") return service;
      if (importer === service && source === "../../../../packages/community/member-reads.ts")
        return fileURLToPath(new URL("../../packages/community/member-reads.ts", import.meta.url)) + "?early";
      if (importer === service && source === "../../../../packages/community/named-host.ts")
        return fileURLToPath(new URL("../../packages/community/named-host.ts", import.meta.url)) + "?early";
    },
    buildStart() {
      this.emitFile({ type: "chunk", id, name: "early-reads" });
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, { bundle, chunk }) {
        const fileOf = (module: string) => Object.values(bundle ?? {}).find(
          (output) => output.type === "chunk" && output.facadeModuleId === module,
        )?.fileName;
        const file = fileOf(id);
        if (!file) throw new Error("early_reads_missing");
        /** This file and every one it cannot run without. */
        const withImports = (name: string | undefined, found = new Set<string>()): Set<string> => {
          const output = name === undefined || found.has(name) ? undefined : bundle?.[name];
          if (output?.type !== "chunk") return found;
          found.add(output.fileName);
          for (const next of output.imports) withImports(next, found);
          return found;
        };
        if (withImports(file).size !== 1) throw new Error("early_reads_must_be_standalone");
        const own = withImports(chunk?.fileName);
        const code = Object.fromEntries(Object.entries(PAGE_CODE).map(([name, path]) => {
          const files = withImports(fileOf(fileURLToPath(new URL(path, import.meta.url))));
          return [`data-code-${name}`, [...files].filter((next) => !own.has(next)).join(" ")];
        }).filter(([, files]) => files));
        return [{ tag: "script", attrs: { type: "module", async: true, src: `/${file}`, ...code }, injectTo: "head-prepend" }];
      },
    },
  };
}

export default defineConfig({
  root: "src/live",
  base: "/",
  plugins: [splitDesignSystem(), tailwindcss(), solid(), earlyReads(), buildNamedFiles()],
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
            {
              name: "app-shared",
              test: (id: string) => APP_SHARED.some((suffix) => id.endsWith(suffix)),
            },
            {
              name: "home-shared",
              test: (id: string) => HOME_SHARED.some((suffix) => id.endsWith(suffix)),
            },
          ],
        },
      },
    },
  },
});
