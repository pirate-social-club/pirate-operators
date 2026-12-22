// Run from the reviewed apps/web checkout. This command only builds and checks locally.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { parseListenerConfig } from "../src/listener/model.ts";
import {
  checkSource,
  refuseInheritedSource,
  sourceEnv,
} from "./lib/clean-source.ts";
import { verifyListenerArchive } from "./lib/listener-archive.ts";

refuseInheritedSource();

const { values, tokens } = parseArgs({
  tokens: true,
  options: {
    "canonical-origin": { type: "string" },
    "expected-community-id": { type: "string" },
    "source-commit": { type: "string" },
    "out-dir": { type: "string" },
  },
});
if (tokens.length !== Object.keys(values).length)
  throw new Error("duplicate_option");
const sourceCommit = values["source-commit"];
const outDir = values["out-dir"];
if (!sourceCommit || !/^[0-9a-f]{40}$/.test(sourceCommit))
  throw new Error("full_commit_required");
if (
  process.env.SOURCE_COMMIT !== undefined &&
  process.env.SOURCE_COMMIT !== sourceCommit
)
  throw new Error("commit_override_mismatch");
if (!outDir) throw new Error("out_dir_required");
const { canonicalOrigin, expectedCommunityId } = parseListenerConfig({
  schema: "pirate.listener-entrance-config/1",
  canonicalOrigin: values["canonical-origin"],
  expectedCommunityId: values["expected-community-id"],
});

if (!expectedCommunityId) throw new Error("community_id_required");

checkSource(sourceCommit);
// Use the checkout's builder. It allocates an exclusive new directory.
execFileSync(
  process.execPath,
  [
    "scripts/build-listener.ts",
    "--source-commit",
    sourceCommit,
    "--canonical-origin",
    canonicalOrigin,
    "--expected-community-id",
    expectedCommunityId,
    "--out-dir",
    outDir,
  ],
  { stdio: ["ignore", "ignore", "inherit"], env: sourceEnv },
);
const verified = await verifyListenerArchive(outDir, {
  canonicalOrigin,
  expectedCommunityId,
  sourceCommit,
});
checkSource(sourceCommit);
console.log(
  JSON.stringify({
    schema: "pirate.listener-offline-check/1",
    canonicalOrigin,
    expectedCommunityId,
    sourceCommit,
    ...verified,
  }),
);
