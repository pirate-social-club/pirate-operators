#!/usr/bin/env node
/** Offline paired Web2 release build comparator and OCI recipe CLI.
 * Accepts only --config <absolute-private-json>, emits minimal path-free and
 * secret-free JSON summary to stdout, and caps stderr to safe reason codes. */
import assert from "node:assert/strict";
import { isAbsolute, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAndVerifyWeb2Release } from "./web2-release-build.ts";

const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const SAFE_ERROR_PREFIX_PATTERN = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+):/;

function sanitizeErrorCode(error: unknown): string {
  const message =
    error instanceof Error && typeof error.message === "string"
      ? error.message.trim()
      : "";
  if (
    message.length >= 3 &&
    message.length <= 96 &&
    SAFE_ERROR_CODE_PATTERN.test(message)
  ) {
    return message;
  }
  const prefix = message.match(SAFE_ERROR_PREFIX_PATTERN)?.[1];
  if (prefix && prefix.length >= 3 && prefix.length <= 96) {
    return prefix;
  }
  return "web2_release_build_failed";
}

export async function runWeb2ReleaseBuildCli(argv: string[]): Promise<number> {
  try {
    let configArg: string | undefined;
    for (let i = 0; i < argv.length; i += 2) {
      const flag = argv[i];
      const value = argv[i + 1];
      assert(
        flag === "--config" &&
          typeof value === "string" &&
          isAbsolute(value) &&
          normalize(value) === value &&
          value !== "/",
        "web2_release_build_cli_args_invalid",
      );
      assert(configArg === undefined, "web2_release_build_cli_args_invalid");
      configArg = value;
    }
    assert(configArg !== undefined, "web2_release_build_cli_args_invalid");

    const summary = await buildAndVerifyWeb2Release(configArg);
    const { outputPaths: _paths, ...minimalStdout } = summary;
    process.stdout.write(JSON.stringify(minimalStdout) + "\n");
    return 0;
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ error: sanitizeErrorCode(error) }) + "\n",
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const exitCode = await runWeb2ReleaseBuildCli(process.argv.slice(2));
  process.exit(exitCode);
}
