import { fileURLToPath } from "node:url";
import type { AliasOptions } from "vite";

// The vendored kit (@pirate/web-solid-ui) ships source that imports its own
// `@/` alias, so the consumer maps that alias to the package's src directory,
// as apps/web does. Wizard code outside src/setup never uses `@/`.
const kitSource = fileURLToPath(new URL("./node_modules/@pirate/web-solid-ui/src/", import.meta.url));
export const alias: AliasOptions = [{ find: /^@\//, replacement: kitSource }];
export const dedupe = ["solid-js", "@solidjs/web"];
