import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

test("all wizard screens, parts and stories use the design system facade", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const violations: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (file === "design-system.ts" || !/\.[jt]sx?$/.test(file)) continue;
    const source = readFileSync(join(src, file), "utf8");
    for (const { fileName } of ts.preProcessFile(source).importedFiles) {
      if (fileName.startsWith("@/") || /^@pirate\/web-solid-ui(?:\/|$)/.test(fileName))
        violations.push(`${file} must import ${fileName} through src/design-system.ts`);
    }
  }
  assert.deepEqual(violations, []);
});
