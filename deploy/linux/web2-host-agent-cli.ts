#!/usr/bin/env node
/** Thin operator CLI wrapper for the Linux Web2 persistent managed key agent.
 *
 * Usage:
 *   web2-host-agent-cli.ts --action <serve|emit-unit|verify-unit> --config <abs-0600-json>
 *
 * Zero side effects on module import. Never prints secret material or untrusted
 * paths on error. Under systemd Type=notify (NOTIFY_SOCKET set), signals
 * readiness via systemd-notify --ready after the Unix socket is listening.
 * If this agent restarts, the running Web2 host service reattaches by itself. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { InstalledArtifactVerificationScope } from "./installed-release.ts";
import {
  emitWeb2HostAgentUnit,
  startWeb2HostAgent,
  verifyWeb2HostAgentUnitEnabled,
} from "./web2-host-agent.ts";

export type Web2HostAgentAction = "serve" | "emit-unit" | "verify-unit";

export interface ParsedWeb2HostAgentCliArgs {
  action: Web2HostAgentAction;
  configFile: string;
}

const USAGE = "usage: web2-host-agent-cli.ts --action <serve|emit-unit|verify-unit> --config <abs-0600-json>";
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,96}$/;
const execFileAsync = promisify(execFile);

export function redactAgentCliError(error: unknown): string {
  if (error instanceof Error) {
    // assert.equal() adds the compared values on the lines after its code.
    const code = error.message.split("\n", 1)[0]!;
    if (SAFE_ERROR_CODE.test(code)) return code;
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === "string" && /^[A-Z0-9_]{2,32}$/.test(errno)) {
      return `web2_agent_fs_${errno.toLowerCase()}`;
    }
  }
  return "web2_agent_failed";
}

export function parseWeb2HostAgentArgs(args: readonly string[]): ParsedWeb2HostAgentCliArgs {
  let action: string | undefined;
  let configFile: string | undefined;
  const seen = new Set<string>();

  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    assert(typeof flag === "string" && flag.startsWith("--"), "web2_agent_cli_args_invalid");
    assert(!seen.has(flag), "web2_agent_cli_duplicate_flag");
    seen.add(flag);
    assert(typeof value === "string" && value.length > 0 && !value.startsWith("--"), "web2_agent_cli_args_invalid");
    if (flag === "--action") action = value;
    else if (flag === "--config") configFile = value;
    else assert.fail("web2_agent_cli_args_invalid");
  }

  assert(
    typeof configFile === "string" &&
      configFile.startsWith("/") &&
      (action === "serve" || action === "emit-unit" || action === "verify-unit"),
    "web2_agent_cli_args_invalid",
  );
  return { action, configFile };
}

async function notifySystemdReadyIfPresent(): Promise<void> {
  if (!process.env.NOTIFY_SOCKET) return;
  await execFileAsync("/usr/bin/systemd-notify", ["--ready"], {
    timeout: 5_000,
    env: { PATH: "/usr/bin:/bin", NOTIFY_SOCKET: process.env.NOTIFY_SOCKET },
  });
}

export async function runWeb2HostAgentCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void; verificationScope?: InstalledArtifactVerificationScope } = {},
) {
  const writeOut = io.stdout ?? ((line: string) => process.stdout.write(line));
  const writeErr = io.stderr ?? ((line: string) => process.stderr.write(line));
  try {
    const parsed = parseWeb2HostAgentArgs(args);
    const checked = io.verificationScope ? { verificationScope: io.verificationScope } : {};
    if (parsed.action === "emit-unit") {
      const result = await emitWeb2HostAgentUnit(parsed.configFile, checked);
      writeOut(JSON.stringify(result) + "\n");
      return { ok: true as const, result };
    }
    if (parsed.action === "verify-unit") {
      const result = await verifyWeb2HostAgentUnitEnabled(parsed.configFile, checked);
      writeOut(JSON.stringify(result) + "\n");
      return { ok: true as const, result };
    }

    let running: Awaited<ReturnType<typeof startWeb2HostAgent>> | undefined;
    let stopRequested = false;
    let stopping = false;
    let finish!: () => void;
    let fail!: (err: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const triggerClose = () => {
      if (!running || stopping) return;
      stopping = true;
      void running.close().then(finish, fail);
    };
    const ignoreLostTerminal = () => {};
    const onSignal = () => {
      // The terminal may be gone. A failed status write must not abort cleanup.
      for (const stream of [process.stdout, process.stderr])
        if (!stream.listeners("error").includes(ignoreLostTerminal))
          stream.on("error", ignoreLostTerminal);
      stopRequested = true;
      triggerClose();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
    try {
      running = await startWeb2HostAgent(parsed.configFile, {
        notifyReady: async () => {
          if (stopRequested) return;
          await notifySystemdReadyIfPresent();
        },
      });
      if (stopRequested) triggerClose();
      await done;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGHUP", onSignal);
    }
    return { ok: true as const, result: { stopped: true, installationId: running.installationId } };
  } catch (error) {
    const code = redactAgentCliError(error);
    writeErr(
      JSON.stringify({
        error: code,
        ...(code === "web2_agent_cli_args_invalid" ? { usage: USAGE } : {}),
      }) + "\n",
    );
    return { ok: false as const, error: code };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await runWeb2HostAgentCli(process.argv.slice(2));
  if (!outcome.ok) process.exitCode = 1;
}
