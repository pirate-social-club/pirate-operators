import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const web = new URL("../", import.meta.url);
const wizard = new URL("../community-wizard/", web);
const readJson = (url: URL) => JSON.parse(readFileSync(url, "utf8"));
const apps = [web, wizard].map((dir) => ({
  dir,
  packages: readJson(new URL("package-lock.json", dir)).packages,
}));

test("web and wizard lock a single compatible Solid toolchain", () => {
  for (const name of [
    "solid-js", "@solidjs/web", "@solidjs/signals", "@solidjs/compiler",
    "@solidjs/vite-plugin", "typescript", "@kobalte/core",
  ]) {
    const key = "node_modules/" + name;
    const version = apps[0].packages[key].version;
    for (const { dir, packages } of apps) {
      assert.equal(packages[key].version, version, dir.pathname + key);
      // Only runtime singletons must also be unique under transitive dependencies.
      if (!["solid-js", "@solidjs/web", "@solidjs/signals", "@kobalte/core"].includes(name)) continue;
      const copies = Object.keys(packages).filter((path) => path.endsWith("/" + key));
      assert.deepEqual(copies, [], "Nested " + name + " in " + dir.pathname);
    }
  }
});

test("both apps resolve the recorded UI archives and patch digests", () => {
  const digest = (file: URL) =>
    "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64");
  for (const item of readJson(new URL("vendor/PROVENANCE.json", web)).packages) {
    const file = new URL("vendor/" + item.tarball, web);
    assert.equal(digest(file), item.sha512, item.tarball);
    for (const patch of item.patches ?? [])
      assert.equal(digest(new URL(patch.path, web)), patch.sha512, patch.path);
    for (const { dir, packages } of apps) {
      const locked = packages["node_modules/" + item.name];
      assert.equal(locked.version, item.version);
      assert.equal(locked.integrity, item.sha512);
      assert.match(locked.resolved, /^file:/);
      assert.equal(new URL(locked.resolved.slice(5), dir).href, file.href);
    }
  }
});
