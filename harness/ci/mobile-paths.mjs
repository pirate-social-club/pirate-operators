// Shared path predicate deciding whether a change touches mobile apps, mobile auth,
// shared listener wire contracts, or mobile CI workflows.
// Used by both harness/ci/draft-tests.mjs and .github/workflows/mobile.yml.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MOBILE_PATH_PATTERNS = [
  /^mobile\//,
  /^packages\/community\/(?:mobile-auth|blocks|ordinary-sign-in)\.ts$/,
  /^services\/(?:community-mobile-auth|mobile-auth-bridge\.generated|mobile-private-session|community-application|study-v5-http|study-community-api|study-spoken)\.ts$/,
  /^apps\/web\/src\/mobile\//,
  /^apps\/web\/scripts\/build-mobile-auth\.ts$/,
  /^apps\/web\/src\/listener\//,
  /^apps\/web\/src\/telegram\/guest-trial-audio\/(?:manifest\.json|song-[^/]+\.mp3)$/,
  /^apps\/web\/package-lock\.json$/,
  /^package-lock\.json$/,
  /^apps\/community-wizard\/infra\/migrations\/0033_mobile_auth\.sql$/,
  /^harness\/package-migrations\.ts$/,
  /^test\/fixtures\/web2-first-song\.ts$/,
  /^harness\/ci\/(?:mobile-paths|draft-tests)\.mjs$/,
  /^\.github\/workflows\/(?:ci|draft|mobile)\.yml$/,
];

export function isMobileRelevantPath(filePath) {
  return typeof filePath === "string" && MOBILE_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

export function hasMobileChanges(paths) {
  return paths.some(isMobileRelevantPath);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode !== "check") {
    console.error("Usage: node harness/ci/mobile-paths.mjs check <base-sha> [head-sha]");
    process.exit(2);
  }
  const baseSha = process.argv[3] ?? "";
  const headSha = process.argv[4] ?? "HEAD";
  if (!baseSha || /^0+$/.test(baseSha)) {
    console.log("true");
    process.exit(0);
  }
  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", baseSha, headSha], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  })
    .split("\0")
    .filter(Boolean);
  console.log(hasMobileChanges(changed) ? "true" : "false");
}
