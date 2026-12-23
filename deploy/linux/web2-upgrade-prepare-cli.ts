#!/usr/bin/env node
/** Offline Linux Web2 upgrade candidate-preparation and reproducible-build
 * verification CLI. Accepts only a private mode-0600 configuration file, uses
 * wall-clock Date.now(), emits zero secrets to argv/stdout/stderr, and caps
 * error diagnostics to safe reason codes. */
import assert from "node:assert/strict";
import { isAbsolute, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareWeb2UpgradeCandidate } from "./web2-upgrade-prepare.ts";

/** Fixed text for the operator, keyed by refusal code. Never add runtime values. */
export const WEB2_UPGRADE_PREPARE_NEXT: Readonly<Record<string, string>> = {
  web2_prepare_mirrors_page_missing:
    "Your mirrors list leaves out the page that is published under the ENS name. Add its CID, or remove mirrors to keep the installed list.",
  web2_prepare_mirrors_page_unknown:
    "The server's record of the page under the ENS name cannot be read, so your mirrors list cannot be checked. Remove mirrors to keep the installed list.",
  web2_prepare_ens_admission_invalid:
    "The new page for the ENS name does not belong to this site and release, or its file changed. Make it again and repeat.",
  web2_prepare_ens_name_changed:
    "This site already has an ENS name. An upgrade cannot change it.",
  web2_prepare_ens_key_changed:
    "The new page uses another key than the one this site already publishes with. The ENS name would stay on the old page.",
  web2_prepare_listener_removed:
    "This site has an ENS name, but the new release has no page for it. Use a release with the ENS page.",
};

function sanitizeErrorCode(error: unknown): string {
  const message =
    error instanceof Error && typeof error.message === "string"
      ? error.message.trim()
      : "";
  const token = message.split(/[\s:;]/)[0] ?? "";
  if (/^[a-zA-Z0-9_-]{3,96}$/.test(token)) {
    return token;
  }
  return "web2_upgrade_prepare_failed";
}

export async function runWeb2UpgradePrepareCli(argv: string[]): Promise<number> {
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
        "web2_prepare_cli_args_invalid",
      );
      assert(configArg === undefined, "web2_prepare_cli_args_invalid");
      configArg = value;
    }
    assert(configArg !== undefined, "web2_prepare_cli_args_invalid");

    const summary = await prepareWeb2UpgradeCandidate(configArg, {
      now: Date.now,
    });
    const { outputPaths: _paths, ...minimalStdout } = summary;
    process.stdout.write(JSON.stringify(minimalStdout) + "\n");
    return 0;
  } catch (error) {
    const code = sanitizeErrorCode(error);
    const next = WEB2_UPGRADE_PREPARE_NEXT[code];
    process.stderr.write(JSON.stringify({ error: code, ...(next ? { next } : {}) }) + "\n");
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const exitCode = await runWeb2UpgradePrepareCli(process.argv.slice(2));
  process.exit(exitCode);
}
