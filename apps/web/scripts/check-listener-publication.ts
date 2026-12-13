// Run from the reviewed apps/web checkout. This command only builds and checks locally.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { parseListenerConfig } from "../src/listener/model.ts";
import { verifyListenerArchive } from "./lib/listener-archive.ts";

for (const key of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "LISTENER_SITE_TITLE",
]) {
  if (process.env[key] !== undefined)
    throw new Error(`publication_environment_refused:${key}`);
}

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

const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };

function git(...args: string[]) {
  try {
    return execFileSync("git", args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error("git_unavailable");
  }
}

function checkSource() {
  if (git("rev-parse", "--show-prefix") !== "apps/web/")
    throw new Error("run_from_apps_web");
  if (git("rev-parse", "HEAD") !== sourceCommit)
    throw new Error("head_mismatch");
  // Git status alone can omit flagged tracked files and local excludes.
  const tracked = git("ls-files", "-v", "-z", "--", ":/").split("\0");
  if (tracked.some((row) => row && !row.startsWith("H ")))
    throw new Error("unverified_index_flags");
  if (
    git(
      "ls-files",
      "--others",
      "--exclude-per-directory=.gitignore",
      "--exclude=node_modules",
      "-z",
      "--",
      ":/",
    ) ||
    git(
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    )
  )
    throw new Error("dirty_source");
}

checkSource();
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
  { stdio: ["ignore", "ignore", "inherit"], env },
);
const verified = await verifyListenerArchive(outDir, {
  canonicalOrigin,
  expectedCommunityId,
  sourceCommit,
});
checkSource();
console.log(
  JSON.stringify({
    schema: "pirate.listener-offline-check/1",
    canonicalOrigin,
    expectedCommunityId,
    sourceCommit,
    ...verified,
  }),
);
