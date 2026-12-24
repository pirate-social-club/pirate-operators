import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin } from "vite";

/** Browsers keep what lies under app/assets for a year, because its name changes
 * with its content. The build names its own files that way. A file copied there
 * from the public folder keeps the name it was given, so the build refuses it. */
export function buildNamedFiles(): Plugin {
  return {
    name: "pirate-build-named-files",
    apply: "build",
    async writeBundle({ dir }, bundle) {
      const names = await readdir(join(dir!, "app/assets"), { recursive: true, withFileTypes: true });
      for (const entry of names) {
        const file = join(entry.parentPath, entry.name).slice(dir!.length + 1);
        if (entry.isFile() && !Object.hasOwn(bundle, file)) this.error(`asset_not_named_by_build: ${file}`);
      }
    },
  };
}
