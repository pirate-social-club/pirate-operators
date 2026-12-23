#!/usr/bin/env node
/** Thin operator CLI wrapper for the Linux Web2 persistent managed key agent.
 *
 * Usage:
 *   web2-host-agent-cli.ts --action <serve|emit-unit|verify-unit> --config <abs-0600-json>
 *
 * Zero side effects on module import. Never prints secret material or untrusted
 * paths on error. Under systemd Type=notify (NOTIFY_SOCKET set), signals
 * readiness via systemd-notify --ready after the Unix socket is listening, and
 * until then asks for more start time while it checks the release on a slow disk.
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

/** The unit has no start limit of its own, so systemd stops a start after 90 s.
 * An installed unit must stay byte for byte the same, so the agent asks instead. */
const START_EXTENSION = { everyMs: 20_000, bySeconds: 60, forMs: 15 * 60_000 };

async function notifySystemdIfPresent(state: string, timeout = 5_000): Promise<void> {
  if (!process.env.NOTIFY_SOCKET) return;
  await execFileAsync("/usr/bin/systemd-notify", [state], {
    timeout,
    env: { PATH: "/usr/bin:/bin", NOTIFY_SOCKET: process.env.NOTIFY_SOCKET },
  });
}

export async function runWeb2HostAgentCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void; verificationScope?: InstalledArtifactVerificationScope;
    /** Test-only. */ extendEveryMs?: number } = {},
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
    const cancellation = new AbortController();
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
      cancellation.abort(new Error("web2_agent_stopped_before_ready"));
      triggerClose();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
    const began = performance.now();
    const extension = setInterval(() => {
      if (stopRequested || performance.now() - began > START_EXTENSION.forMs) return;
      // A lost request is repeated. Without any, the usual limit applies.
      void notifySystemdIfPresent(`EXTEND_TIMEOUT_USEC=${START_EXTENSION.bySeconds * 1_000_000}`, 15_000).catch(() => {});
    }, io.extendEveryMs ?? START_EXTENSION.everyMs);
    try {
      running = await startWeb2HostAgent(parsed.configFile, {
        signal: cancellation.signal,
        notifyReady: async () => {
          clearInterval(extension);
          if (stopRequested) return;
          await notifySystemdIfPresent("READY=1");
        },
      });
      if (stopRequested) triggerClose();
      await done;
    } catch (error) {
      // Nothing was opened yet, so there is nothing to clean up.
      if (stopRequested && error === cancellation.signal.reason)
        return { ok: true as const, result: { stopped: true } };
      throw error;
    } finally {
      clearInterval(extension);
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
    // A failed start can carry this error beside the one that began it.
    const causes = error instanceof AggregateError ? error.errors : [error];
    const incomplete = causes.some((cause) => cause instanceof Error && cause.message === "key_agent_stop_incomplete");
    return { ok: false as const, error: code, ...(incomplete ? { requestStillRunning: true as const } : {}) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await runWeb2HostAgentCli(process.argv.slice(2));
  if (!outcome.ok) process.exitCode = 1;
  // A request would not end, so the lock stays. Only the end of this process
  // proves that nothing more happens, and lets the next start take the lock.
  if (!outcome.ok && outcome.requestStillRunning) process.exit(1);
}
