// Proof that a build reads exactly one committed tree. Run from apps/web.
import { execFileSync } from "node:child_process";

export function refuseInheritedSource() {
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
}

export const sourceEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
};

function git(...args: string[]) {
  try {
    return execFileSync("git", args, {
      env: sourceEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error("git_unavailable");
  }
}

export function checkSource(sourceCommit: string) {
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
