import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installationEntryPoints, isShippedSource } from "../harness/linux-full-target/build-local-installation.ts";
import { contractArtifacts, inlineModules, operatorCommands, operatorToolFiles }
  from "../harness/linux-full-target/operator-tools.ts";

const root = join(import.meta.dirname, "..");
async function walk(folder: string): Promise<string[]> {
  const rows = await readdir(join(root, folder), { withFileTypes: true });
  return (await Promise.all(rows.map(row => {
    const path = folder ? `${folder}/${row.name}` : row.name;
    return ["node_modules", ".git", "out"].includes(row.name) ? [] : row.isDirectory() ? walk(path) : [path];
  }))).flat();
}

test("the operator tools hold every guide command, its imports and the files it reads by path", async t => {
  const analysis = await mkdtemp(join(tmpdir(), "operator-tools-")), tracked = await walk("");
  t.after(() => rm(analysis, { recursive: true, force: true }));
  const rows = await operatorToolFiles(root, tracked, "/contracts", analysis);
  const files = new Map(rows.map(row => [row.output, row.source]));
  assert.equal(files.size, rows.length);
  for (const path of [...operatorCommands, ...inlineModules, "harness/managed-worker-prebundle.ts",
    "harness/launch-evidence-capture.ts", "harness/launch-journal-values.ts", "harness/enrollment-bootstrap-review.ts",
    "docs/self-hosting/shared-contracts-6343.v1.json",
    "harness/managed-install-dependencies.ts", "apps/managed-moderation/alchemy.run.ts", "apps/managed-moderation/encrypted-state.ts",
    "apps/managed-moderation/package-lock.json", "apps/community-wizard/package-lock.json", "package-lock.json",
    "contracts/LearningResultsV5.sol", "contracts/dance/DanceVerdictsV2.sol", "packages/community/schema/hosted-enrollment.sql",
    "docs/self-hosting/launch-contracts.md"]) assert.equal(files.get(path), join(root, path), path);
  for (const path of contractArtifacts) assert.equal(files.get("out/" + path), "/contracts/" + path);
  for (const path of ["node_modules/viem/package.json", "node_modules/esbuild/package.json", "apps/community-wizard/node_modules/@infisical/sdk/package.json",
    "apps/community-wizard/node_modules/.package-lock.json", "apps/community-wizard/node_modules/alchemy/package.json"])
    assert(files.has(path), path);
  // esbuild runs on the operator machine, and the copy keeps this mode.
  assert((await stat(files.get("node_modules/@esbuild/linux-x64/bin/esbuild")!)).mode & 0o111);
  assert.equal(files.get("bin/node"), process.execPath);
  assert(!rows.some(row => /^(test|\.git)\//.test(row.output)));
  await assert.rejects(operatorToolFiles(root, tracked.filter(path => path !== "harness/launch-cli.ts"), "/contracts", analysis),
    { code: "operator_tools_untracked_input" });
});

test("the server release does not select the operator commands", () => {
  const entries = installationEntryPoints("web2-first-song/1").map(row => row.source);
  assert(operatorCommands.every(path => !entries.includes(path) && !isShippedSource(path)));
});
