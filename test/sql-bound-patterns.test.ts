import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

// D1 and Durable Object SQLite refuse a LIKE or GLOB pattern over 50 bytes, and
// Node's SQLite does not, so a bound pattern passes here and fails in service.
// Only a short literal is allowed; use a key range or substr() for the rest.
const limit = 50;

/** Every LIKE or GLOB whose pattern is not one short literal. */
function openPatterns(source: string) {
  const text = source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|\s)(\/\/|--)[^\n]*/g, "$1");
  const found: string[] = [];
  for (const match of text.matchAll(/\b(?:LIKE|GLOB)\b/g)) {
    const rest = text.slice(match.index + match[0].length);
    const literal = /^\s*'((?:[^'\n]|'')*)'(?!\s*\|\|)/.exec(rest)?.[1];
    if (literal !== undefined && !literal.includes("${") && Buffer.byteLength(literal) <= limit) continue;
    const line = text.slice(0, match.index).split("\n").length;
    found.push(`${line}: ${match[0]} ${rest.trim().slice(0, 40).replace(/\s+/g, " ")}`);
  }
  return found;
}

test("the guard sees bound, joined, templated, split and long patterns", () => {
  for (const sql of [
    "key LIKE ?",
    "key LIKE ?1",
    "key NOT LIKE :prefix",
    "guard_id GLOB\n        ?",
    "key LIKE 'tx:' || ?",
    "key LIKE ? || '%'",
    "key LIKE '${prefix}%'",
    "key LIKE ${pattern}",
    `key LIKE '${"a".repeat(limit)}%'`,
  ])
    assert.equal(openPatterns(sql).length, 1, sql);
  for (const sql of [
    "key LIKE 'tx:%' ORDER BY key",
    "name NOT GLOB 'sqlite_*'",
    `key LIKE '${"a".repeat(limit - 1)}%'`,
    "substr(key, 1, length(?1)) = ?1",
    "// Prefix match without LIKE: D1 refuses long LIKE patterns.",
    "/* limits LIKE patterns\n to 50 bytes */",
  ])
    assert.deepEqual(openPatterns(sql), [], sql);
});

test("no query in packages or services binds or builds a LIKE or GLOB pattern", async () => {
  const root = new URL("../", import.meta.url), found: string[] = [];
  let read = 0;
  for (const folder of ["packages", "services"])
    for (const file of await readdir(new URL(folder, root), { recursive: true })) {
      if (!/\.(ts|tsx|mts|js|mjs|sql)$/.test(file) || /(^|\/)(node_modules|dist)\//.test(file)) continue;
      read++;
      const source = await readFile(new URL(`${folder}/${file}`, root), "utf8");
      found.push(...openPatterns(source).map((place) => `${folder}/${file}:${place}`));
    }
  assert.ok(read > 500, `only ${read} files were read`);
  assert.deepEqual(found, []);
});
