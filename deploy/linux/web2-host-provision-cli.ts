#!/usr/bin/env node
/** Thin operator CLI wrapper for Linux Web2 fresh-host provisioning.
 * Zero side effects on module import; delegates all state and validation to
 * deploy/linux/web2-host-provision.ts. Guards duplicate/incompatible flags and
 * redacts top-level errors so untrusted paths or bodies are never emitted. */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import type { InstalledArtifactVerificationScope } from "./installed-release.ts";
import {
  runWeb2HostProvision,
  type Web2HostProvisionOptions,
  type Web2ProvisionAction,
} from "./web2-host-provision.ts";

export interface ParsedWeb2HostProvisionCliArgs {
  configFile: string;
  action: Web2ProvisionAction;
  options: Web2HostProvisionOptions;
}

const USAGE =
  "usage: web2-host-provision-cli.ts --config <absolute-private-json> --action <prepare|provision|status|verify-shutdown> [--attempt <id>] [--bootstrap-signature <absolute-private-json>] [--binding-policy-signature <absolute-private-json>] [--temp-agent-socket <absolute-path>] [--temp-agent-pid <pid>] [--temp-agent-start-ticks <ticks>]";

const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,96}$/;

export function redactCliError(error: unknown): string {
  if (error instanceof Error) {
    if (SAFE_ERROR_CODE.test(error.message)) return error.message;
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === "string" && /^[A-Z0-9_]{2,32}$/.test(errno)) {
      return `web2_provision_fs_${errno.toLowerCase()}`;
    }
  }
  return "web2_provision_failed";
}

export function parseWeb2HostProvisionArgs(
  args: readonly string[],
): ParsedWeb2HostProvisionCliArgs {
  let configFile: string | undefined;
  let action: string | undefined;
  let attemptId: string | undefined;
  let bootstrapSignatureFile: string | undefined;
  let bindingPolicySignatureFile: string | undefined;
  let tempAgentSocket: string | undefined;
  let tempAgentPid: number | undefined;
  let tempAgentStartTicks: string | undefined;
  const seenFlags = new Set<string>();

  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    assert(typeof flag === "string" && flag.startsWith("--"), "web2_provision_cli_args_invalid");
    assert(!seenFlags.has(flag), "web2_provision_cli_duplicate_flag");
    seenFlags.add(flag);
    assert(
      typeof value === "string" && value.length > 0 && !value.startsWith("--"),
      "web2_provision_cli_args_invalid",
    );
    if (flag === "--config") configFile = value;
    else if (flag === "--action") action = value;
    else if (flag === "--attempt") attemptId = value;
    else if (flag === "--bootstrap-signature") bootstrapSignatureFile = value;
    else if (flag === "--binding-policy-signature") bindingPolicySignatureFile = value;
    else if (flag === "--temp-agent-socket") tempAgentSocket = value;
    else if (flag === "--temp-agent-pid") {
      assert(/^[1-9][0-9]*$/.test(value), "web2_provision_cli_args_invalid");
      tempAgentPid = Number(value);
      assert(Number.isSafeInteger(tempAgentPid) && tempAgentPid > 0, "web2_provision_cli_args_invalid");
    } else if (flag === "--temp-agent-start-ticks") {
      assert(/^[0-9]+$/.test(value), "web2_provision_cli_args_invalid");
      tempAgentStartTicks = value;
    } else {
      assert.fail("web2_provision_cli_args_invalid");
    }
  }

  assert(
    typeof configFile === "string" &&
      configFile.startsWith("/") &&
      (action === "prepare" ||
        action === "provision" ||
        action === "status" ||
        action === "verify-shutdown"),
    "web2_provision_cli_args_invalid",
  );

  // Reject incompatible option combinations per action
  if (bootstrapSignatureFile || bindingPolicySignatureFile) {
    assert(action === "provision", "web2_provision_cli_incompatible_option");
  }
  if (attemptId) {
    assert(action === "prepare" || action === "provision", "web2_provision_cli_incompatible_option");
  }
  const hasTempAgentOpt =
    tempAgentSocket !== undefined || tempAgentPid !== undefined || tempAgentStartTicks !== undefined;
  if (hasTempAgentOpt) {
    assert(action !== "prepare", "web2_provision_cli_incompatible_option");
  }
  if (tempAgentStartTicks !== undefined) {
    assert(tempAgentPid !== undefined, "web2_provision_cli_incompatible_option");
  }

  const options: Web2HostProvisionOptions = {
    ...(attemptId ? { attemptId } : {}),
    ...(bootstrapSignatureFile ? { bootstrapSignatureFile } : {}),
    ...(bindingPolicySignatureFile ? { bindingPolicySignatureFile } : {}),
    ...(hasTempAgentOpt
      ? {
          temporaryAgent: {
            ...(tempAgentSocket !== undefined ? { socket: tempAgentSocket } : {}),
            ...(tempAgentPid !== undefined ? { pid: tempAgentPid } : {}),
            ...(tempAgentStartTicks !== undefined ? { startTicks: tempAgentStartTicks } : {}),
          },
        }
      : {}),
  };

  return { configFile, action, options };
}

export async function runWeb2HostProvisionCli(
  args: readonly string[],
  io: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    verificationScope?: InstalledArtifactVerificationScope;
  } = {},
) {
  const writeOut = io.stdout ?? ((line: string) => process.stdout.write(line));
  const writeErr = io.stderr ?? ((line: string) => process.stderr.write(line));
  try {
    const parsed = parseWeb2HostProvisionArgs(args);
    const result = await runWeb2HostProvision(
      parsed.configFile,
      parsed.action,
      { ...parsed.options, ...(io.verificationScope ? { verificationScope: io.verificationScope } : {}) },
    );
    writeOut(JSON.stringify(result) + "\n");
    return { ok: true as const, result };
  } catch (error) {
    const code = redactCliError(error);
    writeErr(
      JSON.stringify({
        error: code,
        ...(code === "web2_provision_cli_args_invalid" ? { usage: USAGE } : {}),
      }) + "\n",
    );
    return { ok: false as const, error: code };
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const outcome = await runWeb2HostProvisionCli(process.argv.slice(2));
  if (!outcome.ok) process.exitCode = 1;
}
