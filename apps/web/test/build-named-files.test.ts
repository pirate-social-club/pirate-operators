import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import { buildNamedFiles } from "../scripts/lib/build-named-files.ts";

test("a build refuses a file under app/assets that it did not name itself", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "build-named-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.html"), '<script type="module" src="./page.js"></script>');
  await writeFile(join(root, "page.js"), 'import "./page.css"; import("./later.js"); console.log("page");');
  await writeFile(join(root, "page.css"), "body { color: red }");
  await writeFile(join(root, "later.js"), 'console.log("later");');
  await mkdir(join(root, "public/images"), { recursive: true });
  await writeFile(join(root, "public/images/ghost.svg"), "<svg/>");
  const run = () => build({ root, configFile: false, logLevel: "silent", plugins: [buildNamedFiles()],
    build: { outDir: "out", emptyOutDir: true, assetsDir: "app/assets", manifest: true } });
  await run();
  assert.equal((await readdir(join(root, "out/app/assets"))).length, 3);
  // Looks like a digest, and is none.
  await mkdir(join(root, "public/app/assets"), { recursive: true });
  await writeFile(join(root, "public/app/assets/photo-holiday1.svg"), "<svg/>");
  await assert.rejects(run(), /asset_not_named_by_build: app\/assets\/photo-holiday1\.svg/);
});
