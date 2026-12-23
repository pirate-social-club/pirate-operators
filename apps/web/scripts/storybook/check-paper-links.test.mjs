import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { checkCatalog } from "./check-paper-links.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "paper-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "apps/web");
  mkdirSync(directory, { recursive: true });
  const write = (file, body) => writeFileSync(join(directory, file), body);
  write("tsconfig.json", JSON.stringify({ compilerOptions: {
    jsx: "preserve", moduleResolution: "bundler", paths: { "@/*": ["./*"] },
  } }));
  write("app.ts", "export const Footer = () => null;");
  write("kit.ts", "export const Footer = () => null;");
  write("barrel.ts", 'export { Footer } from "./app";');
  write("nav.stories.tsx", 'import { Footer as Nav } from "./app"; export const Phone = () => <Nav />;');
  return (source, type = "story") => checkCatalog(directory,
    [{ title: "Navigation", importPath: "./nav.stories.tsx", type }],
    { Footer: [source, "Navigation"] },
    ts,
  );
}

test("a barrel and an aliased story import can refer to the same component", (t) => {
  const check = fixture(t);
  assert.deepEqual(check("apps/web/barrel.ts"), []);
  assert.deepEqual(check("@/app"), []);
});

test("a different footer with the same export name does not count", (t) => {
  assert.match(fixture(t)("@/kit")[0], /must use Footer/);
});

test("a missing module and a docs-only family fail separately", (t) => {
  const check = fixture(t);
  assert.match(check("@/missing")[0], /missing as a value export/);
  assert.match(check("@/app", "docs")[0], /no indexed story/);
});
