// Apply only the browser regressions covered by check:storybook:interactions.
// Fail closed if a new npm build moves, duplicates or changes a target. The
// package publishes both JSX and JS under content-hashed filenames.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [archive, target] = process.argv.slice(2);
const { packages } = JSON.parse(readFileSync(new URL("../vendor/PROVENANCE.json", import.meta.url)));
const source = packages.find((entry) => entry.name === "@kobalte/core").source;
const digest = "sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64");
if (digest !== source.integrity) throw new Error("Unexpected Kobalte source archive");
execFileSync("tar", ["-xzf", archive, "-C", target]);

function replaceOnce(directory, extension, before, after) {
  const folder = join(target, "package/dist", directory);
  const files = readdirSync(folder)
    .filter((file) => file.endsWith(extension))
    .map((file) => join(folder, file))
    .filter((file) => readFileSync(file, "utf8").includes(before));
  if (files.length !== 1) throw new Error("Expected one target for " + directory + extension);
  const text = readFileSync(files[0], "utf8");
  if (text.indexOf(before) !== text.lastIndexOf(before)) throw new Error("Ambiguous patch in " + files[0]);
  writeFileSync(files[0], text.replace(before, after));
}

for (const ext of [".js", ".jsx"]) {
  // Before registration the index is -1. Avoid calc(NaN%) on first render.
  replaceOnce(
    "slider",
    ext,
    "return context.state.getThumbPercent(index());",
    "const i = index();\n\t\treturn i < 0 ? 0 : context.state.getThumbPercent(i);",
  );

  // Keep keyboard focus out of the aria-hidden background.
  const selector = 'alwaysVisibleSelector: "[data-kb-top-layer], [data-live-announcer]"';
  for (const dir of ["dialog", "menu-sub-trigger"])
    replaceOnce(dir, ext, selector, selector + ",\n\t\tinert: true");

  // Allow the focus scope to restore the previous stop if a trigger unmounts.
  replaceOnce(
    "dialog",
    ext,
    "\t\t\te.preventDefault();\n\t\t\tcontext.triggerRef()?.focus({ preventScroll: true });",
    [
      "\t\t\tconst trigger = context.triggerRef();",
      "\t\t\tif (trigger?.isConnected) {",
      "\t\t\t\te.preventDefault();",
      "\t\t\t\ttrigger.focus({ preventScroll: true });",
      "\t\t\t}",
    ].join("\n"),
  );
}
